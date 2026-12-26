import {$, element} from "../../components/dom.js";
import {call} from "../api/workbench.js";
import {wslLocation} from "../workspace/paths.js";
import {id} from "../notebook/model.js";
import {sourceText} from "../text.js";
import {handle, report} from "../workbench/notifications.js";
import {completePythonString} from "./string-completion.js";

export function createEditor(state, features) {
  const activeEditors = new Map();
  const snapshots = new WeakMap();
  const cellEditors = new Map();
  let editorSettings = {lineNumbers: true, wordWrap: false, tabSize: 4, completionKey: "Tab"};
  let lspInfo = {available: false, running: false, server: "", path: ""};
  let lspInstalling = false;
  let lspSyncTimer = null;

  function buildVirtualNotebook(tab) {
    const parts = [];
    const ranges = [];
    let line = 0;
    for (const [cellIndex, cell] of (tab?.book?.cells || []).entries()) {
      if (cell.cell_type !== "code") continue;
      const text = sourceText(cell.source);
      const lines = text.split("\n").length;
      ranges.push({cellIndex, startLine: line, endLine: line + lines - 1});
      parts.push(text);
      line += lines + 1;
    }
    return {text: parts.join("\n\n"), ranges};
  }

  function updateLSPUI() {
    const statusEl = $("setting-lsp-status");
    const installBtn = $("install-lsp");
    const barBtn = $("status-lsp");
    const wsl = wslLocation(state.active?.folder || state.project.path);
    if (lspInstalling) {
      if (statusEl) statusEl.textContent = "Installing ty for PyXPL…";
      if (installBtn) { installBtn.disabled = true; installBtn.textContent = "Installing…"; }
      if (barBtn) { barBtn.textContent = "Installing LSP…"; barBtn.classList.remove("ready"); barBtn.disabled = true; }
      return;
    }
    if (lspInfo.available) {
      if (statusEl) statusEl.textContent = "Active: " + lspInfo.server + (lspInfo.path ? " (" + lspInfo.path + ")" : "");
      if (installBtn) { installBtn.disabled = false; installBtn.textContent = "Reinstall ty"; }
      if (barBtn) { barBtn.textContent = "LSP: " + lspInfo.server; barBtn.classList.add("ready"); barBtn.disabled = false; barBtn.title = "Python LSP active (" + lspInfo.server + ")"; }
    } else {
      if (statusEl) statusEl.textContent = wsl ? "Install ty in the selected WSL Python environment." : "Not installed. Install ty for library autocomplete & diagnostics.";
      if (installBtn) { installBtn.disabled = false; installBtn.textContent = "Install ty"; }
      if (barBtn) { barBtn.textContent = "Install LSP"; barBtn.classList.remove("ready"); barBtn.disabled = false; barBtn.title = "Install Python language server (ty)"; }
    }
  }

  async function refreshLSPStatus(tab = state.active) {
    const python = tab?.python || "";
    const folder = tab?.folder || state.project.path;
    let status;
    try {
      status = await call("LSPStatus", python, folder);
    } catch {}
    if (tab !== state.active || python !== (tab?.python || "") || folder !== (tab?.folder || state.project.path)) return;
    lspInfo = status || {available: false};
    updateLSPUI();
    if (lspInfo.available && tab?.kind === "notebook") syncNotebookLSP(tab);
  }

  async function installLSP() {
    if (lspInstalling) return;
    const folder = state.active?.folder || state.project.path;
    lspInstalling = true;
    updateLSPUI();
    report("Installing ty language server…");
    try {
      await call("InstallLSP", state.active?.python || "", folder);
      report(wslLocation(folder) ? "Installed ty in the selected WSL Python environment." : "Installed ty for all Python environments.");
    } catch (error) {
      handle(error);
    } finally {
      lspInstalling = false;
      await refreshLSPStatus();
    }
  }

  function scheduleLSPSync(tab) {
    if (!lspInfo.available || tab?.kind !== "notebook") return;
    clearTimeout(lspSyncTimer);
    lspSyncTimer = setTimeout(() => syncNotebookLSP(tab), 260);
  }

  async function syncNotebookLSP(tab) {
    if (!lspInfo.available || tab !== state.active || tab?.kind !== "notebook") return;
    const {text, ranges} = buildVirtualNotebook(tab);
    const python = tab.python;
    const request = tab._lspSyncRequest = id();
    tab._lspRanges = ranges;
    tab._lspSyncedText = text;
    try {
      const diags = await call("LSPSync", tab.id, python, tab.folder || state.project.path, text);
      if (tab !== state.active || tab.python !== python || tab._lspSyncRequest !== request) return;
      const byCell = new Map();
      for (const r of ranges) byCell.set(r.cellIndex, []);
      for (const d of diags || []) {
        const range = ranges.find((r) => d.startLine >= r.startLine && d.startLine <= r.endLine);
        if (!range) continue;
        byCell.get(range.cellIndex).push({
          ...d,
          startLine: d.startLine - range.startLine,
          endLine: Math.max(d.startLine - range.startLine, Math.min(d.endLine, range.endLine) - range.startLine),
        });
      }
      for (const [cellIndex, cm] of cellEditors.entries()) {
        cm.setDiagnostics(byCell.get(cellIndex) || []);
      }
    } catch {}
  }

  function codeEditor(cell, index) {
    const tab = state.active;
    const root = element("div", "code-edit cm-host");
    const mapToVirtual = async (line, character) => {
      if (!lspInfo.available || !tab || tab.kind !== "notebook") return null;
      const {text, ranges} = buildVirtualNotebook(tab);
      if (tab._lspSyncedText !== text) {
        await syncNotebookLSP(tab);
      }
      const range = (tab._lspRanges || ranges).find((r) => r.cellIndex === index);
      if (!range) return null;
      return {line: range.startLine + line, character};
    };
    const cm = window.PyXPLCodeMirror.createEditor(root, {
      value: sourceText(cell.source),
      snapshot: snapshots.get(cell),
      ariaLabel: "Python source for cell " + (index + 1),
      lineNumbers: editorSettings.lineNumbers,
      wordWrap: editorSettings.wordWrap,
      tabSize: editorSettings.tabSize,
      completionKey: editorSettings.completionKey,
      onChange: (value) => {
        cell.source = value;
        features.workspace.edit(tab);
      },
      onLSPComplete: async (line, character) => {
        const pos = await mapToVirtual(line, character);
        if (!pos) return null;
        return call("LSPComplete", tab.id, tab.python, tab.folder || state.project.path, pos.line, pos.character).catch(() => null);
      },
      onLSPHover: async (line, character) => {
        const pos = await mapToVirtual(line, character);
        if (!pos) return null;
        return call("LSPHover", tab.id, tab.python, tab.folder || state.project.path, pos.line, pos.character).catch(() => null);
      },
      onLSPSignatureHelp: async (line, character) => {
        const pos = await mapToVirtual(line, character);
        if (!pos) return null;
        return call("LSPSignatureHelp", tab.id, tab.python, tab.folder || state.project.path, pos.line, pos.character).catch(() => null);
      },
      onStringComplete: (line, end, explicit, preceding) => completePythonString(tab, line, end, explicit, preceding, state.project.path),
      onComplete: (source, cursor) => {
        if (!tab || tab.busy || tab.status !== "ready") return null;
        return call("Complete", tab.id, source, cursor).catch(() => null);
      },
      onHover: (source, cursor) => {
        if (!tab || tab.busy || tab.status !== "ready") return null;
        return call("Inspect", tab.id, source, cursor).catch(() => null);
      },
      getNotebookSources: () => {
        if (!tab?.book?.cells) return [];
        return tab.book.cells.filter((c) => c.cell_type === "code").map((c) => sourceText(c.source));
      },
      getPackages: () => (tab?.environment?.packages || []).map((p) => p.name),
    });
    root._cm = cm;
    activeEditors.set(cm, cell);
    cellEditors.set(index, cm);
    return root;
  }

  function destroyEditors() {
    for (const cm of activeEditors.keys()) destroyEditor(cm);
    cellEditors.clear();
  }

  function textEditor(cell, index) {
    const tab = state.active;
    const root = element("div", "code-edit cm-host cell-text-editor");
    const cm = window.PyXPLCodeMirror.createTextEditor(root, {
      value: sourceText(cell.source),
      snapshot: snapshots.get(cell),
      ariaLabel: cell.cell_type + " source for cell " + (index + 1),
      onChange(value) {
        cell.source = value;
        features.workspace.edit(tab);
      },
    });
    root._cm = cm;
    activeEditors.set(cm, cell);
    return root;
  }

  function destroyTextEditor(root) {
    if (root?._cm) destroyEditor(root._cm);
  }

  function destroyEditor(cm) {
    const cell = activeEditors.get(cm);
    if (!cell) return;
    snapshots.set(cell, cm.snapshot());
    activeEditors.delete(cm);
    cm.destroy();
  }

  function clearDiagnostics() {
    for (const cm of cellEditors.values()) cm.setDiagnostics([]);
  }

  function configure(settings) {
    editorSettings = settings;
    for (const cm of activeEditors.keys()) {
      cm.reconfigure?.(editorSettings);
      cm.view.requestMeasure();
    }
  }

  return {clearDiagnostics, codeEditor, configure, destroyEditors, destroyTextEditor, installLSP, get lspAvailable() { return lspInfo.available; }, refreshLSPStatus, scheduleLSPSync, textEditor};
}
