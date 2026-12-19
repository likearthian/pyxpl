import {call} from "../api/workbench.js";

function columnCompletionContext(source) {
  const tokens = /#[^\n]*|"""[\s\S]*?"""|'''[\s\S]*?'''|"(?:\\.|[^"\\])*"|'(?:\\.|[^'\\])*'|[\p{ID_Start}_]\p{ID_Continue}*|[^\s]/gu;
  const stack = [];
  let previous = [];
  const identifier = /^[\p{ID_Start}_]\p{ID_Continue}*$/u;
  for (const [token] of source.matchAll(tokens)) {
    if (token.startsWith("#")) continue;
    const [member, dot, name, qualifier] = previous;
    const receiver = dot === "." && qualifier !== "." && identifier.test(name ?? "") ? name : null;
    if (token === "(" || token === "[" || token === "{") {
      const frame = {token, commas: 0};
      if (token === "(" && receiver && member === "select") frame.select = receiver;
      if (token === "(" && (receiver === "pl" || receiver === "polars") && member === "col") frame.col = true;
      if (token === "[" && receiver && member === "loc") frame.loc = receiver;
      if (token === "[" && dot !== "." && identifier.test(member ?? "")) frame.index = member;
      if (token === "[" && (member === "[" || member === "(" || member === ",")) frame.list = true;
      stack.push(frame);
    } else if (token === ")" || token === "]" || token === "}") {
      stack.pop();
    } else if (token === "," && stack.length) {
      stack.at(-1).commas++;
    }
    previous = [token, ...previous.slice(0, 3)];
  }
  const inner = stack.at(-1);
  const frame = inner?.list ? stack.at(-2) : inner;
  if (frame?.select) return {name: frame.select, kind: "polars"};
  if (frame?.col) {
    const select = stack.findLast((entry) => entry.select);
    return {name: select?.select ?? "", kind: "polars"};
  }
  if (frame?.loc && frame.commas === 1) return {name: frame.loc, kind: "pandas"};
  if (frame?.index) return {name: frame.index, kind: ""};
  return null;
}

export async function completePythonString(tab, line, end, explicit, preceding, projectPath) {
  const tokens = /#[^\n]*|"((?:\\.|[^"\\])*)("|\\?$)|'((?:\\.|[^'\\])*)('|\\?$)/gu;
  const token = [...line.matchAll(tokens)].at(-1);
  if (!token || token.index + token[0].length !== line.length || token[0][0] === "#") return undefined;
  const quote = token[0][0];
  if ((token[2] ?? token[4]) === quote) return undefined;

  const before = line.slice(0, token.index);
  const literalPrefix = /(?:^|[^\p{ID_Continue}])([rbuf]+)$/iu.exec(before)?.[1].toLowerCase() || "";
  if (/[fb]/.test(literalPrefix)) return null;
  const raw = literalPrefix.includes("r");
  const typed = token[0].slice(1);
  const prefix = raw ? typed : typed.replace(/\\([\\"'])/g, "$1");
  const context = literalPrefix ? before.slice(0, -literalPrefix.length) : before;
  const column = columnCompletionContext((preceding ?? "") + context);
  let matches;
  if (column) {
    if (tab.busy || tab.status !== "ready") return null;
    matches = await call("CompleteColumns", tab.id, column.name, prefix, column.kind);
    if (matches === null) return undefined;
  } else {
    if (!typed && !explicit) return null;
    matches = await call("CompletePath", tab.kernelFolder ?? (tab.folder || projectPath), prefix);
  }
  const options = (matches || []).filter((value) => !raw || !value.includes(quote)).map((value) => ({
    label: value,
    type: column ? "property" : value.endsWith("/") ? "folder" : "file",
    apply: raw ? value : value.replace(/[\\"'\n\r\t]/g, (char) => {
      if (char === "\n") return "\\n";
      if (char === "\r") return "\\r";
      if (char === "\t") return "\\t";
      return char === quote || char === "\\" ? "\\" + char : char;
    }),
  }));
  return options.length ? {from: end - typed.length, options, filter: false} : null;
}
