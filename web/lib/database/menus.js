import {iconButton} from "../../components/dom.js";
import {handle} from "../workbench/notifications.js";

export function menuFor(row, build) {
  row.dataset.dbMenu = "";
  row.dbMenu = () => build().filter(Boolean);
  const more = iconButton("more", "Actions for " + row.title, event => {
    event.preventDefault();
    const rect = more.getBoundingClientRect();
    row.dispatchEvent(new MouseEvent("contextmenu", {bubbles: true, cancelable: true, clientX: rect.left, clientY: rect.bottom}));
  }, "icon-btn db-more");
  more.setAttribute("aria-haspopup", "menu");
  row.append(more);
}

export function copyName(value) {
  return {label: "Copy Name", action: () => navigator.clipboard.writeText(value).catch(handle)};
}

export function sqlActions(profile, schema, table, openSQL) {
  const bq = profile.preset === "bigquery";
  const adobe = profile.preset === "adobe";
  const mysql = profile.preset === "mysql";
  const sqlite = profile.preset === "sqlite";
  const duckdb = profile.preset === "duckdb";
  const tick = String.fromCharCode(96);
  const quote = value => bq
    ? tick + value.replaceAll("\\", "\\\\").replaceAll(tick, "\\" + tick) + tick
    : mysql
      ? tick + value.replaceAll(tick, tick + tick) + tick
      : '"' + value.replaceAll('"', '""') + '"';
  const ref = (...parts) => bq ? quote([profile.project, ...parts].join(".")) : parts.map(quote).join(".");
  const draft = (label, text, danger = false) => ({label, danger, action: () => openSQL(profile, text)});
  const fresh = {label: "New SQL console", action: () => openSQL(profile)};
  const schemaRef = ref(schema);
  const type = bq ? "STRING" : "TEXT";
  if (!table) return [
    copyName(schemaRef), fresh,
    !adobe && draft("Add table…", "CREATE TABLE " + ref(schema, "new_table") + " (\n  id " + (bq ? "INT64" : "INTEGER") + "\n);"),
    !adobe && !bq && !sqlite && !mysql && !duckdb && draft("Modify schema…", "ALTER SCHEMA " + schemaRef + " RENAME TO " + quote("new_schema") + ";"),
    !adobe && !sqlite && draft("Delete schema…", "DROP SCHEMA " + schemaRef + ";", true),
  ];
  const name = ref(schema, table.name);
  const kind = ({v:"VIEW", VIEW:"VIEW", m:"MATERIALIZED VIEW", MATERIALIZED_VIEW:"MATERIALIZED VIEW", f:"FOREIGN TABLE"})[table.kind] || "TABLE";
  const select = column => "SELECT " + column + "\nFROM " + name + "\nLIMIT 100;";
  const editable = !adobe && kind === "TABLE" && table.kind !== "EXTERNAL";
  const add = editable && draft("Add column…", "ALTER TABLE " + name + " ADD COLUMN " + quote("new_column") + " " + type + ";");
  const postgres = !bq && !adobe && !sqlite && !mysql && !duckdb && kind === "TABLE";
  const scripts = [
    draft("SELECT Script", select("*")),
    draft("INSERT Script", "INSERT INTO " + name + " (column_name) VALUES (value);"),
    draft("UPDATE Script", "UPDATE " + name + "\nSET column_name = value\nWHERE FALSE;"),
    draft("DELETE Script", "DELETE FROM " + name + " WHERE FALSE;", true),
    draft("Truncate…", "TRUNCATE TABLE " + name + ";", true),
    draft("Truncate cascade…", "TRUNCATE TABLE " + name + " CASCADE;", true),
    draft("Drop cascade…", "DROP TABLE " + name + " CASCADE;", true),
  ];
  return {
    query: () => openSQL(profile, select("*")),
    reference: name,
    quote,
    table: [
      copyName(name), draft("Query", select("*")), fresh,
      draft("Count rows", "SELECT COUNT(*) AS row_count FROM " + name + ";"),
      postgres && {label: "Scripts", children: scripts},
      postgres && draft("Create index…", "CREATE INDEX ON " + name + " (column_name);"),
      postgres && draft("Properties…", "SELECT * FROM information_schema.columns WHERE table_schema = '" + schema.replaceAll("'", "''") + "' AND table_name = '" + table.name.replaceAll("'", "''") + "' ORDER BY ordinal_position;"),
      add,
      !adobe && (!bq || editable) && draft("Modify / rename…", "ALTER " + kind + " " + name + " RENAME TO " + quote("new_name") + ";"),
      !adobe && draft("Delete…", "DROP " + kind + " " + name + ";", true),
    ],
    columns: [draft("Query", select("*")), add],
    column(field) {
      const column = bq && field.parent ? field.name.split(".").map(quote).join(".") : quote(field.name);
      return [
        copyName(field.name), draft("Query column", select(column)),
        editable && !field.parent && draft("Edit column…", "ALTER TABLE " + name + " RENAME COLUMN " + column + " TO " + quote("new_name") + ";"),
        editable && !field.parent && draft("Drop column…", "ALTER TABLE " + name + " DROP COLUMN " + column + ";", true),
      ];
    },
    partition(label) {
      const id = label.split(" · ")[0];
      const sql = "SELECT *\nFROM " + ref(schema) + ".INFORMATION_SCHEMA.PARTITIONS\nWHERE table_name = '" +
        table.name.replaceAll("\\","\\\\").replaceAll("'", "\\'") + "'" + (id ? " AND partition_id = '" + id.replaceAll("'", "\\'") + "'" : "") + ";";
      return [id && copyName(id), draft("Inspect metadata", sql), draft("Query table", select("*"))];
    },
  };
}
