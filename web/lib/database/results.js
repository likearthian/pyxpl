import {openCellViewer, openRowViewer, resultTextPreview} from "./cell-viewer.js";
import {element, icon, iconButton} from "../../components/dom.js";
import {inspectSelection} from "../../components/inspector.js";
import {call} from "../api/workbench.js";
import {handle, report} from "../workbench/notifications.js";

function button(text, action) {
  const node = element("button", "pill", text);
  node.type = "button";
  node.onclick = action;
  return node;
}

export function delimited(rows, delimiter) {
  return rows.map(row => row.map(value => {
    const text = value == null ? "" : String(value);
    return text.includes(delimiter) || /["\r\n]/.test(text) ? '"' + text.replaceAll('"','""') + '"' : text;
  }).join(delimiter)).join("\r\n");
}

function copy(text) {
  navigator.clipboard.writeText(text).then(() => report("Copied to clipboard."), handle);
}

const collator = new Intl.Collator(undefined, {numeric:true, sensitivity:"base"});
export function orderedRows(result, filter, column, sort, direction) {
  const needle = filter.trim().toLowerCase();
  const rows = result.rows.map((_, i) => i).filter(i => !needle || result.rows[i].some((value,j) =>
    (column === -1 || column === j) && String(value).toLowerCase().includes(needle)));
  if (sort >= 0) {
    const numeric = /^(?:INT|FLOAT|NUMERIC|BIGNUMERIC|DECIMAL|DOUBLE|REAL)/i.test(result.columns[sort].type);
    rows.sort((a,b) => {
      const x = result.rows[a][sort], y = result.rows[b][sort];
      const diff = numeric && x != null && y != null ? Number(x) - Number(y) : NaN;
      return direction * (diff || collator.compare(x ?? "", y ?? ""));
    });
  }
  return rows;
}

function decodeRows(result, width) {
  for (const index of result.nulls || []) result.rows[Math.floor(index/width)][index%width] = null;
  return result.rows;
}

function release(snapshot) {
  if (!snapshot) return;
  snapshot.closed = true;
  if (snapshot.result.resultId) call("CloseResult",snapshot.result.resultId).catch(handle);
}

function grid(snapshot, controls) {
  const {result, sql} = snapshot;
  const {columns, resultId, total} = result;
  let rows = decodeRows(result, columns.length);
  const remote = !!resultId;
  const scope = remote ? "this page" : "loaded rows";
  const root = element("section", "sql-result");
  const tools = element("div", "result-tools");
  const filterBar = element("div", "result-filter");
  const search = element("input");
  search.type = "search";
  search.placeholder = "Contains text · " + scope + " only";
  search.setAttribute("aria-label", "Filter loaded rows");
  const column = element("select");
  column.setAttribute("aria-label", "Filter column");
  column.append(new Option("All columns","-1"), ...columns.map((c,i) => new Option(c.name,String(i))));
  const statement = element("pre", "result-sql", sql);
  filterBar.hidden = statement.hidden = true;
  const box = element("div", "sql-grid-scroll");
  const footer = element("div", "grid-footer");
  const hidden = new Set();
  const widths = new Map();
  let page = 0, size = 100, sort = -1, direction = 1, order, visible;
  const toggle = (name, title, target) => {
    const control = iconButton(name, title, () => {
      target.hidden = !target.hidden;
      control.setAttribute("aria-pressed", String(!target.hidden));
      if (target === filterBar && !target.hidden) search.focus();
    });
    return control;
  };
  const settings = iconButton("settings", "Result columns and sorting", () => {
    const menu = element("div", "sql-columns-menu");
    menu.popover = "auto";
    const rect = settings.getBoundingClientRect();
    menu.style.left = Math.max(5, Math.min(innerWidth-270, rect.left)) + "px";
    menu.style.top = Math.max(5, Math.min(innerHeight-300, rect.bottom)) + "px";
    menu.append(button("Reset column layout", () => {
      hidden.clear(); widths.clear(); menu.hidePopover(); draw();
    }), button("Clear sorting", () => {
      sort = -1; menu.hidePopover(); draw();
    }));
    columns.forEach((field,i) => {
      const label = element("label");
      const check = element("input");
      check.type = "checkbox";
      check.checked = !hidden.has(i);
      check.onchange = () => {
        if (!check.checked && hidden.size === columns.length-1) { check.checked = true; return; }
        if (check.checked) hidden.delete(i); else hidden.add(i);
        draw();
      };
      label.append(check,field.name);
      menu.append(label);
    });
    menu.ontoggle = () => { if (!menu.matches(":popover-open")) menu.remove(); };
    root.append(menu);
    menu.showPopover();
  });
  const matrix = () => [visible.map(i => columns[i].name), ...order.map(r => visible.map(i => rows[r][i]))];
  const exportData = button("Export view…", async () => {
    try {
      const path = await call("ExportQueryCSV", delimited(matrix(), ","));
      if (path) report("Exported " + order.length + " rows to " + path);
    } catch (error) { handle(error); }
  });
  const exportAll = button("Export all…", async () => {
    if (snapshot.exporting) {
      try { await call("CancelExport", resultId); } catch (error) { handle(error); }
      return;
    }
    snapshot.exporting = true;
    exportAll.textContent = "Cancel export";
    const progress = remote && setInterval(async () => {
      try {
        const n = await call("ExportProgress", resultId);
        if (snapshot.exporting) exportAll.textContent = "Cancel · " + Math.floor(100*n/total) + "%";
      } catch { clearInterval(progress); }
    }, 800);
    try {
      const path = remote ? await call("ExportAllCSV",resultId) :
        await call("ExportQueryCSV",delimited([columns.map(c => c.name),...rows],","));
      if (path) report("Exported " + total.toLocaleString() + " rows to " + path);
    } catch (error) { handle(error); }
    finally {
      clearInterval(progress);
      snapshot.exporting = false;
      exportAll.textContent = "Export all…";
    }
  });
  exportAll.title = "CSV · All rows and columns in original query order, ignoring grid filters";
  exportData.title = "CSV · Filtered " + scope + " and visible columns";
  const pin = iconButton("pin", "Pin result to keep it on rerun", () => {
    snapshot.pinned = !snapshot.pinned;
    pin.setAttribute("aria-pressed", String(snapshot.pinned));
    controls.update();
  });
  const rerun = iconButton("refresh", "Rerun result query", () => controls.rerun(snapshot));
  rerun.disabled = snapshot.mode !== "read";
  tools.append(rerun, iconButton("stop", "Stop result query", controls.stop), pin,
    element("span","toolbar-divider"), toggle("search","Filter loaded rows",filterBar),
    toggle("terminal","Show result SQL",statement), settings, element("div","spacer"),
    button("Copy TSV", () => copy(delimited(matrix(), "\t"))), exportData, exportAll);
  filterBar.append(column, search, iconButton("close", "Clear filter", () => {
    search.value = ""; search.focus(); reset();
  }));
  const count = element("span");
  const pages = element("span");
  const pageSize = element("select");
  pageSize.setAttribute("aria-label","Rows per page");
  for (const n of [25,50,100,250]) pageSize.add(new Option(n + " rows",String(n),false,n === size));
  const prev = iconButton("right","Previous page", () => navigate(page-1));
  prev.classList.add("grid-prev");
  const next = iconButton("right","Next page", () => navigate(page+1));
  const jump = element("input","grid-jump");
  jump.type = "number";
  jump.min = "1";
  jump.title = "Go to page · Enter";
  jump.setAttribute("aria-label","Page number");
  jump.onkeydown = e => {
    if (e.key === "Enter") { e.preventDefault(); navigate(jump.valueAsNumber-1); }
  };
  jump.onblur = () => { jump.value = page+1; };
  footer.append(count,element("div","spacer"),pageSize,prev,jump,pages,next);
  pageSize.onchange = () => navigate(Math.floor(page*size/Number(pageSize.value)),Number(pageSize.value));
  let loading = false;
  async function navigate(target, limit = size) {
    if (loading) return;
    const last = Math.max(0,Math.ceil((remote ? total : order.length)/limit)-1);
    if (!Number.isInteger(target) || target < 0 || target > last) { jump.value = page+1; return; }
    try {
      if (remote) {
        loading = true;
        draw();
        const batch = await call("ResultPage",resultId,target*limit,limit);
        rows = decodeRows(batch,columns.length);
      }
      size = limit;
      page = target;
    } catch (error) { if (!snapshot.closed) handle(error); }
    finally {
      loading = false;
      pageSize.value = size;
      if (!snapshot.closed) draw();
    }
  }
  root.append(tools, filterBar, statement, box, footer);

  function reset() { if (!remote) page = 0; draw(); }
  search.oninput = column.onchange = reset;
  function draw() {
    visible = columns.map((_,i) => i).filter(i => !hidden.has(i));
    order = orderedRows({columns,rows}, search.value, Number(column.value), sort, direction);
    const length = remote ? total : order.length;
    const max = Math.max(1,Math.ceil(length/size));
    page = Math.min(page,max-1);
    const start = page*size;
    const range = length ? (start+1).toLocaleString() + "–" + Math.min(start+size,length).toLocaleString() + " of " : "";
    count.textContent = loading ? "Loading page…" : range + length.toLocaleString() + " rows · " +
      (remote ? (search.value ? order.length + " matches on page" : "Sort & filter this page") : snapshot.elapsed);
    jump.max = max;
    jump.value = page+1;
    pages.textContent = "/ " + max.toLocaleString();
    jump.disabled = pageSize.disabled = loading;
    prev.disabled = loading || !page;
    next.disabled = loading || page+1 >= max;
    const table = element("table","sql-grid");
    const header = table.createTHead().insertRow();
    const numbers = element("th","","#");
    numbers.style.minWidth = Math.max(46, String(total).length*8+20) + "px";
    header.append(numbers);
    for (const i of visible) {
      const field = columns[i];
      const th = element("th");
      const name = button(field.name + (sort === i ? (direction === 1 ? " ↑" : " ↓") : ""), () => {
        if (sort !== i) { sort=i; direction=1; }
        else if (direction === 1) direction=-1;
        else sort=-1;
        reset();
      });
      name.title = field.name + " · " + field.type + " · Click to sort";
      name.append(element("small","",field.type));
      const grip = element("span","grid-grip");
      const width = n => { th.style.width = th.style.minWidth = th.style.maxWidth = n + "px"; };
      width(widths.get(i) || Math.max(115,Math.min(320,field.name.length*8+field.type.length*7+46)));
      grip.onpointerdown = event => {
        const x = event.clientX, initial = th.offsetWidth;
        grip.setPointerCapture(event.pointerId);
        grip.onpointermove = move => {
          const n = Math.max(70,initial + move.clientX-x);
          widths.set(i,n); width(n);
        };
        grip.onlostpointercapture = () => { grip.onpointermove = null; };
      };
      th.append(name,grip);
      header.append(th);
    }
    const body = table.createTBody();
    pageRows().forEach((r,k) => {
      const tr = body.insertRow();
      const title = "Row " + (start+k+1);
      const fields = () => visible.map(i => [columns[i].name, rows[r][i], columns[i].type]);
      const inspectRow = () => openRowViewer(title, fields(), {copy});
      const number = element("th","",String(start+k+1));
      number.title = "Inspect row";
      number.onclick = () => inspectSelection(title, fields());
      number.ondblclick = inspectRow;
      tr.append(number);
      for (const i of visible) {
        const value = rows[r][i];
        const cell = tr.insertCell();
        cell.textContent = resultTextPreview(value);
        cell.classList.toggle("is-null", value == null);
        cell.title = "Click to inspect row · Double-click for full value";
        cell.onclick = () => inspectSelection(title, fields(), visible.indexOf(i));
        cell.tabIndex = 0;
        cell.ondblclick = () => openCellViewer(columns[i].name, value, {type: columns[i].type, isAdobe: true, copy});
        cell.onkeydown = e => {
          if (e.key === "Enter") cell.ondblclick();
          if ((e.ctrlKey || e.metaKey) && e.key === "c" && !window.getSelection().toString()) {
            e.preventDefault(); copy(value ?? "");
          }
        };
        cell.dataset.dbMenu = "";
        cell.dbMenu = () => [
          {label:"Inspect cell",action:cell.ondblclick}, {label:"Inspect row",action:inspectRow},
          {label:"Copy cell",action:() => copy(value ?? "")},
          {label:"Copy row as TSV",action:() => copy(delimited([visible.map(j => rows[r][j])],"\t"))},
          {label:"Hide column",disabled:visible.length <= 1,action:() => { hidden.add(i); draw(); }},
        ];
      }
    });
    box.replaceChildren(table);
    box.scrollTop = 0;
    if (!order.length) box.append(element("p","sql-empty",rows.length ? "No rows match the filter." : "No rows returned."));
  }
  function pageRows() {
    return remote ? order : order.slice(page * size, (page + 1) * size);
  }
  function aiSample() {
    const selected = visible.slice(0, 12);
    const sampleRows = pageRows();
    const clip = (value, limit) => value == null || value.length <= limit
      ? value : value.slice(0, limit) + "…";
    return {
      total_rows: total,
      page: page + 1,
      filtered: Boolean(search.value),
      matching_rows_on_page: sampleRows.length,
      columns: selected.map(i => ({name: clip(columns[i].name, 80), type: clip(columns[i].type, 40)})),
      omitted_columns: columns.length - selected.length,
      rows: sampleRows.slice(0, 10).map(r => selected.map(i => clip(rows[r][i], 60))),
    };
  }
  draw();
  return {root, aiSample};
}

export function resultPanel(rerun, stop, onActiveChange) {
  const root = element("section","sql-results");
  const tabs = element("div","result-strip");
  const body = element("div","result-body");
  const log = element("div","sql-log");
  log.setAttribute("aria-live","polite");
  const snapshots = [];
  let sequence = 0, active = null;
  const output = button("Output", () => show(null));
  output.prepend(icon(element("span"),"terminal"));
  const strip = element("div","result-tabs");
  tabs.append(output, strip);
  root.append(tabs,body);

  function update() {
    output.classList.toggle("active", !active);
    strip.replaceChildren();
    for (const snapshot of snapshots) {
      const tab = element("div","result-tab" + (active === snapshot ? " active" : ""));
      const select = button("Result " + snapshot.id, () => show(snapshot));
      select.title = snapshot.sql;
      select.prepend(icon(element("span"),snapshot.pinned ? "pin" : "table"));
      tab.append(select, iconButton("close","Close result", () => {
        if (snapshot.exporting) return report("Cancel the export before closing this result.");
        release(snapshot);
        snapshots.splice(snapshots.indexOf(snapshot),1);
        show(active === snapshot ? snapshots.at(-1) : active);
      }));
      strip.append(tab);
    }
  }
  function show(snapshot) {
    active = snapshot || null;
    update();
    body.replaceChildren(active?.grid.root || log);
    strip.querySelector(".active")?.scrollIntoView({block:"nearest",inline:"nearest"});
    onActiveChange?.();
  }
  function message(text, error = false, reveal = true) {
    const line = element("div",error ? "sql-error" : "");
    line.append(element("time","",new Date().toLocaleTimeString()),element("span","",text));
    log.prepend(line);
    if (log.childElementCount > 100) log.lastChild.remove();
    if (reveal) show(null);
  }
  function add(result, sql, elapsed, mode, target) {
    const slot = active && !active.pinned && !active.exporting ? active : snapshots.findLast(s => !s.pinned && !s.exporting);
    const snapshot = {id:slot?.id ?? ++sequence, pinned:false, result, sql, elapsed, mode, target};
    release(slot);
    snapshot.grid = grid(snapshot, {rerun,stop,update});
    if (slot) snapshots[snapshots.indexOf(slot)] = snapshot;
    else snapshots.push(snapshot);
    show(snapshot);
  }
  show(null);
  return {root, message, add, full:() => snapshots.length >= 16 && snapshots.every(s => s.pinned || s.exporting),
    activeResult: () => active?.id,
    aiSample() {
      if (!active) return undefined;
      const sample = {result: active.id, query: active.sql.slice(0, 1600),
        query_truncated: active.sql.length > 1600, ...active.grid.aiSample()};
      const encoder = new TextEncoder();
      while (sample.rows.length && encoder.encode(JSON.stringify(sample)).length > 14 * 1024) sample.rows.pop();
      return sample;
    },
    reset() { snapshots.forEach(release); snapshots.length = 0; log.replaceChildren(); sequence = 0; show(null); }};
}
