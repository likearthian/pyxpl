export const $ = (id) => document.getElementById(id);

const icons = {
  format: '<path d="M3 5h18M8 10h13M8 15h10M3 20h13M3 10l2 2-2 2"/>',
  estimate: '<rect x="4" y="2" width="16" height="20" rx="2"/><path d="M8 7h8M8 12h2m4 0h2m-8 5h2m4 0h2"/>',
  more: '<circle cx="5" cy="12" r="1"/><circle cx="12" cy="12" r="1"/><circle cx="19" cy="12" r="1"/>',
  bigquery: '<circle cx="10" cy="10" r="8"/><path d="m16 16 6 6M6 12v-2m4 4V6m4 6V9"/>',
  postgres: '<path d="M12 6c-1.8-2-4.8-2.2-6.5-.8C3.8 6.6 3.5 9.5 5 12c.8 1.3 2 2.2 3.2 2.5M12 6c1.8-2 4.8-2.2 6.5-.8 1.7 1.4 2 4.3.5 6.8-.8 1.3-2 2.2-3.2 2.5"/><path d="M8.5 8.5c0 2.5 1.2 5.2 2 6.8.5 1 .8 2.2.8 3.2a1.75 1.75 0 0 0 3.5 0M15.5 8.5c0 2.5-1.2 5.2-2 6.8"/>',
  mysql: '<path d="M4 17c2.5-1.2 4.5-1.2 7 0s4.5 1.2 7 0l2-1M5.5 13C6.8 8.5 10.3 6 14.5 6c2 0 3.7.7 5 2-1 2.2-3 3.8-5.5 4.3M11 6.6 9.5 4l3.2 2"/>',
  sqlite: '<path d="M20.24 12.24a6 6 0 0 0-8.49-8.49L5 10.5V19h8.5ZM16 8 2 22m15.5-7H9"/>',
  duckdb: '<circle cx="10" cy="12" r="6"/><path d="M15.8 10.5H20a1.5 1.5 0 0 1 0 3h-4.2"/><circle cx="11.5" cy="10" r=".9" fill="currentColor" stroke="none"/>',
  adobe: '<path d="M4 20 10.2 4h3.6L20 20h-4.2l-3.8-9.8L9.6 16h3.2l1.2 4Z"/>',
  project: '<rect x="3" y="5" width="15" height="16" rx="2"/><path d="M7 2h12a2 2 0 0 1 2 2v13"/>',
  schema: '<path d="M8 3h8v6H8zM2 15h8v6H2zm12 0h8v6h-8zM12 9v3m-6 3v-3h12v3"/>',
  partition: '<path d="M10 19H3V4h7l2 3h8v4M12 13h10v9H12zm0 3h10m-6 0v6"/>',
  column: '<rect x="5" y="3" width="14" height="18" rx="2"/><path d="M10 3v18M5 9h14m-14 6h14"/>',
  preview: '<path d="M2 12s4-7 10-7 10 7 10 7-4 7-10 7S2 12 2 12Z"/><circle cx="12" cy="12" r="3"/>',
  help: '<circle cx="12" cy="12" r="9"/><path d="M9 9a3 3 0 1 1 4.5 2.6C12.5 12.2 12 13 12 14m0 3h.01"/>',
  chevron: '<path d="m6 9 6 6 6-6"/>',
  right: '<path d="m9 6 6 6-6 6"/>',
  plus: '<path d="M12 5v14M5 12h14"/>',
  minus: '<path d="M5 12h14"/>',
  close: '<path d="m7 7 10 10M17 7 7 17"/>',
  minimize: '<path d="M5 15h14"/>',
  maximize: '<rect x="5" y="5" width="14" height="14" rx="1"/>',
  restore: '<path d="M9 8V5h10v10h-3"/><rect x="5" y="9" width="10" height="10" rx="1"/>',
  "expand-pane": '<path d="M9 5H5v4m10-4h4v4m0 6v4h-4m-6 0H5v-4M9 9 5 5m10 4 4-4m-4 10 4 4m-10-4-4 4"/>',
  "split-pane": '<rect x="4" y="5" width="16" height="14" rx="1"/><path d="M13 5v14"/>',
  "paper-plane": '<path d="m3 10 18-7-7 18-3-8-8-3Zm8 3L21 3"/>',
  folder: '<path d="M3 7a2 2 0 0 1 2-2h5l2 2h7a2 2 0 0 1 2 2v8a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2Z"/>',
  layers: '<path d="m12 3 9 5-9 5-9-5 9-5Zm-9 9 9 5 9-5m-18 4 9 5 9-5"/>',
  panel: '<rect x="3" y="4" width="18" height="16" rx="2"/><path d="M14 4v16"/>',
  "sidebar-left": '<rect x="3" y="4" width="18" height="16" rx="2"/><path d="M9 4v16"/>',
  "sidebar-right": '<rect x="3" y="4" width="18" height="16" rx="2"/><path d="M15 4v16"/>',
  terminal: '<rect x="3" y="5" width="18" height="14" rx="2"/><path d="m7 9 3 3-3 3m6 0h4"/>',
  refresh: '<path d="M20 11a8 8 0 1 0-2.3 6.7M20 5v6h-6"/>',
  notebook: '<rect x="5" y="3" width="15" height="18" rx="2"/><path d="M9 3v18M3 7h4m-4 5h4m-4 5h4m5-9h4m-4 4h4"/>',
  python: '<path d="M12 3c-3.5 0-3.5 1.5-3.5 1.5V7h6v1H7S4 8 4 11.5 6.5 15 6.5 15H8v-2.5S8 10 10.5 10h4S17 10 17 7.5V5.5S17 3 12 3Z"/><path d="M12 21c3.5 0 3.5-1.5 3.5-1.5V17h-6v-1h7s3 0 3-3.5S17.5 9 17.5 9H16v2.5s0 2.5-2.5 2.5h-4S7 14 7 16.5v2S7 21 12 21Z"/>',
  code: '<path d="m8 8-4 4 4 4m8-8 4 4-4 4m-3-11-2 14"/>',
  markdown: '<rect x="3" y="5" width="18" height="14" rx="2"/><path d="M6.5 15V9l2.5 3 2.5-3v6m5-6v6m-2-2 2 2 2-2"/>',
  config: '<path d="M4 7h9m4 0h3M4 12h4m4 0h8M4 17h11m4 0h1"/><circle cx="15" cy="7" r="2"/><circle cx="10" cy="12" r="2"/><circle cx="17" cy="17" r="2"/>',
  image: '<rect x="3" y="4" width="18" height="16" rx="2"/><circle cx="8.5" cy="9.5" r="1.5"/><path d="m21 15-4.5-4.5L7 20"/>',
  archive: '<rect x="3" y="4" width="18" height="5" rx="1"/><path d="M5 9v10a2 2 0 0 0 2 2h10a2 2 0 0 0 2-2V9m-9 4h4"/>',
  file: '<path d="M6 3h8l4 4v14H6zm8 0v5h4M9 12h6m-6 4h6"/>',
  table: '<rect x="3" y="4" width="18" height="16" rx="2"/><path d="M3 9h18M3 14h18M9 9v11"/>',
  database: '<ellipse cx="12" cy="5.5" rx="8" ry="3.5"/><path d="M4 5.5v13c0 1.9 3.6 3.5 8 3.5s8-1.6 8-3.5v-13M4 12c0 1.9 3.6 3.5 8 3.5s8-1.6 8-3.5"/>',
  search: '<circle cx="10" cy="10" r="5.5"/><path d="m14 14 5 5"/>',
  "explain-sql": '<path d="M10 20H5V4h10v4M8 8h3m-3 4h2"/><circle cx="15" cy="14" r="4"/><path d="m18 17 3 3"/>',
  wrench: '<path d="M14 6a5 5 0 0 0-6 6l-4 4a2.8 2.8 0 0 0 4 4l4-4a5 5 0 0 0 6-6l-3 3-4-4 3-3Z"/>',
  save: '<path d="M4 4h13l3 3v13H4Zm4 0v6h8V4M8 20v-6h8v6"/>',
  export: '<path d="M12 3v12m-4-4 4 4 4-4M4 16v5h16v-5"/>',
  stop: '<rect x="6" y="6" width="12" height="12" rx="2"/>',
  play: '<path d="m8 5 11 7-11 7Z"/>',
  up: '<path d="M12 19V5m-5 5 5-5 5 5"/>',
  down: '<path d="M12 5v14m-5-5 5 5 5-5"/>',
  trash: '<path d="M4 7h16m-11 0V4h6v3M6 7l1 13h10l1-13m-8 4v5m4-5v5"/>',
  broom: '<path d="m14 10 6-6m-8 4 4 4-2 2-4-4Zm-2 2c-2 0-4 2-6 5l5 5c3-2 5-4 5-6m-7 3 3-3"/>',
  edit: '<path d="m4 16 12-12 4 4L8 20H4Zm10-10 4 4"/>',
  packages: '<path d="m12 3 8 4.5v9L12 21l-8-4.5v-9L12 3Zm0 9 8-4.5M12 12v9M12 12 4 7.5"/>',
  variables: '<path d="M8 4a2 2 0 0 0-2 2v3.5a2 2 0 0 1-2 2 2 2 0 0 1 2 2V17a2 2 0 0 0 2 2m8-15a2 2 0 0 1 2 2v3.5a2 2 0 0 0 2 2 2 2 0 0 0-2 2V17a2 2 0 0 1-2 2"/>',
  sparkle: '<path d="m12 3 1.9 5.8a2 2 0 0 0 1.3 1.3L21 12l-5.8 1.9a2 2 0 0 0-1.3 1.3L12 21l-1.9-5.8a2 2 0 0 0-1.3-1.3L3 12l5.8-1.9a2 2 0 0 0 1.3-1.3Z"/>',
  pin: '<path d="M12 17v5M9 10.76a2 2 0 0 1-1.11 1.79l-1.78.9A2 2 0 0 0 5 15.24V16a1 1 0 0 0 1 1h12a1 1 0 0 0 1-1v-.76a2 2 0 0 0-1.11-1.79l-1.78-.9A2 2 0 0 1 15 10.76V7a1 1 0 0 1 1-1 2 2 0 0 0 0-4H8a2 2 0 0 0 0 4 1 1 0 0 1 1 1z"/>',
  settings: '<circle cx="12" cy="12" r="3"/><path d="M19.4 15a1.65 1.65 0 0 0 .33 1.82l.06.06a2 2 0 1 1-2.83 2.83l-.06-.06a1.65 1.65 0 0 0-1.82-.33 1.65 1.65 0 0 0-1 1.51V21a2 2 0 1 1-4 0v-.09a1.65 1.65 0 0 0-1-1.51 1.65 1.65 0 0 0-1.82.33l-.06.06a2 2 0 1 1-2.83-2.83l.06-.06a1.65 1.65 0 0 0 .33-1.82 1.65 1.65 0 0 0-1.51-1H3a2 2 0 1 1 0-4h.09a1.65 1.65 0 0 0 1.51-1 1.65 1.65 0 0 0-.33-1.82l-.06-.06a2 2 0 1 1 2.83-2.83l.06.06a1.65 1.65 0 0 0 1.82.33h.01a1.65 1.65 0 0 0 1-1.51V3a2 2 0 1 1 4 0v.09a1.65 1.65 0 0 0 1 1.51 1.65 1.65 0 0 0 1.82-.33l.06-.06a2 2 0 1 1 2.83 2.83l-.06.06a1.65 1.65 0 0 0-.33 1.82v.01a1.65 1.65 0 0 0 1.51 1H21a2 2 0 1 1 0 4h-.09a1.65 1.65 0 0 0-1.51 1Z"/>',
};

export function element(tag, className = "", value = "") {
  const node = document.createElement(tag);
  node.className = className;
  if (value !== "") node.textContent = value;
  return node;
}

export function icon(node, name) {
  node.innerHTML = '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.65" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true">' + icons[name] + '</svg>';
  return node;
}

export function iconButton(name, label, handler, className = "icon-btn") {
  const button = icon(element("button", className), name);
  button.type = "button";
  button.title = label;
  button.setAttribute("aria-label", label);
  button.addEventListener("click", handler);
  return button;
}
