import {inferSQL, sqlIdentifier} from "./sql-inference.js";
import {googleSQL, postgresSQL, sparkSQL} from "./sql-functions.js";

// The editor uses offsets in UTF-16 code units, as does CodeMirror.
const keywords = ("SELECT FROM WHERE AS DISTINCT ORDER BY GROUP HAVING LIMIT OFFSET JOIN LEFT RIGHT INNER FULL OUTER ON USING AND OR NOT IN BETWEEN LIKE IS NULL TRUE FALSE ASC DESC WITH RECURSIVE UNION ALL EXCEPT INTERSECT CASE WHEN THEN ELSE END OVER PARTITION QUALIFY CROSS UNNEST WINDOW INSERT INTO VALUES UPDATE SET DELETE CREATE ALTER TABLE VIEW SCHEMA DROP RETURNING").split(" ");
const dialectExtraKeywords = {
  postgres: "ILIKE LATERAL MATERIALIZED CONFLICT DO NOTHING FILTER NULLS FIRST LAST FETCH".split(" "),
  adobe: "ILIKE RLIKE REGEXP LATERAL VIEW EXPLODE POSEXPLODE STRUCT ARRAY MAP DISTRIBUTE CLUSTER SORT TABLESAMPLE PIVOT UNPIVOT NULLS FIRST LAST SEMI ANTI".split(" "),
  bigquery: "OPTIONS CLUSTER PIVOT UNPIVOT SYSTEM_TIME STRUCT ARRAY".split(" "),
  sqlite: "PRAGMA WITHOUT ROWID AUTOINCREMENT GLOB STRICT ATTACH DETACH REINDEX".split(" "),
  mysql: "AUTO_INCREMENT ENGINE CHARSET COLLATE UNSIGNED ZEROFILL ENUM DESCRIBE SHOW CHANGE MODIFY RENAME TRUNCATE DUPLICATE IGNORE STRAIGHT_JOIN USE".split(" "),
};
const bigQueryTableFunctions = new Set(["APPENDS", "CHANGES", "EXTERNAL_OBJECT_TRANSFORM", "EXTERNAL_QUERY", "GAP_FILL", "OBJ.LIST", "UNNEST", "VECTOR_INDEX.STATISTICS", "VECTOR_SEARCH"]);
function isBigQueryTableFunction(name) {
  return name.startsWith("ML.") || name.startsWith("AI.") || bigQueryTableFunctions.has(name);
}
function keywordsFor(dialect) {
  const extra = dialectExtraKeywords[dialect];
  return extra ? [...new Set([...keywords, ...extra])] : keywords;
}
const functions = {
  COUNT: ["expression or *", "Counts rows or non-NULL values."],
  SUM: ["expression", "Adds non-NULL values."],
  AVG: ["expression", "Averages non-NULL values."],
  MIN: ["expression", "Returns the smallest non-NULL value."],
  MAX: ["expression", "Returns the largest non-NULL value."],
  COALESCE: ["value, …", "Returns the first non-NULL value."],
  NULLIF: ["value, other", "Returns NULL when the values are equal."],
  CAST: ["expression AS type", "Converts a value to another SQL type."],
  CONCAT: ["value, …", "Joins values into a string."],
  UPPER: ["text", "Converts text to uppercase."],
  LOWER: ["text", "Converts text to lowercase."],
  LENGTH: ["value", "Returns the length of a value."],
  ROUND: ["number [, precision]", "Rounds a number."],
  TRIM: ["text", "Removes characters from the ends of text."],
  SUBSTR: ["text, start [, length]", "Returns a portion of text."],
  EXTRACT: ["part FROM value", "Extracts a date or time field."],
  ROW_NUMBER: ["", "Numbers rows within a window partition."],
  RANK: ["", "Ranks rows, leaving gaps after ties."],
  DENSE_RANK: ["", "Ranks rows without gaps after ties."],
  LAG: ["value [, offset [, default]]", "Reads a value from a preceding row."],
  LEAD: ["value [, offset [, default]]", "Reads a value from a following row."],
  ABS: ["number", "Returns the absolute value."],
  ARRAY_AGG: ["expression", "Collects input values into an array."],
  STRING_AGG: ["value, delimiter", "Joins input strings with a delimiter."],
};
const bigQueryFunctions = {
  COUNTIF: ["condition", "Counts TRUE values."],
  SAFE_CAST: ["expression AS type", "Converts a value, returning NULL on runtime conversion errors."],
  DATE_TRUNC: ["value, granularity", "Truncates a date or time value to the specified granularity."],
  TIMESTAMP_TRUNC: ["timestamp, granularity [, time_zone]", "Truncates a timestamp to the specified granularity."],
  FORMAT_DATE: ["format, date", "Formats a date as text."],
  IFNULL: ["value, fallback", "Returns the fallback when the value is NULL."],
  STRUCT: ["field, …", "Builds a structured value."],
  APPROX_COUNT_DISTINCT: ["expression", "Estimates the number of distinct values."],
};
const arrayPositions = new Set(["OFFSET","ORDINAL","SAFE_OFFSET","SAFE_ORDINAL"]);
function dialectFunctions(dialect) {
  if (dialect === "bigquery") return {...googleSQL, ...bigQueryFunctions,
    ...Object.fromEntries([...arrayPositions].map(name => [name,["index","Selects an array element by position."]])),
    COUNT:functions.COUNT, STRING_AGG:["value [, delimiter]", functions.STRING_AGG[1]]};
  return dialect === "adobe" ? sparkSQL : postgresSQL;
}
const functionCatalogs = Object.fromEntries(["postgres", "mysql", "sqlite", "duckdb", "adobe", "bigquery"]
  .map(dialect => [dialect, {...functions, ...dialectFunctions(dialect)}]));
function functionDocs(name, dialect) {
  const docs = functionCatalogs[dialect] || functionCatalogs.postgres;
  if (Object.hasOwn(docs, name)) return docs[name];
  return Object.hasOwn(functions, name) ? functions[name] : null;
}

function functionName(tokens, end) {
  if (tokens[end]?.kind !== "word") return null;
  let start = end;
  while (tokens[start-1]?.text === "." && tokens[start-2]?.kind === "word") start -= 2;
  return {name:tokens.slice(start,end+1).map(token => token.text).join("").toUpperCase(),
    from:tokens[start].from, to:tokens[end].to};
}
const clauses = /^(?:SELECT|WITH|FROM|WHERE|(?:(?:LEFT|RIGHT|FULL)(?:\s+OUTER)?\s+|(?:INNER|CROSS|NATURAL)\s+)?JOIN|ON|GROUP\s+BY|HAVING|QUALIFY|ORDER\s+BY|LIMIT|VALUES|SET|RETURNING|INSERT\s+INTO|UPDATE|DELETE\s+FROM|MERGE\s+INTO)(?=[ \t]|$)/i;
const setOperator = /^(?:UNION|INTERSECT|EXCEPT)\b/i;
const same = (a,b) => a.toLowerCase() === b.toLowerCase();
const identifier = /^[\p{L}_][\p{L}\p{N}_$]*$/u;
const bare = token => token && (identifier.test(token.text) || token.kind === "quoted");
const unquote = value => value.replace(/^["\x60]|["\x60]$/g, "").replaceAll('""', '"');

export function tokenize(text) {
  const tokens = [];
  let i = 0;
  while (i < text.length) {
    const from = i, c = text[i];
    if (/\s/.test(c)) { i++; continue; }
    let kind = "word", closed = true;
    if (text.startsWith("--", i) || c === "#") {
      kind = "comment";
      while (i < text.length && text[i] !== "\n") i++;
      closed = i < text.length;
    } else if (text.startsWith("/*", i)) {
      kind = "comment";
      i += 2;
      let depth = 1;
      while (i < text.length && depth) {
        if (text.startsWith("/*", i)) { depth++; i += 2; }
        else if (text.startsWith("*/", i)) { depth--; i += 2; }
        else i++;
      }
      closed = !depth;
    } else if (c === "'" || c === '"' || c === "\x60") {
      kind = c === "'" ? "string" : "quoted";
      closed = false;
      i++;
      while (i < text.length) {
        if (text[i] === "\\") { i = Math.min(text.length, i + 2); continue; }
        if (text[i++] !== c) continue;
        if (text[i] !== c) { closed = true; break; }
        i++;
      }
    } else if (c === "$" && /^\$(?:[a-z_]\w*)?\$/i.test(text.slice(i))) {
      kind = "string";
      const tag = text.slice(i).match(/^\$\w*\$/)[0];
      const end = text.indexOf(tag, i + tag.length);
      closed = end >= 0;
      i = closed ? end + tag.length : text.length;
    } else if (/[\p{L}\p{N}_$]/u.test(c)) {
      do { i++; } while (i < text.length && /[\p{L}\p{N}_$]/u.test(text[i]));
    } else {
      i++;
      kind = "symbol";
    }
    tokens.push({from, to:i, kind, closed, text:text.slice(from, i)});
  }
  return tokens;
}

export function statementAt(text, pos) {
  let start = 0;
  const tokens = tokenize(text);
  for (const token of tokens) {
    if (token.text !== ";") continue;
    if (pos <= token.to) return {start, text:text.slice(start, token.to)};
    start = token.to;
  }
  if (start && !text.slice(start).trim()) {
    const end = start;
    start = tokens.filter(t => t.text === ";" && t.to < end).at(-1)?.to || 0;
  }
  return {start, text:text.slice(start)};
}

export function sqlErrorMessage(message, text, start, addedPrefix = 0) {
  const location = message.match(/\[(\d+):(\d+)\]/);
  if (start == null || !location) return message;
  const [line,column] = location.slice(1).map(Number);
  if (line < 1 || column < 1) return message;
  const before = text.slice(0,start).split("\n");
  const indentation = line === 1 ? [...before.at(-1)].length - addedPrefix : 0;
  return message + "\nEditor line " + (before.length + line - 1) + ", column " + Math.max(1,column + indentation);
}

export function sqlIndentEdits(sql, unit = "    ") {
  if (sql.length > 256 * 1024) return [];
  const tokens = tokenize(sql);
  if (tokens.length > 32768) return [];
  const levels = [{base:0, body:false, close:0}];
  const edits = [];
  let offset = 0, index = 0;
  for (const line of sql.split("\n")) {
    const leading = line.match(/^[ \t]*/)[0];
    const content = line.slice(leading.length);
    const level = levels.at(-1);
    let indent = level.base + Number(level.body);
    if (tokens[index]?.from === offset + leading.length) {
      if (/^[)\]]/.test(content)) indent = level.close;
      else if (clauses.test(content) || setOperator.test(content)) {
        indent = level.base;
        level.body = clauses.test(content);
      }
      const insert = unit.repeat(indent);
      if (insert !== leading) edits.push({from:offset, to:offset + leading.length, insert});
    }
    const end = offset + line.length;
    while (tokens[index]?.from < end) {
      const {text} = tokens[index++];
      if (text === "(" || text === "[") {
        if (levels.length === 128) return [];
        levels.push({base:indent + 1, body:false, close:indent});
      } else if (text === ")" || text === "]") {
        if (levels.length > 1) levels.pop();
      } else if (text === ";" && levels.length === 1) levels[0].body = false;
    }
    offset = end + 1;
  }
  return edits;
}

export function sqlNewline(sql, pos) {
  const start = pos ? sql.lastIndexOf("\n", pos - 1) + 1 : 0;
  const end = sql.indexOf("\n", pos);
  const prefix = sql.slice(start, pos);
  const suffix = sql.slice(pos, end === -1 ? sql.length : end);
  const indent = prefix.match(/^[ \t]*/)[0];
  const rest = suffix.replace(/^[ \t]+/, "");
  const clause = prefix.trim();
  const keyword = clause.match(clauses)?.[0];
  const continues = rest && !clauses.test(rest) && !setOperator.test(rest);
  const last = keyword && tokenize(statementAt(sql.slice(0,pos), pos).text).at(-1);
  const extra = keyword && last?.closed &&
    (same(keyword, clause) || continues || !rest && clause.endsWith(","));
  return {from:pos, to:pos + (rest ? suffix.length - rest.length : 0),
    insert:"\n" + indent + (extra ? "    " : "")};
}

function referenceAt(tokens, index, refs, bigquery) {
  const token = tokens[index];
  const relation = refs.find(ref => token.from >= ref.from && token.to <= ref.to);
  if (relation) return relation;
  if (tokens[index-1]?.text === "." || tokens[index+1]?.text === "(") return null;
  if (token.kind === "word" && keywords.includes(token.text.toUpperCase())) return null;
  const {key} = sqlIdentifier(token,bigquery);
  const candidates = refs.filter(ref => ref.key === key);
  return candidates.length === 1 ? candidates[0] : null;
}

export function sqlDefinition(text, pos, bigquery) {
  const stmt = statementAt(text, pos);
  const tokens = tokenize(stmt.text).filter(token => token.kind !== "comment");
  const index = tokens.findIndex(token => bare(token) && token.from <= pos - stmt.start && token.to >= pos - stmt.start);
  if (index < 0) return null;
  const token = tokens[index];
  const ref = referenceAt(tokens, index, inferSQL(tokens, pos - stmt.start, null, bigquery).sources, bigquery);
  if (!ref) return null;
  const atRelation = token.from >= ref.from && token.to <= ref.to;
  if (!atRelation && ref.aliasFrom !== null) {
    return {offset:stmt.start + (token.from === ref.aliasFrom ? ref.from : ref.aliasFrom)};
  }
  if (ref.binding) return {offset:stmt.start + ref.binding.from};
  return ref.parts.length ? {parts:ref.parts} : null;
}

export async function hoverSQL(text, pos, side, catalog) {
  const stmt = statementAt(text, pos);
  const cursor = pos - stmt.start;
  const tokens = tokenize(stmt.text).filter(token => token.kind !== "comment");
  const index = tokens.findIndex(token => cursor >= token.from && cursor <= token.to &&
    (cursor > token.from || side >= 0) && (cursor < token.to || side <= 0));
  const token = tokens[index];
  if (!bare(token) || (catalog?.bigquery && token.text.startsWith('"'))) return null;
  const card = (title, lines, {from, to} = token) => ({
    title, lines, from:stmt.start + from, to:stmt.start + to,
  });
  const name = unquote(token.text);
  let functionEnd = index;
  while (tokens[functionEnd+1]?.text === "." && tokens[functionEnd+2]?.kind === "word") functionEnd += 2;
  const dialect = catalog?.dialect || (catalog?.bigquery ? "bigquery" : "postgres");
  const bareFunction = dialect === "bigquery" &&
    /^(CURRENT_DATE|CURRENT_DATETIME|CURRENT_TIME|CURRENT_TIMESTAMP)$/i.test(token.text);
  if (tokens[functionEnd+1]?.text === "(" || bareFunction) {
    const fn = functionName(tokens, functionEnd);
    const start = fn && tokens.findIndex(token => token.from === fn.from);
    const docs = fn && (!arrayPositions.has(fn.name) || tokens[start-1]?.text === "[") && functionDocs(fn.name, dialect);
    if (docs) return card(fn.name + "(" + (docs[0] ?? "…") + ")", docs[1] ? [docs[1]] : [], fn);
  }
  const scope = inferSQL(tokens, cursor, catalog);
  const refs = scope.sources;
  const reference = referenceAt(tokens, index, refs, catalog?.bigquery);
  if (reference?.binding) return card("CTE " + reference.binding.name, ["Ctrl+click to go to definition"]);
  if (reference && !reference.parts.length) return card(reference.name, ["Derived table"]);

  const qualifiers = dottedPath(tokens, token.from, catalog?.bigquery);
  if (reference) {
    const object = await catalog?.object?.(reference.parts);
    if (!object) return null;
    const count = object.columns.filter(field => !field.parent).length;
    const kinds = {r:"table", p:"partitioned table", v:"view", m:"materialized view", f:"foreign table"};
    const kind = (Object.hasOwn(kinds, object.kind) ? kinds[object.kind] : object.kind).toLowerCase().replaceAll("_", " ");
    const range = token.from >= reference.from && token.to <= reference.to ? reference : token;
    return card(kind + " " + object.path.join("."), count ? [count + (count === 1 ? " column" : " columns")] : [], range);
  }
  if (token.kind === "word" && keywords.includes(name.toUpperCase())) return null;
  const qualified = refs.filter(ref => ref.key === qualifiers[0]?.key);
  const record = qualifiers.slice(qualified.length ? 1 : 0).map(part => part.name).join(".");
  const candidates = qualified.length ? qualified : refs;
  const groups = await Promise.all(candidates.slice(0,8).map(async ref => ({
    ref, fields:await scope.fields(ref),
  })));
  const matches = groups.flatMap(({ref,fields}) => fields
    .filter(field => same(field.parent || "", record) && same(field.name.split(".").at(-1), name))
    .map(field => (ref.parts.length && !ref.binding ? ref.parts.join(".") : ref.name) + "." + field.name + "  " + field.type));
  return matches.length ? card(name, [...new Set(matches)]) : null;
}

export function sqlSignature(text, pos, dialect) {
  const stmt = statementAt(text, pos);
  const tokens = tokenize(stmt.text.slice(0, pos - stmt.start));
  const stack = [];
  const significant = tokens.filter(token => token.kind !== "comment");
  for (const [index, token] of significant.entries()) {
    if (token.text === "(" || token.text === "[") {
      const name = token.text === "(" ? functionName(significant, index-1)?.name || "" : "";
      const valid = !arrayPositions.has(name) || stack.at(-1)?.delimiter === "[";
      stack.push({name:valid ? name : "", delimiter:token.text, pos:stmt.start + token.from, activeParameter:0});
    } else if (token.text === ")" || token.text === "]") {
      stack.pop();
    } else if (stack.length) {
      const call = stack.at(-1);
      const separator = /^(CAST|SAFE_CAST|TRY_CAST)$/.test(call.name) ? "AS" : call.name === "EXTRACT" ? "FROM" : ",";
      if (token.text.toUpperCase() === separator) call.activeParameter++;
    }
  }
  for (const call of stack.reverse()) {
    const docs = functionDocs(call.name, dialect);
    if (docs?.[0] != null) {
      const separator = /^(CAST|SAFE_CAST|TRY_CAST)$/.test(call.name) ? " AS " : call.name === "EXTRACT" ? " FROM " : ", ";
      const params = docs[0].split(separator).map(param => param.replace(/[\[\]]/g,"").trim()).filter(Boolean);
      const variadic = /^(?:…|\.\.\.)$/.test(params.at(-1));
      return {...call, parameters:params, label:call.name + "(" + docs[0] + ")",
        highlightParameter:variadic ? Math.min(call.activeParameter,params.length-1) : call.activeParameter};
    }
  }
  return null;
}

function quote(name, bq) {
  if (bq) return "\x60" + name.replaceAll("\\","\\\\").replaceAll("\x60","\\\x60") + "\x60";
  return identifier.test(name) && name === name.toLowerCase() && !keywords.includes(name.toUpperCase())
    ? name : '"' + name.replaceAll('"','""') + '"';
}

function dottedPath(tokens, before, bigquery) {
  const qualifiers = [];
  let index = tokens.findLastIndex(token => token.to <= before);
  while (tokens[index]?.text === ".") {
    index--;
    while (tokens[index]?.text === "]") {
      let depth = 1;
      while (--index >= 0 && depth) {
        if (tokens[index].text === "]") depth++;
        if (tokens[index].text === "[") depth--;
      }
    }
    const token = tokens[index--];
    if (!bare(token)) break;
    qualifiers.unshift({...sqlIdentifier(token,bigquery), from:token.from});
  }
  return qualifiers;
}

export async function suggestions(text, pos, explicit, catalog) {
  const stmt = statementAt(text, pos);
  const cursor = pos - stmt.start;
  const tokens = tokenize(stmt.text);
  if (tokens.some(t => t.from < cursor && (cursor < t.to || (!t.closed && cursor === t.to)) &&
      (t.kind === "comment" || t.kind === "string" || (catalog?.bigquery && t.text.startsWith('"'))))) return null;
  const before = stmt.text.slice(0, cursor);
  const bq = catalog?.bigquery;
  const quoted = tokens.find(t => t.kind === "quoted" && t.from < cursor && t.to >= cursor);
  const quotedPath = bq && quoted?.text.startsWith("`");
  const prefix = quoted && !quotedPath ? before.slice(quoted.from+1) : before.match(/[\p{L}\p{N}_$-]*$/u)[0];
  const startOfPrefix = quoted ? quoted.from : cursor - prefix.length;
  const qualifiers = dottedPath(tokens, startOfPrefix, bq);
  const pathStart = qualifiers[0]?.from ?? startOfPrefix;
  const raw = before.slice(quotedPath ? quoted.from+1 : pathStart);
  const parts = quotedPath ? raw.split(".").slice(0,-1) : qualifiers.map(part => part.name);
  const from = quoted && !quotedPath ? stmt.start + quoted.from : pos - prefix.length;
  const context = before.slice(0,pathStart).trimEnd();
  const isTable = /\b(?:FROM|JOIN|UPDATE|INTO|TABLE)\s*$/i.test(context) ||
    /\bFROM\b[^;]*,\s*$/i.test(context) && !/\b(?:WHERE|ON|ORDER BY|GROUP BY)\b/i.test(context);
  if (!explicit && !prefix && !parts.length && !isTable) return null;
  const options = [];
  const seen = new Set();
  const matches = (a, b) => a?.toLowerCase() === b?.toLowerCase();
  function add(label, type, detail = "", apply = label) {
    const key = label + "\n" + detail;
    if (!label || seen.has(key) || !label.toLowerCase().includes(prefix.toLowerCase())) return;
    seen.add(key);
    options.push({label, type, detail, apply});
  }
  const dialect = catalog?.dialect || (bq ? "bigquery" : "postgres");
  const code = tokens.filter(t => t.kind !== "comment");
  const scope = inferSQL(code, cursor, catalog);
  if (isTable) {
    if (!parts.length) for (const cte of scope.bindings) {
      add(cte.name,"class","CTE",quote(cte.name,bq));
    }
    const refs = catalog ? await catalog.relations(parts, prefix) : [];
    for (const {name, path, kind} of refs) {
      const full = path.join(".");
      const start = quoted ? stmt.start + quoted.from : pos - raw.length;
      const end = quoted?.closed ? stmt.start + quoted.to : pos;
      const replacement = bq ? quote(full, true) : path.map(n => quote(n, false)).join(".");
      const chain = kind !== "table";
      add(name, kind === "table" ? "class" : "namespace", kind + " · " + full, (view, completion, begin, finish) => {
        const insert = chain && bq ? replacement.slice(0,-1) + "." : replacement + (chain ? "." : "");
        view.dispatch({changes:{from:start, to:Math.max(finish,end), insert}, selection:{anchor:start+insert.length}, userEvent:"input.complete"});
        if (chain) catalog.continue(view);
      });
    }
    if (bq && !quoted) {
      const namespace = parts.length ? parts.join(".").toUpperCase() + "." : "";
      for (const [name, [params, description]] of Object.entries(functionCatalogs.bigquery)) {
        if (!name.startsWith(namespace) || !isBigQueryTableFunction(name)) continue;
        const label = name.slice(namespace.length);
        add(label, "function", params == null ? "" : "(" + params + ")");
        const option = options.at(-1);
        if (option?.label === label && option.type === "function" && description) option.info = description;
      }
    }
  } else {
    const refs = scope.sources;
    const qualifier = quotedPath ? parts[0]?.toLowerCase() : qualifiers[0]?.key;
    const qualified = refs.filter(ref => ref.key === qualifier);
    const target = qualified.length ? qualified : refs;
    if (target.length) {
      const groups = await Promise.all(target.slice(0,8).map(async r => ({r, fields:await scope.fields(r)})));
      const parent = parts.slice(qualified.length ? 1 : 0).join(".");
      const unambiguous = !parent || qualified.length || groups.filter(group =>
        group.fields.some(field => matches(field.parent || "", parent))).length === 1;
      for (const {r,fields} of groups) {
        if (!unambiguous) break;
        for (const field of fields) {
          if (!matches(field.parent || "", parent)) continue;
          const name = parent ? field.name.slice(parent.length+1) : field.name;
          const apply = bq && identifier.test(name) && !keywords.includes(name.toUpperCase()) ? name : quote(name,bq);
          const duplicate = !parts.length && groups.some(g => g.r !== r && g.fields.some(f => matches(f.name,field.name)));
          add(name, "property", field.type + " · " + r.name, duplicate ? quote(r.name,bq) + "." + apply : apply);
        }
      }
    }
    if (!parts.length && !quoted) {
      for (const name of keywordsFor(dialect)) add(name,"keyword");
      for (const ref of refs) if (ref.aliasFrom !== null) add(ref.name,"variable",ref.parts.join("."),quote(ref.name,bq));
      if (/\b(?:ORDER\s+BY|GROUP\s+BY|HAVING|QUALIFY)\b/i.test(context)) {
        for (const item of scope.output) if (item.alias) add(item.alias,"variable","SELECT alias",quote(item.alias,bq));
      }
    }
    const namespace = parts.length ? parts.join(".").toUpperCase() + "." : "";
    if (!quoted) for (const [name, [params, description]] of Object.entries(functionCatalogs[dialect] || functionCatalogs.postgres)) {
      if (!name.startsWith(namespace)) continue;
      if (arrayPositions.has(name) && !/\[\s*$/.test(context)) continue;
      const label = name.slice(namespace.length);
      add(label,"function", params == null ? "" : "(" + params + ")");
      const option = options.at(-1);
      if (option?.label === label && option.type === "function" && description) option.info = description;
    }
  }
  const to = quoted?.closed && !quotedPath ? stmt.start + quoted.to : undefined;
  return options.length ? {from, to, options} : null;
}

