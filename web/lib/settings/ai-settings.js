import {$} from "../../components/dom.js";
import {call} from "../api/workbench.js";
import {isKnownEffort, renderEffortOptions, renderModelOptions} from "./model-controls.js";

const storageKey = "pyxpl:ai-settings";
const providers = new Set(["", "openai", "opencode-go", "codex"]);
const effortKey = (provider, model) => JSON.stringify([provider, model]);

function readPreferences() {
  try {
    const saved = JSON.parse(localStorage.getItem(storageKey));
    if (saved && providers.has(saved.provider)) {
      const models = saved.models && typeof saved.models === "object" ? saved.models : {};
      const efforts = saved.efforts && typeof saved.efforts === "object" ? saved.efforts : {};
      return {provider: saved.provider, models, efforts};
    }
  } catch {}
  return {provider: "", models: {}, efforts: {}};
}

export function aiPreferences({provider: providerOverride, model: modelOverride} = {}) {
  const saved = readPreferences();
  const provider = providerOverride ?? saved.provider;
  const model = modelOverride ?? (typeof saved.models[provider] === "string" ? saved.models[provider] : "");
  const effort = saved.efforts[effortKey(provider, model)];
  return {provider, model, effort: isKnownEffort(effort) ? effort : ""};
}

export function setupAISettings() {
  const provider = $("setting-ai-provider");
  const model = $("setting-ai-model");
  const effort = $("setting-ai-effort");
  const modelStatus = $("setting-ai-model-status");
  const refreshModelsButton = $("setting-ai-model-refresh");
  const key = $("setting-ai-key");
  const status = $("setting-ai-key-status");
  const save = $("setting-ai-key-save");
  const remove = $("setting-ai-key-remove");
  let preferences = readPreferences();
  let busy = false;
  let credential = {};
  let catalog;
  let modelRequest = 0;

  function syncPreferences(clearUnavailableEffort = true) {
    provider.value = preferences.provider;
    const saved = preferences.models[preferences.provider];
    const selected = typeof saved === "string" ? saved : "";
    renderModelOptions(model, catalog, selected);
    const key = effortKey(preferences.provider, selected);
    const unavailable = renderEffortOptions(effort, catalog, selected, preferences.efforts[key]);
    if (clearUnavailableEffort && unavailable) {
      delete preferences.efforts[key];
      persist();
    }
  }

  async function refreshModels() {
    const request = ++modelRequest;
    catalog = undefined;
    syncPreferences();
    model.setAttribute("aria-busy", "true");
    refreshModelsButton.disabled = true;
    modelStatus.textContent = "Loading models…";
    try {
      const result = await call("AIModels", preferences.provider);
      if (request !== modelRequest) return;
      catalog = result;
      modelStatus.textContent = catalog.status || "";
      syncPreferences();
    } catch (error) {
      if (request === modelRequest) modelStatus.textContent = error?.message || String(error);
    } finally {
      if (request === modelRequest) {
        model.removeAttribute("aria-busy");
        refreshModelsButton.disabled = false;
      }
    }
  }

  function persist() {
    try {
      localStorage.setItem(storageKey, JSON.stringify(preferences));
    } catch {
      preferences = readPreferences();
      syncPreferences(false);
      modelStatus.textContent = "Could not save AI preferences.";
    }
  }

  function syncCredential() {
    $("setting-ai-key-controls").hidden = !credential.canSave;
    key.disabled = busy;
    save.disabled = busy || !key.value.trim();
    remove.hidden = !credential.saved;
    remove.disabled = busy;
  }

  async function refreshCredential(action) {
    if (busy) return;
    busy = true;
    syncCredential();
    status.textContent = "Checking API key…";
    try {
      if (action) {
        await action();
        if ($("settings-dialog").open && ["", "opencode-go"].includes(preferences.provider)) refreshModels();
      }
      credential = await call("OpenCodeGoKeyStatus");
      if (credential.saved) status.textContent = "Key saved in Windows Credential Manager.";
      else if (credential.environment) status.textContent = "Using OPENCODE_API_KEY from the environment.";
      else if (credential.canSave) status.textContent = "Enter a key to save it in Windows Credential Manager.";
      else status.textContent = "Set OPENCODE_API_KEY in the environment.";
    } catch (error) {
      status.textContent = error?.message || String(error);
    } finally {
      busy = false;
      syncCredential();
    }
  }

  provider.onchange = () => {
    preferences.provider = provider.value;
    persist();
    refreshModels();
  };
  model.onchange = () => {
    preferences.models[preferences.provider] = model.value.trim();
    persist();
    syncPreferences();
  };
  effort.onchange = () => {
    const key = effortKey(preferences.provider, model.value);
    if (effort.value) preferences.efforts[key] = effort.value;
    else delete preferences.efforts[key];
    persist();
  };
  refreshModelsButton.onclick = refreshModels;
  key.oninput = syncCredential;
  key.onkeydown = (event) => {
    if (event.key === "Enter") {
      event.preventDefault();
      if (!save.disabled) save.click();
    }
  };
  save.onclick = () => {
    const value = key.value.trim();
    key.value = "";
    if (value) refreshCredential(() => call("SaveOpenCodeGoKey", value));
  };
  remove.onclick = () => refreshCredential(() => call("RemoveOpenCodeGoKey"));
  $("settings-dialog").addEventListener("close", () => {
    key.value = "";
    syncCredential();
    modelRequest++;
  });

  return {
    refresh() {
      refreshModels();
      refreshCredential();
    },
    reset() {
      preferences = {provider: "", models: {}, efforts: {}};
      persist();
      refreshModels();
    },
  };
}
