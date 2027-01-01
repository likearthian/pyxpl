import {$, element, icon, iconButton} from "../../components/dom.js";
import {renderDataframePreview} from "../../components/notebook-output.js";
import {call} from "../api/workbench.js";
import {id} from "../notebook/model.js";
import {rememberNotebookEnvironment} from "../notebook/python-environment.js";
import {ansi, sourceText} from "../text.js";
import {handle, report} from "../workbench/notifications.js";
import {wslLocation} from "../workspace/paths.js";

export function createKernel(state, features, view) {
  async function execute(tab, source) {
    tab.status = tab.status === "ready" ? "busy" : "starting";
    if (tab === state.active) view.updateStatus();
    try {
      const folder = tab.kernelFolder ?? (tab.folder || state.project.path);
      const result = await call("Execute", tab.id, tab.python, folder, source, tab.bundledRuntime, state.project.path);
      if (result.python) {
        tab.lastEnvironment = {python: result.python, bundledRuntime: result.bundledRuntime === true};
        rememberNotebookEnvironment(tab.path, tab.lastEnvironment);
      }
      tab.kernelFolder = folder;
      tab.status = result.status === "reset" ? "stopped" : "ready";
      tab.variables = result.variables || [];
      tab.snapshot = false;
      return result;
    } catch (error) {
      tab.status = "error";
      throw error;
    } finally {
      if (tab === state.active) {
        view.updateStatus();
        renderInspector();
      }
    }
  }

  function setRunningCell(tab, index) {
    tab.runningCell = index;
    if (tab !== state.active) return;
    for (const card of $("document").querySelectorAll(".cell.running")) card.classList.remove("running");
    if (index != null) {
      const card = $("document").querySelector('.cell[data-index="' + index + '"]');
      if (card) card.classList.add("running");
    }
  }

  async function runCells(indices, advance = false) {
    const tab = state.active;
    if (tab?.kind !== "notebook" || tab.busy) return;
    if (tab.book.metadata?.kernelspec?.language && tab.book.metadata.kernelspec.language.toLowerCase() !== "python") {
      return report("This notebook specifies a non-Python kernel.", true);
    }
    const tasks = indices.map((index) => ({index, cell: tab.book.cells[index]})).filter(({cell}) => cell?.cell_type === "code");
    if (!tasks.length) return;
    tab.busy = true;
    tab.interrupted = false;
    view.updateStatus();
    const input = tasks.map(({index, cell}) => ({index, cell, source: sourceText(cell.source)}));
    try {
      for (const {index, cell, source} of input) {
        if (tab.interrupted) break;
        if (tab === state.active) features.cells.selectCell(index);
        setRunningCell(tab, index);
        const result = await execute(tab, source);
        if (result.status !== "interrupted") {
          cell.execution_count = result.executionCount ?? null;
          cell.outputs = result.outputs || [];
          features.workspace.edit(tab);
          features.cells.updateCellOutput(tab, index);
        }
        if (result.status !== "ok") {
          const message = result.status === "reset" ? "Kernel stopped after the interrupt." :
            tab.interrupted ? "Execution interrupted." : "Cell " + (index + 1) + " returned an error.";
          report(message, !tab.interrupted);
          break;
        }
      }
    } catch (error) {
      handle(error);
    } finally {
      setRunningCell(tab, null);
      tab.busy = false;
      if (tab === state.active) {
        view.updateStatus();
        if (advance && !tab.interrupted && tab.status === "ready") {
          const next = indices[0] + 1;
          if (next === tab.book.cells.length) features.cells.addCell("code", indices[0]);
          else features.cells.focusCell(next);
        }
      }
    }
  }

  async function interruptKernel() {
    const tab = state.active;
    if (tab?.kind !== "notebook" || !tab.busy) return;
    tab.interrupted = true;
    try {
      await call("Interrupt", tab.id);
      report("Interrupt requested.");
    } catch (error) {
      handle(error);
    }
  }

  async function restartKernel(tab, message = "Kernel reset. The next execution will start a fresh session.") {
    if (tab.busy) return false;
    tab.busy = true;
    if (tab === state.active) view.updateStatus();
    try {
      await call("StopKernel", tab.id);
      Object.assign(tab, {variables: [], snapshot: false, status: "stopped", kernelFolder: undefined});
      appendConsole(tab, message);
      report(message);
      return true;
    } catch (error) {
      handle(error);
      return false;
    } finally {
      tab.busy = false;
      if (tab === state.active) {
        view.updateStatus();
        renderInspector();
      }
    }
  }

  async function loadEnvironment(tab) {
    if (tab?.kind !== "notebook") return;
    const request = tab.environmentRequest = id();
    tab.environmentLoading = true;
    if (tab === state.active) {
      renderInspector();
      features.workspace.renderProject();
    }
    try {
      const environment = await call("Environment", tab.python, tab.bundledRuntime, tab.folder || state.project.path);
      if (tab.environmentRequest === request) tab.environment = environment;
    } catch (error) {
      if (tab.environmentRequest === request) tab.environment = {packages: [], error: error?.message || String(error)};
    } finally {
      if (tab.environmentRequest === request) {
        tab.environmentLoading = false;
        if (tab === state.projectNotebook) features.workspace.renderProject();
        if (tab === state.active) {
          view.updateStatus();
          renderInspector();
          features.editor.refreshLSPStatus(tab);
        }
      }
    }
  }

  function chooseKernel() {
    const tab = state.active;
    if (tab?.kind !== "notebook" || tab.busy) return;
    const environment = tab.environment;
    const folder = tab.folder || state.project.path;
    const wsl = wslLocation(folder);
    const comparePath = (path) => wsl ? path : path.toLowerCase();
    const currentPath = comparePath(environment?.python || tab.python || "");
    const dialog = $("kernel-dialog");
    const wslPath = $("wsl-python-path");
    const wslUse = $("use-wsl-python");
    $("wsl-python-controls").hidden = !wsl;
    $("browse-python").hidden = Boolean(wsl);
    wslUse.hidden = !wsl;
    wslPath.value = wsl ? (tab.python || environment?.python || "") : "";
    wslUse.disabled = !wslPath.value.trim().startsWith("/");
    wslPath.oninput = () => { wslUse.disabled = !wslPath.value.trim().startsWith("/"); };
    wslPath.onkeydown = (event) => {
      if (event.key !== "Enter") return;
      event.preventDefault();
      if (!wslUse.disabled) dialog.close("wsl");
    };
    $("kernel-details").textContent = (wsl ? "WSL: " + wsl.distro + "\n" : "") +
      (environment?.python || tab.python || "Default Python interpreter") +
      (environment?.jupyter ? "\nJupyter is available." : "\nInstall ipykernel in the interpreter you want to use.");
    const list = $("kernel-list");
    const refreshBtn = $("refresh-kernels");
    let chosenPython = null;
    const loadList = (refresh = false) => {
      refreshBtn.disabled = true;
      list.replaceChildren(element("div", "empty", wsl ? "Discovering Python in " + wsl.distro + "…" : "Discovering Python and Conda environments…"));
      const discover = wsl ? call("WSLInterpreters", folder, state.project.path) : call("Interpreters", refresh);
      discover.then((items) => {
        refreshBtn.disabled = false;
        if (!dialog.open) return;
        list.replaceChildren();
        if (!items?.length) {
          list.append(element("div", "empty", wsl ? "Enter an absolute Linux path to your Python interpreter." : "No Python or Conda environments found. Use Browse to select an interpreter."));
          return;
        }
        for (const item of items) {
          const btn = element("button", "kernel-option");
          btn.type = "button";
          btn.setAttribute("role", "option");
          const isCurrent = currentPath && comparePath(item.path) === currentPath;
          if (isCurrent) {
            btn.classList.add("active");
            btn.setAttribute("aria-selected", "true");
          }
          const head = element("div", "kernel-option-head");
          head.append(element("span", "", item.name), element("span", "kernel-badge " + (item.kind || ""), item.kind || "python"));
          const pathEl = element("div", "kernel-option-path", item.path);
          pathEl.title = item.path;
          btn.append(head, pathEl);
          btn.onclick = () => {
            chosenPython = item.path;
            dialog.close("select");
          };
          list.append(btn);
        }
      }).catch(() => {
        refreshBtn.disabled = false;
        if (dialog.open) list.replaceChildren(element("div", "empty", wsl ? "Could not list Linux environments. Enter a Python path." : "Could not list environments. Use Browse to select an interpreter."));
      });
    };
    refreshBtn.onclick = () => loadList(true);
    dialog.returnValue = "";
    dialog.showModal();
    loadList(false);
    dialog.onclose = async () => {
      const action = dialog.returnValue;
      if (action !== "browse" && action !== "default" && action !== "select" && action !== "wsl") return;
      try {
        const python = action === "browse"
          ? await call("Pick", "python", environment?.python || state.project.path)
          : action === "select" ? (chosenPython || "") : action === "wsl" ? wslPath.value.trim() : "";
        if (wsl && python && !python.startsWith("/")) return;
        if (action === "browse" && !python) return;
        const useDefault = action === "default";
        const unchanged = useDefault ? !tab.python && !tab.lastEnvironment : python === tab.python && !tab.bundledRuntime;
        if (unchanged) return;
        if (!(await restartKernel(tab, "Python interpreter changed."))) return;
        tab.python = python;
        tab.bundledRuntime = false;
        tab.lastEnvironment = python ? {python, bundledRuntime: false} : null;
        rememberNotebookEnvironment(tab.path, tab.lastEnvironment);
        tab.environment = null;
        tab._lspSyncedText = undefined;
        features.editor.clearDiagnostics();
        features.editor.refreshLSPStatus(tab);
        await loadEnvironment(tab);
      } catch (error) {
        handle(error);
      }
    };
  }

  function renderInspector() {
    const tab = state.active?.kind === "notebook" ? state.active : null;
    const environment = tab?.environment;
    $("environment-label").textContent = environment?.version ? "Python " + environment.version + (environment.jupyter ? "  ·  Jupyter" : "  ·  ipykernel required") : "Local Python environment";
    $("environment-label").title = environment?.python || "";
    $("refresh-environment").disabled = !tab || tab.environmentLoading;
    renderInspection("package", {
      tab, records: environment?.packages || [], columns: ["Package", "Version"], fields: ["name", "version"],
      loading: tab?.environmentLoading, empty: environment?.error || "No packages found.",
      count: (size) => size + " installed packages",
    });
    renderVariables(tab);
  }

  async function viewVariableDataframe(tab, name, path, label) {
    if (tab !== state.active || tab.busy) return report("Wait for the kernel to finish.", true);
    const dialog = $("variable-dataframe-dialog");
    const output = $("variable-dataframe-output");
    const request = id();
    dialog.dataset.request = request;
    $("variable-dataframe-title").textContent = label;
    output.replaceChildren(element("div", "empty", "Loading dataframe…"));
    dialog.showModal();
    try {
      const result = await call("InspectVariable", tab.id, name, path, true);
      if (dialog.open && dialog.dataset.request === request) {
        output.replaceChildren(renderDataframePreview(result));
      }
    } catch (error) {
      if (dialog.open && dialog.dataset.request === request) output.replaceChildren(element("div", "empty", error.message || String(error)));
    }
  }

  function variableNode(tab, entry, name = entry.name, path = []) {
    const node = element("div", "variable-node");
    const row = element("div", "variable-row");
    const label = element("span", "variable-label");
    label.append(element("span", "variable-name", entry.name), element("span", "variable-type", entry.type),
      element("span", "variable-value", entry.value));
    label.title = [entry.name, entry.type, entry.value].filter(Boolean).join(" · ");
    const expandable = entry.expandable && path.length < 40;
    const trigger = expandable ? element("button", "variable-toggle") : label;
    if (expandable) {
      trigger.type = "button";
      trigger.setAttribute("aria-expanded", "false");
      trigger.append(icon(element("span"), "right"), label);
    }
    row.append(trigger);
    if (entry.dataframe) {
      const view = iconButton("table", "View " + entry.name + " as DataFrame", () =>
        viewVariableDataframe(tab, name, path, entry.name), "icon-btn variable-view");
      view.append(element("span", "", "View"));
      row.append(view);
    }
    node.append(row);
    if (!expandable) return node;

    const children = element("div", "variable-children");
    children.id = "variable-children-" + id();
    children.hidden = true;
    trigger.setAttribute("aria-controls", children.id);
    node.append(children);
    let loaded = false;
    let loading = false;
    trigger.onclick = async () => {
      children.hidden = !children.hidden;
      trigger.setAttribute("aria-expanded", String(!children.hidden));
      if (children.hidden || loaded || loading) return;
      if (tab.busy || tab !== state.active) {
        children.replaceChildren(element("div", "inspector-note", "Wait for the kernel to finish, then reopen this variable."));
        return;
      }
      loading = true;
      children.replaceChildren(element("div", "inspector-note", "Loading…"));
      try {
        const result = await call("InspectVariable", tab.id, name, path, false);
        const entries = result.children || [];
        children.replaceChildren(...entries.map((child, index) => variableNode(tab, child, name, [...path, index])));
        if (result.total > entries.length) {
          children.append(element("div", "inspector-note", "Showing " + entries.length + " of " + result.total + " items"));
        }
        loaded = true;
      } catch (error) {
        children.replaceChildren(element("div", "inspector-note", error.message || String(error)));
      } finally {
        loading = false;
      }
    };
    return node;
  }

  let variableRender;
  let variableDescending = false;

  function renderVariables(tab) {
    const list = $("variable-list");
    const filter = $("variable-filter");
    filter.disabled = !tab;
    $("sort-variables").disabled = !tab;
    const query = filter.value.trim().toLowerCase();
    const records = tab?.variables;
    if (variableRender?.tab === tab && variableRender.records === records &&
      variableRender.query === query && variableRender.descending === variableDescending) return;
    variableRender = {tab, records, query, descending: variableDescending};
    const found = (records || []).filter((entry) => entry.name.toLowerCase().includes(query));
    found.sort((a, b) => (variableDescending ? -1 : 1) * a.name.localeCompare(b.name));
    list.replaceChildren();
    if (!found.length) {
      list.append(element("div", "empty", !tab ? "Open a notebook to inspect its variables." :
        query ? "No matches." : "Run a cell to see live variables."));
      return;
    }
    if (tab.snapshot) list.append(element("div", "inspector-note", "Example snapshot · run a cell for live values"));
    for (const entry of found.filter((item) => !item.special)) list.append(variableNode(tab, entry));
    const special = found.filter((item) => item.special);
    if (special.length) {
      const group = element("details", "variable-special");
      group.open = Boolean(query);
      group.append(element("summary", "", "Special Variables"), ...special.map((entry) => variableNode(tab, entry)));
      list.append(group);
    }
  }

  function renderInspection(kind, {tab, records, columns, fields, loading, empty, count}) {
    const input = $(kind + "-filter");
    const list = $(kind + "-list");
    input.disabled = !tab;
    const query = input.value.trim().toLowerCase();
    const found = records.filter((entry) => entry.name.toLowerCase().includes(query));
    if (!tab || loading || !found.length) {
      const message = !tab ? "Open a notebook to inspect its environment." :
        loading ? "Inspecting Python environment…" : query ? "No matches." : empty;
      list.replaceChildren(element("div", "empty", message));
      return;
    }
    const table = element("table", "inspection-table");
    const header = table.createTHead().insertRow();
    for (const column of columns) header.append(element("th", "", column));
    const rows = table.createTBody();
    for (const entry of found) {
      const row = rows.insertRow();
      for (const key of fields) {
        const field = element("td", "", entry[key]);
        field.title = entry[key];
        row.append(field);
      }
    }
    list.replaceChildren(element("div", "inspector-note", count(found.length)), table);
  }

  function renderConsole() {
    const log = $("console-log");
    const tab = state.active?.kind === "notebook" ? state.active : null;
    log.replaceChildren();
    if (!tab?.console.length) log.append(element("div", "", tab ? "The console shares this notebook’s kernel." : "Open a notebook to use its Python console."));
    for (const entry of tab?.console || []) log.append(element("div", entry.kind, entry.text));
    log.scrollTop = log.scrollHeight;
  }

  function appendConsole(tab, text, kind = "") {
    tab.console.push({text, kind});
    if (tab.console.length > 300) tab.console.splice(0, tab.console.length - 300);
    if (tab === state.active) renderConsole();
  }

  async function runConsole(event) {
    event.preventDefault();
    const tab = state.active;
    const field = $("console-input");
    const source = field.value;
    if (tab?.kind !== "notebook" || tab.busy || !source.trim()) return;
    tab.history.push(source);
    tab.historyIndex = tab.history.length;
    field.value = "";
    tab.busy = true;
    tab.interrupted = false;
    appendConsole(tab, "❯ " + source, "prompt");
    try {
      const result = await execute(tab, source);
      for (const output of result.outputs || []) {
        const text = sourceText(output.text ?? output.data?.["text/plain"] ?? (output.traceback ? output.traceback.join("\n") : "[rich display output]"));
        appendConsole(tab, text.replace(ansi, ""), output.output_type === "error" || output.name === "stderr" ? "error" : "");
      }
    } catch (error) {
      appendConsole(tab, error?.message || String(error), "error");
    } finally {
      tab.busy = false;
      if (tab === state.active) {
        view.updateStatus();
        if (!document.activeElement || document.activeElement === document.body) field.focus();
      }
    }
  }

  function updateStatus() {
    const tab = state.active;
    const notebook = tab?.kind === "notebook";
    $("run-all").disabled = !notebook || tab.busy || !tab.book.cells.some((cell) => cell.cell_type === "code");
    $("refresh-variables").disabled = !notebook || tab.busy || tab.variableRefreshing || tab.status !== "ready";
    $("interrupt").disabled = !notebook || !tab.busy;
    $("restart").disabled = !notebook || tab.busy || tab.status === "stopped";
    $("kernel-picker").disabled = !notebook || tab.busy;
    const envName = notebook && tab.environment?.env ? " (" + tab.environment.env + ")" : "";
    const wsl = notebook ? wslLocation(tab.folder || state.project.path) : null;
    const pythonLabel = notebook && tab.environment?.version ? "Python " + tab.environment.version + envName : "Python 3";
    $("kernel-label").textContent = pythonLabel + (wsl ? " · " + wsl.distro : "");
    $("kernel-dot").className = "dot " + (notebook ? tab.status : "");
    $("status-kernel").textContent = notebook ? ({
      stopped: "Kernel stopped", starting: "Starting kernel", busy: "Kernel running", ready: "Kernel idle", error: "Kernel unavailable",
    })[tab.status] : "No active kernel";
    $("status-kernel").previousElementSibling.className = $("kernel-dot").className;
    $("console-input").disabled = !notebook || tab.busy;
  }

  function setup() {
    $("sort-variables").onclick = () => {
      variableDescending = !variableDescending;
      const button = $("sort-variables");
      button.title = variableDescending ? "Sort names ascending" : "Sort names descending";
      button.setAttribute("aria-label", button.title);
      icon(button, variableDescending ? "up" : "down");
      renderVariables(state.active?.kind === "notebook" ? state.active : null);
    };

    $("refresh-variables").onclick = async () => {
      const tab = state.active;
      if (tab?.kind !== "notebook" || tab.busy || tab.status !== "ready" || tab.variableRefreshing) return;
      const previous = tab.variables;
      tab.variableRefreshing = true;
      view.updateStatus();
      try {
        const variables = await call("InspectVariable", tab.id, "", [], false);
        if (tab.variables === previous && !tab.busy) tab.variables = variables;
      } catch (error) {
        if (tab === state.active) handle(error);
      } finally {
        tab.variableRefreshing = false;
        if (tab === state.active) {
          view.updateStatus();
          renderVariables(tab);
        }
      }
    };

    $("run-all").onclick = () => runCells(state.active.book.cells.map((_, index) => index));

    $("interrupt").onclick = interruptKernel;
    $("restart").onclick = () => restartKernel(state.active);
    $("kernel-picker").onclick = chooseKernel;

    $("refresh-environment").onclick = () => loadEnvironment(state.active);

    $("clear-console").onclick = () => {
      if (state.active?.kind !== "notebook") return;
      state.active.console = [];
      renderConsole();
    };
    for (const filter of ["package-filter", "variable-filter"]) $(filter).oninput = renderInspector;
    $("console-form").onsubmit = runConsole;
    $("console-input").onkeydown = (event) => {
      const tab = state.active;
      if (!tab?.history?.length || !["ArrowUp", "ArrowDown"].includes(event.key)) return;
      event.preventDefault();
      tab.historyIndex = Math.max(0, Math.min(tab.history.length, (tab.historyIndex ?? tab.history.length) + (event.key === "ArrowUp" ? -1 : 1)));
      event.target.value = tab.history[tab.historyIndex] || "";
    };
  }

  return {chooseKernel, interruptKernel, loadEnvironment, renderConsole, renderInspector, restartKernel, runCells, setup, updateStatus};
}
