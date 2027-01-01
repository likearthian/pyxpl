import {$, element} from "./dom.js";
import {parseOutputStructure, renderOutputTree} from "./output-tree.js";
import {toggleInspectorPane} from "../lib/settings/layout.js";

export function showInspector(content) {
  const panel = $("selection-details");
  const clear = $("clear-details");
  panel.replaceChildren(content);
  clear.disabled = false;
  clear.onclick = () => {
    panel.replaceChildren(element("p", "", "Select a database table, column or result row to inspect it."));
    clear.disabled = true;
  };
  toggleInspectorPane("details", true);
  panel.scrollTop = 0;
  return () => content.isConnected && !$("details-pane").hidden;
}

export function inspectorFields(fields, selected = -1) {
  const list = element("dl");
  fields.forEach(([name, value, type, schema], index) => {
    const label = element("dt", "", name);
    if (type) label.append(element("small", "", type));
    const text = value == null ? "NULL" : String(value);
    const structured = schema?.fields || schema?.item ||
      /^(?:(?:array|list|large_list|fixed_size_list)\s*[<(\[]\s*(?:[a-z_][a-z0-9_]*\s*:\s*)?)*(?:struct|record|map)\b/i.test(type?.trim() ?? "");
    const tree = structured ? parseOutputStructure(text) : null;
    const data = element("dd", "", tree ? "" : text === "" ? '""' : text);
    if (tree) data.append(renderOutputTree(tree, schema));
    if (index === selected) {
      label.classList.add("selected");
      data.classList.add("selected");
    }
    list.append(label, data);
  });
  return list;
}

export function inspectSelection(title, fields, selected = -1) {
  const panel = $("selection-details");
  const content = element("div");
  const list = inspectorFields(fields, selected);
  content.append(element("strong", "", title), list);
  showInspector(content);
  const active = list.querySelector(".selected");
  if (active) panel.scrollTop = Math.max(0, active.offsetTop - panel.clientHeight / 2);
}
