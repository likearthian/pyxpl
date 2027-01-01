import {element} from "./dom.js";

export function parseOutputStructure(value) {
  // Polars can print literal quotes inside a quoted field. A closing quote
  // must be followed by a separator, a closing bracket, or the end.
  const token = /\s*("(?:\\[\s\S]|[^\\])*?"(?=\s*(?:[:,}\]]|$))|[{}\[\],:]|(?:…|\.{3})(?=\s|[,}\]]|$)|[^\s{}\[\],:"][^{}\[\],:"]*)/y;
  let offset = 0;
  let current;
  let count = 0;
  const next = () => {
    token.lastIndex = offset;
    const match = token.exec(value);
    if (!match && value.slice(offset).trim()) throw new Error("Invalid value");
    current = match?.[1].trim();
    offset = token.lastIndex;
  };
  const read = (depth) => {
    if (++count > 5000 || depth > 40) throw new Error("Value exceeds tree limits");
    const start = current;
    if (start === "{" || start === "[") {
      const end = start === "{" ? "}" : "]";
      const children = [];
      next();
      while (current !== end) {
        let child = read(depth + 1);
        let label = start === "{" ? "Field " + (children.length + 1) : "[" + children.length + "]";
        if (start === "{" && current === ":" && child.text?.startsWith('"')) {
          label = JSON.parse(child.text);
          next();
          child = read(depth + 1);
        }
        children.push({label, ...child});
        if (current === end) break;
        // Polars prints truncated lists as [first, … last].
        if (start === "[" && /^(?:…|\.{3})$/.test(child.text) && current !== ",") continue;
        if (current !== ",") throw new Error("Expected separator");
        next();
        if (current === end) throw new Error("Missing value");
      }
      next();
      return {kind: start === "{" ? "Struct" : "List", children};
    }
    if (!start || /^[}\],:]$/.test(start)) throw new Error("Expected value");
    next();
    let text = start;
    // Polars leaves scalar timestamps unquoted. A quoted token followed by a
    // colon is handled separately as a named field.
    while (!start.startsWith('"') && current === ":") {
      next();
      if (!current || /^[{}\[\],:]$/.test(current)) throw new Error("Expected scalar");
      text += ":" + current;
      next();
    }
    return {text};
  };
  if (!/^\s*[{\[]/.test(value)) return null;
  try {
    next();
    const root = read(0);
    return current === undefined ? root : null;
  } catch {
    return null;
  }
}

export function renderOutputTree(node, schema, depth = 0) {
  if (!node.children) {
    const leaf = element("div", "output-tree-leaf");
    const omitted = /^(?:\.{3}|…)$/.test(node.text);
    if (omitted) return element("div", "output-tree-kind", "… Items omitted from the preview");
    leaf.append(element("span", "output-tree-label", node.label), element("span", "output-tree-scalar", node.text));
    return leaf;
  }
  const branch = element("details", "output-tree-branch");
  branch.open = depth === 0;
  const summary = element("summary");
  if (node.label) summary.append(element("span", "output-tree-label", node.label));
  summary.append(element("span", "output-tree-kind", node.kind + " · " + node.children.length));
  const children = element("div", "output-tree-children");
  const fields = node.kind === "Struct" && Array.isArray(schema?.fields) && schema.fields.length === node.children.length
    ? schema.fields : null;
  node.children.forEach((child, index) => {
    const field = fields?.[index];
    const named = typeof field?.name === "string" ? {...child, label: field.name} : child;
    children.append(renderOutputTree(named, field || (node.kind === "List" ? schema?.item : null), depth + 1));
  });
  branch.append(summary, children);
  return branch;
}
