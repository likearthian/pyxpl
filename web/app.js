import {icon} from "./components/dom.js";
import {setupDatabase} from "./lib/database/database.js";
import {createEditor} from "./lib/editor/editor.js";
import {createKernel} from "./lib/kernel/kernel.js";
import {createAIEdit} from "./lib/notebook/ai-edit.js";
import {createAITab} from "./lib/notebook/ai-tab.js";
import {createCells} from "./lib/notebook/cells.js";
import {setupLayout} from "./lib/settings/layout.js";
import {setupSettings} from "./lib/settings/settings.js";
import {setupCommands} from "./lib/workbench/commands.js";
import {setupUpdates} from "./lib/workbench/updates.js";
import {createWorkspace} from "./lib/workspace/workspace.js";

function render() {
  features.workspace.renderProject();
  features.workspace.renderTabs();
  features.workspace.renderDocument();
  features.kernel.renderInspector();
  features.kernel.renderConsole();
  updateStatus();
}

function updateStatus() {
  features.workspace.updateStatus();
  features.cells.updateStatus();
  features.aiEdit.updateStatus();
  features.aiTab.updateStatus();
  features.kernel.updateStatus();
}

const state = {
  active: null,
  projectNotebook: null,
  project: {path: "", name: "No workspace"},
};
const view = {render, updateStatus};
const features = {};
features.workspace = createWorkspace(state, features, view);
features.cells = createCells(state, features, view);
features.editor = createEditor(state, features);
features.kernel = createKernel(state, features, view);
features.aiEdit = createAIEdit(state, features);
features.aiTab = createAITab(state, features, view);

document.querySelectorAll("[data-icon]").forEach((node) => icon(node, node.dataset.icon));
features.cells.setup();
features.kernel.setup();
features.aiEdit.setup();
features.aiTab.setup();
setupLayout();
features.database = setupDatabase(state, features);
setupSettings(features.editor);
setupCommands(state, features, setupUpdates(features.workspace));
render();
features.editor.refreshLSPStatus();
features.workspace.setup();
