import {$, element, icon} from "../../components/dom.js";
import {call} from "../api/workbench.js";

export function setupWSLFolderPicker(openFolder) {
  const dialog = $("wsl-folder-dialog");
  const distribution = $("wsl-distribution");
  const path = $("wsl-folder-path");
  const list = $("wsl-folder-list");
  const up = $("wsl-folder-up");
  const homeButton = $("wsl-folder-home");
  const status = $("wsl-folder-status");
  const submit = $("wsl-folder-open");

  let generation = 0;
  let current = "";
  let home = "";
  let busy = false;

  function sync() {
    path.textContent = current;
    up.disabled = busy || !current || current === "/";
    homeButton.disabled = busy || !home || current === home;
    submit.disabled = busy || !current;
    list.inert = busy;
  }

  function begin(message) {
    busy = true;
    status.textContent = message;
    sync();
    return ++generation;
  }

  function isCurrent(request) {
    return dialog.open && request === generation;
  }

  function end(request) {
    if (!isCurrent(request)) return;
    busy = false;
    sync();
  }

  async function browse(folder, request, focus = false) {
    try {
      const folders = await call("WSLFolders", distribution.value, folder);
      if (!isCurrent(request)) return;
      current = folder;
      const buttons = folders.map((name) => {
        const button = element("button", "kernel-option wsl-directory");
        button.type = "button";
        button.append(icon(element("span"), "folder"), element("span", "", name));
        button.onclick = () => navigate((folder === "/" ? "" : folder) + "/" + name, true);
        return button;
      });
      list.replaceChildren(...(buttons.length ? buttons : [element("div", "empty", "No subfolders.")]));
      status.textContent = "";
      end(request);
      if (focus) (buttons[0] || up).focus();
    } catch (error) {
      if (isCurrent(request)) status.textContent = error?.message || String(error);
      end(request);
    }
  }

  function navigate(folder, focus = false) {
    if (!busy) browse(folder, begin("Loading folders…"), focus);
  }

  async function loadDistribution() {
    current = home = "";
    list.replaceChildren();
    const request = begin("Finding the Linux home folder…");
    try {
      const folder = await call("WSLHome", distribution.value);
      if (!isCurrent(request)) return;
      home = folder;
    } catch {
      if (!isCurrent(request)) return;
    }
    await browse(home || "/", request);
  }

  distribution.onchange = loadDistribution;
  up.onclick = () => navigate(current.slice(0, current.lastIndexOf("/")) || "/");
  homeButton.onclick = () => navigate(home);
  $("wsl-folder-cancel").onclick = () => dialog.close();
  dialog.addEventListener("close", () => { generation++; });
  $("wsl-folder-form").onsubmit = async (event) => {
    event.preventDefault();
    if (submit.disabled) return;
    const request = begin("Opening WSL folder…");
    distribution.disabled = true;
    try {
      const folder = await call("WSLFolder", distribution.value, current);
      if (isCurrent(request) && await openFolder(folder, () => isCurrent(request))) dialog.close();
      else if (isCurrent(request)) status.textContent = "";
    } catch (error) {
      if (isCurrent(request)) status.textContent = error?.message || String(error);
    } finally {
      if (isCurrent(request)) distribution.disabled = false;
      end(request);
    }
  };

  return async function open() {
    current = home = "";
    distribution.replaceChildren();
    distribution.disabled = false;
    list.replaceChildren();
    dialog.showModal();
    const request = begin("Finding installed WSL distributions…");
    try {
      const names = await call("WSLDistributions");
      if (!isCurrent(request)) return;
      if (!names?.length) {
        status.textContent = "No WSL distributions are installed.";
        return;
      }
      distribution.replaceChildren(...names.map((name) => new Option(name, name)));
      await loadDistribution();
    } catch (error) {
      if (isCurrent(request)) status.textContent = error?.message || String(error);
    } finally {
      end(request);
    }
  };
}
