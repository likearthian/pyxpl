import test from "node:test";
import assert from "node:assert/strict";
import {schemaFields, schemaDDL} from "../web/lib/database/inspector.js";
import {sqlActions} from "../web/lib/database/menus.js";

const columns = [
  {name:"id", type:"INT64"},
  {name:"items", type:"ARRAY<RECORD>", repeated:true},
  {name:"items.product", parent:"items", type:"RECORD"},
  {name:"items.product.name", parent:"items.product", type:"STRING"},
  {name:"items.price", parent:"items", type:"NUMERIC"},
];

test("Inspector groups direct children without duplicating nested fields at the top", () => {
  const fields = schemaFields(columns);
  assert.deepEqual(fields().map(c => c.name), ["id", "items"]);
  assert.deepEqual(fields("items").map(c => c.label), ["product", "price"]);
  assert.equal(fields("items")[1].position, 2);
  assert.equal(fields("items.product")[0].name, "items.product.name");
  assert.deepEqual(fields("items.price"), []);
});

test("Generated BigQuery DDL preserves repeated records and nested field names", () => {
  const actions = sqlActions({preset:"bigquery", project:"local"}, "sales", {name:"orders"}, () => {});
  const ddl = schemaDDL(schemaFields(columns), actions, "bigquery");
  assert.match(ddl, /ARRAY<STRUCT<.product. STRUCT<.name. STRING>, .price. NUMERIC>>/);
  assert.ok(!ddl.includes("items.product"));
});
