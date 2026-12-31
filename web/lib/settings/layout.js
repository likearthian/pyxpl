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

const panes = ["database", "details", "packages", "variables"];
const visiblePanes = () => panes.filter(name => !$(name + "-pane").hidden);
const stackKey = () => "pyxpl:stack:" + visiblePanes().join(",");

export function toggleInspectorPane(pane, setting) {
  const section = $(pane + "-pane");
  const visible = setting ?? section.hidden;
  if (visible === !section.hidden) return;
  section.hidden = !visible;
  syncInspector();
}

function syncInspector() {
  const open = visiblePanes();
  let sizes;
  try { sizes = JSON.parse(localStorage.getItem(stackKey())); } catch {}
  for (const name of panes) {
    const visible = open.includes(name);
    const button = $("toggle-" + name);
    button.classList.toggle("active", visible);
    button.setAttribute("aria-pressed", visible);
    const size = sizes?.[name];
    $(name + "-pane").style.flexGrow = Number.isFinite(size) && size > 0 ? size : 1;
    const divider = $("resize-" + name);
    if (divider) divider.hidden = !visible || name === open.at(-1);
  }
  $("inspector").hidden = !open.length;
  document.querySelector(".workbench").classList.toggle("no-inspector", !open.length);
}

function setupStack() {
  for (const name of panes) {
    $("toggle-" + name).onclick = () => toggleInspectorPane(name);
    $("hide-" + name).onclick = () => {
      toggleInspectorPane(name, false);
      $("toggle-" + name).focus();
    };
    if (name === panes.at(-1)) continue;
    const divider = document.createElement("div");
    divider.id = "resize-" + name;
    divider.className = "splitter horizontal";
    divider.setAttribute("role", "separator");
    divider.setAttribute("aria-label", "Resize " + $(name + "-heading").textContent);
    divider.title = "Drag to resize, double-click to balance panels";
    $(name + "-pane").after(divider);
    divider.ondblclick = () => {
      try { localStorage.removeItem(stackKey()); } catch {}
      syncInspector();
    };
    divider.onpointerdown = event => {
      if (event.button !== 0) return;
      event.preventDefault();
      const open = visiblePanes();
      const next = open[open.indexOf(name) + 1];
      const sizes = Object.fromEntries(open.map(key => [key, $(key + "-pane").getBoundingClientRect().height]));
      const top = sizes[name], bottom = sizes[next];
      const min = parseFloat(getComputedStyle($(name + "-pane")).minHeight);
      const apply = () => {
        for (const key of open) $(key + "-pane").style.flexGrow = sizes[key];
      };
      divider.setPointerCapture(event.pointerId);
      divider.classList.add("dragging");
      document.body.classList.add("resizing", "resizing-horizontal");
      let frame = 0;
      divider.onpointermove = move => {
        const dy = Math.max(min - top, Math.min(bottom - min, move.clientY - event.clientY));
        sizes[name] = top + dy;
        sizes[next] = bottom - dy;
        if (!frame) frame = requestAnimationFrame(() => { frame = 0; apply(); });
      };
      divider.onlostpointercapture = () => {
        cancelAnimationFrame(frame);
        apply();
        divider.onpointermove = divider.onlostpointercapture = null;
        divider.classList.remove("dragging");
        document.body.classList.remove("resizing", "resizing-horizontal");
        try { localStorage.setItem(stackKey(), JSON.stringify(sizes)); } catch {}
      };
    };
  }
  syncInspector();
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
  $("reset-layout").addEventListener("click", () => {
    saved = {};
    try {
      for (const key of Object.keys(localStorage)) {
        if (key.startsWith("pyxpl:stack:")) localStorage.removeItem(key);
      }
    } catch {}
    syncInspector();
  });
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
      const [min, max] = h.bounds();
      // Resize the viewport live without recalculating every column on each frame.
      const tables = [];
      if (h.axis === "vertical") {
        tables.push(...$("editor-scroll").querySelectorAll(".output-table"));
        if (h.key === "inspector") tables.push(...inspector.querySelectorAll(".inspection-table"));
      }
      const widths = tables.map(table => table.getBoundingClientRect().width);
      tables.forEach((table, i) => {
        if (widths[i]) table.style.width = widths[i] + "px";
      });
      let current = initial;
      let pending = initial;
      let raf = 0;

      const apply = () => {
        raf = 0;
        if (current !== pending) {
          current = pending;
          h.target.style.setProperty(h.prop, current + "px");
        }
      };

      const onMove = (moveEvent) => {
        pending = clamp(initial + h.delta(moveEvent.clientX - startX, moveEvent.clientY - startY), min, max);
        if (!raf) raf = requestAnimationFrame(apply);
      };

      const onEnd = () => {
        if (raf) cancelAnimationFrame(raf);
        apply();
        tables.forEach(table => table.style.removeProperty("width"));
        el.classList.remove("dragging");
        document.body.classList.remove("resizing", "resizing-vertical", "resizing-horizontal");
        el.removeEventListener("pointermove", onMove);
        el.removeEventListener("pointerup", onEnd);
        el.removeEventListener("pointercancel", onEnd);
        el.removeEventListener("lostpointercapture", onEnd);
        if (pending !== initial) {
          saved[h.key] = pending;
          persist();
        }
      };

      el.addEventListener("pointermove", onMove);
      el.addEventListener("pointerup", onEnd);
      el.addEventListener("pointercancel", onEnd);
      el.addEventListener("lostpointercapture", onEnd);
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
  setupStack();
  $("hide-console").onclick = () => togglePanel("console", false);
}
