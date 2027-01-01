import {$, element, icon} from "../../components/dom.js";
import {handle, report} from "../workbench/notifications.js";

export function togglePanel(panel, setting) {
  if (panel === "project") return toggleInspectorPane(panel, setting);
  setConsoleVisible(setting ?? $("console").hidden);
  savePaneLayout();
}

function setConsoleVisible(visible) {
  $("console").hidden = !visible;
  document.querySelector(".workbench").classList.toggle("no-console", !visible);
  const button = $("toggle-console");
  button.classList.toggle("active", visible);
  button.setAttribute("aria-pressed", visible);
}

const paneDefaults = {
  project: {side: "left", open: true},
  database: {side: "right", open: false},
  details: {side: "right", open: true},
  packages: {side: "right", open: true},
  variables: {side: "right", open: true},
};
const panes = Object.keys(paneDefaults);
const sides = ["left", "right"];
const paneOrder = {left: [], right: []};
const collapsedSides = new Set();
const paneLayoutKey = "pyxpl:pane-layout";
const legacyPaneSidesKey = "pyxpl:pane-sides";
const paneElement = name => $(name === "project" ? name : name + "-pane");
const paneSide = name => paneOrder.left.includes(name) ? "left" : "right";
const visiblePanes = side => paneOrder[side].filter(name => !paneElement(name).hidden);
const stackKey = open => "pyxpl:stack:" + panes.filter(name => open.includes(name)).join(",");
const otherSide = side => side === "left" ? "right" : "left";

function savePaneLayout() {
  const openPanes = Object.fromEntries(panes.map(name => [name, !paneElement(name).hidden]));
  try {
    localStorage.setItem(paneLayoutKey, JSON.stringify({
      ...paneOrder,
      openPanes,
      collapsedSides: [...collapsedSides],
      consoleVisible: !$("console").hidden,
    }));
  } catch {}
}

function restorePaneLayout() {
  let saved, previousSides;
  try {
    saved = JSON.parse(localStorage.getItem(paneLayoutKey));
    previousSides = JSON.parse(localStorage.getItem(legacyPaneSidesKey));
  } catch {}
  applyPaneLayout(saved, previousSides);
}

function applyPaneLayout(saved, previousSides) {
  const remaining = new Set(panes);
  for (const side of sides) {
    paneOrder[side] = Array.isArray(saved?.[side]) ? saved[side].filter(name => remaining.delete(name)) : [];
  }
  for (const name of remaining) {
    const previousSide = previousSides?.[name];
    const side = sides.includes(previousSide) ? previousSide : paneDefaults[name].side;
    paneOrder[side].push(name);
  }
  for (const name of panes) {
    const visible = saved?.openPanes?.[name];
    paneElement(name).hidden = !(typeof visible === "boolean" ? visible : paneDefaults[name].open);
  }
  collapsedSides.clear();
  if (Array.isArray(saved?.collapsedSides)) {
    for (const side of sides) {
      if (saved.collapsedSides.includes(side)) collapsedSides.add(side);
    }
  }
  setConsoleVisible(saved?.consoleVisible !== false);
}

function toggleSidePanel(side) {
  const stack = $("side-" + side);
  if (!stack.hidden) {
    if (stack.contains(document.activeElement)) $("toggle-" + side + "-panel").focus();
    collapsedSides.add(side);
  } else {
    collapsedSides.delete(side);
    if (!visiblePanes(side).length) {
      const assigned = paneOrder[side];
      const preferred = side === "left" ? "project" : "details";
      const pane = assigned.includes(preferred) ? preferred : assigned[0];
      if (pane) paneElement(pane).hidden = false;
    }
  }
  syncSide(side);
  savePaneLayout();
}

function placePane(name, side, before) {
  const pane = paneElement(name);
  const stack = $("side-" + side);
  const rail = $("activity-" + side);
  stack.insertBefore(pane, before ? paneElement(before) : null);
  pane.after($("resize-" + name));
  rail.insertBefore($("toggle-" + name), before ? $("toggle-" + before) : rail.querySelector(".spacer"));
}

function movePane(name, side, before = null) {
  const from = paneSide(name);
  const source = paneOrder[from];
  const index = source.indexOf(name);
  if (from === side && before === (source[index + 1] ?? null)) return;
  source.splice(index, 1);
  const destination = paneOrder[side];
  destination.splice(before ? destination.indexOf(before) : destination.length, 0, name);
  placePane(name, side, before);
  if (!paneElement(name).hidden) collapsedSides.delete(side);
  syncSide(side);
  if (from !== side) syncSide(from);
  savePaneLayout();
}

export function paneMoveAction(name) {
  const side = otherSide(paneSide(name));
  return {
    label: "Move to " + side + " side",
    action: () => {
      movePane(name, side);
      $("toggle-" + name).focus();
    },
  };
}

export function toggleInspectorPane(pane, setting) {
  const section = paneElement(pane);
  const side = paneSide(pane);
  const collapsed = collapsedSides.has(side);
  const visible = setting ?? (section.hidden || collapsed);
  if (visible === !section.hidden && !(visible && collapsed)) return;
  if (visible) collapsedSides.delete(side);
  section.hidden = !visible;
  syncSide(side);
  savePaneLayout();
}

function syncSide(side) {
  const assigned = paneOrder[side];
  const open = visiblePanes(side);
  const collapsed = collapsedSides.has(side);
  let sizes;
  try { sizes = JSON.parse(localStorage.getItem(stackKey(open))); } catch {}
  for (const name of assigned) {
    const visible = open.includes(name);
    const button = $("toggle-" + name);
    button.classList.toggle("active", visible && !collapsed);
    button.setAttribute("aria-pressed", visible && !collapsed);
    const size = sizes?.[name];
    paneElement(name).style.flexGrow = Number.isFinite(size) && size > 0 ? size : 1;
    $("resize-" + name).hidden = !visible || name === open.at(-1);
  }
  const hidden = collapsed || !open.length;
  $("side-" + side).hidden = hidden;
  $("resize-" + side).hidden = hidden;
  const button = $("toggle-" + side + "-panel");
  button.disabled = !assigned.length;
  button.setAttribute("aria-pressed", !hidden);
}

function arrangeSidePanels() {
  for (const side of sides) {
    for (const name of paneOrder[side]) placePane(name, side);
    syncSide(side);
  }
}

function setupSidePanels() {
  restorePaneLayout();
  for (const name of panes) {
    const toggle = $("toggle-" + name);
    toggle.dataset.dockPane = name;
    toggle.setAttribute("aria-controls", paneElement(name).id);
    toggle.setAttribute("aria-haspopup", "menu");
    toggle.onclick = () => toggleInspectorPane(name);
    $("hide-" + name).onclick = () => {
      toggleInspectorPane(name, false);
      toggle.focus();
    };
    const divider = document.createElement("div");
    divider.id = "resize-" + name;
    divider.className = "splitter horizontal";
    divider.setAttribute("role", "separator");
    divider.setAttribute("aria-label", "Resize " + $(name + "-heading").textContent);
    divider.title = "Drag to resize, double-click to balance panels";
    paneElement(name).after(divider);
    divider.ondblclick = () => {
      const side = paneSide(name);
      try { localStorage.removeItem(stackKey(visiblePanes(side))); } catch {}
      syncSide(side);
    };
    divider.onpointerdown = event => {
      if (event.button !== 0) return;
      event.preventDefault();
      const open = visiblePanes(paneSide(name));
      const next = open[open.indexOf(name) + 1];
      const sizes = Object.fromEntries(open.map(key => [key, paneElement(key).getBoundingClientRect().height]));
      const top = sizes[name], bottom = sizes[next];
      const min = parseFloat(getComputedStyle(paneElement(name)).minHeight);
      const apply = () => {
        for (const key of open) paneElement(key).style.flexGrow = sizes[key];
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
        try { localStorage.setItem(stackKey(open), JSON.stringify(sizes)); } catch {}
      };
    };
  }
  for (const side of sides) {
    $("toggle-" + side + "-panel").onclick = () => toggleSidePanel(side);
  }
  arrangeSidePanels();
  setupPaneDragging();
}

function setupPaneDragging() {
  const workbench = document.querySelector(".workbench");
  const marker = element("div", "pane-drop-marker");
  marker.hidden = true;
  workbench.append(marker);
  let dragged = null;
  let highlightedRail = null;

  function clearPreview() {
    marker.hidden = true;
    highlightedRail?.classList.remove("pane-drop-target");
    highlightedRail = null;
  }

  function finishDrag() {
    clearPreview();
    dragged = null;
    workbench.classList.remove("docking-pane");
  }

  function dropPosition(event) {
    const side = event.target.closest("[data-panel-side]")?.dataset.panelSide;
    if (!dragged || !side) return null;
    const stack = $("side-" + side);
    const candidates = stack.hidden ? [] : visiblePanes(side).filter(name => name !== dragged);
    const before = candidates.find(name => {
      const rect = paneElement(name).getBoundingClientRect();
      return event.clientY < rect.top + rect.height / 2;
    });
    return {side, before, stack, last: candidates.at(-1)};
  }

  for (const side of sides) {
    for (const prefix of ["side-", "activity-", "resize-"]) {
      $(prefix + side).dataset.panelSide = side;
    }
  }
  for (const name of panes) {
    const header = paneElement(name).querySelector(".pane-title");
    header.draggable = true;
    header.title = "Drag to reorder or move to the other side";
    header.addEventListener("pointerdown", event => {
      header.draggable = !event.target.closest("button");
    });
    header.addEventListener("dragstart", event => {
      if (event.target !== header) return;
      event.dataTransfer.setData("application/x-pyxpl-pane", name);
      event.dataTransfer.effectAllowed = "move";
      dragged = name;
      workbench.classList.add("docking-pane");
    });
    header.addEventListener("dragend", finishDrag);
  }

  workbench.addEventListener("dragover", event => {
    const position = dropPosition(event);
    clearPreview();
    if (!position) return;
    event.preventDefault();
    event.dataTransfer.dropEffect = "move";
    const {side, before, stack, last} = position;
    if (stack.hidden) {
      highlightedRail = $("activity-" + side);
      highlightedRail.classList.add("pane-drop-target");
      return;
    }
    const rect = stack.getBoundingClientRect();
    const y = before ? paneElement(before).getBoundingClientRect().top
      : last ? paneElement(last).getBoundingClientRect().bottom : rect.top;
    marker.style.left = rect.left + "px";
    marker.style.width = stack.clientWidth + "px";
    marker.style.top = Math.max(rect.top, Math.min(y, rect.bottom - 3)) + "px";
    marker.hidden = false;
  });
  workbench.addEventListener("dragleave", event => {
    if (!workbench.contains(event.relatedTarget)) clearPreview();
  });
  workbench.addEventListener("drop", event => {
    const position = dropPosition(event);
    if (!position) return;
    event.preventDefault();
    const name = dragged;
    finishDrag();
    movePane(name, position.side, position.before);
  });
}

function setupResizers() {
  const workbench = document.querySelector(".workbench");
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
    {side: "left", key: "project", prop: "--explorer-size", min: 140, direction: 1},
    {side: "right", key: "inspector", prop: "--inspector-size", min: 160, direction: -1},
  ].map(({side, key, prop, min, direction}) => ({
    id: "resize-" + side,
    key,
    prop,
    stack: $("side-" + side),
    axis: "vertical",
    startSize: () => $("side-" + side).getBoundingClientRect().width,
    delta: dx => direction * dx,
    bounds: () => {
      const width = workbench.getBoundingClientRect().width;
      const opposite = $("side-" + otherSide(side)).getBoundingClientRect().width;
      return [min, Math.max(min, width - opposite - 280)];
    },
  }));
  handles.push({
    id: "resize-console",
    key: "console",
    prop: "--console-size",
    axis: "horizontal",
    startSize: () => $("console").getBoundingClientRect().height,
    delta: (_dx, dy) => -dy,
    bounds: () => {
      const height = workbench.getBoundingClientRect().height;
      return [90, Math.max(90, height - 160)];
    },
  });

  for (const h of handles) {
    if (typeof saved[h.key] === "number" && Number.isFinite(saved[h.key])) {
      workbench.style.setProperty(h.prop, saved[h.key] + "px");
    }
    const el = $(h.id);
    if (!el) continue;

    el.addEventListener("dblclick", () => {
      workbench.style.removeProperty(h.prop);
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
      if (h.stack) {
        tables.push(...$("editor-scroll").querySelectorAll(".output-table"));
        tables.push(...h.stack.querySelectorAll(".inspection-table"));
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
          workbench.style.setProperty(h.prop, current + "px");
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

  return () => {
    saved = {};
    for (const {prop} of handles) workbench.style.removeProperty(prop);
    try {
      localStorage.removeItem(storageKey);
      for (const key of Object.keys(localStorage)) {
        if (key.startsWith("pyxpl:stack:")) localStorage.removeItem(key);
      }
    } catch {}
  };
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
  const resetSizes = setupResizers();
  setupSidePanels();
  $("reset-layout").onclick = () => {
    resetSizes();
    try {
      localStorage.removeItem(paneLayoutKey);
      localStorage.removeItem(legacyPaneSidesKey);
    } catch {}
    applyPaneLayout();
    arrangeSidePanels();
    report("Default panel layout restored.");
  };
  $("toggle-console").onclick = () => togglePanel("console");
  $("hide-console").onclick = () => togglePanel("console", false);
}
