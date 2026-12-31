import test from "node:test";
import assert from "node:assert/strict";
import {hoverSQL, sqlDefinition, sqlErrorMessage, sqlIndentEdits, sqlNewline, sqlSignature, statementAt, suggestions} from "../web/lib/database/sql-language.js";
import {createCatalog} from "../web/lib/database/catalog.js";
import {orderedRows, delimited} from "../web/lib/database/results.js";

test("statement boundaries ignore comments and quoted semicolons", () => {
  const sql = "SELECT ';' /* ; */; SELECT $$a;b$$;  ";
  assert.equal(statementAt(sql, 13).text, "SELECT ';' /* ; */;");
  assert.equal(statementAt(sql, sql.length).text.trim(), "SELECT $$a;b$$;");
});

test("query error locations map back to the editor selection", () => {
  const text = "SELECT 1;\n  SELECT\n  missing FROM t";
  const start = text.lastIndexOf("SELECT");
  assert.match(sqlErrorMessage("Unknown name [2:3]", text, start), /Editor line 3, column 3$/);
  assert.match(sqlErrorMessage("Syntax error [1:9]", text, start, 8), /Editor line 2, column 3$/);
});

test("BigQuery completes a dataset, its tables and alias columns using metadata only", async () => {
  const requests = [];
  globalThis.window = {mygo:{call:async (method, request) => {
    assert.equal(method, "Workbench.InspectDatabase");
    requests.push(request.kind);
    assert.equal(request.connection.project, "sample-project");
    assert.ok(!request.discover);
    if (request.kind === "datasets") return {datasets:["sales"]};
    if (request.kind === "tables") return {tables:[{name:"orders"}]};
    assert.deepEqual([request.schema, request.table], ["sales","orders"]);
    return {columns:[{name:"amount", type:"NUMERIC"}]};
  }}};
  const catalog = createCatalog(p => p).forEditor({id:"one",preset:"bigquery",projects:["sample-project"]});
  const complete = sql => suggestions(sql,sql.length,true,catalog);
  assert.equal((await complete("SELECT * FROM sal")).options[0].label,"sales");
  const table = (await complete("SELECT * FROM `sample-project.sales.")).options[0];
  assert.equal(table.label,"orders");
  const sql = "SELECT * FROM `sample-project.sales.orders` AS o WHERE o.";
  assert.equal((await complete(sql)).options[0].apply,"amount");
  assert.equal(await complete(sql + "amount = 'abc"),null);
  assert.deepEqual(requests,["datasets","tables","columns"]);
});

test("filter and sort numeric results without changing source rows", () => {
  const data = {columns:[{type:"INT64"},{}], rows:[["10","West"],["1","East"],["2","WEST"]]};
  assert.deepEqual(orderedRows(data,"west",1,0,1),[2,0]);
  assert.equal(data.rows[0][0],"10");
});

test("SQL hover shows function signatures and resolves qualified tables and alias columns", async () => {
  const sql = "SELECT COUNT(o.amount), 'COUNT(x)' FROM `sample-project.sales.orders` AS o";
  const catalog = {bigquery:true, async object(parts) {
    assert.deepEqual(parts, ["sample-project", "sales", "orders"]);
    return {path:parts, kind:"table", columns:[{name:"amount", type:"NUMERIC"}]};
  }, async columns(parts) { return (await this.object(parts)).columns; }};
  const hover = (needle, offset = 1) => hoverSQL(sql, sql.indexOf(needle) + offset, 1, catalog);
  assert.equal((await hover("COUNT")).title, "COUNT(expression or *)");
  assert.equal((await hover("amount")).lines[0], "sample-project.sales.orders.amount  NUMERIC");
  const table = await hover("sales.orders");
  assert.equal(table.title, "table sample-project.sales.orders");
  assert.deepEqual(table.lines, ["1 column"]);
  assert.equal(await hover("'COUNT"), null);
});

test("signature help tracks the outer argument across strings and nested calls", () => {
  const sql = "SELECT CONCAT('a,b', LOWER(name), ";
  assert.equal(sqlSignature(sql, sql.length).activeParameter, 2);
  const inner = sql.indexOf("name") + 1;
  assert.equal(sqlSignature(sql, inner).label, "LOWER(text)");
  assert.equal(sqlSignature("SELECT COUNTIF(", 15, "postgres"), null);
  assert.equal(sqlSignature("SELECT COUNTIF(", 15, "bigquery").label, "COUNTIF(condition)");
  const namespaced = "SELECT NET.HOST(";
  assert.match(sqlSignature(namespaced, namespaced.length, "bigquery").label, /^NET\.HOST\(/);
  const cast = "SELECT CAST(id AS ";
  assert.equal(sqlSignature(cast, cast.length, "postgres").activeParameter, 1);
  const subscript = "SELECT items[SAFE_OFFSET(";
  assert.equal(sqlSignature(subscript, subscript.length, "bigquery").label, "SAFE_OFFSET(index)");
  assert.equal(sqlSignature("SELECT SAFE_OFFSET(", 19, "bigquery"), null);
});

test("SQL formatting only edits indentation and Enter continues clauses", () => {
  const doc = "  select\n'a\n  b',\nx\n  from t\n";
  assert.deepEqual(sqlIndentEdits(doc), [
    {from:0,to:2,insert:""}, {from:9,to:9,insert:"    "},
    {from:18,to:18,insert:"    "}, {from:20,to:22,insert:""},
  ]);
  assert.deepEqual(sqlNewline("SELECT   x", 6), {from:6,to:9,insert:"\n    "});
});

test("SQL definitions and completions resolve aliases and CTEs in the active query", async () => {
  const text = "WITH orders AS (SELECT * FROM sales.orders) SELECT o.id FROM orders AS o";
  assert.deepEqual(sqlDefinition(text, text.indexOf("o.id")), {offset:text.lastIndexOf("o")});
  assert.deepEqual(sqlDefinition(text, text.lastIndexOf("orders")), {offset:5});
  assert.deepEqual(sqlDefinition(text, text.indexOf("sales")), {parts:["sales","orders"]});
  const sql = "WITH recent AS (SELECT name AS customer FROM customers) SELECT r. FROM recent r";
  const values = await suggestions(sql, sql.indexOf("r.") + 2, true);
  assert.ok(values.options.some(option => option.label === "customer" && option.type === "property"));
});

test("SQL inference follows projections, scope boundaries, and nested record types", async () => {
  const users = [{name:"id",type:"INT64"}, {name:"label",type:"STRING"},
    {name:"payload",type:"RECORD"}, {name:"payload.city",parent:"payload",type:"STRING"}];
  const catalog = {columns:async parts => parts.at(-1) === "users" ? users : [{name:"order_id",type:"INT64"}],
    relations:async () => []};
  const cases = [
    ["SELECT d.| FROM (SELECT * FROM users) d", ["id","label","payload"]],
    ["SELECT d.| FROM (SELECT id, label FROM users) d(user_id)", ["user_id","label"]],
    ["WITH a AS (SELECT u.* FROM users u), b AS (SELECT id AS user_id FROM a) SELECT b.| FROM b", ["user_id"]],
    ["WITH a AS (SELECT 1 AS one) SELECT d.| FROM (WITH a AS (SELECT 2 AS two) SELECT * FROM a) d", ["two"]],
    ["SELECT u.id FROM users u WHERE EXISTS (SELECT u.| FROM orders u)", ["order_id"]],
    ["SELECT u.id FROM users u WHERE EXISTS (SELECT u.| FROM orders o)", ["id","label","payload"]],
    ["SELECT d.| FROM users u JOIN LATERAL (SELECT u.*) d ON true", ["id","label","payload"]],
    ["SELECT d.| FROM users u JOIN (SELECT u.*) d ON true", []],
    ["SELECT u.| FROM users u UNION ALL SELECT o.order_id FROM orders o", ["id","label","payload"]],
    ["SELECT d.| FROM (SELECT id AS user_id FROM users UNION ALL SELECT order_id FROM orders) d", ["user_id"]],
    ["SELECT d.| FROM (SELECT u.id, v.id FROM users u JOIN users v ON true) d", []],
    ['SELECT "U".| FROM users AS "U"', ["id","label","payload"]],
    ['SELECT U.| FROM users AS "U"', []],
    ["WITH a AS (SELECT u.payload AS data FROM users u) SELECT a.data.| FROM a", ["city"]],
    ["SELECT payload[0].| FROM users", ["city"]],
    ["SELECT u.payload[0].| FROM users u", ["city"]],
    ["WITH RECURSIVE r(n) AS (SELECT 1 UNION ALL SELECT n+1 FROM r) SELECT r.| FROM r", ["n"]],
  ];
  for (const [sql, expected] of cases) {
    const result = await suggestions(sql.replace("|",""),sql.indexOf("|"),true,catalog);
    assert.deepEqual(result?.options.filter(option => option.type === "property").map(option => option.label) ?? [],expected,sql);
  }
});

test("CSV quotes commas, double quotes and multiline cells", () => {
  assert.equal(delimited([['a,b','c"d'],[null,"a\nb"]],","),'"a,b","c""d"\r\n,"a\nb"');
});
