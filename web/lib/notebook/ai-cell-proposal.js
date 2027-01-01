import {element} from "../../components/dom.js";
import {sourceText} from "../text.js";
import {diffLines} from "./line-diff.js";
import {newCell} from "./model.js";

const normalize = (source) => source.replace(/\r\n?/g, "\n");
const cellTypes = new Set(["code", "markdown", "raw"]);
const staleMessage = "The notebook changed after this proposal was requested. Ask for a fresh proposal.";

function notebookContent(book) {
  return JSON.stringify({
    ...book,
    cells: book.cells.map(cell => ({...cell, source: normalize(sourceText(cell.source))})),
  }, (_key, value) => value && typeof value === "object" && !Array.isArray(value)
    ? Object.fromEntries(Object.keys(value).sort().map(key => [key, value[key]]))
    : value);
}

async function fingerprint(content) {
  const digest = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(content));
  return Array.from(new Uint8Array(digest), byte => byte.toString(16).padStart(2, "0")).join("");
}

export function snapshotNotebook(tab) {
  if (!tab) return null;
  return {
    content: notebookContent(tab.book),
    cells: tab.book.cells.map(cell => ({type: cell.cell_type, source: normalize(sourceText(cell.source))})),
  };
}

export async function prepareCellProposal(snapshot, context, edits) {
  if (!edits?.length) return null;
  if (!snapshot || !context) throw new Error("Open the paired notebook to request cell changes.");
  const complete = new Set(context.cells.filter(cell => !cell.source_truncated).map(cell => cell.index));
  const changes = [];
  let nextIndex = snapshot.cells.length;

  for (const {cell, cell_type: type, source} of edits) {
    const before = snapshot.cells[cell - 1];
    if (cell > 0 && (!before || !complete.has(cell) || before.type !== type)) {
      throw new Error("The model proposed changing a cell whose full source was unavailable or whose type did not match.");
    }
    const after = normalize(source);
    if (before?.source === after) continue;
    changes.push({index: before ? cell - 1 : nextIndex++, before: before?.source ?? null, after, type});
  }
  return changes.length ? {fingerprint: await fingerprint(snapshot.content), changes} : null;
}

export function isCellProposal(proposal) {
  return typeof proposal?.fingerprint === "string" && /^[a-f0-9]{64}$/.test(proposal.fingerprint) &&
    Array.isArray(proposal.changes) && proposal.changes.length > 0 &&
    proposal.changes.every(change => change && Number.isSafeInteger(change.index) && change.index >= 0 &&
      cellTypes.has(change.type) && typeof change.after === "string" &&
      (change.before === null || typeof change.before === "string"));
}

export async function applyCellProposal(proposal, findNotebook) {
  const tab = findNotebook();
  if (!tab) throw new Error("Open the paired notebook before applying changes.");
  if (tab.busy) throw new Error("Wait for the paired notebook to finish running before applying changes.");
  const content = notebookContent(tab.book);
  if (await fingerprint(content) !== proposal.fingerprint || findNotebook() !== tab ||
      notebookContent(tab.book) !== content) throw new Error(staleMessage);
  if (tab.busy) throw new Error("Wait for the paired notebook to finish running before applying changes.");
  const cells = tab.book.cells;
  const added = [];
  const replacements = new Map();
  for (const {index, before, after, type} of proposal.changes) {
    if (before === null) {
      if (index !== cells.length + added.length) throw new Error(staleMessage);
      const cell = newCell(type, after);
      if (tab.book.nbformat_minor < 5) delete cell.id;
      added.push(cell);
    } else {
      const cell = cells[index];
      if (!cell || cell.cell_type !== type || normalize(sourceText(cell.source)) !== before ||
          replacements.has(cell)) throw new Error(staleMessage);
      replacements.set(cell, after);
    }
  }
  for (const [cell, after] of replacements) {
    cell.source = after;
  }
  cells.push(...added);
  return tab;
}

export function cellProposalPreview(proposal) {
  const preview = element("div", "ai-cell-proposal-preview");
  for (const {index, before, after, type} of proposal.changes) {
    const label = (before === null ? "New cell " : "Cell ") + (index + 1) + " · " + type;
    const heading = element("h3", "", label);
    const diff = element("div", "ai-cell-proposal-diff");
    diff.tabIndex = 0;
    diff.setAttribute("role", "region");
    diff.setAttribute("aria-label", label);
    const rows = before !== null ? diffLines(before, after)
      : after.split("\n").map(text => ({kind: "added", text}));
    for (const {kind, text} of rows) {
      diff.append(element("div", "ai-diff-" + kind, {same: "  ", added: "+ ", removed: "− "}[kind] + text));
    }
    preview.append(heading, diff);
  }
  return preview;
}
