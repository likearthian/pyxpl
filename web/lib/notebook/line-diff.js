// Use a line-based longest common subsequence for the changed region.
export function diffLines(before, after) {
  const oldLines = before.split("\n");
  const newLines = after.split("\n");
  const rows = [];
  let first = 0;
  let oldEnd = oldLines.length;
  let newEnd = newLines.length;
  const add = (kind, text) => rows.push({kind, text});
  while (first < oldEnd && first < newEnd && oldLines[first] === newLines[first]) {
    add("same", oldLines[first++]);
  }
  while (oldEnd > first && newEnd > first && oldLines[oldEnd - 1] === newLines[newEnd - 1]) {
    oldEnd--;
    newEnd--;
  }
  const oldCount = oldEnd - first;
  const newCount = newEnd - first;
  let lengths;
  if (oldCount && newCount && oldCount * newCount <= 250000) {
    const width = newCount + 1;
    lengths = Array.from({length: oldCount + 1}, () => new Uint32Array(width));
    for (let i = oldCount - 1; i >= 0; i--) {
      for (let j = newCount - 1; j >= 0; j--) {
        lengths[i][j] = oldLines[first + i] === newLines[first + j]
          ? 1 + lengths[i + 1][j + 1]
          : Math.max(lengths[i + 1][j], lengths[i][j + 1]);
      }
    }
  }
  let i = 0;
  let j = 0;
  while (i < oldCount || j < newCount) {
    if (lengths && i < oldCount && j < newCount && oldLines[first + i] === newLines[first + j]) {
      add("same", oldLines[first + i++]);
      j++;
    } else if (i < oldCount && (j === newCount || !lengths || lengths[i + 1][j] >= lengths[i][j + 1])) {
      add("removed", oldLines[first + i++]);
    } else {
      add("added", newLines[first + j++]);
    }
  }
  for (const line of oldLines.slice(oldEnd)) add("same", line);
  return rows;
}
