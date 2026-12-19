import {$} from "../../components/dom.js";
import {call} from "../api/workbench.js";
import {handle, report} from "./notifications.js";

export function setupUpdates(workspace) {
  const checkLabel = "Check for Updates…";
  const restartLabel = "Restart to Update…";
  const installingLabel = "Installing Update…";
  const menuButton = $("check-updates");
  const aboutButton = $("about-check-updates");
  let label = checkLabel;
  let installing = false;

  function check() {
    if ($("help-menu").matches(":popover-open")) $("help-menu").hidePopover();
    if ($("about-dialog").open) $("about-dialog").close();
    return call("CheckForUpdates").catch(handle);
  }

  menuButton.onclick = check;
  aboutButton.onclick = check;
  window.mygo.on("pyxpl:update-changed", ({phase, version}) => {
    installing = phase === "installing";
    label = installing ? installingLabel : phase === "ready" ? restartLabel : checkLabel;
    for (const button of [menuButton, aboutButton]) {
      button.textContent = label;
      button.disabled = installing;
    }
    if (installing) report("Installing PyXPL " + version + "…");
    if (phase === "ready") report("PyXPL " + version + " is ready. Restart to finish updating.");
  });
  window.requestWorkbenchUpdateRestart = () => {
    const blocker = workspace.updateRestartBlocker();
    if (blocker) return report(blocker, true);
    return call("RestartToUpdate").catch(handle);
  };

  return {check, get label() { return label; }, get installing() { return installing; }};
}
