import {$, element, icon, iconButton} from "../../components/dom.js";
import {call} from "../api/workbench.js";
import {defaultBook, id, newCell} from "../notebook/model.js";
import {notebookEnvironment, rememberNotebookEnvironment} from "../notebook/python-environment.js";
import {sampleBook, sampleReadme, sampleRows, sampleVariables} from "../notebook/sample.js";
import {togglePanel} from "../settings/layout.js";
import {basename} from "../text.js";
import {handle, report} from "../workbench/notifications.js";
import {loadNotebookSession, saveNotebookSession} from "./notebook-session.js";
import {workspacePathKey, wslLocation} from "./paths.js";
import {setupWSLFolderPicker} from "./wsl-folder.js";
import {createDataViewer} from "./data-viewer.js";

function projectName(folder) {
  const wsl = wslLocation(folder);
  if (!wsl) return basename(folder);
  return wsl.path === "/" ? "WSL: " + wsl.distro : basename(folder) + " · WSL: " + wsl.distro;
}

export function createWorkspace(state, features, view) {
  const tabs = [];
  const folders = new Map();
  const expanded = new Set();
  const projectBranches = new Set(["workspace", "libraries", "interpreter"]);

  let projectFileRequest = 0;

  let projectWatchRequest = 0;
  let projectRefreshRequest = 0;
  let wslWatchRefresh;

  let closeResolver;
  let opening = false;
  let starting = true;

  function persistSession() {
    if (starting) return;
    const notebook = state.active?.kind === "notebook" ? state.active : state.projectNotebook;
    saveNotebookSession(state.project.path, tabs, notebook?.path || "");
  }

  function notebookTab(book, name, file = {}) {
    const lastEnvironment = notebookEnvironment(file.path);
    return {
      id: id(), kind: "notebook", book, name, path: file.path || "", folder: file.folder || "",
      revision: file.revision || "", change: 0, saved: 0, selected: file.example ? 1 : 0,
      markdownEdit: -1, variables: file.example ? sampleVariables : [], snapshot: Boolean(file.example),
      environment: null, lastEnvironment, python: lastEnvironment?.python || "",
      bundledRuntime: lastEnvironment?.bundledRuntime || false, status: "stopped", busy: false, console: [], history: [],
      scroll: 0, example: Boolean(file.example),
    };
  }

  function pythonTab(name, file = {}) {
    return {
      id: id(), kind: "python", name, path: file.path || "", folder: file.folder || "",
      revision: file.revision || "", content: file.content || "",
      change: 0, saved: 0, scroll: 0, scrollLeft: 0,
    };
  }

  function hasChanges(tab) {
    return ["notebook", "sql", "ai", "python"].includes(tab.kind) && tab.change !== tab.saved;
  }

  function updateUnsaved() {
    const dirty = tabs.some(hasChanges);
    if (window.mygo && updateUnsaved.last !== dirty) {
      updateUnsaved.last = dirty;
      call("SetUnsaved", dirty).catch(handle);
    }
  }

  function edit(tab) {
    const wasTemporary = tab.temporary;
    tab.temporary = false;
    tab.change++;
    renderTabs();
    view.updateStatus();
    updateUnsaved();
    if (wasTemporary) persistSession();
    if (["notebook", "python"].includes(tab.kind)) features.editor.scheduleLSPSync(tab);
  }

  function activate(tab) {
    if (state.active === tab) return;
    const editorScroll = $("editor-scroll");
    if (state.active) {
      const scroller = editorScroll.querySelector(".preview-scroll") || editorScroll;
      state.active.scroll = scroller.scrollTop;
      state.active.scrollLeft = scroller.scrollLeft;
      if (state.active.kind === "ai") features.aiTab.unmount(state.active);
      if (state.active.kind === "notebook") state.active.consoleDraft = $("console-input").value;
    }
    state.active = tab;
    if (state.active?.kind === "notebook") state.projectNotebook = state.active;
    persistSession();
    $("console-input").value = state.active?.consoleDraft || "";
    view.render();
    const scroller = editorScroll.querySelector(".preview-scroll") || editorScroll;
    scroller.scrollTop = state.active?.scroll || 0;
    scroller.scrollLeft = state.active?.scrollLeft || 0;
    if (state.active?.kind === "notebook" && !state.active.environment) features.kernel.loadEnvironment(state.active);
    features.editor.refreshLSPStatus();
  }

  function addTab(tab, temporary = false) {
    tab.temporary = temporary;
    const reusable = temporary ? tabs.find((item) => item.temporary) : null;
    if (reusable && !hasChanges(reusable) && !reusable.busy && !reusable.saving) {
      tabs.splice(tabs.indexOf(reusable), 1, tab);
      releaseTab(reusable);
    } else {
      if (reusable) reusable.temporary = false;
      tabs.push(tab);
    }
    activate(tab);
  }

  function showFileTab(tab, temporary) {
    if (!temporary && tab.temporary) {
      tab.temporary = false;
      persistSession();
      if (tab === state.active) renderTabs();
    }
    activate(tab);
  }

  function newNotebook() {
    const book = defaultBook();
    book.cells.push(newCell("code"));
    const name = "Untitled-" + (tabs.filter((tab) => tab.name.startsWith("Untitled-")).length + 1) + ".ipynb";
    const tab = notebookTab(book, name, {folder: state.project.path});
    tab.change++;
    addTab(tab);
    updateUnsaved();
    features.cells.focusCell(0);
  }

  function newPythonFile() {
    const count = tabs.filter((tab) => tab.kind === "python" && !tab.path).length + 1;
    const name = "untitled_" + count + ".py";
    const tab = pythonTab(name, {folder: state.project.path});
    tab.change++;
    addTab(tab);
    updateUnsaved();
    tab._cm?.view?.focus();
  }

  async function openPythonFile(path, temporary = false, isCurrent = () => true) {
    const existing = tabs.find((tab) => workspacePathKey(tab.path) === workspacePathKey(path));
    if (existing) return showFileTab(existing, temporary);
    const file = await call("OpenTextFile", path);
    if (!isCurrent()) return;
    const opened = tabs.find((tab) => workspacePathKey(tab.path) === workspacePathKey(file.path));
    if (opened) return showFileTab(opened, temporary);
    const tab = pythonTab(file.name, file);
    if (!state.project.path) await setProject(file.folder, tab, temporary, isCurrent);
    else addTab(tab, temporary);
  }

  async function openNotebook(path, temporary = false, isCurrent = () => true) {
    const existing = tabs.find((tab) => workspacePathKey(tab.path) === workspacePathKey(path));
    if (existing) return showFileTab(existing, temporary);
    const file = await call("Open", path);
    if (!isCurrent()) return;
    const opened = tabs.find((tab) => workspacePathKey(tab.path) === workspacePathKey(file.path));
    if (opened) return showFileTab(opened, temporary);
    const tab = notebookTab(file.notebook, file.name, file);
    if (!state.project.path) await setProject(file.folder, tab, temporary, isCurrent);
    else addTab(tab, temporary);
  }

  async function openPreview(entry, temporary, isCurrent) {
    const existing = tabs.find((tab) => tab.path === entry.path);
    if (existing) return showFileTab(existing, temporary);
    let preview;
    if (entry.path === "example-csv") preview = {...entry, rows: sampleRows};
    else if (entry.path === "example-readme") preview = {...entry, text: sampleReadme};
    else preview = await call("Preview", entry.path);
    if (!isCurrent()) return;
    const opened = tabs.find((tab) => tab.path === preview.path);
    if (opened) return showFileTab(opened, temporary);
    if (/\.sql$/i.test(entry.path) && !preview.truncated) return features.database.openSQL(null, preview.text || "", entry);
    addTab({id: id(), kind: "preview", ...preview, scroll: 0}, temporary);
  }

  async function openProjectFile(entry, book, temporary) {
    const request = ++projectFileRequest;
    const workspace = state.project;
    const isCurrent = () => workspace === state.project && (!temporary || request === projectFileRequest);
    try {
      if (entry.path === "example-notebook") {
        const sample = tabs.find((tab) => tab.example && !tab.path);
        if (sample) showFileTab(sample, temporary);
        else addTab(notebookTab(sampleBook(), entry.name, {example: true}), temporary);
      } else if (book) await openNotebook(entry.path, temporary, isCurrent);
      else if (/\.py$/i.test(entry.name)) await openPythonFile(entry.path, temporary, isCurrent);
      else if (/\.ai\.json$/i.test(entry.name)) await features.aiTab.openSidecarFile(entry);
      else await openPreview(entry, temporary, isCurrent);
    } catch (error) {
      if (isCurrent()) handle(error);
    }
  }

  async function choose(kind) {
    if (opening) return;
    opening = true;
    try {
      const path = await call("Pick", kind, state.project.path);
      if (path && kind === "folder") await setProject(path);
      if (path && kind === "notebook") await openNotebook(path);
      if (path && kind === "python-file") await openPythonFile(path);
    } catch (error) {
      handle(error);
    } finally {
      opening = false;
    }
  }

  async function setProject(folder, initialTab = null, temporary = false, isCurrent = () => true) {
    if (state.project.path && workspacePathKey(state.project.path) === workspacePathKey(folder)) {
      recordWorkspace(state.project.path);
      await refreshProject();
      return true;
    }

    const current = state.project;
    const files = await call("Files", folder);
    if (state.project !== current || !isCurrent()) return false;
    if (initialTab) initialTab.temporary = temporary;
    if (await switchProject({path: folder, name: projectName(folder)}, files || [], initialTab ? [initialTab] : [])) {
      recordWorkspace(folder);
      return true;
    }
    return false;
  }

  async function switchProject(next, files, initialTabs = [], activeTab = initialTabs[0]) {
    const current = state.project;
    const maySwitch = () => {
      if (state.project !== current) return false;
      if (!tabs.some((tab) => tab.busy || tab.saving)) return true;
      report("Wait for the current operation or interrupt the kernel before switching workspaces.");
      return false;
    };
    if (!maySwitch()) return false;
    if (tabs.some(hasChanges)) {
      if (!(await confirmDiscard()) || !maySwitch()) return false;
    }

    // Release notebook resources against the workspace they were opened in.
    for (const tab of tabs.splice(0)) releaseTab(tab);
    state.projectNotebook = null;
    folders.clear();
    expanded.clear();
    projectBranches.clear();
    for (const branch of ["workspace", "libraries", "interpreter"]) projectBranches.add(branch);
    if (next.path) folders.set(next.path, files);
    if (next.example) expanded.add("example-data");
    state.project = next;
    watchProject(next);

    tabs.push(...initialTabs);
    if (activeTab) activate(activeTab);
    else if (state.active) activate(null);
    else {
      persistSession();
      view.render();
    }
    updateUnsaved();
    return true;
  }

  async function savePythonFile(tab, as = false) {
    if (tab?.kind !== "python" || tab.saving) return;
    tab.saving = true;
    try {
      const path = as || !tab.path ? await call("PickSavePython", tab.folder || state.project.path, tab.name) : tab.path;
      if (!path) return;
      const savedChange = tab.change;
      const revision = path === tab.path ? tab.revision : "";
      const file = await call("SaveTextFile", path, revision, tab.content || "");
      Object.assign(tab, {path: file.path, name: file.name, folder: file.folder, revision: file.revision, saved: savedChange});
      renderTabs();
      view.updateStatus();
      updateUnsaved();
      report("Saved " + tab.name);
      await refreshProject();
    } catch (error) {
      handle(error);
    } finally {
      tab.saving = false;
    }
  }

  async function saveNotebook(as = false) {
    const tab = state.active;
    if (tab?.kind === "sql") return features.database.saveSQL(tab);
    if (tab?.kind === "ai") return features.aiTab.save(tab);
    if (tab?.kind === "python") return savePythonFile(tab, as);
    if (tab?.kind !== "notebook" || tab.saving) return;
    tab.saving = true;
    let changingRuntime = false;
    try {
      const path = as || !tab.path ? await call("PickSave", tab.folder || state.project.path, tab.name) : tab.path;
      if (!path) return;
      const currentDistro = wslLocation(tab.folder || state.project.path)?.distro.toLowerCase();
      const destinationDistro = wslLocation(path)?.distro.toLowerCase();
      if (currentDistro !== destinationDistro) {
        if (tab.busy) return report("Wait until the kernel is idle before saving to another environment.", true);
        changingRuntime = tab.busy = true;
        view.updateStatus();
      }
      const savedChange = tab.change;
      const revision = path === tab.path ? tab.revision : "";
      const file = await call("Save", path, revision, JSON.stringify(tab.book, null, 1) + "\n");
      if (changingRuntime) {
        await call("StopKernel", tab.id);
        call("LSPCloseDoc", tab.id, tab.folder || state.project.path).catch(() => {});
        const lastEnvironment = notebookEnvironment(file.path);
        Object.assign(tab, {
          lastEnvironment, python: lastEnvironment?.python || "", bundledRuntime: lastEnvironment?.bundledRuntime || false,
          environment: null, variables: [], snapshot: false, status: "stopped",
          kernelFolder: undefined, _lspSyncedText: undefined,
        });
      } else if (tab.path !== file.path) {
        rememberNotebookEnvironment(file.path, tab.lastEnvironment);
      }
      Object.assign(tab, {path: file.path, name: file.name, folder: file.folder, revision: file.revision, saved: savedChange});
      if (changingRuntime) {
        if (tab === state.active) features.editor.clearDiagnostics();
        features.kernel.loadEnvironment(tab);
      }
      persistSession();
      renderTabs();
      view.updateStatus();
      updateUnsaved();
      report("Saved " + tab.name);
      await refreshProject();
    } catch (error) {
      handle(error);
    } finally {
      tab.saving = false;
      if (changingRuntime) {
        tab.busy = false;
        if (tab === state.active) view.updateStatus();
      }
    }
  }

  function confirmDiscard() {
    if (closeResolver) return Promise.resolve(false);
    $("close-dialog").returnValue = "";
    $("close-dialog").showModal();
    return new Promise((resolve) => { closeResolver = resolve; });
  }

  async function closeTab(tab) {
    if (tab.kind === "sql" && tab.busy) return report("Stop the query before closing this tab.");
    if (tab.busy || tab.saving) return report("Wait for the current operation or interrupt the kernel.");
    if (hasChanges(tab) && !(await confirmDiscard())) return;
    const index = tabs.indexOf(tab);
    if (index < 0) return;
    tabs.splice(index, 1);
    releaseTab(tab);
    if (tab === state.active) activate(tabs[index] || tabs[index - 1] || null);
    else {
      persistSession();
      renderTabs();
      renderProject();
    }
    updateUnsaved();
  }

  function releaseTab(tab) {
    if (tab.kind === "sql") {
      tab.releaseResults();
      tab.cm.destroy();
    }
    if (tab.kind === "ai") {
      features.aiTab.unmount(tab);
    }
    if (state.projectNotebook === tab) state.projectNotebook = tabs.findLast((item) => item.kind === "notebook") || null;
    if (tab.kind === "notebook") {
      call("StopKernel", tab.id).catch(handle);
      call("LSPCloseDoc", tab.id, tab.folder || state.project.path).catch(() => {});
    }
    if (tab.kind === "python") {
      call("LSPCloseDoc", tab.id, tab.folder || state.project.path).catch(() => {});
    }
  }

  async function watchProject(workspace) {
    const request = ++projectWatchRequest;
    try {
      await call("WatchProject", workspace.path, request);
      // Catch changes between the initial listing and the watch becoming ready.
      if (state.project === workspace && workspace.path) await refreshProject(true);
    } catch (error) {
      if (state.project === workspace) handle(error);
    }
  }

  function expandedProjectFolders(path, paths = []) {
    paths.push(path);
    for (const entry of folders.get(path) || []) {
      if (entry.dir && expanded.has(entry.path)) expandedProjectFolders(entry.path, paths);
    }
    return paths;
  }

  async function refreshProject(watch = false) {
    if (!state.project.path) return renderProject();
    const workspace = state.project;
    const request = ++projectRefreshRequest;
    const paths = watch ? expandedProjectFolders(workspace.path) : [workspace.path, ...expanded];
    const results = await Promise.all(paths.map(async (path) => [path, await call("Files", path).catch(() => null)]));
    if (state.project !== workspace || request !== projectRefreshRequest) return;
    let changed = false;
    for (const [path, entries] of results) {
      if (path !== workspace.path && !expanded.has(path)) continue;
      const next = entries || [];
      if (JSON.stringify(folders.get(path)) === JSON.stringify(next)) continue;
      folders.set(path, next);
      changed = true;
    }
    if (changed || !watch) renderProject();
  }

  function fileIcon(name, dir = false, book = false) {
    if (dir) return {glyph: "folder", tone: "folder"};
    if (book) return {glyph: "notebook", tone: "notebook"};
    const lower = (name || "").toLowerCase();
    if (lower.endsWith(".ai.json")) return {glyph: "sparkle", tone: "ai"};
    if (lower === "dockerfile" || lower === "makefile" || lower === "go.mod" || lower === "go.sum") {
      return {glyph: "config", tone: "config"};
    }
    if (lower === "requirements.txt" || lower === "pyproject.toml") {
      return {glyph: "packages", tone: "packages"};
    }
    const dot = lower.lastIndexOf(".");
    const ext = dot >= 0 ? lower.slice(dot) : "";
    switch (ext) {
      case ".py": case ".pyw": case ".pyi":
        return {glyph: "python", tone: "python"};
      case ".sql":
        return {glyph: "database", tone: "sql"};
      case ".csv": case ".tsv": case ".parquet": case ".xlsx": case ".xls":
        return {glyph: "table", tone: "data"};
      case ".json": case ".jsonl": case ".geojson":
        return {glyph: "variables", tone: "json"};
      case ".md": case ".markdown": case ".mdx": case ".rst":
        return {glyph: "markdown", tone: "markdown"};
      case ".yml": case ".yaml": case ".toml": case ".ini": case ".cfg": case ".conf": case ".env": case ".properties":
        return {glyph: "config", tone: "config"};
      case ".sh": case ".bash": case ".zsh": case ".ps1": case ".bat": case ".cmd":
        return {glyph: "terminal", tone: "shell"};
      case ".js": case ".mjs": case ".cjs": case ".jsx":
        return {glyph: "code", tone: "js"};
      case ".ts": case ".tsx":
        return {glyph: "code", tone: "ts"};
      case ".go": case ".rs": case ".java": case ".c": case ".h": case ".cpp": case ".hpp": case ".css": case ".html": case ".xml":
        return {glyph: "code", tone: "code"};
      case ".png": case ".jpg": case ".jpeg": case ".gif": case ".webp": case ".ico": case ".bmp": case ".svg":
        return {glyph: "image", tone: "image"};
      case ".zip": case ".tar": case ".gz": case ".bz2": case ".xz": case ".7z": case ".rar":
        return {glyph: "archive", tone: "archive"};
      default:
        return {glyph: "file", tone: "file"};
    }
  }

  function projectRow({key, name, glyph, tone, detail, open, selected, folder, action, pin}, depth) {
    const button = element("button", "tree-row");
    button.type = "button";
    button.dataset.projectRow = key;
    if (folder) button.dataset.projectFolder = folder;
    button.style.setProperty("--depth", depth);
    button.title = detail ? name + " · " + detail : name;
    button.classList.toggle("active", Boolean(selected));
    if (selected) button.setAttribute("aria-current", "true");

    const arrow = element("span", "tree-arrow");
    if (open !== undefined) {
      button.setAttribute("aria-expanded", open);
      icon(arrow, open ? "chevron" : "right");
    }

    button.append(arrow, icon(element("span", "tree-icon tree-icon-" + (tone || glyph)), glyph),
      element("span", "tree-label", name));
    if (detail) button.append(element("span", "tree-detail", detail));
    button.onclick = action;
    button.ondblclick = pin || null;
    return button;
  }

  function treeEntry(entry, depth, group, parentPath = "") {
    const open = expanded.has(entry.path);
    const book = entry.path === "example-notebook" || /\.ipynb$/i.test(entry.name);
    const {glyph, tone} = fileIcon(entry.name, entry.dir, book);
    const folder = group === "workspace" && state.project.path ? (entry.dir ? entry.path : parentPath) : "";
    return projectRow({
      key: group + ":" + entry.path,
      name: entry.name,
      glyph,
      tone,
      detail: entry.detail,
      open: entry.dir ? open : undefined,
      folder,
      selected: (state.active?.path && state.active.path === entry.path) || (state.active?.example && !state.active.path && entry.path === "example-notebook"),
      pin: entry.dir ? null : () => openProjectFile(entry, book, false),
      action: async (event) => {
        if (!entry.dir) {
          if (event.detail < 2) await openProjectFile(entry, book, true);
          return;
        }
        try {
          if (open) expanded.delete(entry.path);
          else {
            const workspace = state.project;
            if (!folders.has(entry.path) || (group === "workspace" && state.project.path)) {
              const entries = await call("Files", entry.path);
              if (state.project !== workspace) return;
              folders.set(entry.path, entries || []);
            }
            expanded.add(entry.path);
          }
          renderProject();
        } catch (error) {
          handle(error);
        }
      },
    }, depth);
  }

  function renderProject() {
    const workspacePath = state.project.path;
    const location = wslLocation(workspacePath);
    $("workspace-name").textContent = location ? (location.path === "/" ? location.distro : basename(workspacePath)) : state.project.name;
    const wslPill = $("workspace-wsl");
    wslPill.hidden = !location;
    wslPill.title = location?.distro || "";
    const body = $("project-content");
    const focused = body.contains(document.activeElement) ? document.activeElement.dataset.projectRow : null;
    const scroll = body.scrollTop;
    const content = document.createDocumentFragment();

    function branch(key, name, glyph, depth, detail, folder = "") {
      const open = projectBranches.has(key);
      const row = projectRow({key, name, glyph, detail, open, folder, action: () => {
        if (open) projectBranches.delete(key);
        else projectBranches.add(key);
        renderProject();
      }}, depth);
      row.classList.add("tree-branch");
      content.append(row);
      return open;
    }

    function append(entries, depth, group, parentPath = "") {
      for (const entry of entries || []) {
        content.append(treeEntry(entry, depth, group, parentPath));
        if (entry.dir && expanded.has(entry.path)) {
          append(folders.get(entry.path), depth + 1, group, entry.path);
        }
      }
    }

    if (!state.project.path && !state.project.example) {
      content.append(element("p", "tree-hint", "Open a folder to browse its files."));
    } else if (branch("workspace", state.project.name, "folder", 0, state.project.path, state.project.path)) {
      if (state.project.example) {
        folders.set("example-data", [{name: "orders.csv", path: "example-csv"}]);
        append([
          {name: "customer_orders.ipynb", path: "example-notebook"},
          {name: "data", path: "example-data", dir: true},
          {name: "README.md", path: "example-readme"},
        ], 1, "workspace");
      } else if (folders.get(state.project.path)?.length) {
        append(folders.get(state.project.path), 1, "workspace", state.project.path);
      } else {
        content.append(element("p", "tree-hint", "This folder is empty."));
      }
    }

    const notebook = state.projectNotebook;
    if (branch("libraries", "External Libraries", "packages", 0)) {
      const environment = notebook?.environment;
      if (environment?.python) {
        const label = environment.env || (environment.version ? "Python " + environment.version : "Python");
        if (branch("interpreter", label, "terminal", 1, environment.python)) {
          const roots = (environment.libraryRoots || []).map(({path, kind}) => ({
            path, name: basename(path), dir: true, detail: kind,
          }));
          append(roots, 2, "libraries");
          if (!roots.length) content.append(element("p", "tree-hint", "No library folders found."));
        }
      } else {
        const hint = notebook?.environmentLoading ? "Loading Python environment…" : notebook
          ? "Select a Python interpreter to browse libraries." : "Open a notebook to browse its libraries.";
        content.append(element("p", "tree-hint", hint));
      }
    }

    if (branch("scratches", "Scratches and Consoles", "terminal", 0)) {
      for (const tab of tabs.filter(item => item.kind === "sql")) {
        content.append(projectRow({key: "sql:" + tab.id, name: tab.name, glyph: "terminal", selected: tab === state.active, action: () => activate(tab)}, 1));
      }
      for (const tab of tabs.filter((item) => item.kind === "notebook" && !item.path && !item.example)) {
        content.append(projectRow({key: "scratch:" + tab.id, name: tab.name, glyph: "notebook",
          selected: tab === state.active, action: () => activate(tab)}, 1));
      }
      if (notebook) content.append(projectRow({key: "console", name: "Python console", glyph: "terminal", action: () => {
        if (state.active !== notebook) activate(notebook);
        togglePanel("console", true);
        $("console-input").focus();
      }}, 1));
      else content.append(element("p", "tree-hint", "Open a notebook to use its console."));
    }

    // Keep file rows mounted across activation so WebView can deliver a double-click.
    const rows = new Map(Array.from(body.children, (row) => [row.dataset.projectRow, row]));
    let current = body.firstElementChild;
    for (const next of Array.from(content.children)) {
      const row = next.dataset.projectRow ? rows.get(next.dataset.projectRow) || next : next;
      if (row !== next) {
        for (const name of row.getAttributeNames()) {
          if (!next.hasAttribute(name)) row.removeAttribute(name);
        }
        for (const {name, value} of next.attributes) {
          if (row.getAttribute(name) !== value) row.setAttribute(name, value);
        }
        if (row.innerHTML !== next.innerHTML) row.replaceChildren(...next.childNodes);
        row.onclick = next.onclick;
        row.ondblclick = next.ondblclick;
      }
      if (row !== current) body.insertBefore(row, current);
      current = row.nextElementSibling;
    }
    while (current) {
      const after = current.nextElementSibling;
      current.remove();
      current = after;
    }
    body.scrollTop = scroll;
    if (focused) Array.from(body.querySelectorAll("[data-project-row]"))
      .find((row) => row.dataset.projectRow === focused)?.focus({preventScroll: true});
  }

  function renderTabs() {
    const strip = $("tabs");
    const focused = strip.contains(document.activeElement) ? document.activeElement.dataset.tabControl : null;
    strip.replaceChildren();
    for (const tab of tabs) {
      const item = element("div", "tab" + (tab === state.active ? " active" : "") + (tab.temporary ? " temporary" : ""));
      const open = element("button");
      open.dataset.tabControl = tab.id + "open";
      const baseTitle = tab.temporary ? (tab.path || tab.name) + " · Temporary preview" : tab.path || tab.name;
      open.title = tab.kind === "sql" && tab.ownerLabel ? baseTitle + " · " + tab.ownerLabel + (tab.dialectLabel ? " (" + tab.dialectLabel + ")" : "") : baseTitle;
      if (tab === state.active) open.setAttribute("aria-current", "page");
      const tabGlyph = tab.kind === "notebook" ? "notebook"
        : tab.kind === "sql" ? "database"
        : tab.kind === "ai" ? "sparkle"
        : tab.kind === "python" ? "python"
        : fileIcon(tab.name).glyph;
      open.append(icon(element("span", "tab-icon"), tabGlyph), element("span", "", tab.name));
      if (tab.kind === "sql" && tab.ownerLabel) {
        open.append(element("span", "tab-conn", tab.ownerLabel));
      }
      open.onclick = () => activate(tab);
      item.append(open);
      if (hasChanges(tab)) {
        const dirty = element("span", "dot dirty");
        dirty.title = "Unsaved changes";
        dirty.setAttribute("aria-label", "Unsaved changes");
        item.append(dirty);
      }
      const close = iconButton("close", "Close " + tab.name, () => closeTab(tab), "close-tab");
      close.dataset.tabControl = tab.id + "close";
      item.append(close);
      strip.append(item);
    }
    if (focused) strip.querySelector('[data-tab-control="' + focused + '"]')?.focus({preventScroll: true});
  }

  function header(name, detail, glyph) {
    const top = element("header", "doc-header");
    const labels = element("div");
    labels.append(element("h1", "", name), element("p", "", detail));
    top.append(icon(element("span", "doc-icon"), glyph), labels);
    return top;
  }

  function renderDocument() {
    features.editor.destroyEditors();
    const root = $("document");
    root.replaceChildren();
    const sql = state.active?.kind === "sql";
    const ai = state.active?.kind === "ai";
    const py = state.active?.kind === "python";
    const dataPreview = state.active?.kind === "preview" && Boolean(state.active.rows?.length);
    $("toolbar").hidden = sql || ai || py || dataPreview;
    root.closest(".editor").classList.toggle("sql-active", sql);
    root.closest(".editor").classList.toggle("ai-active", ai);
    root.closest(".editor").classList.toggle("python-active", py);
    root.closest(".editor").classList.toggle("preview-data-active", dataPreview);
    if (sql) {
      features.database.mountSQL(state.active, root);
      return;
    }
    if (ai) {
      features.aiTab.mount(state.active, root);
      view.updateStatus();
      return;
    }
    if (py) {
      const tab = state.active;
      const viewEl = element("section", "python-file-view");
      const bar = element("div", "python-file-bar");
      const meta = element("div", "python-file-meta");
      meta.append(element("span", "python-file-name", tab.name));
      meta.append(element("span", "python-file-path", tab.path || "Unsaved file"));
      const saveBtn = element("button", "tool", "Save");
      saveBtn.type = "button";
      saveBtn.onclick = () => savePythonFile(tab);
      bar.append(meta, saveBtn);
      viewEl.append(bar, features.editor.pythonFileEditor(tab));
      root.append(viewEl);
      view.updateStatus();
      return;
    }
    if (!state.active) {
      const empty = element("div", "empty-editor");
      empty.append(element("h1", "", "Open a notebook"), element("p", "", "Open an .ipynb file or start a new notebook."));
      const button = element("button", "primary", "New notebook");
      button.onclick = newNotebook;
      empty.append(button);
      root.append(empty);
      return;
    }
    if (state.active.kind === "preview") {
      if (state.active.rows?.length) {
        root.append(createDataViewer(state.active));
        return;
      }
      root.append(header(state.active.name, state.active.truncated ? "File preview · truncated" : "File preview", "file"));
      root.append(element("pre", "preview-text", state.active.text || "This file is empty."));
      return;
    }
    const book = state.active.book;
    const cells = element("div", "cells");
    for (const [index, cell] of book.cells.entries()) cells.append(features.cells.renderCell(cell, index));
    if (!book.cells.length) cells.append(element("div", "empty", "Add a code or Markdown cell to begin."));
    root.append(cells);
    view.updateStatus();
  }

  function previewTable(rows) {
    const wrapper = element("div", "preview-scroll");
    wrapper.tabIndex = 0;
    wrapper.setAttribute("role", "region");
    wrapper.setAttribute("aria-label", "File preview table");
    const table = element("table", "file-table");
    const head = table.createTHead().insertRow();
    for (const column of rows[0]) head.append(element("th", "", column));
    const body = table.createTBody();
    for (const row of rows.slice(1)) {
      const tr = body.insertRow();
      for (const value of row) tr.append(element("td", "", value));
    }
    wrapper.append(table);
    return wrapper;
  }

  const workspaceStorageKey = "pyxpl:workspaces";
  const lastProjectStorageKey = "pyxpl:last-project";

  function loadWorkspaces() {
    try {
      const parsed = JSON.parse(localStorage.getItem(workspaceStorageKey) || "[]");
      if (!Array.isArray(parsed)) return [];
      return parsed
        .filter((entry) => entry && typeof entry.path === "string" && entry.path.trim())
        .map((entry) => ({path: entry.path, pinned: !!entry.pinned, lastOpened: Number(entry.lastOpened) || 0}));
    } catch {
      return [];
    }
  }

  function saveWorkspaces(list) {
    try { localStorage.setItem(workspaceStorageKey, JSON.stringify(list)); } catch {}
  }

  function sortedWorkspaces(list) {
    return [...list].sort((a, b) => Number(b.pinned) - Number(a.pinned) || b.lastOpened - a.lastOpened);
  }

  function recordWorkspace(path) {
    if (!path) return;
    try { localStorage.setItem(lastProjectStorageKey, path); } catch {}
    const list = loadWorkspaces();
    const key = workspacePathKey(path);
    const existing = list.find((entry) => workspacePathKey(entry.path) === key);
    if (existing) {
      existing.path = path;
      existing.lastOpened = Date.now();
    } else {
      list.push({path, pinned: false, lastOpened: Date.now()});
    }
    const pinned = list.filter((entry) => entry.pinned);
    const recent = list.filter((entry) => !entry.pinned).sort((a, b) => b.lastOpened - a.lastOpened).slice(0, 20);
    saveWorkspaces([...pinned, ...recent]);
  }

  function setupWorkspaceMenu() {
    const trigger = $("open-folder");
    const menu = $("workspace-menu");
    const openWSLFolder = setupWSLFolderPicker((folder, isCurrent) => setProject(folder, null, false, isCurrent));

    const hide = () => {
      if (menu.hidden) return;
      menu.hidden = true;
      menu.replaceChildren();
      trigger.setAttribute("aria-expanded", "false");
    };

    const renderMenu = () => {
      menu.replaceChildren();
      const openBtn = element("button", "workspace-menu-action");
      openBtn.type = "button";
      openBtn.setAttribute("role", "menuitem");
      openBtn.append(icon(element("span"), "folder"), element("span", "", "Open folder…"));
      openBtn.onclick = () => {
        hide();
        choose("folder");
      };
      const exampleBtn = element("button", "workspace-menu-action");
      exampleBtn.type = "button";
      exampleBtn.setAttribute("role", "menuitem");
      exampleBtn.append(icon(element("span"), "notebook"), element("span", "", "Open example workspace"));
      exampleBtn.onclick = async () => {
        hide();
        const sample = tabs.find((tab) => tab.example && !tab.path);
        const exampleTab = () => notebookTab(sampleBook(), "customer_orders.ipynb", {example: true});
        if (state.project.example) {
          if (sample) showFileTab(sample, false);
          else addTab(exampleTab());
          return;
        }
        await switchProject({path: "", name: "Example workspace", example: true}, [], [exampleTab()]);
      };
      menu.append(openBtn);
      if (/Windows/i.test(navigator.userAgent)) {
        const wslBtn = element("button", "workspace-menu-action");
        wslBtn.type = "button";
        wslBtn.setAttribute("role", "menuitem");
        wslBtn.append(icon(element("span"), "folder"), element("span", "", "Open WSL Folder…"));
        wslBtn.onclick = () => { hide(); openWSLFolder(); };
        menu.append(wslBtn);
      }
      menu.append(exampleBtn, element("div", "context-sep"));

      const list = sortedWorkspaces(loadWorkspaces());
      const container = element("div", "workspace-menu-list");
      if (!list.length) {
        container.append(element("div", "workspace-menu-empty", "No recent workspaces."));
      } else {
        for (const entry of list) {
          const isCurrent = Boolean(state.project.path && workspacePathKey(state.project.path) === workspacePathKey(entry.path));
          const row = element("div", "workspace-item" + (isCurrent ? " active" : ""));

          const openItem = element("button", "workspace-item-open");
          openItem.type = "button";
          openItem.setAttribute("role", "menuitem");
          openItem.title = entry.path;
          const label = element("span", "workspace-item-label");
          label.append(element("span", "workspace-item-name", basename(entry.path)));
          const location = wslLocation(entry.path);
          if (location) {
            const pill = element("span", "workspace-wsl", "WSL");
            pill.title = location.distro;
            label.append(pill);
          }
          openItem.append(label, element("span", "workspace-item-path", entry.path));
          openItem.onclick = async () => {
            hide();
            try {
              await setProject(entry.path);
            } catch (error) {
              handle(error);
            }
          };

          const actions = element("div", "workspace-item-actions");
          const pinBtn = iconButton("pin", entry.pinned ? "Unpin workspace" : "Pin to top", (event) => {
            event.stopPropagation();
            const current = loadWorkspaces();
            const target = current.find((item) => workspacePathKey(item.path) === workspacePathKey(entry.path));
            if (target) {
              target.pinned = !target.pinned;
              saveWorkspaces(current);
              renderMenu();
            }
          }, "workspace-item-btn" + (entry.pinned ? " pinned" : ""));
          pinBtn.setAttribute("aria-pressed", String(entry.pinned));

          const removeBtn = iconButton("close", "Remove from list", (event) => {
            event.stopPropagation();
            const remaining = loadWorkspaces().filter((item) => workspacePathKey(item.path) !== workspacePathKey(entry.path));
            saveWorkspaces(remaining);
            renderMenu();
          }, "workspace-item-btn remove");

          actions.append(pinBtn, removeBtn);
          row.append(openItem, actions);
          container.append(row);
        }
      }
      menu.append(container);
    };

    const open = () => {
      renderMenu();
      menu.hidden = false;
      trigger.setAttribute("aria-expanded", "true");
      const anchor = trigger.getBoundingClientRect();
      const rect = menu.getBoundingClientRect();
      const x = Math.min(anchor.left, window.innerWidth - rect.width - 6);
      const y = Math.min(anchor.bottom + 4, window.innerHeight - rect.height - 6);
      menu.style.left = Math.max(6, x) + "px";
      menu.style.top = Math.max(6, y) + "px";
    };

    trigger.onclick = () => {
      if (menu.hidden) open();
      else hide();
    };

    document.addEventListener("pointerdown", (event) => {
      if (!menu.hidden && !menu.contains(event.target) && !trigger.contains(event.target)) hide();
    });
    document.addEventListener("keydown", (event) => {
      if (!menu.hidden && event.key === "Escape") {
        event.preventDefault();
        hide();
      }
    });
    window.addEventListener("blur", hide);
    window.addEventListener("resize", hide);
  }

  function updateStatus() {
    $("save").disabled = !["notebook", "ai", "python"].includes(state.active?.kind);
    $("status-file").textContent = state.active?.name || "No file open";
  }

  function updateRestartBlocker() {
    if (tabs.some((tab) => tab.busy || tab.saving)) return "Finish running or saving notebooks before restarting to update.";
    if (tabs.some(hasChanges)) return "Save your notebooks before restarting to update.";
    return "";
  }

  async function restoreSession(session, isCurrent) {
    const distros = new Map();
    for (const path of [session.project, ...session.notebooks.map((entry) => entry.path)]) {
      const location = wslLocation(path);
      if (location) distros.set(location.distro.toLowerCase(), location.distro);
    }
    for (const distro of distros.values()) {
      // WSL shares may be unavailable until their distro starts.
      await call("WSLHome", distro).catch(() => {});
      if (!isCurrent()) return false;
    }
    const restored = [];
    const paths = new Set();
    let active;
    let skipped = 0;
    for (const entry of session.notebooks) {
      try {
        const file = await call("Open", entry.path);
        if (!isCurrent()) return false;
        const key = workspacePathKey(file.path);
        if (paths.has(key)) continue;
        paths.add(key);
        const tab = notebookTab(file.notebook, file.name, file);
        tab.temporary = entry.temporary;
        restored.push(tab);
        if (entry.path === session.active) active = tab;
      } catch {
        skipped++;
        if (!isCurrent()) return false;
      }
    }
    let folder = "";
    let files = [];
    let missingWorkspace = false;
    const candidates = new Set([session.project, (active || restored[0])?.folder]);
    for (const candidate of candidates) {
      if (!candidate) continue;
      try {
        files = await call("Files", candidate) || [];
        folder = candidate;
        break;
      } catch {
        if (candidate === session.project) missingWorkspace = true;
      }
      if (!isCurrent()) return false;
    }
    if (!isCurrent()) return false;
    const project = {path: folder, name: folder ? projectName(folder) : "No workspace"};
    if (!(await switchProject(project, files, restored, active || restored[0]))) return false;
    if (folder) recordWorkspace(folder);
    const messages = [];
    if (skipped) messages.push(skipped === 1 ? "One notebook could not be reopened." : skipped + " notebooks could not be reopened.");
    if (missingWorkspace) messages.push("The previous workspace could not be reopened.");
    if (messages.length) report(messages.join(" "), true);
    return true;
  }

  async function restoreStartup() {
    const project = state.project;
    const isCurrent = () => state.project === project && !tabs.length && !opening;
    let complete = false;
    try {
      const path = await call("InitialPath");
      if (!isCurrent()) return;
      if (path) {
        const location = wslLocation(path);
        if (location) {
          await call("WSLHome", location.distro);
          if (!isCurrent()) return;
        }
        if (/\.ipynb$/i.test(path)) await openNotebook(path, false, isCurrent);
        else if (/\.py$/i.test(path)) await openPythonFile(path, false, isCurrent);
        else await setProject(path, null, false, isCurrent);
      } else {
        const session = loadNotebookSession();
        if (session) {
          complete = await restoreSession(session, isCurrent);
          return;
        }
        let lastProject;
        try { lastProject = localStorage.getItem(lastProjectStorageKey); } catch {}
        lastProject ||= loadWorkspaces().sort((a, b) => b.lastOpened - a.lastOpened)[0]?.path;
        if (lastProject && isCurrent()) await setProject(lastProject, null, false, isCurrent);
      }
      complete = true;
    } catch (error) {
      handle(error);
    } finally {
      starting = false;
      if (complete || tabs.length || state.project !== project) persistSession();
    }
  }

  function createFolder(parentFolder) {
    const parent = parentFolder || state.project.path;
    if (!parent) return;
    const dialog = $("create-folder-dialog");
    const form = $("create-folder-form");
    const input = $("create-folder-name");
    const errorEl = $("create-folder-error");
    const submit = $("create-folder-submit");
    const cancel = $("create-folder-cancel");
    $("create-folder-parent").textContent = parent;
    input.value = "";
    errorEl.textContent = "";
    submit.disabled = false;
    cancel.onclick = () => dialog.close();
    form.onsubmit = async (event) => {
      event.preventDefault();
      const name = input.value.trim();
      if (!name) {
        errorEl.textContent = "Enter a valid folder name";
        input.focus();
        return;
      }
      submit.disabled = true;
      errorEl.textContent = "";
      try {
        await call("CreateFolder", parent, name);
        dialog.close();
        projectBranches.add("workspace");
        if (workspacePathKey(parent) !== workspacePathKey(state.project.path)) {
          expanded.add(parent);
        }
        await refreshProject();
        report("Created folder " + name);
      } catch (error) {
        errorEl.textContent = error?.message || String(error);
        input.focus();
      } finally {
        submit.disabled = false;
      }
    };
    dialog.showModal();
    input.focus();
  }

  function createPythonFile(parentFolder) {
    const parent = parentFolder || state.project.path;
    if (!parent) return;
    const dialog = $("create-file-dialog");
    const form = $("create-file-form");
    const input = $("create-file-name");
    const errorEl = $("create-file-error");
    const submit = $("create-file-submit");
    const cancel = $("create-file-cancel");
    $("create-file-parent").textContent = parent;
    input.value = "";
    errorEl.textContent = "";
    submit.disabled = false;
    cancel.onclick = () => dialog.close();
    form.onsubmit = async (event) => {
      event.preventDefault();
      const name = input.value.trim();
      if (!name) {
        errorEl.textContent = "Enter a valid file name";
        input.focus();
        return;
      }
      submit.disabled = true;
      errorEl.textContent = "";
      try {
        const file = await call("CreatePythonFile", parent, name);
        dialog.close();
        projectBranches.add("workspace");
        if (workspacePathKey(parent) !== workspacePathKey(state.project.path)) {
          expanded.add(parent);
        }
        await refreshProject();
        const tab = pythonTab(file.name, file);
        addTab(tab);
        tab._cm?.view?.focus();
        report("Created " + file.name);
      } catch (error) {
        errorEl.textContent = error?.message || String(error);
        input.focus();
      } finally {
        submit.disabled = false;
      }
    };
    dialog.showModal();
    input.focus();
  }

  function setup() {
    window.requestWorkbenchClose = async () => {
      if (!tabs.some(hasChanges) || await confirmDiscard()) await call("CloseWindow");
    };

    $("open-notebook").onclick = () => choose("notebook");
    $("new-notebook").onclick = newNotebook;
    $("save").onclick = () => saveNotebook();

    $("refresh-project").onclick = () => refreshProject();
    $("project-new").onclick = newNotebook;
    $("collapse-project").onclick = () => {
      expanded.clear();
      projectBranches.clear();
      renderProject();
    };

    $("close-dialog").onclose = () => {
      const resolve = closeResolver;
      closeResolver = null;
      resolve?.($("close-dialog").returnValue === "discard");
    };

    setupWorkspaceMenu();
    window.mygo.on("pyxpl:project-files-changed", (request) => {
      const workspace = state.project;
      if (request !== projectWatchRequest || !workspace.path) return;
      if (!wslLocation(workspace.path)) {
        refreshProject(true).catch(handle);
      } else if (wslWatchRefresh !== workspace) {
        wslWatchRefresh = workspace;
        refreshProject(true).catch(handle).finally(() => {
          if (wslWatchRefresh === workspace) wslWatchRefresh = undefined;
        });
      }
    });
    return restoreStartup();
  }

  return {
    tabs, addTab, activate, choose, closeTab, createFolder, createPythonFile, edit, openNotebook, openPythonFile, updateUnsaved, newNotebook, newPythonFile, refreshProject,
    renderDocument, renderProject, renderTabs, saveNotebook, savePythonFile, setup, updateRestartBlocker, updateStatus,
  };
}
