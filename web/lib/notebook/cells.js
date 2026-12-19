import {$, element, icon, iconButton} from "../../components/dom.js";
import {markdown} from "../../components/markdown.js";
import {renderOutputs} from "../../components/notebook-output.js";
import {sourceText} from "../text.js";
import {handle, report} from "../workbench/notifications.js";
import {newCell} from "./model.js";

export function createCells(state, features, view) {
  function selectCell(index) {
    if (state.active?.kind !== "notebook" || !state.active.book.cells[index]) return;
    state.active.selected = index;
    document.querySelectorAll(".cell").forEach((card) => card.classList.toggle("selected", Number(card.dataset.index) === index));
    view.updateStatus();
  }

  function focusCell(index, inside = true) {
    selectCell(index);
    const card = $("document").querySelector('.cell[data-index="' + index + '"]');
    if (!card) return;
    card.scrollIntoView({block: "nearest"});
    if (inside) {
      const cmHost = card.querySelector(".cm-host");
      if (cmHost?._cm) {
        cmHost._cm.focus();
        return;
      }
    }
    const field = inside ? card.querySelector("textarea") || card : card;
    field.focus({preventScroll: true});
  }

  function addCell(kind, after = state.active?.selected ?? -1) {
    if (state.active?.kind !== "notebook" || state.active.busy) return;
    const index = Math.min(after + 1, state.active.book.cells.length);
    const cell = newCell(kind);
    if (state.active.book.nbformat_minor < 5) delete cell.id;
    state.active.book.cells.splice(index, 0, cell);
    state.active.selected = index;
    state.active.markdownEdit = kind === "markdown" ? index : -1;
    features.workspace.edit(state.active);
    features.workspace.renderDocument();
    focusCell(index);
  }

  function moveCell(index, direction) {
    const target = index + direction;
    const cells = state.active.book.cells;
    if (state.active.busy || target < 0 || target >= cells.length) return;
    [cells[index], cells[target]] = [cells[target], cells[index]];
    state.active.selected = target;
    if (state.active.markdownEdit === index) state.active.markdownEdit = target;
    else if (state.active.markdownEdit === target) state.active.markdownEdit = index;
    features.workspace.edit(state.active);
    features.workspace.renderDocument();
    focusCell(target, false);
  }

  function removeCell(index) {
    if (state.active.busy) return;
    state.active.book.cells.splice(index, 1);
    state.active.selected = Math.max(0, Math.min(index, state.active.book.cells.length - 1));
    state.active.markdownEdit = -1;
    features.workspace.edit(state.active);
    features.workspace.renderDocument();
    focusCell(state.active.selected, false);
  }

  function editMarkdown(index, editing) {
    state.active.markdownEdit = editing ? index : -1;
    const card = $("document").querySelector('.cell[data-index="' + index + '"]');
    card.replaceWith(renderCell(state.active.book.cells[index], index));
    focusCell(index, editing);
  }

  function renderCell(cell, index) {
    const card = element("article", "cell" + (state.active.selected === index ? " selected" : "") + (state.active.runningCell === index ? " running" : ""));
    card.dataset.index = index;
    card.tabIndex = 0;
    const isCode = cell.cell_type === "code";
    card.setAttribute("aria-label", "Cell " + (index + 1) + ", " + cell.cell_type);
    card.addEventListener("focusin", () => selectCell(index));
    card.addEventListener("click", () => selectCell(index));
    const top = element("div", "cell-head");
    if (isCode) card.append(iconButton("play", "Run cell (Ctrl+Enter)", () => features.kernel.runCells([index]), "cell-run"));
    else top.append(icon(element("span"), "file"));
    top.append(element("span", "cell-kind", isCode ? "Python" : cell.cell_type === "markdown" ? "Markdown" : cell.cell_type));
    top.append(element("div", "spacer"));
    if (isCode) {
      const running = element("span", "cell-running");
      running.append(element("span", "spinner"), document.createTextNode("Running…"));
      top.append(running, element("span", "cell-count", cell.execution_count == null ? "[ ]" : "[" + cell.execution_count + "]"));
    }
    if (cell.cell_type === "markdown") top.append(iconButton("edit", state.active.markdownEdit === index ? "Render Markdown" : "Edit Markdown", () => editMarkdown(index, state.active.markdownEdit !== index)));
    const up = iconButton("up", "Move cell up", () => moveCell(index, -1));
    const down = iconButton("down", "Move cell down", () => moveCell(index, 1));
    up.disabled = index === 0;
    down.disabled = index === state.active.book.cells.length - 1;
    top.append(up, down, iconButton("trash", "Delete cell", () => removeCell(index)));
    const surface = element("div", "cell-surface");
    card.append(surface);
    surface.append(top);
    if (isCode) {
      surface.append(features.editor.codeEditor(cell, index));
      card.append(renderOutputs(cell.outputs));
    } else if (cell.cell_type === "markdown" && state.active.markdownEdit !== index) {
      const rendered = markdown(sourceText(cell.source));
      rendered.ondblclick = () => editMarkdown(index, true);
      surface.append(rendered);
    } else {
      const field = element("textarea", "markdown-edit");
      field.value = sourceText(cell.source);
      field.setAttribute("aria-label", cell.cell_type + " source for cell " + (index + 1));
      field.oninput = () => { cell.source = field.value; features.workspace.edit(state.active); };
      surface.append(field);
    }
    const insert = element("div", "cell-insert");
    insert.setAttribute("role", "group");
    insert.setAttribute("aria-label", "Insert below cell " + (index + 1));
    for (const [kind, label] of [["code", "Code"], ["markdown", "Markdown"]]) {
      const button = element("button", "", "+ " + label);
      button.type = "button";
      button.disabled = state.active.busy;
      button.setAttribute("aria-label", "Add " + label + " cell below");
      button.onclick = (event) => {
        event.stopPropagation();
        addCell(kind, index);
      };
      insert.append(button);
    }
    card.append(insert);
    return card;
  }

  function updateCellOutput(tab, index) {
    if (tab !== state.active) return;
    const card = $("document").querySelector('.cell[data-index="' + index + '"]');
    const cell = tab.book.cells[index];
    if (!card) return;
    card.querySelector(".cell-output").replaceWith(renderOutputs(cell.outputs));
    card.querySelector(".cell-count").textContent = cell.execution_count == null ? "[ ]" : "[" + cell.execution_count + "]";
  }

  function canClearOutputs(tab) {
    return tab?.kind === "notebook" && !tab.busy &&
      tab.book.cells.some((cell) => cell.cell_type === "code" && cell.outputs?.length);
  }

  function clearAllOutputs() {
    const tab = state.active;
    if (!canClearOutputs(tab)) return;
    tab.book.cells.forEach((cell, index) => {
      if (cell.cell_type !== "code" || !cell.outputs?.length) return;
      cell.outputs = [];
      updateCellOutput(tab, index);
    });
    features.workspace.edit(tab);
    report("Cleared all notebook outputs.");
  }

  function updateStatus() {
    const tab = state.active;
    const notebook = tab?.kind === "notebook";
    const editable = notebook && !tab.busy;
    $("add-code").disabled = !editable;
    $("add-markdown").disabled = !editable;
    $("clear-outputs").disabled = !canClearOutputs(tab);
    $("status-cell").textContent = notebook && tab.book.cells.length ? "Cell " + (tab.selected + 1) + " of " + tab.book.cells.length : "";
    for (const button of document.querySelectorAll(".cell-run, .cell-insert button")) button.disabled = !editable;
  }

  function setup() {
    $("copy-output-value").onclick = async () => {
      try {
        await navigator.clipboard.writeText($("output-value-text").textContent);
        report("Copied cell value.");
      } catch (error) {
        handle(error);
      }
    };

    $("add-code").onclick = () => addCell("code");
    $("add-markdown").onclick = () => addCell("markdown");

    $("clear-outputs").onclick = clearAllOutputs;
  }

  return {
    addCell, canClearOutputs, clearAllOutputs, editMarkdown, focusCell, moveCell,
    removeCell, renderCell, selectCell, setup, updateCellOutput, updateStatus,
  };
}
