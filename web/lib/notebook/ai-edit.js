import {$, element} from "../../components/dom.js";
import {call} from "../api/workbench.js";
import {aiPreferences} from "../settings/ai-settings.js";
import {renderEffortOptions, renderModelOptions} from "../settings/model-controls.js";
import {sourceText} from "../text.js";
import {report} from "../workbench/notifications.js";
import {diffLines} from "./line-diff.js";
import {buildNotebookContext} from "./edit-context.js";

const cellTypes = new Set(["code", "markdown", "raw"]);
const normalize = (source) => source.replace(/\r\n?/g, "\n");

export function createAIEdit(state, features) {
  let target;
  let pending = false;
  let proposed;
  const provider = $("ai-edit-provider");
  const model = $("ai-edit-model");
  const effort = $("ai-edit-effort");

  function selectedCell() {
    const tab = state.active;
    return tab?.kind === "notebook" && !tab.busy ? tab.book.cells[tab.selected] : null;
  }

  function updateStatus() {
    $("ai-edit").disabled = pending || !cellTypes.has(selectedCell()?.cell_type);
  }

  function open() {
    const cell = selectedCell();
    if (!cellTypes.has(cell?.cell_type) || pending) return;
    target = {
      tab: state.active, cell, project: state.project, source: sourceText(cell.source),
      providers: new Map(),
    };
    proposed = undefined;
    $("ai-edit-form").reset();
    $("ai-edit-target").textContent = target.tab.name + " · Cell " + (target.tab.selected + 1);
    $("ai-edit-access").hidden = !target.project.path;
    $("ai-edit-files").checked = Boolean(target.project.path);
    $("ai-edit-status").textContent = "";
    $("ai-edit-preview").hidden = true;
    $("ai-edit-diff").replaceChildren();
    $("ai-edit-accept").hidden = true;
    provider.value = aiPreferences().provider;
    selectProvider();
    $("ai-edit-dialog").showModal();
  }

  function selectProvider() {
    if (!target || pending) return;
    let selection = target.providers.get(provider.value);
    if (!selection) {
      selection = {...aiPreferences({provider: provider.value}), efforts: new Map(), loading: true, status: "Loading models…"};
      target.providers.set(provider.value, selection);
      loadModels(target, selection);
    }
    target.selection = selection;
    renderProviderSelection(selection);
  }

  function renderProviderSelection(selection) {
    renderModelOptions(model, selection.catalog, selection.model);
    $("ai-edit-model-status").textContent = selection.status;
    syncModelControls();
  }

  function syncModelControls() {
    if (!target) return;
    const selection = target.selection;
    const saved = selection.efforts.get(model.value) ?? aiPreferences({provider: selection.provider, model: model.value}).effort;
    renderEffortOptions(effort, selection.catalog, model.value, saved, true);
    const locked = pending || selection.loading;
    provider.disabled = pending;
    effort.disabled ||= locked;
    model.disabled = locked;
    $("ai-edit-generate").disabled = locked;
  }

  async function loadModels(request, selection) {
    try {
      selection.catalog = await call("AIModels", selection.provider);
      selection.status = selection.catalog.status || "";
    } catch (error) {
      selection.status = error?.message || String(error);
    } finally {
      selection.loading = false;
      if (target === request && target.selection === selection) renderProviderSelection(selection);
    }
  }

  function current(request) {
    return request.tab === state.active && request.project === state.project &&
      request.cell === selectedCell() && request.source === sourceText(request.cell.source);
  }

  async function generate(event) {
    event.preventDefault();
    if (pending || !target || target.selection.loading) return;
    const instruction = $("ai-edit-instruction").value.trim();
    if (!instruction) return;
    const request = target;
    const status = $("ai-edit-status");
    if (!current(request)) {
      status.textContent = "The selected cell changed. Reopen AI Edit to use its current source.";
      return;
    }
    const project = $("ai-edit-files").checked ? request.project.path : "";
    const notebook = $("ai-edit-notebook").checked ? buildNotebookContext(request.tab.book.cells, request.tab.selected) : null;
    proposed = undefined;
    $("ai-edit-preview").hidden = true;
    $("ai-edit-accept").hidden = true;
    status.textContent = "Generating a proposed edit…";
    const modelID = model.value;
    const reasoningEffort = effort.value;
    pending = true;
    updateStatus();
    syncModelControls();
    $("ai-edit-instruction").disabled = true;
    $("ai-edit-files").disabled = true;
    $("ai-edit-notebook").disabled = true;
    try {
      const replacement = normalize(await call("SuggestCellEdit", instruction, request.cell.cell_type, request.source, project, request.selection.provider, modelID, reasoningEffort, notebook));
      if (target !== request) return;
      const original = normalize(request.source);
      if (replacement === original) {
        status.textContent = "The model proposed no changes.";
        return;
      }
      proposed = replacement;
      const diff = $("ai-edit-diff");
      const rows = diffLines(original, replacement).map(({kind, text}) =>
        element("div", "ai-diff-" + kind, {same: "  ", added: "+ ", removed: "− "}[kind] + text));
      diff.replaceChildren(...rows);
      $("ai-edit-preview").hidden = false;
      $("ai-edit-accept").hidden = false;
      status.textContent = "";
      diff.focus();
    } catch (error) {
      if (target === request) status.textContent = error?.message || String(error);
    } finally {
      pending = false;
      syncModelControls();
      $("ai-edit-instruction").disabled = false;
      $("ai-edit-files").disabled = false;
      $("ai-edit-notebook").disabled = false;
      updateStatus();
    }
  }

  function apply() {
    if (proposed === undefined || !target) return;
    if (!current(target)) {
      $("ai-edit-status").textContent = "The selected cell changed. Reopen AI Edit to generate a fresh diff.";
      $("ai-edit-accept").hidden = true;
      return;
    }
    const index = target.tab.selected;
    const selector = '.cell[data-index="' + index + '"] .cm-host';
    if (target.cell.cell_type === "markdown" && target.tab.markdownEdit !== index) {
      features.cells.editMarkdown(index, true);
    }
    const editor = $("document").querySelector(selector)?._cm;
    if (!editor || editor.getValue() !== normalize(target.source)) {
      $("ai-edit-status").textContent = "The editor changed. Reopen AI Edit to generate a fresh diff.";
      $("ai-edit-accept").hidden = true;
      return;
    }
    editor.replaceSource(proposed);
    $("ai-edit-dialog").close();
    features.cells.focusCell(index);
    report("Applied AI edit. Press Ctrl+Z to undo.");
  }

  function setup() {
    $("ai-edit").onclick = open;
    provider.onchange = selectProvider;
    model.onchange = () => {
      if (!target) return;
      target.selection.model = model.value;
      syncModelControls();
    };
    effort.onchange = () => target?.selection.efforts.set(model.value, effort.value);
    $("ai-edit-form").onsubmit = generate;
    $("ai-edit-cancel").onclick = () => $("ai-edit-dialog").close();
    $("ai-edit-accept").onclick = apply;
    $("ai-edit-form").addEventListener("input", () => {
      proposed = undefined;
      $("ai-edit-preview").hidden = true;
      $("ai-edit-accept").hidden = true;
    });
    $("ai-edit-dialog").addEventListener("close", () => { target = undefined; });
  }

  return {setup, updateStatus};
}
