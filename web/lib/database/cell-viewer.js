import {element, icon, iconButton} from "../../components/dom.js";

const maxPreviewChars = 1024;
const maxDepth = 24;
const maxNodes = 4096;

export function resultTextPreview(value) {
  if (value == null) return "⟨NULL⟩";
  const text = String(value);
  return text.length <= maxPreviewChars ? text : text.slice(0, maxPreviewChars) + "…";
}

function fieldLabel(name) {
  return name === "" ? '""' : resultTextPreview(name);
}

// Tokenizer-based JSON parser that preserves key order and exact numeric tokens
// (preventing IEEE-754 rounding of 64-bit IDs).
export function parseJSONTree(raw) {
  const text = String(raw ?? "").trim();
  if (!text || (text[0] !== "{" && text[0] !== "[")) return null;
  let i = 0;
  let budget = maxNodes;

  function skipWS() {
    while (i < text.length && /\s/.test(text[i])) i++;
  }

  function readString() {
    if (text[i] !== '"') throw new Error("expected string");
    const start = i++;
    while (i < text.length) {
      const c = text[i++];
      if (c === "\\") { i++; continue; }
      if (c === '"') return JSON.parse(text.slice(start, i));
    }
    throw new Error("unterminated string");
  }

  function readPrimitive() {
    const start = i;
    while (i < text.length && !/[\s,\]}]/.test(text[i])) i++;
    const token = text.slice(start, i);
    if (!token) throw new Error("unexpected token");
    if (token === "null" || token === "true" || token === "false") return token;
    if (/^-?(?:0|[1-9]\d*)(?:\.\d+)?(?:[eE][+-]?\d+)?$/.test(token)) return token;
    throw new Error("invalid primitive");
  }

  function readNode(name, depth) {
    if (depth > maxDepth || --budget < 0) throw new Error("limit exceeded");
    skipWS();
    const ch = text[i];
    if (ch === "{" || ch === "[") {
      const isObj = ch === "{";
      i++;
      const children = [];
      skipWS();
      const close = isObj ? "}" : "]";
      if (text[i] === close) {
        i++;
        return {name, value: isObj ? "Object" : "Array", children};
      }
      for (let idx = 0; ; idx++) {
        skipWS();
        let label = "[" + idx + "]";
        if (isObj) {
          label = readString();
          skipWS();
          if (text[i++] !== ":") throw new Error("expected :");
        }
        children.push(readNode(label, depth + 1));
        skipWS();
        if (text[i] === ",") { i++; continue; }
        if (text[i] === close) { i++; break; }
        throw new Error("expected , or " + close);
      }
      return {name, value: isObj ? "Object" : "Array", children};
    }
    if (ch === '"') return {name, value: JSON.stringify(readString())};
    return {name, value: readPrimitive()};
  }

  try {
    const root = readNode("Value", 0);
    skipWS();
    if (i !== text.length) return null;
    return [root];
  } catch {
    return null;
  }
}

// Parses Adobe Query Service XDM identityMap text:
// [namespace -> "{(authenticated,id,t),...}"]
export function parseAdobeIdentityMap(raw) {
  const text = String(raw ?? "").trim();
  if (!text.startsWith("[") || !text.endsWith("]")) return null;
  let rest = text.slice(1, -1).trim();
  const root = {name: "Value", value: "Map", children: []};
  const nsRe = /^([a-zA-Z0-9_.-]+)\s*->\s*("(?:[^"\\]|\\["\\])*")/;
  const recRe = /^\((ambiguous|authenticated|loggedOut),("(?:[^"\\]|\\["\\]|"")*"|[^,()"\\]+),([tf])\)/;

  while (rest) {
    const nsMatch = rest.match(nsRe);
    if (!nsMatch) return null;
    let arrayText;
    try { arrayText = JSON.parse(nsMatch[2]); } catch { return null; }
    if (!arrayText.startsWith("{") || !arrayText.endsWith("}")) return null;
    const nsNode = {name: nsMatch[1], value: "Array", children: []};
    let recs = arrayText.slice(1, -1).trim();
    for (let idx = 0; recs; idx++) {
      const recMatch = recs.match(recRe);
      if (!recMatch) return null;
      let idVal = recMatch[2];
      if (idVal.startsWith('"') && idVal.endsWith('"')) {
        idVal = idVal.slice(1, -1).replaceAll('""', '"').replaceAll('\\"', '"').replaceAll("\\\\", "\\");
      }
      nsNode.children.push({
        name: "[" + idx + "]",
        value: "Record",
        children: [
          {name: "authenticatedState", value: JSON.stringify(recMatch[1])},
          {name: "id", value: JSON.stringify(idVal)},
          {name: "primary", value: String(recMatch[3] === "t")},
        ],
      });
      recs = recs.slice(recMatch[0].length).trim();
      if (recs) {
        if (!recs.startsWith(",")) return null;
        recs = recs.slice(1).trim();
        if (!recs) return null;
      }
    }
    root.children.push(nsNode);
    rest = rest.slice(nsMatch[0].length).trim();
    if (rest) {
      if (!rest.startsWith(",")) return null;
      rest = rest.slice(1).trim();
      if (!rest) return null;
    }
  }
  return [root];
}

function writeNodeJSON(node, out) {
  if (node.children) {
    const isArray = node.value === "Array";
    out.push(isArray ? "[" : "{");
    node.children.forEach((child, idx) => {
      if (idx > 0) out.push(",");
      if (!isArray) out.push(JSON.stringify(child.name), ":");
      writeNodeJSON(child, out);
    });
    out.push(isArray ? "]" : "}");
    return;
  }
  out.push(node.value);
}

export function formatNodeJSON(node) {
  const out = [];
  writeNodeJSON(node, out);
  try {
    return JSON.stringify(JSON.parse(out.join("")), null, 2);
  } catch {
    return out.join("");
  }
}

function nodeCopyText(node) {
  if (node.children) return formatNodeJSON(node);
  if (node.value.startsWith('"') && node.value.endsWith('"')) {
    try { return JSON.parse(node.value); } catch {}
  }
  return node.value;
}

function parseStructuredNodes(column, raw, isAdobe = false) {
  if (raw == null) return null;
  if (isAdobe && String(column).toLowerCase() === "identitymap") {
    const map = parseAdobeIdentityMap(raw);
    if (map) return map;
  }
  return parseJSONTree(raw);
}

function renderTree(nodes, expanded, parentPath, depth, onCopy) {
  const frag = document.createDocumentFragment();
  nodes.forEach((node, index) => {
    const path = parentPath + "/" + index;
    const hasChildren = Boolean(node.children?.length);
    const isOpen = expanded.has(path) ? expanded.get(path) : depth === 0;
    const row = element("div", "cv-row");
    row.style.paddingLeft = Math.min(depth * 14, 112) + "px";

    if (hasChildren) {
      const chev = element("button", "cv-chevron");
      chev.type = "button";
      chev.setAttribute("aria-expanded", String(isOpen));
      chev.setAttribute("aria-label", (isOpen ? "Collapse " : "Expand ") + fieldLabel(node.name));
      icon(chev, isOpen ? "down" : "right");
      chev.onclick = (event) => {
        event.stopPropagation();
        expanded.set(path, !isOpen);
        onCopy(null, true);
      };
      row.append(chev);
    } else {
      row.append(element("span", "cv-spacer"));
    }

    const fieldBtn = element("button", "cv-field");
    fieldBtn.type = "button";
    fieldBtn.title = "Click to copy " + fieldLabel(node.name);
    const nameEl = element("span", "cv-name", fieldLabel(node.name));
    const valEl = element("span", "cv-val" + (hasChildren ? " cv-kind" : ""), hasChildren
      ? node.value + " (" + node.children.length + ")"
      : resultTextPreview(node.value));
    const copyGlyph = element("span", "cv-copy-icon");
    icon(copyGlyph, "copy");
    fieldBtn.append(nameEl, valEl, copyGlyph);
    fieldBtn.onclick = () => onCopy(node, false);
    row.append(fieldBtn);
    frag.append(row);

    if (hasChildren && isOpen) {
      frag.append(renderTree(node.children, expanded, path, depth + 1, onCopy));
    }
  });
  return frag;
}

export function openCellViewer(column, raw, {type = "", isAdobe = false, copy = (text) => navigator.clipboard.writeText(text)} = {}) {
  const nodes = parseStructuredNodes(column, raw, isAdobe);
  let jsonText = "";
  if (nodes?.length === 1 && nodes[0].value === "Map") {
    jsonText = formatNodeJSON(nodes[0]);
  } else if (raw != null && /^\s*[\[{]/.test(String(raw)) && nodes) {
    try { jsonText = JSON.stringify(JSON.parse(String(raw)), null, 2); } catch {}
  }

  let showJSON = !nodes;
  const expanded = new Map();
  const dialog = element("dialog", "sql-inspect cell-viewer-dialog");
  const head = element("div", "dialog-head cv-head");
  const titleBox = element("div", "cv-title-box");
  titleBox.append(element("h2", "", column));
  if (type) titleBox.append(element("span", "cv-type-badge", type));
  const actionsHead = element("div", "cv-head-actions");
  const toggleBtn = element("button", "pill", "");
  toggleBtn.type = "button";
  toggleBtn.hidden = !nodes || !jsonText;
  actionsHead.append(toggleBtn, iconButton("close", "Close", () => dialog.close()));
  head.append(titleBox, actionsHead);

  const body = element("div", "cv-body");
  const footer = element("div", "cv-footer");
  const feedback = element("span", "cv-feedback", "");
  const copyBtn = element("button", "pill", "");
  copyBtn.type = "button";
  const closeBtn = element("button", "pill", "Close");
  closeBtn.type = "button";
  closeBtn.onclick = () => dialog.close();
  footer.append(feedback, copyBtn, closeBtn);

  function render() {
    toggleBtn.textContent = showJSON ? "Show tree" : "Show JSON";
    copyBtn.textContent = showJSON && jsonText ? "Copy JSON" : "Copy raw value";
    copyBtn.onclick = () => {
      copy(showJSON && jsonText ? jsonText : (raw ?? ""));
      feedback.textContent = "Copied to clipboard.";
    };
    body.replaceChildren();
    if (showJSON) {
      if (!feedback.textContent) feedback.textContent = nodes ? "" : "Plain value";
      const pre = element("pre", "cv-code", raw == null ? "⟨NULL⟩" : (jsonText || String(raw)));
      body.append(pre);
    } else {
      if (!feedback.textContent) feedback.textContent = "Click a field to copy its value.";
      const tree = element("div", "cv-tree");
      tree.append(renderTree(nodes, expanded, "", 0, (node, rerenderOnly) => {
        if (rerenderOnly) {
          render();
          return;
        }
        copy(nodeCopyText(node));
        feedback.textContent = "Copied " + fieldLabel(node.name) + ".";
      }));
      body.append(tree);
    }
  }

  toggleBtn.onclick = () => {
    showJSON = !showJSON;
    feedback.textContent = "";
    render();
  };

  dialog.append(head, body, footer);
  dialog.onclose = () => dialog.remove();
  document.body.append(dialog);
  render();
  dialog.showModal();
}

export function openRowViewer(title, fields, options = {}) {
  const dialog = element("dialog", "sql-inspect cell-viewer-dialog");
  const head = element("div", "dialog-head cv-head");
  head.append(element("h2", "", title), iconButton("close", "Close", () => dialog.close()));
  const body = element("div", "cv-body cv-row-body");
  for (const [label, value, type] of fields) {
    const section = element("div", "cv-row-item");
    const rowHead = element("div", "cv-row-item-head");
    rowHead.append(element("strong", "", label));
    if (type) rowHead.append(element("span", "cv-type-badge", type));
    const inspectBtn = element("button", "pill", "Inspect");
    inspectBtn.type = "button";
    inspectBtn.onclick = () => openCellViewer(label, value, {...options, type});
    rowHead.append(inspectBtn);
    const preview = element("pre", "cv-code cv-row-preview", resultTextPreview(value));
    section.append(rowHead, preview);
    body.append(section);
  }
  const footer = element("div", "cv-footer");
  const closeBtn = element("button", "pill", "Close");
  closeBtn.type = "button";
  closeBtn.onclick = () => dialog.close();
  footer.append(element("span", "cv-feedback", fields.length + " columns"), closeBtn);
  dialog.append(head, body, footer);
  dialog.onclose = () => dialog.remove();
  document.body.append(dialog);
  dialog.showModal();
}
