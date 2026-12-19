export const id = () => Array.from(crypto.getRandomValues(new Uint8Array(8)), (value) => value.toString(16).padStart(2, "0")).join("");

export const defaultBook = () => ({
  nbformat: 4, nbformat_minor: 5,
  metadata: {kernelspec: {display_name: "Python 3", language: "python", name: "python3"}, language_info: {name: "python"}},
  cells: [],
});

export function newCell(kind, source = "") {
  const cell = {id: id(), cell_type: kind, metadata: {}, source};
  if (kind === "code") Object.assign(cell, {execution_count: null, outputs: []});
  return cell;
}
