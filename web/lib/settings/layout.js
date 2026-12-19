import {$, icon} from "../../components/dom.js";
import {handle} from "../workbench/notifications.js";

export function togglePanel(panel, setting) {
  const section = $(panel);
  const visible = setting ?? section.hidden;
  section.hidden = !visible;
  document.querySelector(".workbench").classList.toggle("no-" + panel, !visible);
  const button = $("toggle-" + panel);
  button.classList.toggle("active", visible);
  button.setAttribute("aria-pressed", visible);
}

export function toggleInspectorPane(pane, setting) {
  const section = $(pane + "-pane");
  const visible = setting ?? section.hidden;
  section.hidden = !visible;
  const inspector = $("inspector");
  inspector.classList.toggle("no-" + pane, !visible);
  const button = $("toggle-" + pane);
  button.classList.toggle("active", visible);
  button.setAttribute("aria-pressed", visible);
  const anyVisible = !$("packages-pane").hidden || !$("variables-pane").hidden;
  inspector.hidden = !anyVisible;
  document.querySelector(".workbench").classList.toggle("no-inspector", !anyVisible);
}

function setupResizers() {
  const workbench = document.querySelector(".workbench");
  const inspector = $("inspector");
  const storageKey = "pyxpl:panel-sizes";
  let saved = {};
  try {
    saved = JSON.parse(localStorage.getItem(storageKey) || "{}") || {};
  } catch {
    saved = {};
  }
  const persist = () => {
    try { localStorage.setItem(storageKey, JSON.stringify(saved)); } catch {}
  };
  const clamp = (value, min, max) => Math.round(Math.max(min, Math.min(max, value)));

  const handles = [
    {
      id: "resize-project",
      key: "project",
      target: workbench,
      prop: "--explorer-size",
      axis: "vertical",
      startSize: () => $("project").getBoundingClientRect().width,
      delta: (dx) => dx,
      bounds: () => {
        const wb = workbench.getBoundingClientRect().width;
        const insp = inspector.hidden ? 0 : inspector.getBoundingClientRect().width;
        return [140, Math.max(140, wb - insp - 280)];
      },
    },
    {
      id: "resize-inspector",
      key: "inspector",
      target: workbench,
      prop: "--inspector-size",
      axis: "vertical",
      startSize: () => inspector.getBoundingClientRect().width,
      delta: (dx) => -dx,
      bounds: () => {
        const wb = workbench.getBoundingClientRect().width;
        const proj = $("project").hidden ? 0 : $("project").getBoundingClientRect().width;
        return [160, Math.max(160, wb - proj - 280)];
      },
    },
    {
      id: "resize-console",
      key: "console",
      target: workbench,
      prop: "--console-size",
      axis: "horizontal",
      startSize: () => $("console").getBoundingClientRect().height,
      delta: (_dx, dy) => -dy,
      bounds: () => {
        const wb = workbench.getBoundingClientRect().height;
        return [90, Math.max(90, wb - 160)];
      },
    },
    {
      id: "resize-packages",
      key: "packages",
      target: inspector,
      prop: "--packages-size",
      axis: "horizontal",
      startSize: () => inspector.firstElementChild.getBoundingClientRect().height,
      delta: (_dx, dy) => dy,
      bounds: () => {
        const h = inspector.getBoundingClientRect().height;
        return [90, Math.max(90, h - 96)];
      },
    },
  ];

  for (const h of handles) {
    if (typeof saved[h.key] === "number" && Number.isFinite(saved[h.key])) {
      h.target.style.setProperty(h.prop, saved[h.key] + "px");
    }
    const el = $(h.id);
    if (!el) continue;

    el.addEventListener("dblclick", () => {
      h.target.style.removeProperty(h.prop);
      delete saved[h.key];
      persist();
    });

    el.addEventListener("pointerdown", (event) => {
      if (event.button !== 0) return;
      event.preventDefault();
      el.setPointerCapture(event.pointerId);
      el.classList.add("dragging");
      document.body.classList.add("resizing", "resizing-" + h.axis);

      const startX = event.clientX;
      const startY = event.clientY;
      const initial = h.startSize();
      let current = initial;

      const onMove = (moveEvent) => {
        const [min, max] = h.bounds();
        current = clamp(initial + h.delta(moveEvent.clientX - startX, moveEvent.clientY - startY), min, max);
        h.target.style.setProperty(h.prop, current + "px");
      };

      const onEnd = () => {
        el.classList.remove("dragging");
        document.body.classList.remove("resizing", "resizing-vertical", "resizing-horizontal");
        el.removeEventListener("pointermove", onMove);
        el.removeEventListener("pointerup", onEnd);
        el.removeEventListener("pointercancel", onEnd);
        if (current !== initial) {
          saved[h.key] = current;
          persist();
        }
      };

      el.addEventListener("pointermove", onMove);
      el.addEventListener("pointerup", onEnd);
      el.addEventListener("pointercancel", onEnd);
    });
  }
}

function setupWindowChrome() {
  const mygo = window.mygo;
  if (mygo.platform !== "win32") return;
  const controls = mygo.window;
  const maximize = $("window-maximize");
  function showMaximized(maximized) {
    const action = maximized ? "Restore" : "Maximize";
    maximize.title = action;
    maximize.setAttribute("aria-label", action + " window");
    icon(maximize, maximized ? "restore" : "maximize");
  }
  $("window-minimize").onclick = () => controls.minimize().catch(handle);
  maximize.onclick = () => controls.toggleMaximize().catch(handle);
  $("window-close").onclick = () => controls.close().catch(handle);
  mygo.on("pyxpl:maximized", showMaximized);
  controls.isMaximized().then(showMaximized).catch(handle);
  document.body.classList.add("custom-chrome");
  $("window-controls").hidden = false;
}

export function setupLayout() {
  setupWindowChrome();
  setupResizers();
  $("hide-project").onclick = () => {
    togglePanel("project", false);
    $("toggle-project").focus();
  };

  for (const panel of ["project", "console"]) $("toggle-" + panel).onclick = () => togglePanel(panel);
  for (const pane of ["packages", "variables"]) {
    $("toggle-" + pane).onclick = () => toggleInspectorPane(pane);
    $("hide-" + pane).onclick = () => toggleInspectorPane(pane, false);
  }
  $("hide-console").onclick = () => togglePanel("console", false);
}
