import {element, iconButton} from "../../components/dom.js";
import {call} from "../api/workbench.js";
import {aiPreferences} from "../settings/ai-settings.js";
import {renderEffortOptions, renderModelOptions} from "../settings/model-controls.js";
import {chatComposer, chatMessage, conversationHistory} from "../ai/chat.js";
import {inferSQL} from "./sql-inference.js";
import {tokenize} from "./sql-language.js";
import {runSQLAgent} from "./sql-agent.js";

async function schemas(sql, catalog, trace) {
  if (!catalog || !sql) return [];
  const {sources} = inferSQL(tokenize(sql), sql.length, null, catalog.bigquery);
  const paths = new Map();
  for (const {parts, binding} of sources) {
    if (!binding && parts.length) paths.set(JSON.stringify(parts), parts);
  }
  return describeTables(catalog, [...paths.values()].slice(0, 5), trace);
}

async function describeTables(catalog, paths, trace) {
  const objects = await Promise.all(paths.map(async parts => {
    const object = await catalog.object(parts, false).catch(() => null);
    trace.inspected(object ? "Checked columns" : "Could not load columns", object?.path || parts);
    return object;
  }));
  return objects.filter(Boolean).map(({path, columns}) => ({
    path,
    columns: columns.slice(0, 40).map(({name, type}) => ({
      name: String(name || "").slice(0, 160),
      type: String(type || "").slice(0, 80),
    })),
  }));
}

async function chooseCatalogPaths(paths, kind, limit, instruction, history, prefs, dialect) {
  if (paths.length <= limit) return paths;
  const words = new Set(instruction.toLowerCase().match(/[\p{L}\p{N}]+/gu));
  const ranked = paths.map(path => ({
    path,
    score: (path.join(" ").toLowerCase().match(/[\p{L}\p{N}]+/gu) || [])
      .filter(word => word.length > 1 && words.has(word)).length,
  })).sort((a, b) => b.score - a.score);
  const candidates = ranked.slice(0, 300).map(({path}) => path);
  const encoder = new TextEncoder();
  while (encoder.encode(JSON.stringify(candidates)).length > 24 * 1024) candidates.pop();
  const reply = await call("AskSQL", instruction, prefs.provider, prefs.model, prefs.effort, history, {
    action: "select_catalog_paths", dialect, kind, limit, candidates,
  });
  try {
    const indexes = JSON.parse(reply.trim().replace(/^```(?:json)?\s*|\s*```$/gi, ""));
    if (Array.isArray(indexes)) return [...new Set(indexes)]
      .filter(index => Number.isInteger(index) && index >= 1 && index <= candidates.length)
      .slice(0, limit).map(index => candidates[index - 1]);
  } catch {
    // Treat malformed selections as unavailable metadata.
  }
  return [];
}

async function discoverSchemas(catalog, instruction, history, prefs, dialect, trace) {
  const scope = catalog.bigquery
    ? await chooseCatalogPaths(await catalog.browseSchemas(), "datasets", 4, instruction, history, prefs, dialect)
    : [];
  const tables = await catalog.browseTables(scope, (path, loaded) => {
    trace.inspected(loaded ? "Browsed dataset" : "Could not browse dataset", path);
  });
  if (!catalog.bigquery) {
    const schemas = new Set(tables.filter(path => path.length > 1).map(path => path[0]));
    for (const name of schemas) trace.inspected("Listed tables in schema", [name]);
  }
  const paths = await chooseCatalogPaths(tables, "tables", 5, instruction, history, prefs, dialect);
  return describeTables(catalog, paths, trace);
}

export function createSQLChat(pane, getContext, editSQL, results, execution) {
  const chat = {messages: [], draft: "", pending: false};
  const messages = element("div", "ai-tab-messages");
  messages.setAttribute("role", "log");
  messages.setAttribute("aria-label", "SQL conversation");
  const {form, textarea, fillDraft, sendBtn} = chatComposer(
    chat, "Ask about SQL", "Describe the query you want to write…", {sendIcon: "paper-plane"}
  );
  const actions = element("div", "sql-ai-actions");
  const button = (label, onclick) => {
    const control = element("button", "tool", label);
    control.type = "button";
    control.onclick = onclick;
    return control;
  };
  let pendingAction = "write";
  const write = iconButton("edit", "Write SQL", () => {
    pendingAction = "write";
    refresh();
    textarea.focus();
  });
  const explain = iconButton("explain-sql", "Explain SQL", () => send("Explain this SQL.", "explain"));
  const fix = iconButton("wrench", "Fix last error", () => send("Fix the SQL that produced this error.", "fix"));
  const modelPicker = sqlChatModelPicker();
  const sendControls = element("div", "sql-chat-send-controls");
  sendBtn.before(sendControls);
  sendControls.append(modelPicker.controls, sendBtn);
  const context = element("div", "ai-tab-status sql-ai-context");
  const includeResult = element("input");
  includeResult.type = "checkbox";
  includeResult.checked = true;
  const resultLabel = element("span");
  const resultControl = element("label", "sql-ai-result-control");
  resultControl.title = "Uncheck to omit the selected result page from the AI request";
  resultControl.append(includeResult, resultLabel);
  actions.append(write, explain, fix);
  pane.append(actions, context, resultControl, messages, form);
  let pendingTrace;
  let cancelApproval;
  let disposed = false;

  function approveQuery(trace, sql, reason, destination) {
    trace.root.open = true;
    const prompt = element("div", "sql-ai-approval");
    const status = element("div", "", "Run this query on " + destination + "?");
    const controls = element("div", "sql-ai-actions");
    trace.awaitingApproval(true);
    return new Promise(resolve => {
      function decide(allowed) {
        cancelApproval = undefined;
        controls.remove();
        trace.awaitingApproval(false);
        status.textContent = allowed ? "Approved query on " + destination : "Query skipped";
        resolve(allowed);
      }
      cancelApproval = () => decide(false);
      controls.append(button("Approve and run", () => decide(true)), button("Skip query", cancelApproval));
      prompt.append(status);
      if (reason) prompt.append(element("p", "", reason));
      prompt.append(element("pre", "", sql), controls);
      trace.addStep(prompt);
      messages.scrollTop = messages.scrollHeight;
    });
  }

  function refresh() {
    const active = getContext(pendingAction);
    context.textContent = [active.dialect || "SQL", active.label,
      getContext("fix").sql && "Last error available"].filter(Boolean).join(" · ");
    explain.disabled = chat.pending || !getContext("explain").sql.trim();
    fix.disabled = chat.pending || !getContext("fix").sql;
    const result = results?.activeResult();
    includeResult.disabled = result == null;
    resultLabel.textContent = result == null ? "Select a result tab to share it with AI" : "Share Result " + result + " sample with AI";
    modelPicker.refresh();
    textarea.oninput();
  }

  function render() {
    messages.replaceChildren();
    for (const [index, message] of chat.messages.entries()) {
      const previous = chat.messages[index - 1];
      const bubble = chatMessage(message, previous, text => {
        pendingAction = previous.action;
        refresh();
        fillDraft(text);
      });
      if (message.proposal) {
        const {sql, snapshot} = message.proposal;
        if (snapshot.range) {
          bubble.append(button("Replace submitted SQL", () => editSQL(sql, snapshot, true)));
        }
        bubble.append(button("Insert at cursor", () => editSQL(sql, snapshot, false)));
      }
      if (message.trace) messages.append(message.trace);
      messages.append(bubble);
    }
    if (pendingTrace) messages.append(pendingTrace);
    messages.scrollTop = messages.scrollHeight;
    refresh();
  }

  async function send(instruction, action, clearDraft = false) {
    if (chat.pending || !instruction) return;
    const snapshot = getContext(action);
    if (action !== "write" && !snapshot.sql.trim()) return;
    chat.pending = true;
    const prefs = modelPicker.preferences();
    const trace = sqlRequestTrace();
    pendingTrace = trace.root;
    const history = conversationHistory(chat.messages);
    const encoder = new TextEncoder();
    while (encoder.encode(JSON.stringify(history)).length > 60 * 1024) history.shift();
    chat.messages.push({role: "user", content: instruction, action});
    if (clearDraft) textarea.value = "";
    pendingAction = "write";
    render();
    try {
      const shareResults = includeResult.checked;
      const result = shareResults ? results?.aiSample() : undefined;
      if (result) {
        const count = result.rows.length;
        trace.inspected("Attached Result " + result.result, [
          "page " + result.page + ", " + count + (count === 1 ? " sampled row" : " sampled rows"),
        ]);
      }
      const sql = snapshot.sql.slice(0, 16000);
      let referencedSchemas = [];
      let catalogStatus;
      if (action === "write" && !sql && !result && snapshot.catalog) {
        trace.browsing();
        try {
          referencedSchemas = await discoverSchemas(snapshot.catalog, instruction, history, prefs, snapshot.dialect, trace);
          if (!referencedSchemas.length) catalogStatus = "No matching table metadata was available.";
        } catch {
          catalogStatus = "The active connection catalog could not be browsed.";
        }
      } else {
        referencedSchemas = await schemas(sql || result?.query, snapshot.catalog, trace);
      }
      trace.requesting();
      const requestContext = {
          action, dialect: snapshot.dialect, sql, sql_truncated: sql.length < snapshot.sql.length,
          error: snapshot.error?.slice(0, 2000), schemas: referencedSchemas, catalog_status: catalogStatus, result,
      };
      const reply = action === "write" && execution ? await runSQLAgent({
        instruction, history, prefs, context: requestContext, catalog: snapshot.catalog, trace,
        current: () => !disposed && execution.current(snapshot.key),
        approve: (query, reason) => approveQuery(trace, query, reason, snapshot.destination),
        run: snapshot.catalog ? query => execution.run(snapshot.key, query, includeResult.checked) : undefined,
      }) : await call("AskSQL", instruction, prefs.provider || "", prefs.model || "",
        prefs.effort || "", history, requestContext);
      const proposed = action !== "explain" && reply.match(/^```sql[ \t]*\r?\n([\s\S]+?)^\x60{3}[ \t]*$/im)?.[1].trim();
      const proposal = proposed ? {sql: proposed, snapshot: {
        key: snapshot.key, version: snapshot.version, range: snapshot.range,
      }} : null;
      trace.finish(false);
      chat.messages.push({role: "assistant", content: reply || "No reply was returned.", proposal, trace: trace.root});
    } catch (error) {
      trace.finish(true);
      chat.messages.push({role: "assistant", content: error?.message || String(error), error: true, trace: trace.root});
    } finally {
      chat.pending = false;
      pendingTrace = null;
      if (!disposed) render();
    }
  }

  form.onsubmit = event => {
    event.preventDefault();
    send(textarea.value.trim(), pendingAction, true);
  };
  refresh();
  return {
    refresh,
    focus: () => { refresh(); modelPicker.load(); textarea.focus(); },
    dispose() { disposed = true; cancelApproval?.(); },
  };
}

function sqlChatModelPicker() {
  let override;
  let requestedProvider;
  let catalog;
  let request = 0;
  const preferences = () => override || aiPreferences();
  const controls = element("div", "sql-chat-model-controls");
  const model = element("select");
  const effort = element("select");
  model.setAttribute("aria-label", "SQL chat model");
  effort.setAttribute("aria-label", "SQL chat thinking effort");
  controls.append(model, effort);
  const useGlobal = "\x00global";
  let rendered;

  function refresh() {
    const prefs = preferences();
    const available = requestedProvider === prefs.provider ? catalog : undefined;
    if (rendered && rendered.catalog === available && rendered.override === override &&
        rendered.provider === prefs.provider && rendered.model === prefs.model && rendered.effort === prefs.effort) return;
    rendered = {...prefs, catalog: available, override};
    renderModelOptions(model, available, prefs.model);
    if (override) model.append(new Option("Use global settings", useGlobal));
    renderEffortOptions(effort, available, prefs.model, prefs.effort, true);
    model.title = model.selectedOptions[0]?.text || "Model";
    effort.title = "Thinking effort: " + (effort.selectedOptions[0]?.text || "Model default");
  }

  async function load() {
    const {provider} = preferences();
    if (requestedProvider === provider) return;
    const id = ++request;
    requestedProvider = provider;
    catalog = undefined;
    model.setAttribute("aria-busy", "true");
    refresh();
    try {
      const result = await call("AIModels", provider);
      if (id !== request) return;
      catalog = result;
      refresh();
      if (result.status && !result.models?.length) model.title = result.status;
    } catch (error) {
      if (id !== request) return;
      requestedProvider = undefined;
      model.title = error?.message || String(error);
    } finally {
      if (id === request) model.removeAttribute("aria-busy");
    }
  }

  model.onfocus = effort.onfocus = load;
  model.onchange = () => {
    const prefs = preferences();
    override = model.value === useGlobal ? undefined : {provider: prefs.provider, model: model.value, effort: ""};
    refresh();
    load();
  };
  effort.onchange = () => {
    override = {...preferences(), effort: effort.value};
    refresh();
  };
  return {controls, preferences, refresh, load};
}

function sqlRequestTrace() {
  const started = performance.now();
  const root = element("details", "sql-ai-trace");
  root.open = true;
  root.dataset.status = "running";
  const summary = element("summary");
  const title = element("span", "", "Thinking…");
  const elapsed = element("span", "sql-ai-trace-time");
  const updateTime = () => { elapsed.textContent = ((performance.now() - started) / 1000).toFixed(1) + " s"; };
  updateTime();
  const timer = setInterval(updateTime, 100);
  summary.append(title, elapsed);
  const steps = element("ol");
  const context = element("li");
  const contextTitle = element("span", "", "Preparing SQL context…");
  const inspections = element("ul", "sql-ai-inspections");
  inspections.hidden = true;
  context.append(contextTitle, inspections);
  context.dataset.status = "running";
  steps.append(context);
  const response = element("li");
  root.append(summary, steps);
  return {
    root,
    browsing() {
      contextTitle.textContent = "Browsing database catalog…";
    },
    inspected(label, path) {
      inspections.hidden = false;
      const entry = element("li", "", label + " ");
      entry.append(element("code", "", path.join(".")));
      inspections.append(entry);
    },
    requesting() {
      contextTitle.textContent = "Prepared SQL context";
      context.dataset.status = "done";
      response.textContent = "Waiting for AI response…";
      response.dataset.status = "running";
      steps.append(response);
    },
    addStep(content) {
      const step = element("li");
      step.append(content);
      steps.append(step);
    },
    awaitingApproval(waiting) {
      title.textContent = waiting ? "Waiting for query approval…" : "Thinking…";
      response.textContent = waiting ? "AI proposed a query" : "Continuing SQL AI workflow…";
    },
    finish(failed) {
      clearInterval(timer);
      updateTime();
      root.dataset.status = failed ? "error" : "done";
      root.open = false;
      title.textContent = failed ? "SQL AI request failed" : "SQL AI request completed";
      const active = response.parentNode ? response : context;
      active.dataset.status = root.dataset.status;
      const activeTitle = active === context ? contextTitle : response;
      activeTitle.textContent = failed
        ? (active === response ? "AI request failed" : "Could not prepare SQL context")
        : "Received AI response";
    },
  };
}
