import {call} from "../api/workbench.js";
import {tokenize} from "./sql-language.js";

const maxSteps = 6;
const maxRuns = 3;
const mutations = new Set(["ALTER", "ATTACH", "CALL", "COPY", "CREATE", "DELETE", "DETACH", "DROP",
  "EXECUTE", "GRANT", "INSERT", "INSTALL", "INTO", "LOAD", "MERGE", "PRAGMA", "REPLACE", "REVOKE",
  "TRUNCATE", "UPDATE", "VACUUM"]);

function matches(paths, filter) {
  const words = filter.toLowerCase().match(/[\p{L}\p{N}]+/gu) || [];
  return paths.map(path => ({
    path,
    score: words.filter(word => path.join(".").toLowerCase().includes(word)).length,
  })).filter(item => !words.length || item.score)
    .sort((a, b) => b.score - a.score).slice(0, 35).map(item => item.path);
}

function readQuery(sql) {
  const tokens = tokenize(sql).filter(token => token.kind !== "comment");
  const first = tokens[0];
  return first?.kind === "word" && ["SELECT", "WITH"].includes(first.text.toUpperCase()) &&
    !tokens.some(token => token.kind === "word" && mutations.has(token.text.toUpperCase())) &&
    tokens.every((token, index) => token.kind !== "symbol" || token.text !== ";" || index === tokens.length - 1);
}

export async function runSQLAgent({instruction, history, prefs, context, catalog, trace, approve, run, current}) {
  const observations = [];
  let scopes;
  const tables = new Map();
  let runs = 0;
  let mayRun = Boolean(run);
  for (let step = 0; step <= maxSteps; step++) {
    if (!current()) throw new Error("The SQL tab or its connection changed.");
    const reply = await call("AskSQL", instruction, prefs.provider, prefs.model, prefs.effort, history, {
      ...context, action: "agent_step", remaining_steps: maxSteps - step,
      can_request_run: mayRun && runs < maxRuns && step < maxSteps,
      catalog_available: Boolean(catalog), observations,
    });
    if (!current()) throw new Error("The SQL tab or its connection changed.");
    let next;
    try {
      next = JSON.parse(reply.trim().replace(/^```(?:json)?\s*|\s*```$/gi, ""));
    } catch {
      return reply;
    }
    if (next?.action === "answer" && typeof next.text === "string") return next.text;
    if (step === maxSteps) return "I reached the step limit. Send a follow-up to continue.";

    let result;
    try {
      if (next?.action === "browse" && catalog) {
        const filter = typeof next.filter === "string" ? next.filter.slice(0, 160) : "";
        if (catalog.bigquery) scopes ??= await catalog.browseSchemas();
        const selected = scopes?.find(path => path.join(".") === next.dataset);
        if (catalog.bigquery && !selected) {
          result = {datasets: matches(scopes, filter)};
          trace.inspected("Listed datasets", [filter || "active project"]);
        } else {
          const paths = await catalog.browseTables(selected ? [selected] : []);
          const found = matches(paths, filter).map(path => {
            const id = path.join(".");
            tables.set(id, path);
            return id;
          });
          result = {tables: found};
          trace.inspected("Listed tables", [selected?.join(".") || "active connection", filter || "all names"]);
        }
      } else if (next?.action === "columns" && tables.has(next.table)) {
        const object = await catalog.object(tables.get(next.table), false);
        result = object ? {
          table: next.table,
          columns: object.columns.slice(0, 30).map(({name, type}) => [
            String(name).slice(0, 120), String(type).slice(0, 60),
          ]),
        } : {error: "Columns unavailable"};
        trace.inspected(object ? "Checked columns" : "Could not load columns", tables.get(next.table));
      } else if (next?.action === "run") {
        const sql = typeof next.sql === "string" ? next.sql.trim() : "";
        if (!mayRun || runs >= maxRuns || !sql || sql.length > 12000 || !readQuery(sql)) {
          result = {error: "Only a single SELECT or WITH query can be proposed for approval."};
        } else {
          runs++;
          if (!await approve(sql, typeof next.reason === "string" ? next.reason.slice(0, 400) : "")) {
            mayRun = false;
            result = {status: "User skipped execution. Do not ask to run another query this turn."};
          } else {
            if (!current()) throw new Error("The SQL tab or its connection changed.");
            result = await run(sql);
            trace.inspected(result.error ? "Approved query failed" : "Approved query completed",
              [result.error || (result.sample ? result.sample.total_rows + " rows" : "result available in SQL pane")]);
          }
        }
      } else {
        result = {error: "That step is unavailable. Use listed table identifiers or answer with the available context."};
      }
    } catch (error) {
      result = {error: String(error?.message || error).slice(0, 500)};
      trace.inspected("Step failed", [result.error]);
    }
    const action = typeof next?.action === "string" ? next.action.slice(0, 24) : "";
    const observation = {action, result};
    if (new TextEncoder().encode(JSON.stringify(observation)).length <= 18 * 1024) observations.push(observation);
    else observations.push({action, result: {error: "Result exceeded the context limit."}});
    while (new TextEncoder().encode(JSON.stringify(observations)).length > 42 * 1024) observations.shift();
  }
}
