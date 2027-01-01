import {createSQLChat} from "./sql-chat.js";
import {sqlChatSplit} from "./sql-chat-split.js";
import {resultPanel} from "./results.js";
import {hoverSQL, sqlDefinition, sqlErrorMessage, sqlIndentEdits, sqlNewline, sqlSignature, statementAt, suggestions} from "./sql-language.js";
import {$, element, iconButton} from "../../components/dom.js";
import {call} from "../api/workbench.js";
import {id} from "../notebook/model.js";
import {basename} from "../text.js";
import {handle, report} from "../workbench/notifications.js";
import {defaultProject} from "./project-picker.js";

export function confirmDatabase(title, message, action, sql = "") {
  const dialog = $("database-confirm");
  dialog.querySelector("h2").textContent = title;
  dialog.querySelector("p").textContent = message;
  dialog.querySelector("pre").textContent = sql;
  dialog.querySelector("pre").hidden = !sql;
  dialog.querySelector(".danger").textContent = action;
  dialog.returnValue = "";
  dialog.showModal();
  return new Promise(resolve => {
    dialog.onclose = () => resolve(dialog.returnValue === "accept");
  });
}

function profileName(profile) {
  if (profile.name) return profile.name;
  if (profile.preset === "bigquery") return defaultProject(profile) || "BigQuery";
  if (profile.preset === "sqlite" || profile.preset === "duckdb") return (profile.path || "").split(/[\\/]/).filter(Boolean).at(-1) || profile.preset;
  return profile.database + " @ " + profile.host;
}

function chooseExportFormat() {
  const dialog = $("sql-export-dialog");
  if (dialog.open) return Promise.resolve("");
  dialog.returnValue = "cancel";
  return new Promise(resolve => {
    dialog.addEventListener("close", () => resolve(
      dialog.returnValue === "accept" ? $("sql-export-format").value : ""
    ), {once:true});
    dialog.showModal();
  });
}

const ownerStorageKey = "pyxpl:sql-owners";
const dialectLabels = {
  postgres: "PostgreSQL",
  mysql: "MySQL",
  sqlite: "SQLite",
  duckdb: "DuckDB",
  adobe: "Spark SQL",
  bigquery: "GoogleSQL",
};

function loadOwners() {
  try {
    return JSON.parse(localStorage.getItem(ownerStorageKey) || "{}") || {};
  } catch {
    return {};
  }
}

function saveOwners(owners) {
  try {
    localStorage.setItem(ownerStorageKey, JSON.stringify(owners));
  } catch {}
}

export function setupSQL(state, features, profiles, connection, disconnected, metadata, revealTable, afterWrite, credentialsReady, beginConnectionCheck, checkDatabaseAccess) {
  let sequence = 0;
  const owners = loadOwners();
  const ws = features.workspace;

  function rememberOwner(path, profileID) {
    if (!path) return;
    if (profileID) owners[path] = profileID;
    else delete owners[path];
    saveOwners(owners);
  }

  async function saveSQL(tab) {
    if (tab.saving) return;
    tab.saving = true;
    const version = tab.change;
    try {
      const path = await call("SaveSQL", tab.folder || state.project.path, tab.name, tab.cm.getValue());
      if (!path) return;
      tab.path = path;
      tab.name = basename(path);
      tab.saved = version;
      rememberOwner(tab.path, tab.profileID);
      ws.renderTabs();
      ws.updateUnsaved();
      ws.updateStatus();
      ws.refreshProject();
    } catch (error) {
      handle(error);
    } finally {
      tab.saving = false;
    }
  }

  function openSQL(profile, value = "", file = null) {
    const rememberedID = file?.path ? owners[file.path] || "" : "";
    const initialID = profile?.id || rememberedID || (profiles.length === 1 ? profiles[0].id : "");
    const tab = {
      id: id(), kind: "sql", name: file?.name || "Query " + ++sequence + ".sql",
      path: file?.path || "", folder: file?.folder || "", change: 0, saved: 0, scroll: 0,
      profileID: initialID,
      ownerLabel: "",
      dialectLabel: "",
    };
    const root = tab.panel = element("section", "sql-query");
    const panel = element("section", "sql-panel");
    const split = sqlChatSplit(root, panel, () => {
      tab.cm?.view.requestMeasure();
    });
    let lastError;
    let ai;
    const toolbar = element("div", "sql-toolbar");
    const select = element("select");
    select.setAttribute("aria-label", "SQL connection");
    const dialectBadge = element("span", "sql-dialect-badge");
    dialectBadge.title = "Active SQL dialect";
    const billing = element("input");
    billing.placeholder = "Billing project ID";
    billing.title = "BigQuery billing project · 1 GiB limit per query";
    billing.setAttribute("aria-label", "Billing project ID");
    const source = element("div", "sql-source code-edit");
    const splitter = element("div", "sql-split");
    splitter.setAttribute("role","separator");
    splitter.setAttribute("aria-label","Resize query results");
    splitter.tabIndex = 0;
    const owner = () => profiles.find(p => p.id === tab.profileID) || null;
    const current = () => profiles.find(p => p.id === tab.profileID && !disconnected.has(p.id)) || null;
    const project = () => profile?.project || (current() && defaultProject(current())) || billing.value.trim();
    const run = iconButton("play", "Execute selection or active statement (Ctrl+Enter)", () => execute("read"));
    run.classList.add("sql-run");
    const estimate = iconButton("estimate", "Estimate bytes processed", () => execute("estimate"));
    const explain = iconButton("search", "Explain query plan", () => execute("explain"));
    const exportQuery = iconButton("export", "Execute query to file (Ctrl+Shift+Enter)", () => execute("export"));
    const write = iconButton("edit", "Execute writes…", () => execute("write"));
    write.classList.add("sql-write");
    const cancel = async () => {
      if (!tab.busy) return;
      try {
        await call("CancelSQL", tab.id);
        results.message("Cancellation requested.");
      } catch (error) { handle(error); }
    };
    const stop = iconButton("stop", "Stop query", cancel);
    stop.disabled = true;
    const toggle = iconButton("table", "Toggle results (Alt+8)", () => toggleResults());
    const results = resultPanel(snapshot => {
      if (snapshot.target !== targetKey()) return report("Restore the original connection and billing project to rerun this result.", true);
      execute("read", snapshot.sql);
    }, cancel, () => ai?.refresh());
    tab.releaseResults = () => {
      ai?.dispose();
      results.reset();
    };
    function toggleResults(visible = results.root.hidden) {
      results.root.hidden = splitter.hidden = !visible;
      toggle.setAttribute("aria-pressed", String(visible));
      panel.classList.toggle("no-results", !visible);
      tab.cm?.view.requestMeasure();
    }
    function resize(px, height = panel.clientHeight - toolbar.offsetHeight) {
      const value = Math.max(70, Math.min(height - 120, px));
      source.style.height = (100 * value / Math.max(height, 1)) + "%";
      tab.cm.view.requestMeasure();
    }
    splitter.onpointerdown = event => {
      if (event.button !== 0) return;
      const top = source.getBoundingClientRect().top;
      const height = panel.clientHeight - toolbar.offsetHeight;
      let pending = event.clientY - top;
      let raf = 0;
      const apply = () => {
        raf = 0;
        resize(pending, height);
      };
      splitter.setPointerCapture(event.pointerId);
      splitter.onpointermove = move => {
        pending = move.clientY - top;
        if (!raf) raf = requestAnimationFrame(apply);
      };
      splitter.onlostpointercapture = () => {
        if (raf) {
          cancelAnimationFrame(raf);
          apply();
        }
        splitter.onpointermove = null;
      };
    };
    splitter.ondblclick = () => { source.style.height = ""; };
    splitter.onkeydown = event => {
      if (!["ArrowUp","ArrowDown"].includes(event.key)) return;
      event.preventDefault();
      resize(source.offsetHeight + (event.key === "ArrowUp" ? -20 : 20));
    };
    function format() {
      const view = tab.cm.view;
      const changes = sqlIndentEdits(view.state.doc.toString());
      if (changes.length) view.dispatch({changes, userEvent:"input.format"});
      view.focus();
    }
    const timer = element("span","sql-time");
    toolbar.append(iconButton("save", "Save query (Ctrl+S)", () => saveSQL(tab)),
      iconButton("format", "Format SQL (Ctrl+Shift+F)", format), element("span","toolbar-divider"),
      run, exportQuery, estimate, explain, stop, write, element("span","toolbar-divider"), toggle,
      split.toggle, split.expandEditor, timer, element("div","spacer"), dialectBadge, select, billing);
    panel.append(toolbar, source, splitter, results.root);
    toggleResults(true);
    const hint = "Ctrl+Enter runs the active statement. Ctrl+Space shows suggestions.";
    results.message(hint);

    source.addEventListener("pointerdown", event => {
      if (event.button !== 0 || event.target.closest(".cm-content, .cm-gutters, .cm-tooltip")) return;
      event.preventDefault();
      const view = tab.cm.view;
      view.focus();
      const end = view.state.doc.length;
      view.dispatch({selection: {anchor: end}});
    });
    tab.cm = source._cm = window.PyXPLCodeMirror.createTextEditor(source, {
      value, sql: true, ariaLabel: "SQL editor", onChange: () => { ws.edit(tab); ai?.refresh(); },
      newline: sqlNewline,
      definition(view, pos) {
        const doc = view.state.doc;
        const target = sqlDefinition(doc.toString(), pos, current()?.preset === "bigquery");
        if (!target) return false;
        if (target.offset != null) {
          view.dispatch({selection:{anchor:target.offset}, scrollIntoView:true});
          view.focus();
          return true;
        }
        const p = current();
        if (!p) return false;
        const selected = project();
        const isCurrent = () => view.state.doc === doc && current() === p && project() === selected && state.active === tab;
        metadata.forEditor(p, selected).object(target.parts).then(object => {
          if (object && isCurrent()) return revealTable(p, object.path, isCurrent);
        }).catch(handle);
        return true;
      },
      async complete(context, resume) {
        const p = current();
        const catalog = p ? metadata.forEditor(p, project(), resume) : null;
        const result = await suggestions(context.state.doc.toString(), context.pos, context.explicit, catalog);
        return context.aborted || current() !== p ? null : result;
      },
      async hover(text, pos, side) {
        const p = current();
        const selectedProject = project();
        const catalog = p ? metadata.forEditor(p, selectedProject) : null;
        const result = await hoverSQL(text, pos, side, catalog);
        return current() === p && project() === selectedProject ? result : null;
      },
      signature: (text, pos) => sqlSignature(text, pos, owner()?.preset),
    });
    function targetKey() {
      return JSON.stringify([tab.profileID,project(),billing.value.trim()]);
    }
    function editorStatement() {
      const {doc, selection} = tab.cm.view.state;
      const cursor = selection.main;
      return cursor.empty ? statementAt(doc.toString(), cursor.head) :
        {start: cursor.from, text: doc.sliceString(cursor.from, cursor.to)};
    }
    function aiContext(action) {
      const key = targetKey();
      const version = tab.change;
      const dialect = tab.dialectLabel;
      const p = current();
      const catalog = p ? metadata.forEditor(p, project()) : null;
      if (action === "fix") {
        const failure = lastError?.key === key ? lastError : null;
        return {key, version, dialect, catalog, sql: failure?.sql || "", error: failure?.error,
          range: failure?.version === version ? failure.range : null};
      }
      const statement = editorStatement();
      const sql = statement.text.trim();
      const from = statement.start + statement.text.length - statement.text.trimStart().length;
      return {key, version, dialect, catalog, sql, destination: p ? profileName(p) : "",
        range: sql ? {from, to: from + sql.length} : null,
        label: sql ? (tab.cm.view.state.selection.main.empty ? "Active statement" : "Selected SQL") : ""};
    }
    ai = createSQLChat(split.chat, aiContext, (sql, snapshot, replace) => {
      if (snapshot.key !== targetKey()) return report("Restore the query connection used for this suggestion.", true);
      if (replace && snapshot.version !== tab.change) {
        return report("The query changed. Ask AI again or use Insert at cursor.", true);
      }
      const view = tab.cm.view;
      const from = replace ? snapshot.range.from : view.state.selection.main.head;
      const to = replace ? snapshot.range.to : from;
      sql = sql.replace(/\r\n?/g, "\n");
      view.dispatch({changes: {from, to, insert: sql},
        selection: {anchor: from + sql.length}, scrollIntoView: true, userEvent: "input"});
      split.revealEditor();
      view.focus();
    }, results, {
      current: key => targetKey() === key,
      run(key, query, shareResults) {
        if (state.active !== tab || !current() || targetKey() !== key || tab.busy) {
          return {error: "The query tab, database connection, or billing project changed, or another query is running."};
        }
        if (results.full()) return {error: "Close a pinned result before running another query."};
        return execute("read", query, {shareResults});
      },
    });
    split.toggle.addEventListener("click", () => {
      if (!split.chat.hidden) ai.focus();
    });
    for (const event of ["pointerup", "keyup"]) source.addEventListener(event, ai.refresh);
    billing.addEventListener("input", ai.refresh);
    tab.sync = () => {
      const owned = owner();
      const opts = [new Option("Choose connection", "")];
      for (const p of profiles) {
        const isOffline = disconnected.has(p.id);
        if (isOffline && p.id !== tab.profileID) continue;
        opts.push(new Option(profileName(p) + (isOffline ? " (disconnected)" : ""), p.id));
      }
      select.replaceChildren(...opts);
      const p = current();
      select.value = owned?.id || "";
      select.title = owned
        ? profileName(owned) + (p ? "" : " (disconnected)")
        : "Choose connection";
      tab.ownerLabel = owned ? profileName(owned) : "";
      tab.dialectLabel = owned ? (dialectLabels[owned.preset] || owned.preset) : "";
      dialectBadge.textContent = tab.dialectLabel;
      dialectBadge.hidden = !tab.dialectLabel;
      dialectBadge.dataset.offline = String(Boolean(owned && !p));
      const bq = p?.preset === "bigquery";
      billing.hidden = estimate.hidden = !bq;
      explain.hidden = !p || bq || p.preset === "adobe";
      write.hidden = !p;
      if (tab.target !== p) {
        billing.value = bq ? p.billingProject || profile?.project || defaultProject(p) : "";
        tab.target = p;
      }
      ws.renderTabs();
      ai.refresh();
    };
    select.onchange = () => {
      profile = null;
      tab.profileID = select.value;
      rememberOwner(tab.path, tab.profileID);
      tab.sync();
      results.reset();
      results.message(hint);
    };
    tab.sync();

    async function execute(mode, savedSQL, agent) {
      await credentialsReady;
      if (tab.busy) return;
      const p = current();
      const text = tab.cm.getValue();
      const statement = editorStatement();
      const version = tab.change;
      let sql = savedSQL ?? statement.text.trim();
      const editorStart = savedSQL == null ? statement.start + statement.text.length - statement.text.trimStart().length : null;
      const addedPrefix = mode === "explain" ? "EXPLAIN ".length : 0;
      if (!p) return report("Choose a connected database in the SQL toolbar.", true);
      if (!sql) return report("Enter a SQL statement first.", true);
      if (results.full() && mode !== "estimate" && mode !== "export") return report("Close a pinned result first. Each query tab can keep 16 results.", true);
      if (mode === "explain") {
        sql = "EXPLAIN " + sql;
        mode = "read";
      }
      const target = connection(p);
      if (p.preset === "bigquery") {
        target.project = project();
        if (target.project !== defaultProject(p)) target.dataset = "";
      }
      const destination = profileName(p) + (p.preset === "bigquery" && billing.value.trim() ? " (billing project " + billing.value.trim() + ")" : "");
      if (mode === "write" && !await confirmDatabase("Execute writes?", "Run this SQL on " + destination + ". Changes may be permanent.", "Execute writes", sql)) return;
      const format = mode === "export" ? await chooseExportFormat() : "";
      if (mode === "export" && !format) return;
      const key = targetKey();
      toggleResults(true);
      tab.busy = true;
      const controls = [select, billing, run, exportQuery, write, estimate, explain];
      controls.forEach(control => { control.disabled = true; });
      stop.disabled = false;
      const started = performance.now();
      const elapsed = () => ((performance.now() - started) / 1000).toFixed(2) + " s";
      timer.textContent = "Running…";
      const interval = setInterval(() => { timer.textContent = elapsed(); }, 250);
      const finishConnectionCheck = beginConnectionCheck(p);
      const billingProject = billing.value.trim();
      try {
        if (mode === "export") {
          const path = await call("ExecuteQueryFile", tab.id, target, billingProject, sql, format);
          if (path) {
            finishConnectionCheck(true);
            results.message("Exported query to " + path);
          } else {
            finishConnectionCheck(null);
          }
          return;
        }
        const result = await call("RunSQL", tab.id, target, billingProject, sql, mode);
        finishConnectionCheck(true);
        if (mode === "write") await afterWrite(p);
        const info = [result.message];
        if (result.columns?.length) info.push(result.total.toLocaleString() + " rows");
        if (result.bytes || mode === "estimate") info.push(result.bytes.toLocaleString() + " bytes");
        results.message([...info.filter(Boolean),elapsed()].join(" · "),false,!result.columns?.length);
        if (result.columns?.length) results.add(result,sql,elapsed(),mode,key);
        if (agent) return {
          message: result.message,
          total_rows: result.total,
          sample: agent.shareResults && result.columns?.length ? results.aiSample() : undefined,
        };
      } catch (error) {
        checkDatabaseAccess(target, billingProject).then(
          () => finishConnectionCheck(true),
          () => finishConnectionCheck(false),
        );
        const message = error.message || String(error);
        results.message(sqlErrorMessage(message,text,editorStart,addedPrefix),true);
        lastError = {key, version, sql, error: message,
          range: editorStart == null || addedPrefix ? null : {from: editorStart, to: editorStart + sql.length}};
        ai.refresh();
        if (agent) return {error: message.slice(0, 1000)};
      } finally {
        clearInterval(interval);
        timer.textContent = "";
        tab.busy = false;
        stop.disabled = true;
        controls.forEach(control => { control.disabled = false; });
      }
    }
    tab.run = () => execute("read");
    root.addEventListener("keydown", event => {
      if (event.altKey && event.key === "8" && panel.contains(event.target)) {
        event.preventDefault();
        toggleResults();
      }
      if (!(event.ctrlKey || event.metaKey) || !source.contains(event.target)) return;
      if (event.key === "Enter" || (event.shiftKey && event.key.toLowerCase() === "f")) {
        event.preventDefault();
        event.stopPropagation();
        if (event.key === "Enter") execute(event.shiftKey ? "export" : "read");
        else format();
      }
    }, true);
    ws.addTab(tab);
    tab.cm.focus();
    return tab;
  }

  function mountSQL(tab, root) {
    tab.sync();
    root.append(tab.panel);
    tab.cm.view.requestMeasure();
  }
  $("new-query").onclick = () => openSQL(state.active?.kind === "sql" ? profiles.find(p => p.id === state.active.profileID) : null);
  return {openSQL, mountSQL, saveSQL};
}
