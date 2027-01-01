import {ansi, sourceText} from "../text.js";

const encoder = new TextEncoder();
const contentBudget = 120 * 1024 - 512;
const maxExcerptLength = 3000;
const maxOutputLength = 1600;
const size = (value) => encoder.encode(JSON.stringify(value)).length;

function textOutput(cell) {
  if (!Array.isArray(cell?.outputs)) return "";
  return cell.outputs.slice(-4).map((output) => {
    let text = "";
    if (output?.output_type === "error") {
      text = Array.isArray(output.traceback) && output.traceback.length
        ? output.traceback.join("\n") : output.ename + ": " + output.evalue;
    } else if (output?.output_type === "stream") {
      text = sourceText(output.text);
    } else {
      text = sourceText(output?.data?.["text/plain"]);
    }
    return text.slice(-maxOutputLength).replace(ansi, "");
  }).filter(Boolean).join("\n").slice(-maxOutputLength);
}

export function buildNotebookContext(cells, selected, {includeTarget = false} = {}) {
  const targetOutput = textOutput(cells[selected]);
  const available = contentBudget - size(targetOutput);
  const sources = new Map();
  let remaining = available;

  function add(index, excerpt = false) {
    const cell = cells[index];
    const source = sourceText(cell.source);
    const truncated = excerpt && source.length > maxExcerptLength;
    if (!excerpt && source.length > remaining) return false;
    const entry = {
      index: index + 1, cell_type: cell.cell_type,
      source: truncated ? source.slice(0, maxExcerptLength) : source,
      ...(truncated ? {source_truncated: true} : {}),
    };
    const bytes = size(entry) + 1;
    if (bytes > remaining) return false;
    sources.set(index, entry);
    remaining -= bytes;
    return true;
  }

  const expected = cells.length - Number(!includeTarget && Boolean(cells[selected]));
  for (let index = 0; index < cells.length; index++) {
    if ((includeTarget || index !== selected) && !add(index)) {
      sources.clear();
      remaining = available;
      break;
    }
  }
  if (sources.size < expected) {
    if (includeTarget && cells[selected]) add(selected, true);
    for (let distance = 1; distance < cells.length && remaining > 0; distance++) {
      if (selected - distance >= 0) add(selected - distance, true);
      if (selected + distance < cells.length) add(selected + distance, true);
    }
  }
  for (const [index, entry] of sources) {
    const output = textOutput(cells[index]);
    if (!output) continue;
    const bytes = size(output) + 10;
    if (bytes > remaining) continue;
    entry.output = output;
    remaining -= bytes;
  }
  return {
    target_cell: selected + 1,
    cell_count: cells.length,
    omitted_cells: expected - sources.size,
    ...(targetOutput ? {target_output: targetOutput} : {}),
    cells: [...sources.values()].sort((a, b) => a.index - b.index),
  };
}
