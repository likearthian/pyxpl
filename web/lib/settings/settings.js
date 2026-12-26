import {$} from "../../components/dom.js";
import {call} from "../api/workbench.js";
import {report} from "../workbench/notifications.js";
import {setupAISettings} from "./ai-settings.js";

export function setupSettings(editor) {
  const ai = setupAISettings();
  const storageKey = "pyxpl:settings";
  const defaults = {
    theme: "dark",
    uiFont: "Inter",
    uiSize: 12,
    codeFont: "JetBrains Mono",
    codeSize: 12,
    lineHeight: 1.65,
    lineNumbers: true,
    wordWrap: false,
    tabSize: 4,
    completionKey: "Tab",
  };
  let settings = {...defaults};
  try {
    Object.assign(settings, JSON.parse(localStorage.getItem(storageKey) || "{}") || {});
  } catch {
    settings = {...defaults};
  }
  const fontFields = [
    {key: "uiFont", input: $("setting-ui-font"), property: "--ui-font-face"},
    {key: "codeFont", input: $("setting-code-font"), property: "--code-font-face"},
  ];
  const fontFamily = (value, fallback) => typeof value === "string" && value.trim() ? value.trim() : fallback;
  for (const {key} of fontFields) settings[key] = fontFamily(settings[key], defaults[key]);
  const selectFont = (key, input) => {
    const name = settings[key];
    const existing = Array.from(input.options).find((option) => option.value.toLowerCase() === name.toLowerCase());
    if (!existing) input.add(new Option(name, name));
    input.value = existing?.value ?? name;
  };
  const refreshFonts = async () => {
    const names = await call("InstalledFonts");
    names.sort((a, b) => a.localeCompare(b));
    for (const {key, input} of fontFields) {
      const seen = new Set([defaults[key].toLowerCase()]);
      const options = [new Option(defaults[key], defaults[key])];
      for (const name of names) {
        const normalized = name.toLowerCase();
        if (seen.has(normalized)) continue;
        seen.add(normalized);
        options.push(new Option(name, name));
      }
      input.replaceChildren(...options);
      selectFont(key, input);
    }
  };
  const persist = () => {
    try { localStorage.setItem(storageKey, JSON.stringify(settings)); } catch {}
  };
  const apply = () => {
    const root = document.documentElement;
    if (settings.theme === "dark") document.body.removeAttribute("data-theme");
    else document.body.setAttribute("data-theme", settings.theme);
    for (const {key, property} of fontFields) {
      if (settings[key] === defaults[key]) root.style.removeProperty(property);
      else root.style.setProperty(property, `"${CSS.escape(settings[key])}", "${defaults[key]}"`);
    }
    root.style.setProperty("--ui-font-size", settings.uiSize + "px");
    root.style.setProperty("--code-font-size", settings.codeSize + "px");
    root.style.setProperty("--code-line-height", String(settings.lineHeight));
    root.style.setProperty("--tab-size", String(settings.tabSize));
    document.body.classList.toggle("no-line-numbers", !settings.lineNumbers);
    document.body.classList.toggle("word-wrap", !!settings.wordWrap);
    editor.configure({
      lineNumbers: !!settings.lineNumbers,
      wordWrap: !!settings.wordWrap,
      tabSize: Number(settings.tabSize) || 4,
      completionKey: settings.completionKey === "Enter" ? "Enter" : "Tab",
    });
  };
  const syncForm = () => {
    $("setting-theme").value = settings.theme;
    for (const {key, input} of fontFields) selectFont(key, input);
    $("setting-ui-size").value = settings.uiSize;
    $("setting-ui-size-val").textContent = settings.uiSize + "px";
    $("setting-code-size").value = settings.codeSize;
    $("setting-code-size-val").textContent = settings.codeSize + "px";
    $("setting-line-height").value = settings.lineHeight;
    $("setting-line-height-val").textContent = Number(settings.lineHeight).toFixed(2);
    $("setting-line-numbers").checked = !!settings.lineNumbers;
    $("setting-word-wrap").checked = !!settings.wordWrap;
    $("setting-tab-size").value = String(settings.tabSize);
    $("setting-completion-key").value = settings.completionKey === "Enter" ? "Enter" : "Tab";
  };
  const update = (patch) => {
    Object.assign(settings, patch);
    apply();
    syncForm();
    persist();
  };

  $("setting-theme").onchange = (e) => update({theme: e.target.value});
  for (const {key, input} of fontFields) input.onchange = () => update({[key]: input.value});
  $("setting-ui-size").oninput = (e) => update({uiSize: Number(e.target.value)});
  $("setting-code-size").oninput = (e) => update({codeSize: Number(e.target.value)});
  $("setting-line-height").oninput = (e) => update({lineHeight: Number(e.target.value)});
  $("setting-line-numbers").onchange = (e) => update({lineNumbers: e.target.checked});
  $("setting-word-wrap").onchange = (e) => update({wordWrap: e.target.checked});
  $("setting-tab-size").onchange = (e) => update({tabSize: Number(e.target.value)});
  $("setting-completion-key").onchange = (e) => update({completionKey: e.target.value});
  $("reset-layout").onclick = () => {
    const wb = document.querySelector(".workbench");
    for (const prop of ["--explorer-size", "--inspector-size", "--console-size"]) wb.style.removeProperty(prop);
    $("inspector").style.removeProperty("--packages-size");
    try { localStorage.removeItem("pyxpl:panel-sizes"); } catch {}
    report("Panel sizes reset.");
  };
  $("reset-settings").onclick = () => {
    if ($("settings-ai-tab").getAttribute("aria-selected") === "true") ai.reset();
    else update({...defaults});
  };
  $("install-lsp").onclick = editor.installLSP;
  $("status-lsp").onclick = () => {
    if (!editor.lspAvailable) editor.installLSP();
    else {
      selectTab("editor");
      open();
    }
  };

  const tabs = Array.from(document.querySelectorAll("[data-settings-tab]"));
  const panels = Array.from(document.querySelectorAll("[data-settings-panel]"));
  const selectTab = (name) => {
    for (const tab of tabs) {
      const active = tab.dataset.settingsTab === name;
      tab.classList.toggle("active", active);
      tab.setAttribute("aria-selected", active);
    }
    for (const panel of panels) panel.hidden = panel.dataset.settingsPanel !== name;
    if (name === "ai") ai.refresh();
  };
  for (const tab of tabs) tab.onclick = () => selectTab(tab.dataset.settingsTab);

  const open = () => {
    syncForm();
    $("settings-dialog").showModal();
    if ($("settings-ai-tab").getAttribute("aria-selected") === "true") ai.refresh();
    refreshFonts().catch(() => {});
  };
  $("open-settings").onclick = open;
  document.addEventListener("keydown", (event) => {
    if ((event.ctrlKey || event.metaKey) && event.key === ",") {
      event.preventDefault();
      if (!document.querySelector("dialog[open]")) open();
    }
  });
  apply();
}
