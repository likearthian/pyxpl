import {element, icon, iconButton} from "../../components/dom.js";
import {inspectSelection} from "../../components/inspector.js";
import {call} from "../api/workbench.js";
import {openCellViewer, openRowViewer, resultTextPreview} from "../database/cell-viewer.js";
import {delimited} from "../database/results.js";
import {handle, report} from "../workbench/notifications.js";

const collator = new Intl.Collator(undefined, {numeric: true, sensitivity: "base"});
const isoDateRe = /^\d{4}-\d{2}-\d{2}(?:[T ]\d{2}:\d{2}(?::\d{2}(?:\.\d+)?)?(?:Z|[+-]\d{2}:?\d{2})?)?$/;

function button(text, action, className = "pill") {
  const node = element("button", className, text);
  node.type = "button";
  node.onclick = action;
  return node;
}

function copyText(text) {
  navigator.clipboard.writeText(text).then(() => report("Copied to clipboard."), handle);
}

function isEmpty(value) {
  return value == null || String(value) === "";
}

function inferColumnType(rows, colIndex) {
  let nonEmpty = 0;
  let allNum = true;
  let allBool = true;
  let allDate = true;
  for (const row of rows) {
    const raw = row[colIndex];
    if (isEmpty(raw)) continue;
    const text = String(raw).trim();
    if (!text) continue;
    nonEmpty++;
    if (allNum && Number.isNaN(Number(text))) allNum = false;
    if (allBool && text !== "true" && text !== "false" && text !== "True" && text !== "False") allBool = false;
    if (allDate && (!isoDateRe.test(text) || Number.isNaN(Date.parse(text)))) allDate = false;
    if (!allNum && !allBool && !allDate) return "string";
  }
  if (!nonEmpty) return "string";
  if (allNum) return "number";
  if (allBool) return "bool";
  if (allDate) return "date";
  return "string";
}

function shortType(type) {
  const lower = (type || "").toLowerCase();
  if (lower.startsWith("list<") && lower.includes("struct<")) return "list<struct>";
  if (lower.startsWith("list<")) return "list";
  if (lower.startsWith("large_list<")) return "list";
  if (lower.startsWith("fixed_size_list<")) return "list";
  if (lower.startsWith("struct<")) return "struct";
  if (lower.startsWith("map<")) return "map";
  if (lower.startsWith("dictionary<")) return "dict";
  if (lower.startsWith("decimal")) return "decimal";
  if (lower.startsWith("timestamp")) return "timestamp";
  if (lower.startsWith("date")) return "date";
  return ({number: "num", bool: "bool", date: "date", string: "str", double: "float64"})[lower] || (type.length > 14 ? type.slice(0, 12) + "…" : type);
}

function sortKindForType(type) {
  const lower = (type || "").toLowerCase();
  if (/^(?:number|int|uint|float|double|decimal|halffloat)/.test(lower)) return "number";
  if (/^(?:bool|boolean)/.test(lower)) return "bool";
  if (/^(?:date|timestamp)/.test(lower)) return "date";
  return "string";
}

function computeProfile(headers, rows, types, sortKinds) {
  return headers.map((name, i) => {
    const type = types[i];
    const kind = sortKinds[i];
    let empty = 0;
    const unique = new Set();
    let minVal = null;
    let maxVal = null;
    let minNum = Infinity;
    let maxNum = -Infinity;
    for (const row of rows) {
      const raw = row[i];
      if (isEmpty(raw)) {
        empty++;
        continue;
      }
      const text = String(raw);
      unique.add(text);
      if (kind === "number") {
        const n = Number(text);
        if (!Number.isNaN(n)) {
          if (n < minNum) { minNum = n; minVal = text; }
          if (n > maxNum) { maxNum = n; maxVal = text; }
        }
      } else if (kind === "date") {
        if (minVal == null || Date.parse(text) < Date.parse(minVal)) minVal = text;
        if (maxVal == null || Date.parse(text) > Date.parse(maxVal)) maxVal = text;
      } else {
        if (minVal == null || collator.compare(text, minVal) < 0) minVal = text;
        if (maxVal == null || collator.compare(text, maxVal) > 0) maxVal = text;
      }
    }
    return {
      index: i,
      name,
      type,
      nonEmpty: rows.length - empty,
      empty,
      unique: unique.size,
      min: minVal,
      max: maxVal,
    };
  });
}

function fileBadge(name) {
  const dot = (name || "").lastIndexOf(".");
  if (dot < 0) return "DATA";
  return name.slice(dot + 1).toUpperCase();
}

export function createDataViewer(preview) {
  const rawRows = preview.rows || [];
  const headers = rawRows[0] || [];
  const width = headers.length;
  const rows = rawRows.slice(1).map((row) => {
    if (row.length >= width) return row;
    const padded = row.slice();
    while (padded.length < width) padded.push("");
    return padded;
  });
  const schemaTypes = Array.isArray(preview.types) ? preview.types : [];
  const types = headers.map((_, i) => schemaTypes[i] || inferColumnType(rows, i));
  const sortKinds = types.map(sortKindForType);
  const columns = headers.map((name, i) => ({name, type: types[i], sortKind: sortKinds[i]}));

  const root = element("section", "data-viewer sql-result");
  root.tabIndex = -1;

  // Compact header bar
  const head = element("header", "dv-header");
  const headLeft = element("div", "dv-header-left");
  headLeft.append(
    icon(element("span", "dv-icon"), "table"),
    element("strong", "dv-title", preview.name),
    element("span", "dv-badge", fileBadge(preview.name)),
  );
  if (preview.truncated) {
    const trunc = element("span", "dv-badge dv-badge-warn", "Preview truncated");
    trunc.title = "Showing the loaded preview slice from disk";
    headLeft.append(trunc);
  }
  const totalRows = preview.totalRows || 0;
  const rowMeta = totalRows && totalRows > rows.length
    ? rows.length.toLocaleString() + " of " + totalRows.toLocaleString() + " rows"
    : rows.length.toLocaleString() + " rows";
  const headMeta = element("span", "dv-meta",
    rowMeta + " · " + columns.length.toLocaleString() + " columns");
  head.append(headLeft, headMeta);

  // Filter bar
  const filterBar = element("div", "result-filter");
  filterBar.hidden = true;
  const colSelect = element("select");
  colSelect.setAttribute("aria-label", "Filter column");
  colSelect.append(new Option("All columns", "-1"), ...columns.map((c, i) => new Option(c.name, String(i))));

  const opSelect = element("select");
  opSelect.setAttribute("aria-label", "Filter operator");
  for (const [value, label] of [
    ["contains", "Contains"],
    ["equals", "Equals"],
    ["starts", "Starts with"],
    ["regex", "Regex"],
    ["empty", "Is empty"],
    ["nonempty", "Not empty"],
  ]) {
    opSelect.add(new Option(label, value));
  }

  const search = element("input");
  search.type = "search";
  search.placeholder = "Filter loaded rows…";
  search.setAttribute("aria-label", "Filter loaded rows");

  const filterError = element("span", "dv-filter-error");
  filterError.hidden = true;

  const clearBtn = iconButton("close", "Clear filter", () => {
    search.value = "";
    opSelect.value = "contains";
    colSelect.value = "-1";
    syncSearchDisabled();
    page = 0;
    draw();
    search.focus();
  });
  filterBar.append(colSelect, opSelect, search, filterError, clearBtn);

  // Column profile panel
  const profilePane = element("div", "dv-profile");
  profilePane.hidden = true;
  let profileBuilt = false;

  // Grid & footer containers
  const box = element("div", "sql-grid-scroll");
  const footer = element("div", "grid-footer");

  // State
  const hidden = new Set();
  const widths = new Map();
  let page = 0;
  let size = 100;
  let sort = -1;
  let direction = 1;
  let order = [];
  let visible = [];

  function syncSearchDisabled() {
    const valueless = opSelect.value === "empty" || opSelect.value === "nonempty";
    search.disabled = valueless;
    if (valueless) search.placeholder = "No value needed";
    else if (opSelect.value === "regex") search.placeholder = "Regular expression (case-insensitive)…";
    else search.placeholder = "Filter loaded rows…";
  }

  function applyFilter(column, op, query) {
    filterError.hidden = true;
    filterError.textContent = "";
    const trimmed = query;
    const lower = trimmed.toLowerCase();
    let regex = null;

    if (op === "regex" && trimmed) {
      try {
        regex = new RegExp(trimmed, "i");
      } catch (err) {
        filterError.hidden = false;
        filterError.textContent = "Invalid regex";
        return [];
      }
    }

    const matchValue = (raw) => {
      if (op === "empty") return isEmpty(raw);
      if (op === "nonempty") return !isEmpty(raw);
      if (!trimmed) return true;
      const text = raw == null ? "" : String(raw);
      if (op === "equals") return text.toLowerCase() === lower;
      if (op === "starts") return text.toLowerCase().startsWith(lower);
      if (op === "regex") return regex.test(text);
      return text.toLowerCase().includes(lower);
    };

    const indices = [];
    for (let i = 0; i < rows.length; i++) {
      if (op !== "empty" && op !== "nonempty" && !trimmed) {
        indices.push(i);
        continue;
      }
      const row = rows[i];
      if (column === -1) {
        if (row.some(matchValue)) indices.push(i);
      } else if (matchValue(row[column])) {
        indices.push(i);
      }
    }
    return indices;
  }

  function sortIndices(indices) {
    if (sort < 0) return indices;
    const kind = sortKinds[sort];
    return indices.sort((a, b) => {
      const x = rows[a][sort];
      const y = rows[b][sort];
      const ex = isEmpty(x);
      const ey = isEmpty(y);
      if (ex && ey) return 0;
      if (ex) return 1;
      if (ey) return -1;
      if (kind === "number") {
        const diff = Number(x) - Number(y);
        if (!Number.isNaN(diff) && diff !== 0) return direction * diff;
      } else if (kind === "date") {
        const diff = Date.parse(x) - Date.parse(y);
        if (!Number.isNaN(diff) && diff !== 0) return direction * diff;
      }
      return direction * collator.compare(String(x), String(y));
    });
  }

  function buildProfile() {
    if (profileBuilt) return;
    profileBuilt = true;
    const stats = computeProfile(headers, rows, types, sortKinds);
    const table = element("table", "dv-profile-table");
    const thead = table.createTHead().insertRow();
    for (const label of ["Column", "Type", "Non-empty", "Empty", "Unique", "Min", "Max", ""]) {
      thead.append(element("th", "", label));
    }
    const tbody = table.createTBody();
    for (const stat of stats) {
      const tr = tbody.insertRow();
      const colCell = tr.insertCell();
      colCell.textContent = stat.name;
      colCell.title = stat.name;
      const typeCell = tr.insertCell();
      const typePill = element("span", "dv-type-pill", shortType(stat.type));
      typePill.title = stat.type;
      typeCell.append(typePill);
      tr.insertCell().textContent = stat.nonEmpty.toLocaleString();
      const emptyCell = tr.insertCell();
      emptyCell.textContent = stat.empty.toLocaleString();
      if (stat.empty > 0) emptyCell.classList.add("dv-warn-num");
      tr.insertCell().textContent = stat.unique.toLocaleString();
      const minCell = tr.insertCell();
      minCell.textContent = stat.min == null ? "—" : resultTextPreview(stat.min);
      minCell.title = stat.min ?? "";
      const maxCell = tr.insertCell();
      maxCell.textContent = stat.max == null ? "—" : resultTextPreview(stat.max);
      maxCell.title = stat.max ?? "";
      const actionCell = tr.insertCell();
      actionCell.className = "dv-profile-actions";
      if (stat.empty > 0) {
        actionCell.append(button("Filter empty", () => {
          filterBar.hidden = false;
          filterToggle.setAttribute("aria-pressed", "true");
          colSelect.value = String(stat.index);
          opSelect.value = "empty";
          search.value = "";
          syncSearchDisabled();
          page = 0;
          draw();
        }, "dv-mini-btn"));
      }
      actionCell.append(button("Sort", () => {
        if (sort !== stat.index) { sort = stat.index; direction = 1; }
        else direction = -direction;
        page = 0;
        draw();
      }, "dv-mini-btn"));
    }
    profilePane.replaceChildren(table);
  }

  // Toolbar
  const tools = element("div", "result-tools");
  const filterToggle = iconButton("search", "Filter rows (Ctrl+F)", () => {
    filterBar.hidden = !filterBar.hidden;
    filterToggle.setAttribute("aria-pressed", String(!filterBar.hidden));
    if (!filterBar.hidden && !search.disabled) search.focus();
  });
  filterToggle.setAttribute("aria-pressed", "false");

  const profileToggle = iconButton("schema", "Toggle column profile / summary", () => {
    profilePane.hidden = !profilePane.hidden;
    profileToggle.setAttribute("aria-pressed", String(!profilePane.hidden));
    if (!profilePane.hidden) buildProfile();
  });
  profileToggle.setAttribute("aria-pressed", "false");

  const settings = iconButton("settings", "Columns and sorting", () => {
    const menu = element("div", "sql-columns-menu");
    menu.popover = "auto";
    const rect = settings.getBoundingClientRect();
    menu.style.left = Math.max(5, Math.min(innerWidth - 270, rect.left)) + "px";
    menu.style.top = Math.max(5, Math.min(innerHeight - 320, rect.bottom)) + "px";
    menu.append(
      button("Show all columns", () => { hidden.clear(); menu.hidePopover(); draw(); }),
      button("Reset column layout", () => { hidden.clear(); widths.clear(); menu.hidePopover(); draw(); }),
      button("Clear sorting", () => { sort = -1; menu.hidePopover(); draw(); }),
    );
    columns.forEach((field, i) => {
      const label = element("label");
      const check = element("input");
      check.type = "checkbox";
      check.checked = !hidden.has(i);
      check.onchange = () => {
        if (!check.checked && hidden.size === columns.length - 1) { check.checked = true; return; }
        if (check.checked) hidden.delete(i);
        else hidden.add(i);
        draw();
      };
      label.append(check, field.name);
      menu.append(label);
    });
    menu.ontoggle = () => { if (!menu.matches(":popover-open")) menu.remove(); };
    root.append(menu);
    menu.showPopover();
  });

  const matrix = () => [visible.map((i) => columns[i].name), ...order.map((r) => visible.map((i) => rows[r][i]))];
  const exportCSV = button("Export view…", async () => {
    try {
      const csvText = delimited(matrix(), ",");
      const path = await call("ExportQueryCSV", csvText);
      if (path) report("Exported " + order.length.toLocaleString() + " rows to " + path);
    } catch (error) {
      handle(error);
    }
  });
  exportCSV.title = "Export filtered rows and visible columns to CSV";

  tools.append(
    filterToggle,
    profileToggle,
    settings,
    element("div", "spacer"),
    button("Copy TSV", () => copyText(delimited(matrix(), "\t"))),
    exportCSV,
  );

  // Pagination footer
  const count = element("span");
  const pages = element("span");
  const pageSize = element("select");
  pageSize.setAttribute("aria-label", "Rows per page");
  for (const n of [25, 50, 100, 250]) pageSize.add(new Option(n + " rows", String(n), false, n === size));
  const prev = iconButton("right", "Previous page", () => navigate(page - 1));
  prev.classList.add("grid-prev");
  const next = iconButton("right", "Next page", () => navigate(page + 1));
  const jump = element("input", "grid-jump");
  jump.type = "number";
  jump.min = "1";
  jump.title = "Go to page · Enter";
  jump.setAttribute("aria-label", "Page number");
  jump.onkeydown = (e) => {
    if (e.key === "Enter") { e.preventDefault(); navigate(jump.valueAsNumber - 1); }
  };
  jump.onblur = () => { jump.value = String(page + 1); };
  footer.append(count, element("div", "spacer"), pageSize, prev, jump, pages, next);

  function navigate(target, limit = size) {
    const last = Math.max(0, Math.ceil(order.length / limit) - 1);
    if (!Number.isInteger(target) || target < 0 || target > last) {
      jump.value = String(page + 1);
      return;
    }
    size = limit;
    page = target;
    pageSize.value = String(size);
    draw();
  }

  pageSize.onchange = () => navigate(Math.floor((page * size) / Number(pageSize.value)), Number(pageSize.value));

  function reset() {
    page = 0;
    draw();
  }

  search.oninput = colSelect.onchange = reset;
  opSelect.onchange = () => {
    syncSearchDisabled();
    reset();
  };

  function filterByCell(colIndex, value) {
    filterBar.hidden = false;
    filterToggle.setAttribute("aria-pressed", "true");
    colSelect.value = String(colIndex);
    if (isEmpty(value)) {
      opSelect.value = "empty";
      search.value = "";
    } else {
      opSelect.value = "equals";
      search.value = String(value);
    }
    syncSearchDisabled();
    reset();
  }

  function draw() {
    visible = columns.map((_, i) => i).filter((i) => !hidden.has(i));
    order = sortIndices(applyFilter(Number(colSelect.value), opSelect.value, search.value));
    const filtered = opSelect.value === "empty" || opSelect.value === "nonempty" || Boolean(search.value);
    const length = order.length;
    const max = Math.max(1, Math.ceil(length / size));
    page = Math.min(page, max - 1);
    const start = page * size;
    const range = length
      ? (start + 1).toLocaleString() + "–" + Math.min(start + size, length).toLocaleString() + " of "
      : "";
    count.textContent = filtered
      ? range + length.toLocaleString() + " matching (" + rows.length.toLocaleString() + " loaded)"
      : range + length.toLocaleString() + " rows";
    jump.max = String(max);
    jump.value = String(page + 1);
    pages.textContent = "/ " + max.toLocaleString();
    prev.disabled = !page;
    next.disabled = page + 1 >= max;

    const table = element("table", "sql-grid");
    const headerRow = table.createTHead().insertRow();
    const numHeader = element("th", "", "#");
    numHeader.style.minWidth = Math.max(46, String(rows.length).length * 8 + 20) + "px";
    headerRow.append(numHeader);

    for (const i of visible) {
      const field = columns[i];
      const th = element("th");
      const btn = button(field.name + (sort === i ? (direction === 1 ? " ↑" : " ↓") : ""), () => {
        if (sort !== i) { sort = i; direction = 1; }
        else if (direction === 1) direction = -1;
        else sort = -1;
        reset();
      });
      btn.title = field.name + " · " + field.type + " · Click to sort";
      btn.append(element("small", "", shortType(field.type)));
      const grip = element("span", "grid-grip");
      const setWidth = (n) => { th.style.width = th.style.minWidth = th.style.maxWidth = n + "px"; };
      setWidth(widths.get(i) || Math.max(110, Math.min(320, field.name.length * 8 + 46)));
      grip.onpointerdown = (event) => {
        const x = event.clientX;
        const initial = th.offsetWidth;
        grip.setPointerCapture(event.pointerId);
        grip.onpointermove = (move) => {
          const n = Math.max(64, initial + move.clientX - x);
          widths.set(i, n);
          setWidth(n);
        };
        grip.onlostpointercapture = () => { grip.onpointermove = null; };
      };
      th.append(btn, grip);
      headerRow.append(th);
    }

    const tbody = table.createTBody();
    const slice = order.slice(start, start + size);
    slice.forEach((r, k) => {
      const tr = tbody.insertRow();
      const rowTitle = "Row " + (r + 1);
      const fields = () => visible.map((i) => [columns[i].name, rows[r][i], columns[i].type]);
      const inspectRow = () => openRowViewer(rowTitle, fields(), {copy: copyText});
      const numCell = element("th", "", String(r + 1));
      numCell.title = "Click to inspect row · Double-click to open row viewer";
      numCell.onclick = () => inspectSelection(rowTitle, fields());
      numCell.ondblclick = inspectRow;
      tr.append(numCell);

      for (const i of visible) {
        const value = rows[r][i];
        const empty = isEmpty(value);
        const cell = tr.insertCell();
        cell.textContent = empty ? "⟨empty⟩" : resultTextPreview(value);
        cell.classList.toggle("is-null", empty);
        if (sortKinds[i] === "number" && !empty) cell.classList.add("dv-num");
        cell.title = "Click to inspect row · Double-click for full value";
        cell.tabIndex = 0;
        cell.onclick = () => inspectSelection(rowTitle, fields(), visible.indexOf(i));
        cell.ondblclick = () => openCellViewer(columns[i].name, empty ? "" : value, {type: columns[i].type, copy: copyText});
        cell.onkeydown = (e) => {
          if (e.key === "Enter") cell.ondblclick();
          if ((e.ctrlKey || e.metaKey) && e.key === "c" && !window.getSelection().toString()) {
            e.preventDefault();
            copyText(value ?? "");
          }
        };
        cell.dataset.dbMenu = "";
        cell.dbMenu = () => [
          {label: "Inspect cell", action: cell.ondblclick},
          {label: "Inspect row", action: inspectRow},
          {sep: true},
          {label: "Copy cell", action: () => copyText(value ?? "")},
          {label: "Copy row as TSV", action: () => copyText(delimited([visible.map((j) => rows[r][j])], "\t"))},
          {sep: true},
          {label: empty ? "Filter empty values" : "Filter by this value", action: () => filterByCell(i, value)},
          {label: "Sort ascending", action: () => { sort = i; direction = 1; reset(); }},
          {label: "Sort descending", action: () => { sort = i; direction = -1; reset(); }},
          sort >= 0 && {label: "Clear sorting", action: () => { sort = -1; reset(); }},
          {label: "Hide column", disabled: visible.length <= 1, action: () => { hidden.add(i); draw(); }},
        ];
      }
    });

    box.replaceChildren(table);
    box.scrollTop = 0;
    if (!order.length) {
      box.append(element("p", "sql-empty", rows.length ? "No rows match the filter." : "This file has no data rows."));
    }
  }

  root.addEventListener("keydown", (event) => {
    if ((event.ctrlKey || event.metaKey) && event.key.toLowerCase() === "f") {
      event.preventDefault();
      filterBar.hidden = false;
      filterToggle.setAttribute("aria-pressed", "true");
      if (!search.disabled) {
        search.focus();
        search.select();
      }
    }
  });

  root.append(head, tools, filterBar, profilePane, box, footer);
  draw();
  return root;
}
