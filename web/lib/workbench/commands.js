import {call} from "../api/workbench.js";
import {$, element} from "../../components/dom.js";
import {paneMoveAction, toggleInspectorPane, togglePanel} from "../settings/layout.js";

export function setupCommands(state, features, updates) {
  const sidePanelCommands = ["left", "right"].map((side, index) => {
    const digit = index + 1;
    const button = $("toggle-" + side + "-panel");
    const label = "Toggle " + side + " side panel";
    const shortcut = "Ctrl+Shift+" + digit;
    button.title = label + " (" + shortcut + ")";
    button.setAttribute("aria-keyshortcuts", "Control+Shift+" + digit + " Meta+Shift+" + digit);
    return {cat: "View", label, shortcut, code: "Digit" + digit, button, action: () => button.click()};
  });

  function setupContextMenu() {
    const menu = $("context-menu");
    let paneTrigger = null;
    const hide = () => {
      menu.hidden = true;
      menu.replaceChildren();
      paneTrigger = null;
    };

    const copyText = async (text) => {
      if (!text) return;
      try { await navigator.clipboard.writeText(text); } catch { document.execCommand("copy"); }
    };

    const editItemsFor = (el, editor) => {
      const view = editor?.view;
      const selection = view?.state.selection.main;
      const start = selection?.from ?? el.selectionStart ?? 0;
      const end = selection?.to ?? el.selectionEnd ?? 0;
      const value = editor ? editor.getValue() : el.value;
      const hasSel = end > start;
      const readOnly = !!el.readOnly || !!el.disabled;
      const replace = (text) => {
        if (view) {
          if (!el.isConnected || editor.getValue() !== value) return;
          view.focus();
          view.dispatch({changes: {from: start, to: end, insert: text}, selection: {anchor: start + text.length}});
        } else {
          el.focus();
          el.setRangeText(text, start, end, text ? "end" : "start");
          el.dispatchEvent(new Event("input", {bubbles: true}));
        }
      };
      return [
        {
          label: "Cut", shortcut: "Ctrl+X", disabled: !hasSel || readOnly,
          action: async () => {
            await copyText(value.slice(start, end));
            replace("");
          },
        },
        {
          label: "Copy", shortcut: "Ctrl+C", disabled: !hasSel,
          action: () => copyText(value.slice(start, end)),
        },
        {
          label: "Paste", shortcut: "Ctrl+V", disabled: readOnly,
          action: async () => {
            try {
              const text = await navigator.clipboard.readText();
              if (!text) return;
              replace(view ? text.replace(/\r\n?/g, "\n") : text);
            } catch {}
          },
        },
        {
          label: "Select all", shortcut: "Ctrl+A", disabled: !value.length,
          action: () => {
            if (view) {
              view.focus();
              view.dispatch({selection: {anchor: 0, head: view.state.doc.length}});
            } else {
              el.focus();
              el.select();
            }
          },
        },
      ];
    };

    const buildItems = (target) => {
      const context = target.closest("[data-db-menu]");
      if (context) return context.dbMenu();
      const sqlEditor = target.closest(".sql-source");
      if (sqlEditor) return [...editItemsFor(sqlEditor, sqlEditor._cm), {sep:true},
        {label: "Run query", shortcut: "Ctrl+Enter", action: () => state.active.run()}];
      const pyEditor = target.closest(".python-file-editor");
      if (pyEditor) return [...editItemsFor(pyEditor, pyEditor._cm), {sep:true},
        {label: "Save file", shortcut: "Ctrl+S", action: () => features.workspace.savePythonFile(state.active)}];
      const items = [];
      const editable = target.closest('textarea, input[type="text"], input[type="search"]');
      const textEditor = target.closest(".cell-text-editor");
      const selection = window.getSelection()?.toString() || "";
      const cellEl = target.closest(".cell");
      const tabEl = target.closest(".tab");
      const projectEl = target.closest("#project");
      const consoleEl = target.closest("#console");

      if (editable) {
        items.push(...editItemsFor(editable));
      } else if (textEditor?._cm) {
        items.push(...editItemsFor(textEditor, textEditor._cm));
      } else if (selection) {
        items.push({label: "Copy", shortcut: "Ctrl+C", action: () => copyText(selection)});
      }

      if (cellEl && state.active?.kind === "notebook") {
        const index = Number(cellEl.dataset.index);
        const cell = state.active.book.cells[index];
        if (cell) {
          if (items.length) items.push({sep: true});
          if (cell.cell_type === "code") {
            items.push({label: "Run cell", shortcut: "Ctrl+Enter", disabled: state.active.busy, action: () => features.kernel.runCells([index])});
          } else if (cell.cell_type === "markdown") {
            const editing = state.active.markdownEdit === index;
            items.push({label: editing ? "Render Markdown" : "Edit Markdown", action: () => features.cells.editMarkdown(index, !editing)});
          }
          items.push(
            {label: "Add code cell below", action: () => features.cells.addCell("code", index)},
            {label: "Add Markdown cell below", action: () => features.cells.addCell("markdown", index)},
            {sep: true},
            {label: "Move cell up", disabled: index === 0, action: () => features.cells.moveCell(index, -1)},
            {label: "Move cell down", disabled: index === state.active.book.cells.length - 1, action: () => features.cells.moveCell(index, 1)},
            {label: "Delete cell", danger: true, disabled: state.active.busy, action: () => features.cells.removeCell(index)},
          );
        }
      } else if (tabEl) {
        const tabIndex = Array.from($("tabs").children).indexOf(tabEl);
        const tab = features.workspace.tabs[tabIndex];
        if (tab) {
          if (items.length) items.push({sep: true});
          if (tab.kind === "notebook") {
            items.push({label: "Save notebook", shortcut: "Ctrl+S", action: () => { features.workspace.activate(tab); features.workspace.saveNotebook(); }});
          } else if (tab.kind === "python") {
            items.push({label: "Save file", shortcut: "Ctrl+S", action: () => { features.workspace.activate(tab); features.workspace.savePythonFile(tab); }});
          }
          items.push({label: "Close tab", action: () => features.workspace.closeTab(tab)});
          if (features.workspace.tabs.length > 1) {
            items.push({
              label: "Close other tabs",
              action: async () => {
                for (const other of [...features.workspace.tabs]) {
                  if (other !== tab) await features.workspace.closeTab(other);
                }
              },
            });
          }
        }
      } else if (projectEl) {
        if (items.length) items.push({sep: true});
        const row = target.closest("[data-project-row]");
        const targetFolder = row ? row.dataset.projectFolder : state.project.path;
        items.push(
          {label: "New Python file…", disabled: !targetFolder, action: () => features.workspace.createPythonFile(targetFolder)},
          {label: "New folder…", disabled: !targetFolder, action: () => features.workspace.createFolder(targetFolder)},
          {label: "New notebook", shortcut: "Ctrl+N", action: features.workspace.newNotebook},
          {sep: true},
          {label: "Refresh project", action: features.workspace.refreshProject},
          {label: "Open workspace folder…", action: () => features.workspace.choose("folder")},
        );
      } else if (consoleEl) {
        if (items.length) items.push({sep: true});
        items.push(
          {label: "Clear console", disabled: state.active?.kind !== "notebook", action: () => { state.active.console = []; features.kernel.renderConsole(); }},
          {label: "Hide console", action: () => togglePanel("console", false)},
        );
      } else if (!editable) {
        if (items.length) items.push({sep: true});
        items.push(
          {label: "New notebook", shortcut: "Ctrl+N", action: features.workspace.newNotebook},
          {label: "Open notebook…", shortcut: "Ctrl+O", action: () => features.workspace.choose("notebook")},
        );
        if (state.active?.kind === "notebook") {
          items.push({label: "Save notebook", shortcut: "Ctrl+S", action: () => features.workspace.saveNotebook()});
        } else if (state.active?.kind === "python") {
          items.push({label: "Save file", shortcut: "Ctrl+S", action: () => features.workspace.savePythonFile(state.active)});
        }
        items.push(
          {sep: true},
          {label: "Settings…", shortcut: "Ctrl+,", action: () => $("open-settings").click()},
        );
      }
      return items;
    };

    document.addEventListener("contextmenu", (event) => {
      event.preventDefault();
      if (event.target.closest("dialog")) return hide();
      paneTrigger = event.target.closest("[data-dock-pane]");
      if (paneTrigger) {
        const rect = paneTrigger.getBoundingClientRect();
        const keyboard = !event.clientX && !event.clientY;
        showItems([paneMoveAction(paneTrigger.dataset.dockPane)], keyboard ? rect.left : event.clientX, keyboard ? rect.bottom : event.clientY);
        menu.querySelector("button")?.focus();
        return;
      }
      showItems(buildItems(event.target), event.clientX, event.clientY);
    });

    function showItems(items, clientX, clientY) {
      if (!items.length) return hide();
      menu.replaceChildren();
      for (const item of items) {
        if (item.sep) {
          menu.append(element("div", "context-sep"));
          continue;
        }
        const btn = element("button", "context-item" + (item.danger ? " danger" : ""));
        btn.type = "button";
        btn.setAttribute("role", "menuitem");
        btn.disabled = !!item.disabled;
        btn.append(element("span", "", item.label));
        if (item.children) btn.append(element("span", "context-shortcut", "›"));
        if (item.shortcut) btn.append(element("span", "context-shortcut", item.shortcut));
        btn.onclick = () => {
          if (item.children) {
            showItems([{label: "‹ Back", action: () => showItems(items, clientX, clientY)}, {sep:true}, ...item.children], clientX, clientY);
            return;
          }
          hide();
          item.action?.();
        };
        menu.append(btn);
      }
      menu.hidden = false;
      const rect = menu.getBoundingClientRect();
      const x = Math.min(clientX, window.innerWidth - rect.width - 6);
      const y = Math.min(clientY, window.innerHeight - rect.height - 6);
      menu.style.left = Math.max(6, x) + "px";
      menu.style.top = Math.max(6, y) + "px";
    }

    document.addEventListener("pointerdown", (event) => {
      if (!menu.hidden && !menu.contains(event.target)) hide();
    });
    document.addEventListener("keydown", (event) => {
      if (!menu.hidden && event.key === "Escape") {
        event.preventDefault();
        const trigger = paneTrigger;
        hide();
        trigger?.focus();
      }
    });
    window.addEventListener("blur", hide);
    window.addEventListener("resize", hide);
  }

  function setupCommandPalette() {
    const dialog = $("command-palette");
    const input = $("palette-input");
    const list = $("palette-list");
    let filtered = [];
    let selected = 0;

    const getCommands = () => {
      const isBook = state.active?.kind === "notebook";
      const isPython = state.active?.kind === "python";
      const busy = !!state.active?.busy;
      const cell = isBook ? state.active.book.cells[state.active.selected] : null;
      return [
        {cat: "File", label: "New notebook", shortcut: "Ctrl+N", action: features.workspace.newNotebook},
        {cat: "File", label: "New Python file", action: features.workspace.newPythonFile},
        {cat: "File", label: "Open notebook…", shortcut: "Ctrl+O", action: () => features.workspace.choose("notebook")},
        {cat: "File", label: "Open Python file…", action: () => features.workspace.choose("python-file")},
        {cat: "File", label: "Open workspace folder…", action: () => features.workspace.choose("folder")},
        {cat: "File", label: isPython ? "Save file" : "Save notebook", shortcut: "Ctrl+S", disabled: !isBook && !isPython, action: () => features.workspace.saveNotebook(false)},
        {cat: "File", label: isPython ? "Save file as…" : "Save notebook as…", shortcut: "Ctrl+Shift+S", disabled: !isBook && !isPython, action: () => features.workspace.saveNotebook(true)},
        {cat: "File", label: "Close active tab", disabled: !state.active, action: () => features.workspace.closeTab(state.active)},
        {cat: "Cell", label: "Run current cell", shortcut: "Ctrl+Enter", disabled: !isBook || busy || cell?.cell_type !== "code", action: () => features.kernel.runCells([state.active.selected])},
        {cat: "Cell", label: "Run all cells", disabled: !isBook || busy, action: () => features.kernel.runCells(state.active.book.cells.map((_, i) => i))},
        {cat: "Cell", label: "Clear all notebook outputs", disabled: !features.cells.canClearOutputs(state.active), action: features.cells.clearAllOutputs},
        {cat: "Cell", label: "Add code cell below", disabled: !isBook, action: () => features.cells.addCell("code")},
        {cat: "Cell", label: "Add Markdown cell below", disabled: !isBook, action: () => features.cells.addCell("markdown")},
        {cat: "Cell", label: "Delete current cell", disabled: !isBook || busy || !cell, action: () => features.cells.removeCell(state.active.selected)},
        {cat: "Kernel", label: "Select Python interpreter / Conda env…", disabled: !isBook || busy, action: features.kernel.chooseKernel},
        {cat: "Kernel", label: "Interrupt kernel", disabled: !isBook || !busy, action: features.kernel.interruptKernel},
        {cat: "Kernel", label: "Restart kernel", disabled: !isBook || busy, action: () => features.kernel.restartKernel(state.active)},
        {cat: "Kernel", label: "Refresh Python environment", disabled: !isBook, action: () => features.kernel.loadEnvironment(state.active)},
        ...sidePanelCommands.map(command => ({...command, disabled: command.button.disabled})),
        {cat: "View", label: "Toggle Explorer", action: () => togglePanel("project")},
        {cat: "View", label: "Toggle Database", action: () => toggleInspectorPane("database")},
        {cat: "View", label: "Toggle Inspector", action: () => toggleInspectorPane("details")},
        {cat: "View", label: "Toggle Python packages", action: () => toggleInspectorPane("packages")},
        {cat: "View", label: "Toggle Jupyter variables", action: () => toggleInspectorPane("variables")},
        {cat: "View", label: "Toggle Python console", action: () => togglePanel("console")},
        {cat: "View", label: "Clear Python console", disabled: !isBook, action: () => { state.active.console = []; features.kernel.renderConsole(); }},
        {cat: "View", label: "Refresh Explorer", action: features.workspace.refreshProject},
        {cat: "View", label: "Reset panels", action: () => $("reset-layout").click()},
        {cat: "Preferences", label: "Open Settings", shortcut: "Ctrl+,", action: () => $("open-settings").click()},
        {cat: "Help", label: updates.label, disabled: updates.installing, action: updates.check},
      ];
    };

    const runSelected = () => {
      const cmd = filtered[selected];
      if (!cmd || cmd.disabled) return;
      dialog.close();
      cmd.action?.();
    };

    const render = () => {
      const q = input.value.trim().toLowerCase();
      const terms = q ? q.split(/\s+/) : [];
      filtered = getCommands().filter((cmd) => {
        if (!terms.length) return true;
        const hay = (cmd.cat + " " + cmd.label).toLowerCase();
        return terms.every((t) => hay.includes(t));
      });
      if (selected >= filtered.length) selected = Math.max(0, filtered.length - 1);
      list.replaceChildren();
      if (!filtered.length) {
        list.append(element("div", "empty", "No matching commands."));
        return;
      }
      filtered.forEach((cmd, index) => {
        const btn = element("button", "palette-item" + (index === selected ? " selected" : ""));
        btn.type = "button";
        btn.setAttribute("role", "option");
        btn.setAttribute("aria-selected", index === selected);
        btn.disabled = !!cmd.disabled;
        const left = element("span", "palette-item-left");
        left.append(element("span", "palette-cat", cmd.cat), element("span", "", cmd.label));
        btn.append(left);
        if (cmd.shortcut) btn.append(element("span", "context-shortcut", cmd.shortcut));
        btn.onmouseenter = () => {
          selected = index;
          for (const el of list.children) el.classList.remove("selected");
          btn.classList.add("selected");
        };
        btn.onclick = () => {
          selected = index;
          runSelected();
        };
        list.append(btn);
      });
      const activeEl = list.children[selected];
      if (activeEl) activeEl.scrollIntoView({block: "nearest"});
    };

    const open = () => {
      if (dialog.open) return;
      input.value = "";
      selected = 0;
      dialog.showModal();
      render();
      input.focus();
    };

    input.oninput = () => {
      selected = 0;
      render();
    };
    input.onkeydown = (event) => {
      if (event.key === "ArrowDown") {
        event.preventDefault();
        if (filtered.length) selected = (selected + 1) % filtered.length;
        render();
      } else if (event.key === "ArrowUp") {
        event.preventDefault();
        if (filtered.length) selected = (selected - 1 + filtered.length) % filtered.length;
        render();
      } else if (event.key === "Enter") {
        event.preventDefault();
        runSelected();
      }
    };
    dialog.addEventListener("click", (event) => {
      if (event.target === dialog) dialog.close();
    });
    document.addEventListener("keydown", (event) => {
      if ((event.ctrlKey || event.metaKey) && event.shiftKey && event.key.toLowerCase() === "p") {
        event.preventDefault();
        if (dialog.open) dialog.close();
        else if (!document.querySelector("dialog[open]")) open();
      }
    });
  }

  document.addEventListener("keydown", (event) => {
    if (document.querySelector("dialog[open]")) return;
    const cmd = event.ctrlKey || event.metaKey;
    const key = event.key.toLowerCase();
    if (cmd && event.shiftKey && !event.altKey && !event.isComposing) {
      const command = sidePanelCommands.find(command => command.code === event.code);
      if (command && !command.button.disabled) {
        event.preventDefault();
        event.stopPropagation();
        if (!event.repeat) command.action();
        return;
      }
    }
    if (cmd && ["s", "o", "n"].includes(key)) {
      event.preventDefault();
      if (key === "s") features.workspace.saveNotebook(event.shiftKey);
      if (key === "o") features.workspace.choose(event.shiftKey ? "folder" : "notebook");
      if (key === "n") features.workspace.newNotebook();
    }
    if (key !== "enter" || (!cmd && !event.shiftKey) || !event.target.closest(".cell") || state.active?.kind !== "notebook") return;
    event.preventDefault();
    // Handle notebook shortcuts before CodeMirror can edit the document.
    event.stopPropagation();
    const index = state.active.selected;
    const cell = state.active.book.cells[index];
    if (cell.cell_type === "code") features.kernel.runCells([index], event.shiftKey);
    if (cell.cell_type === "markdown" && !state.active.busy) {
      if (state.active.markdownEdit === index) features.cells.editMarkdown(index, false);
      if (event.shiftKey) {
        if (index + 1 < state.active.book.cells.length) features.cells.focusCell(index + 1);
        else features.cells.addCell("code", index);
      }
    }
  }, {capture: true});

  $("open-help").onclick = () => {
    const anchor = $("open-help").getBoundingClientRect();
    const menu = $("help-menu");
    menu.style.top = anchor.bottom + 4 + "px";
    menu.style.right = window.innerWidth - anchor.right + "px";
  };
  $("open-about").onclick = async () => {
    const version = $("about-version");
    $("help-menu").hidePopover();
    $("open-help").focus();
    version.textContent = "Loading version…";
    $("about-dialog").showModal();
    const value = await call("AppVersion").catch(() => "");
    version.textContent = value ? "Version " + value : "Version unavailable";
  };

  setupContextMenu();
  setupCommandPalette();
}
