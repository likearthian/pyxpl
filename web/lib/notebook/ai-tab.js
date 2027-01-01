import {chatName, createChatManager, normalizeChat} from "./ai-manager.js";
import {applyCellProposal, cellProposalPreview, isCellProposal, prepareCellProposal, snapshotNotebook} from "./ai-cell-proposal.js";
import {chatComposer, chatMessage, conversationHistory} from "../ai/chat.js";
import {$, element, icon} from "../../components/dom.js";
import {call} from "../api/workbench.js";
import {aiPreferences} from "../settings/ai-settings.js";
import {handle, report} from "../workbench/notifications.js";
import {workspacePathKey} from "../workspace/paths.js";
import {buildNotebookContext} from "./edit-context.js";
import {id} from "./model.js";

function sidecarNameFor(notebookName) {
  return notebookName.replace(/\.ipynb$/i, "") + ".ai.json";
}

function pythonResultSnippet(code, filters) {
  return [
    "import json as _pyxpl_json",
    "_pyxpl_ns = dict(globals())",
    ...(filters ? ["_pyxpl_ns['filters'] = _pyxpl_json.loads(" + JSON.stringify(filters) + ")"] : []),
    "try:",
    "    _pyxpl_res = eval(" + JSON.stringify(code) + ", _pyxpl_ns)",
    "except SyntaxError:",
    "    exec(" + JSON.stringify(code) + ", _pyxpl_ns)",
    "    _pyxpl_res = _pyxpl_ns.get('result')",
    "def _pyxpl_default(v):",
    "    if hasattr(v, 'to_dict'):",
    "        return v.to_dict(orient='records')",
    "    if hasattr(v, 'tolist'):",
    "        return v.tolist()",
    "    return str(v)",
    "print('__PYXPL_JSON__:' + _pyxpl_json.dumps(_pyxpl_res, default=_pyxpl_default))",
  ].join("\n");
}

function schemaInspectionSnippet() {
  return [
    "import json as _pyxpl_json",
    "_pyxpl_info = []",
    "for _pyxpl_k, _pyxpl_v in list(globals().items()):",
    "    if _pyxpl_k.startswith('_'):",
    "        continue",
    "    if hasattr(_pyxpl_v, 'columns') and hasattr(_pyxpl_v, 'dtypes') and hasattr(_pyxpl_v, 'head'):",
    "        try:",
    "            _pyxpl_cols = [{'name': str(c), 'dtype': str(t)} for c, t in zip(_pyxpl_v.columns, _pyxpl_v.dtypes)][:60]",
    "            _pyxpl_sample = _pyxpl_v.head(5).to_dict(orient='records')",
    "            _pyxpl_info.append({'name': _pyxpl_k, 'type': type(_pyxpl_v).__name__, 'rows': int(len(_pyxpl_v)), 'columns': _pyxpl_cols, 'sample': _pyxpl_sample})",
    "        except Exception:",
    "            pass",
    "print('__PYXPL_SCHEMA__:' + _pyxpl_json.dumps(_pyxpl_info, default=str))",
  ].join("\n");
}

function extractMarkerJSON(outputs, marker) {
  for (const out of outputs || []) {
    const raw = Array.isArray(out?.text) ? out.text.join("") : (out?.text || "");
    const idx = raw.indexOf(marker);
    if (idx >= 0) {
      const line = raw.slice(idx + marker.length).split(/\r?\n/)[0].trim();
      if (line) return JSON.parse(line);
    }
  }
  return undefined;
}

async function approvePython(notebook, code, filters, signal) {
  const dialog = element("dialog", "ai-python-approval");
  dialog.setAttribute("aria-label", "Approve dashboard Python");
  const decline = element("button", "tool", "Deny");
  decline.autofocus = true;
  const allow = element("button", "primary", "Run Python");
  const actions = element("div", "dialog-actions");
  actions.append(decline, allow);
  dialog.append(
    element("h2", "", "Approve dashboard Python"),
    element("p", "", `This dashboard wants to run Python in ${notebook}. Review the code before running it.`),
    element("pre", "", code)
  );
  if (filters) {
    dialog.append(element("strong", "", "Filters"), element("pre", "", JSON.stringify(JSON.parse(filters), null, 2)));
  }
  dialog.append(actions);
  decline.onclick = () => dialog.close();
  allow.onclick = () => dialog.close("approve");
  const cancel = () => dialog.close();
  document.body.append(dialog);
  signal.addEventListener("abort", cancel, {once: true});
  try {
    const closed = new Promise(resolve => dialog.addEventListener("close", resolve, {once: true}));
    dialog.showModal();
    await closed;
    return !signal.aborted && dialog.returnValue === "approve";
  } finally {
    signal.removeEventListener("abort", cancel);
    dialog.remove();
  }
}

export function createAITab(state, features, view) {
  const mounted = new Map();
  let queryQueue = Promise.resolve();

  function activeNotebook() {
    const tab = state.active;
    if (tab?.kind === "notebook") return tab;
    if (tab?.kind === "ai") return findNotebookTab(tab);
    return state.projectNotebook || null;
  }

  function findNotebookTab(aiTab) {
    if (aiTab.notebookTab && features.workspace.tabs.includes(aiTab.notebookTab)) {
      return aiTab.notebookTab;
    }
    if (aiTab.notebookPath) {
      const key = workspacePathKey(aiTab.notebookPath);
      const match = features.workspace.tabs.find(
        (item) => item.kind === "notebook" && workspacePathKey(item.path) === key
      );
      if (match) {
        aiTab.notebookTab = match;
        return match;
      }
    }
    return null;
  }

  function updateStatus() {
    const btn = $("open-ai-tab");
    if (btn) btn.disabled = !activeNotebook();
  }

  function createTabRecord({notebookTab, notebookPath, notebookName, sidecarPath, revision, sidecar, exists}) {
    const current = normalizeChat(sidecar || {});
    const others = Array.isArray(sidecar?.otherChats) ? sidecar.otherChats.filter(Boolean).map(normalizeChat) : [];
    const name = notebookName ? sidecarNameFor(notebookName) : "AI Dashboard";
    return {
      id: id(),
      kind: "ai",
      name,
      path: sidecarPath || "",
      notebookPath: notebookPath || notebookTab?.path || "",
      notebookName: notebookName || notebookTab?.name || "",
      notebookTab: notebookTab || null,
      revision: revision || "",
      exists: Boolean(exists),
      sidecar: current,
      chats: [current, ...others],
      drafts: new WeakMap(),
      change: 0,
      saved: 0,
      pending: false,
      scroll: 0,
    };
  }

  async function openForNotebook(notebookTab = state.active) {
    if (!notebookTab || notebookTab.kind !== "notebook") return;
    const existing = features.workspace.tabs.find(
      (tab) =>
        tab.kind === "ai" &&
        ((notebookTab.path && workspacePathKey(tab.notebookPath) === workspacePathKey(notebookTab.path)) ||
          tab.notebookTab === notebookTab)
    );
    if (existing) {
      existing.notebookTab = notebookTab;
      features.workspace.activate(existing);
      return;
    }

    if (notebookTab.path) {
      try {
        const file = await call("OpenAISidecar", notebookTab.path);
        let parsed;
        try {
          parsed = typeof file.sidecar === "string" ? JSON.parse(file.sidecar) : file.sidecar;
        } catch {
          parsed = null;
        }
        const tab = createTabRecord({
          notebookTab,
          notebookPath: file.notebookPath,
          notebookName: file.notebookName,
          sidecarPath: file.path,
          revision: file.revision,
          sidecar: parsed,
          exists: file.exists,
        });
        features.workspace.addTab(tab, false);
        return;
      } catch (error) {
        handle(error);
        return;
      }
    }

    const tab = createTabRecord({
      notebookTab,
      notebookName: notebookTab.name,
    });
    features.workspace.addTab(tab, false);
  }

  async function openSidecarFile(entry) {
    const existing = features.workspace.tabs.find(
      (tab) => tab.kind === "ai" && workspacePathKey(tab.path) === workspacePathKey(entry.path)
    );
    if (existing) {
      features.workspace.activate(existing);
      return;
    }
    const file = await call("OpenAISidecar", entry.path);
    let parsed;
    try {
      parsed = typeof file.sidecar === "string" ? JSON.parse(file.sidecar) : file.sidecar;
    } catch {
      parsed = null;
    }
    const nbKey = workspacePathKey(file.notebookPath);
    const linked = features.workspace.tabs.find(
      (item) => item.kind === "notebook" && workspacePathKey(item.path) === nbKey
    );
    const tab = createTabRecord({
      notebookTab: linked || null,
      notebookPath: file.notebookPath,
      notebookName: file.notebookName,
      sidecarPath: file.path,
      revision: file.revision,
      sidecar: parsed,
      exists: file.exists,
    });
    features.workspace.addTab(tab, false);
  }

  async function save(tab) {
    if (!tab || tab.kind !== "ai" || tab.saving) return;
    const notebookTab = findNotebookTab(tab);
    const targetPath = tab.notebookPath || notebookTab?.path;
    if (!targetPath) {
      report("Save the paired notebook first to save its AI tab.", true);
      return;
    }
    tab.saving = true;
    try {
      const savedChange = tab.change;
      // Keep the active conversation at the top level for version 1 readers.
      const serialized = JSON.stringify({
        version: 1,
        notebook: notebookTab?.name || tab.notebookName,
        updatedAt: new Date().toISOString(),
        ...tab.sidecar,
        otherChats: tab.chats.filter(chat => chat !== tab.sidecar),
      }, null, 2) + "\n";
      const file = await call("SaveAISidecar", targetPath, tab.revision || "", serialized);
      tab.path = file.path;
      tab.notebookPath = file.notebookPath;
      tab.notebookName = file.notebookName;
      tab.revision = file.revision;
      tab.exists = true;
      tab.saved = savedChange;
      features.workspace.renderTabs();
      features.workspace.updateUnsaved();
      view.updateStatus();
      report("Saved " + tab.name);
      await features.workspace.refreshProject();
    } catch (error) {
      handle(error);
    } finally {
      tab.saving = false;
    }
  }

  function runKernelQuery(tab, dashboard, code, filters, signal) {
    const params = filters && Object.keys(filters).length ? JSON.stringify(filters) : "";
    const cacheKey = params ? JSON.stringify([code.trim(), params]) : code.trim();
    const run = async () => {
      signal.throwIfAborted();
      const nb = findNotebookTab(tab);
      if (!nb || nb.status !== "ready" || nb.busy) {
        if (cacheKey && Object.prototype.hasOwnProperty.call(dashboard.cachedResults, cacheKey)) {
          return dashboard.cachedResults[cacheKey];
        }
        if (!nb) throw new Error("Open the paired notebook and run its cells to refresh live data.");
        if (nb.busy) throw new Error("Paired notebook kernel is busy.");
        throw new Error("Run a cell in the paired notebook first to start its kernel.");
      }
      if (!tab.autoApprovePython && !await approvePython(nb.name, code, params, signal)) {
        throw new Error("Dashboard Python was not approved.");
      }
      signal.throwIfAborted();
      if (findNotebookTab(tab) !== nb || nb.status !== "ready" || nb.busy) {
        throw new Error("The paired notebook kernel is no longer ready.");
      }
      const folder = nb.kernelFolder ?? (nb.folder || state.project.path);
      const res = await call("Execute", nb.id, nb.python, folder, pythonResultSnippet(code, params), nb.bundledRuntime);
      if (res.status !== "ok") {
        const errOut = (res.outputs || []).find((o) => o.output_type === "error");
        throw new Error(errOut ? `${errOut.ename}: ${errOut.evalue}` : "Python query failed.");
      }
      const parsed = extractMarkerJSON(res.outputs, "__PYXPL_JSON__:");
      if (!signal.aborted && parsed !== undefined && cacheKey) {
        dashboard.cachedResults[cacheKey] = parsed;
      }
      return parsed;
    };
    const next = queryQueue.then(run, run);
    queryQueue = next.catch(() => {});
    return next;
  }

  async function collectContext(nb) {
    if (!nb) return null;
    const base = buildNotebookContext(nb.book.cells, Math.max(0, nb.selected || 0), {includeTarget: true});
    if (nb.status === "ready" && !nb.busy) {
      try {
        const folder = nb.kernelFolder ?? (nb.folder || state.project.path);
        const res = await call("Execute", nb.id, nb.python, folder, schemaInspectionSnippet(), nb.bundledRuntime);
        if (res.status === "ok") {
          const schemas = extractMarkerJSON(res.outputs, "__PYXPL_SCHEMA__:");
          if (Array.isArray(schemas) && schemas.length) {
            base.live_dataframes = schemas;
          }
        }
      } catch {
        // Proceed with static notebook context if schema probe fails.
      }
    }
    return base;
  }

  function unmount(tab) {
    delete tab.refreshAI;
    const instance = mounted.get(tab.id);
    if (instance) {
      instance.unmount();
      mounted.delete(tab.id);
    }
  }

  function mount(tab, root) {
    unmount(tab);
    const nb = findNotebookTab(tab);
    const shell = element("div", "ai-tab-shell");

    const head = element("header", "ai-tab-head");
    const pairInfo = element("div", "ai-tab-pair");
    pairInfo.append(icon(element("span", "ai-tab-badge"), "sparkle"));
    const titleWrap = element("div");
    const title = element("strong");
    const kernel = !nb ? "Notebook closed" : nb.busy ? "Kernel busy" :
      nb.status === "ready" ? "Live kernel" : "Notebook cells only";
    titleWrap.append(
      title,
      element("span", "ai-tab-sub", (tab.notebookName || nb?.name || "Notebook") + " · " + kernel)
    );
    pairInfo.append(titleWrap);

    const actions = element("div", "ai-tab-actions");
    const openNbBtn = element("button", "tool", "Open notebook");
    openNbBtn.type = "button";
    openNbBtn.onclick = async () => {
      const target = findNotebookTab(tab);
      if (target) return features.workspace.activate(target);
      if (tab.notebookPath) {
        try {
          await features.workspace.openNotebook(tab.notebookPath, false);
        } catch (error) {
          handle(error);
        }
      }
    };
    const saveBtn = element("button", "tool", "Save");
    saveBtn.type = "button";
    saveBtn.onclick = () => save(tab);
    const autoApprove = element("button", "tool", "Auto-approve Python");
    autoApprove.type = "button";
    autoApprove.title = "Allow dashboard Python to run without asking until this AI tab is closed";
    autoApprove.onclick = () => {
      tab.autoApprovePython = !tab.autoApprovePython;
      layout();
    };
    const {manage, dialog} = createChatManager(tab, (chat, reset) => {
      if (chat !== tab.sidecar || reset) {
        tab.drafts.set(tab.sidecar, tab.draft);
        tab.sidecar = chat;
        tab.draft = tab.drafts.get(chat) || "";
        textarea.value = tab.draft;
        tab.chatOnly = false;
        tab.expanded = false;
        mounted.get(tab.id)?.unmount();
        mounted.delete(tab.id);
        renderedProgram = undefined;
        dashPane.scrollTop = 0;
      }
      features.workspace.edit(tab);
      refresh();
      if (!chat.dashboard.openui || tab.chatOnly) textarea.focus();
    });
    const expand = element("button", "tool ai-expand", "Expand dashboard");
    expand.onclick = () => {
      tab.expanded = !tab.expanded;
      layout();
    };
    const toggle = element("button", "tool");
    toggle.onclick = () => {
      tab.expanded = false;
      tab.chatOnly = !tab.chatOnly;
      layout();
      if (tab.chatOnly) textarea.focus();
    };
    function layout() {
      toggle.hidden = !tab.sidecar.dashboard.openui;
      dashPane.hidden = toggle.hidden || Boolean(tab.chatOnly);
      expand.hidden = dashPane.hidden;
      autoApprove.hidden = dashPane.hidden;
      autoApprove.setAttribute("aria-pressed", String(Boolean(tab.autoApprovePython)));
      autoApprove.textContent = tab.autoApprovePython ? "Auto-approve Python: on" : "Auto-approve Python: off";
      expand.textContent = tab.expanded ? "Split view" : "Expand dashboard";
      shell.classList.toggle("dashboard-only", !dashPane.hidden && Boolean(tab.expanded));
      toggle.textContent = dashPane.hidden ? "Show dashboard" : "Back to chat";
      shell.classList.toggle("with-dashboard", !dashPane.hidden);
    }
    actions.append(toggle, expand, autoApprove, manage, openNbBtn, saveBtn);
    head.append(pairInfo, actions);

    const split = element("div", "ai-tab-split");

    // Chat pane
    const chatPane = element("section", "ai-tab-chat");
    const messagesEl = element("div", "ai-tab-messages");
    messagesEl.setAttribute("aria-label", "Conversation");
    messagesEl.setAttribute("role", "log");
    const editReview = element("dialog", "ai-cell-proposal");
    editReview.setAttribute("aria-label", "Review notebook changes");

    function reviewCellChanges(message, proposal) {
      const status = element("p");
      status.setAttribute("role", "status");
      const buttons = element("div", "dialog-actions");
      const cancel = element("button", "tool", "Cancel");
      cancel.autofocus = true;
      cancel.onclick = () => editReview.close();
      const discard = element("button", "tool", "Discard proposal");
      const apply = element("button", "primary", "Apply changes");
      function finish(label) {
        delete message.cellProposal;
        message.cellProposalStatus = label;
        features.workspace.edit(tab);
        editReview.close();
        editReview.replaceChildren();
        renderMessages();
      }
      discard.onclick = () => finish("Notebook changes discarded");
      apply.onclick = async () => {
        apply.disabled = true;
        discard.disabled = true;
        status.textContent = "";
        const findCurrent = () => editReview.open && status.isConnected &&
          message.cellProposal === proposal ? findNotebookTab(tab) : null;
        let notebook;
        try {
          const paired = findCurrent();
          if (paired?.path && paired.revision) {
            const {path, revision} = paired;
            const current = await call("Open", path);
            if (findCurrent() !== paired || paired.path !== path || paired.revision !== revision ||
                current.revision !== revision) {
              throw new Error("The notebook changed on disk. Reopen it and ask for a fresh proposal.");
            }
          }
          notebook = await applyCellProposal(proposal, findCurrent);
        } catch (error) {
          status.textContent = error.message;
          return;
        } finally {
          apply.disabled = false;
          discard.disabled = false;
        }
        features.workspace.edit(notebook);
        finish("Notebook changes applied");
        report("Applied notebook changes. Save the notebook to write them to disk.");
      };
      buttons.append(discard, cancel, apply);
      editReview.replaceChildren(
        element("h2", "", "Review notebook changes"),
        element("p", "", tab.notebookName + " · " + proposal.changes.length + " proposed cell changes"),
        cellProposalPreview(proposal), status, buttons
      );
      editReview.showModal();
    }

    const renderMessages = () => {
      messagesEl.replaceChildren();
      if (!tab.sidecar.messages.length) {
        const empty = element("div", "ai-tab-empty-chat");
        empty.append(element("strong", "", "Explore your notebook"));
        for (const [symbol, label, prompt] of [
          ["notebook", "Summarize the findings", "Summarize the main findings and point to the cells that support them."],
          ["table", "Check data quality", "Check for missing values, duplicates and unusual values. Distinguish sample observations from full dataset results."],
          ["bigquery", "Build a dashboard", "Build an interactive dashboard with key metrics, a chart and a filter using the available notebook data."],
          ["edit", "Edit notebook cells", "Propose notebook cell changes to "],
        ]) {
          const suggestion = icon(element("button", "ai-suggestion"), symbol);
          suggestion.append(label);
          suggestion.onclick = () => fillDraft(prompt);
          empty.append(suggestion);
        }
        messagesEl.append(empty);
        return;
      }
      for (const [index, msg] of tab.sidecar.messages.entries()) {
        const bubble = chatMessage(msg, tab.sidecar.messages[index - 1], fillDraft);
        const proposal = msg.cellProposal;
        if (msg.role === "assistant" && isCellProposal(proposal)) {
          const review = element("button", "ai-msg-openui", "Review cell changes");
          review.type = "button";
          review.onclick = () => reviewCellChanges(msg, proposal);
          bubble.append(review);
        } else if (typeof msg.cellProposalStatus === "string") {
          bubble.append(element("div", "ai-tab-status", msg.cellProposalStatus));
        }
        if (msg.openui) {
          const badge = element("button", "ai-msg-openui", msg.openui === tab.sidecar.dashboard.openui ? "View dashboard" : "Restore dashboard");
          badge.type = "button";
          badge.onclick = () => {
            tab.chatOnly = false;
            if (tab.sidecar.dashboard.openui === msg.openui) {
              layout();
              dashPane.focus();
              return;
            }
            tab.sidecar.dashboard.openui = msg.openui;
            features.workspace.edit(tab);
            refresh();
          };
          bubble.append(badge);
        }
        messagesEl.append(bubble);
      }
      messagesEl.scrollTop = messagesEl.scrollHeight;
    };

    const {form, textarea, fillDraft, statusEl} = chatComposer(tab,
      "Ask about your notebook", "Ask about your notebook or describe a chart...");
    chatPane.append(messagesEl, form);

    // Dashboard pane
    const dashPane = element("section", "ai-tab-dashboard");
    const dashHost = element("div", "ai-tab-dashboard-host");
    dashPane.tabIndex = -1;
    dashPane.append(dashHost);

    let dashboardRequest;
    const renderDashboard = () => {
      dashboardRequest?.abort();
      const program = (tab.sidecar.dashboard.openui || "").trim();
      layout();
      if (!program) {
        mounted.get(tab.id)?.unmount();
        mounted.delete(tab.id);
        dashHost.replaceChildren();
        return;
      }
      if (!window.PyXPLOpenUI?.mount) {
        dashHost.replaceChildren(element("div", "ai-tab-empty-dash", "OpenUI runtime bundle is not loaded."));
        return;
      }
      const dashboard = tab.sidecar.dashboard;
      dashboardRequest = new AbortController();
      const {signal} = dashboardRequest;
      const toolProvider = {
        py_query: async (args) => {
          const code = typeof args?.code === "string" ? args.code : "";
          if (!code.trim()) throw new Error("Missing Python code for py_query.");
          return runKernelQuery(tab, dashboard, code, args.filters, signal);
        },
      };
      const onAction = (event) => {
        if (signal.aborted || event.type !== "continue_conversation") return;
        const message = event.humanFriendlyMessage?.trim();
        if (!message) return;
        tab.expanded = false;
        tab.chatOnly = false;
        layout();
        fillDraft(message);
      };
      const existing = mounted.get(tab.id);
      if (existing) {
        existing.update({response: program, toolProvider, onAction});
      } else {
        dashHost.replaceChildren();
        const instance = window.PyXPLOpenUI.mount(dashHost, {
          response: program,
          toolProvider,
          onAction,
        });
        mounted.set(tab.id, {
          update: instance.update,
          unmount() {
            dashboardRequest?.abort();
            instance.unmount();
          },
        });
      }
    };

    form.onsubmit = async (event) => {
      event.preventDefault();
      if (tab.pending) return;
      const instruction = textarea.value.trim();
      if (!instruction) return;
      tab.pending = true;
      const history = conversationHistory(tab.sidecar.messages);
      tab.sidecar.messages.push({
        id: id(),
        role: "user",
        content: instruction,
        timestamp: new Date().toISOString(),
      });
      tab.draft = textarea.value = "";
      features.workspace.edit(tab);
      refresh();

      try {
        const prefs = aiPreferences();
        const notebook = findNotebookTab(tab);
        const snapshot = snapshotNotebook(notebook);
        const notebookContext = await collectContext(notebook);
        const openuiPrompt = window.PyXPLOpenUI?.systemPrompt?.() || "";

        const project = state.project.path || "";
        const result = await call(
          "AskAITab",
          instruction,
          openuiPrompt,
          tab.sidecar.dashboard.openui || "",
          project,
          prefs.provider || "",
          prefs.model || "",
          prefs.effort || "",
          history,
          notebookContext
        );
        const proposal = await prepareCellProposal(snapshot, notebookContext, result.cell_edits);
        const message = {
          id: id(),
          role: "assistant",
          content: result.reply || (proposal ? "Cell changes are ready for review." :
            result.openui ? "Updated the dashboard." : "Done."),
          openui: result.openui || "",
          timestamp: new Date().toISOString(),
        };
        if (proposal) message.cellProposal = proposal;
        tab.sidecar.messages.push(message);
        if (result.openui) {
          tab.chatOnly = false;
          tab.sidecar.dashboard.openui = result.openui;
        }
      } catch (error) {
        const msg = error?.message || String(error);
        tab.sidecar.messages.push({
          id: id(),
          role: "assistant",
          content: msg,
          error: true,
          timestamp: new Date().toISOString(),
        });
      } finally {
        tab.pending = false;
        features.workspace.edit(tab);
        tab.refreshAI?.();
      }
    };

    let renderedProgram;
    function refresh() {
      title.textContent = chatName(tab.sidecar);
      manage.disabled = tab.pending;
      statusEl.textContent = tab.pending ? "Analyzing notebook..." : "Shift + Enter for a new line";
      textarea.oninput();
      renderMessages();
      if (renderedProgram !== tab.sidecar.dashboard.openui) {
        renderedProgram = tab.sidecar.dashboard.openui;
        renderDashboard();
      } else layout();
    }
    tab.refreshAI = refresh;
    split.append(chatPane, dashPane);
    shell.append(head, split, dialog, editReview);
    root.append(shell);
    refresh();
    if (!tab.sidecar.dashboard.openui || tab.chatOnly) textarea.focus();
  }

  function setup() {
    const btn = $("open-ai-tab");
    if (btn) btn.onclick = () => openForNotebook(activeNotebook());
  }

  return {setup, updateStatus, openForNotebook, openSidecarFile, save, mount, unmount};
}
