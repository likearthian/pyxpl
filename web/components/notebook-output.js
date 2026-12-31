import {$, element} from "./dom.js";
import {inspectSelection} from "./inspector.js";
import {ansi, escapeHTML, sourceText} from "../lib/text.js";

function parseOutputStructure(value) {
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

function renderOutputTree(node, schema, depth = 0) {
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

function inspectOutputValue(column, value, schema) {
  $("output-value-title").textContent = column || "Cell value";
  $("output-value-text").textContent = value;
  const structure = parseOutputStructure(value);
  const tree = $("output-value-tree");
  tree.replaceChildren();
  if (structure) tree.append(renderOutputTree(structure, schema));
  tree.hidden = !structure;
  $("output-value-source").open = !structure;
  $("output-value-dialog").showModal();
}

function renderOutputTable(html, plain, schema, previewRows = null) {
  const template = element("template");
  template.innerHTML = html;
  const tables = template.content.querySelectorAll("table");
  if (tables.length !== 1) return null;
  const source = tables[0];
  const isDataframe = source.classList.contains("dataframe");
  const rows = Array.from(source.rows);
  if (!rows.length) return null;
  if (template.content.querySelector("img, svg, math, a, button, input, iframe, canvas, video, audio, details, select")) return null;

  const headCount = source.tHead?.rows.length || (Array.from(rows[0].cells).every((cell) => cell.tagName === "TH") ? 1 : 0);
  const columns = rows.reduce((max, row) => Math.max(max,
    Array.from(row.cells).reduce((width, cell) => width + cell.colSpan, 0)), 0);
  if (!columns) return null;
  source.remove();
  for (const style of template.content.querySelectorAll("style")) style.remove();
  const surrounding = template.content.textContent.trim();
  const shapePattern = /^shape:\s*\((\d+(?:[_,]\d{3})*)\s*,\s*(\d+(?:[_,]\d{3})*)\)$/i;
  const dimensionsPattern = /^([\d,_]+)\s+rows?\s*[×x]\s*([\d,_]+)\s+columns?$/i;
  if (!isDataframe && surrounding && !shapePattern.test(surrounding) && !dimensionsPattern.test(surrounding)) return null;
  const shape = surrounding.match(shapePattern) || surrounding.match(dimensionsPattern) ||
    plain.split("\n", 1)[0].trim().match(shapePattern);
  const bodyRows = rows.slice(headCount);
  const isOmission = (cell) => /^(?:\.{3}|…)$/.test(cell.textContent.trim());
  const omittedRows = new Set(bodyRows.filter((row) => row.cells.length && Array.from(row.cells).every(isOmission)));
  const headerCells = Array.from(rows[0].cells);
  const typeCells = source.classList.contains("dataframe") && headCount === 2 &&
    headerCells.length === columns && rows[1].cells.length === columns &&
    Array.from(rows[1].cells).every((cell) => cell.tagName === "TD")
    ? rows[1].cells : null;
  const indexed = bodyRows.length > 0 && bodyRows.every((row) => row.cells[0]?.tagName === "TH" &&
    row.cells[0].rowSpan === 1 && row.cells.length === columns);

  const panel = element("div", "output-table-panel");
  const summary = element("div", "output-table-summary");
  const label = (count, unit) => count.toLocaleString() + " " + unit + (count === 1 ? "" : "s");
  const visibleRows = bodyRows.length - omittedRows.size;
  const visibleColumns = columns - Number(indexed) - headerCells.filter(isOmission).length;
  const rowCount = shape ? Number(shape[1].replace(/[_,]/g, "")) : visibleRows;
  const columnCount = shape ? Number(shape[2].replace(/[_,]/g, "")) : visibleColumns;
  const dimensions = element("span", "", label(rowCount, "row") + " × " + label(columnCount, "column"));
  summary.append(dimensions);
  if (omittedRows.size || headerCells.some(isOmission) || rowCount > visibleRows || columnCount > visibleColumns) {
    if (!shape) dimensions.textContent = label(visibleRows, "visible row") + " × " + label(visibleColumns, "visible column");
    summary.append(element("span", "output-table-preview", "Preview"));
  }

  const scroll = element("div", "output-table-scroll");
  scroll.tabIndex = 0;
  scroll.setAttribute("role", "region");
  scroll.setAttribute("aria-label", "Output table, " + dimensions.textContent);
  const table = element("table", "output-table" + (columns === 1 ? " single-column" : ""));
  if (indexed) table.classList.add("indexed");
  const head = table.createTHead();
  const body = table.createTBody();
  rows.forEach((row, index) => {
    if (typeCells && index === 1) return;
    const isHeader = index < headCount;
    const target = (isHeader ? head : body).insertRow();
    if (omittedRows.has(row)) target.className = "output-omission";
    Array.from(row.cells).forEach((cell, column) => {
      const value = previewRows?.[index - headCount]?.[column] ?? cell.textContent;
      const text = value.trim();
      const item = element(cell.tagName.toLowerCase());
      if (cell.colSpan !== 1) item.colSpan = cell.colSpan;
      if (cell.rowSpan !== 1) item.rowSpan = cell.rowSpan;
      if (!isHeader && /^[+-]?(?:\d+(?:\.\d*)?|\.\d+)(?:e[+-]?\d+)?$/i.test(text)) {
        item.classList.add("output-number");
      }
      const inspectable = (isDataframe && cell.tagName === "TD" && !omittedRows.has(row)) ||
        text.length > 44 || /[\r\n]/.test(text) || /^[{\[]/.test(text);
      if (!isHeader && inspectable) {
        const columnName = headerCells.length === columns && row.cells.length === columns
          ? headerCells[column].textContent : null;
        const heading = columnName?.trim() || "Cell value";
        const button = element("button", "output-value", text);
        button.type = "button";
        button.title = "Click to inspect row · Double-click for full value";
        button.setAttribute("aria-label", "Inspect value in " + heading + ", preview row " + (index - headCount + 1));
        const columnSchema = columnName !== null && schema && Object.hasOwn(schema, columnName) ? schema[columnName] : null;
        button.ondblclick = () => inspectOutputValue(heading, value, columnSchema);
        button.onclick = event => {
          if (!event.detail || !button.closest(".editor-scroll")) {
            event.stopPropagation();
            inspectOutputValue(heading, value, columnSchema);
          }
        };
        item.append(button);
      } else {
        item.textContent = text;
        if (text) item.title = text;
        const dtype = index === 0 && typeCells?.[column].textContent.trim();
        if (dtype && !isOmission(cell)) item.append(element("span", "output-column-type", dtype));
      }
      target.append(item);
    });
  });
  const labels = headerCells.map(cell => cell.textContent.trim());
  const types = typeCells && Array.from(typeCells, cell => cell.textContent.trim());
  body.onclick = event => {
    const cell = event.target.closest("td, th");
    const row = cell?.parentElement;
    if (!row || row.classList.contains("output-omission") || !scroll.closest(".editor-scroll")) return;
    const index = row.sectionRowIndex;
    const fields = Array.from(row.cells, (item, i) => [
      (headCount && labels[i]) || (indexed && !i ? "Index" : "Column " + (i + 1)),
      previewRows?.[index]?.[i] ?? item.textContent, types?.[i],
    ]);
    inspectSelection("Preview row " + (index + 1), fields, cell.cellIndex);
  };
  scroll.append(table);
  panel.append(summary, scroll);
  return panel;
}

export function renderOutputs(outputs) {
  const root = element("div", "cell-output");
  for (const output of outputs || []) {
    const mime = output.data || {};
    const imageType = ["image/png", "image/jpeg", "image/gif", "image/svg+xml"].find((type) => mime[type]);
    if (output.output_type === "stream") {
      root.append(element("pre", output.name === "stderr" ? "error" : "", sourceText(output.text).replace(ansi, "")));
    } else if (output.output_type === "error") {
      const traceback = Array.isArray(output.traceback) && output.traceback.length ? output.traceback.join("\n") : output.ename + ": " + output.evalue;
      root.append(element("pre", "error", traceback.replace(ansi, "")));
    } else if (imageType) {
      const img = element("img");
      img.alt = "Notebook image output";
      const contents = sourceText(mime[imageType]);
      img.src = "data:" + imageType + (imageType === "image/svg+xml" ? "," + encodeURIComponent(contents) : ";base64," + contents.replace(/[^A-Za-z0-9+/=]/g, ""));
      root.append(img);
    } else if (isDataframePreview(mime["application/vnd.pyxpl.dataframe+json"])) {
      root.append(renderDataframePreview(mime["application/vnd.pyxpl.dataframe+json"]));
    } else if (mime["text/html"]) {
      const html = sourceText(mime["text/html"]);
      const table = renderOutputTable(html, sourceText(mime["text/plain"]), mime["application/vnd.pyxpl.polars-schema+json"]);
      if (table) {
        root.append(table);
        continue;
      }
      const frame = element("iframe");
      frame.title = "Notebook HTML output";
      frame.setAttribute("sandbox", "");
      const rows = html.match(/<tr(?:\s|>)/gi)?.length || 0;
      frame.style.height = Math.min(420, rows ? 35 + rows * 27 : 180) + "px";
      frame.srcdoc = '<!doctype html><meta http-equiv="Content-Security-Policy" content="default-src \'none\'; style-src \'unsafe-inline\'; img-src data:; form-action \'none\'; base-uri \'none\'">' +
        '<style>html{color-scheme:dark;pointer-events:none}body{margin:2px;color:#dddfe4;font:12px Consolas,monospace;overflow:auto;pointer-events:auto}a,form,button,input{pointer-events:none}table{border-collapse:collapse;text-align:left}td,th{padding:5px 12px;border-bottom:1px solid #42454b;text-align:left!important}th{background:#303239;color:#c0c5ce}</style>' + html;
      root.append(frame);
    } else if (mime["text/plain"] != null) {
      root.append(element("pre", "", sourceText(mime["text/plain"]).replace(ansi, "")));
    }
  }
  root.hidden = !root.children.length;
  return root;
}

export function renderDataframePreview({shape, columns, dtypes, rows}) {
  if (!columns.length) return element("div", "empty", "This dataframe has no columns.");
  const htmlRow = (values, tag) => "<tr>" + values.map((value) =>
    "<" + tag + ">" + escapeHTML(value) + "</" + tag + ">").join("") + "</tr>";
  const html = '<table class="dataframe"><thead>' + htmlRow(columns, "th") + htmlRow(dtypes, "td") +
    "</thead><tbody>" + rows.map((row) => htmlRow(row, "td")).join("") + "</tbody></table>";
  return renderOutputTable(html, "shape: (" + shape.join(", ") + ")", null, rows);
}

function isDataframePreview(preview) {
  return Array.isArray(preview?.shape) && preview.shape.length === 2 &&
    Array.isArray(preview.columns) && Array.isArray(preview.dtypes) &&
    Array.isArray(preview.rows) && preview.rows.every(Array.isArray);
}
