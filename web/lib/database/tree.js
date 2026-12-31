import {menuFor} from "./menus.js";
import {$, element, icon} from "../../components/dom.js";

export function treeRow(kind, title, symbol, detail = "") {
  const summary = element("summary", "db-row db-" + kind);
  const label = element("span", "db-label");
  label.append(element("span", "db-name", title));
  if (detail) label.append(element("small", "", detail));
  summary.append(icon(element("span", "tree-arrow"), "chevron"),
    icon(element("span", "tree-icon"), symbol), label);
  summary.title = detail ? title + " · " + detail : title;
  return summary;
}

export function setupTreeFilter() {
  const input = $("database-filter");
  const list = $("database-list");
  const empty = $("database-no-results");
  let original;

  function filter() {
    const query = input.value.trim().toLowerCase();
    const nodes = [...list.querySelectorAll("details, .db-leaf")];
    if (!query) {
      for (const node of nodes) {
        node.hidden = false;
        if (original?.has(node) && node.tagName === "DETAILS") node.open = original.get(node);
      }
      original = null;
      empty.hidden = true;
      return;
    }

    original ??= new Map();
    const matches = new Set();
    const expand = new Set();
    for (const node of nodes) {
      if (!original.has(node)) original.set(node, node.open);
      const parent = node.parentElement.closest("details");
      if (matches.has(parent) || (node.firstElementChild?.title || node.title).toLowerCase().includes(query)) {
        matches.add(node);
        // Only expand ancestors of already rendered matches.
        if (!matches.has(parent)) {
          for (let p = parent; p; p = p.parentElement.closest("details")) expand.add(p);
        }
      }
    }
    for (const node of nodes) {
      node.hidden = !matches.has(node) && !expand.has(node);
      if (expand.has(node)) node.open = true;
    }
    empty.hidden = matches.size > 0;
  }

  input.oninput = filter;
  new MutationObserver(() => { if (input.value) filter(); }).observe(list, {subtree: true, childList: true});
  function clear() {
    input.value = "";
    filter();
  }
  $("collapse-database").onclick = () => {
    clear();
    for (const node of list.querySelectorAll("details[open]")) node.open = false;
  };
  return clear;
}

function branch(name, count) {
  const node = element("details", "db-branch");
  const summary = treeRow("group", name, "folder");
  const total = element("small", "db-total", String(count));
  summary.append(total);
  const content = element("div", "db-children");
  node.append(summary, content);
  return {node, summary, total, content};
}

function leaf(name, symbol, type = "") {
  const row = element("div", "db-row db-leaf");
  row.title = type ? name + " · " + type : name;
  row.append(icon(element("span", "tree-icon"), symbol), element("span", "db-name", name));
  if (type) row.append(element("small", "db-type", type));
  return row;
}

export function columnBranch(columns, actions, refresh, inspect) {
  const fields = columns.filter(field => !field.parent);
  const {node, summary, content} = branch("columns", fields.length);
  menuFor(summary, () => [...actions.columns, refresh]);
  for (const field of fields) {
    const row = leaf(field.name, "column", field.type);
    row.onclick = event => {
      if (!event.target.closest("button")) inspect(field);
    };
    row.tabIndex = 0;
    row.setAttribute("role", "button");
    row.onkeydown = event => {
      if (event.target === row && (event.key === "Enter" || event.key === " ")) {
        event.preventDefault();
        row.click();
      }
    };
    menuFor(row, () => [...actions.column(field), refresh]);
    content.append(row);
  }
  if (!fields.length) content.textContent = "No columns found.";
  return node;
}

export function partitionBranch(count, billing, load, actions) {
  const {node, summary, content, total} = branch("partitions", count);
  summary.title = "Load partition metadata · Billing project " + billing + " · 1 GiB query limit";
  let started = false;
  let loading = false;
  const refresh = {label: "Refresh", action: () => {
    if (loading) return;
    started = false;
    node.open = true;
    node.ontoggle();
  }};
  menuFor(summary, () => [...actions.partition(""), refresh]);
  node.ontoggle = async () => {
    if (!node.open || started) return;
    started = loading = true;
    content.textContent = "Loading partitions…";
    try {
      const rows = await load();
      total.textContent = String(rows.length);
      content.replaceChildren(...rows.map(value => {
        const item = leaf(value, "partition");
        menuFor(item, () => [...actions.partition(value), refresh]);
        return item;
      }));
      if (!rows.length) content.textContent = "No partitions found.";
    } catch (error) {
      content.textContent = error.message || String(error);
      started = false;
    } finally {
      loading = false;
    }
  };
  return node;
}
