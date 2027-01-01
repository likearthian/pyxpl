import {element, icon, iconButton} from "../../components/dom.js";
import {inspectorFields, showInspector} from "../../components/inspector.js";
import {handle, report} from "../workbench/notifications.js";

export function schemaFields(columns) {
  const children = new Map();
  for (const col of columns) {
    const parent = col.parent || "";
    if (!children.has(parent)) children.set(parent, []);
    const siblings = children.get(parent);
    siblings.push({...col, label: parent ? col.name.slice(parent.length + 1) : col.name, position: siblings.length + 1});
  }
  return (parent = "") => children.get(parent) || [];
}

function action(label, onclick) {
  const button = element("button", "schema-action", label);
  button.type = "button";
  button.onclick = onclick;
  return button;
}

function heading(name, kind, context, symbol) {
  const row = element("div", "schema-heading");
  const text = element("div");
  text.append(element("strong", "", name), element("span", "", [kind, context].filter(Boolean).join(" · ")));
  row.append(icon(element("span", "tree-icon"), symbol), text);
  return row;
}

export function catalogSelection(row, name, kind, context, symbol, connectionStatus) {
  row.addEventListener("click", event => {
    if (event.defaultPrevented || event.target.closest("button, input, .db-choices")) return;
    const view = element("div");
    const properties = [["Name", name], ["Kind", kind], ["Source", context]];
    if (connectionStatus) properties.push(["Status", connectionStatus.label()]);
    const fields = inspectorFields(properties);
    if (connectionStatus) {
      fields.lastElementChild.dataset.connectionStatusFor = connectionStatus.id;
      fields.lastElementChild.setAttribute("aria-live", "polite");
    }
    view.append(heading(name, kind, context, symbol), fields);
    showInspector(view);
  });
}

export function schemaDDL(fields, actions, engine) {
  function definition(col) {
    const nested = fields(col.name);
    let type = col.type;
    if (nested.length) {
      const body = nested.map(definition).join(", ");
      type = "STRUCT<" + body + ">";
      if (col.repeated || /^ARRAY/i.test(col.type)) type = "ARRAY<" + type + ">";
    }
    const separator = engine === "adobe" && col.parent ? ": " : " ";
    return actions.quote(col.label) + separator + type;
  }
  return "CREATE TABLE " + actions.reference + " (\n  " + fields().map(definition).join(",\n  ") + "\n);";
}

export function tableInspector(table, path, engine, actions, refresh) {
  const kind = ({v:"View", VIEW:"View", m:"Materialized view", MATERIALIZED_VIEW:"Materialized view", EXTERNAL:"External table", f:"Foreign table"})[table.kind] || "Table";
  let data, current, selected, error;
  let tab = "Columns";
  let fields = schemaFields([]);

  function tree(parent) {
    const list = element("div", "schema-tree");
    for (const col of fields(parent)) {
      const button = action(col.label, () => select(col));
      button.title = col.name;
      const row = element("div", "schema-field");
      row.append(button, element("code", "", col.type));
      if (!fields(col.name).length) {
        row.prepend(icon(element("span", "tree-icon"), "column"));
        list.append(row);
        continue;
      }
      const group = element("details");
      const summary = element("summary");
      summary.append(row);
      group.append(summary);
      group.ontoggle = () => {
        if (group.open && group.childElementCount === 1) group.append(tree(col.name));
      };
      list.append(group);
    }
    return list;
  }

  function render() {
    const view = element("div", "schema-view");
    const col = selected && fields(selected.parent).find(item => item.name === selected.name);
    const title = col ? heading(col.label, "Column", path + " · " + col.type, "column")
      : heading(table.name, kind, table.schema, kind.includes("view") || kind === "View" ? "layers" : "table");
    title.append(iconButton("refresh", "Refresh metadata", refresh));
    if (col) view.append(action("‹ Back to table", () => select()));
    view.append(title);
    if (data?.fetchedAt) {
      const status = (data.fromCache ? "Cached" : "Live") + " · " + new Date(data.fetchedAt).toLocaleString();
      view.append(element("small", "", status));
    }
    if (data?.note) view.append(element("p", "", data.note));
    if (error) view.append(element("p", "schema-error", error), action("Retry metadata", refresh));
    else if (!data) view.append(element("p", "", "Loading metadata…"));
    else if (col) {
      const children = fields(col.name);
      if (children.length) view.append(element("strong", "", "Fields (" + children.length + ")"), tree(col.name));
      const properties = [["Name", col.label], ["Data type", col.type], ["Position", col.position]];
      if (col.nativeType && col.nativeType !== col.type) properties.push(["Native type", col.nativeType]);
      if (col.nullable) properties.push(["Nullable", col.nullable]);
      if (col.default) properties.push(["Default", col.default]);
      if (col.primaryKey) properties.push(["Primary key", "Yes"]);
      if (col.foreignKey) properties.push(["Foreign key", "Yes"]);
      if (col.parent) properties.push(["Path", col.name]);
      if (col.mode || col.repeated || /^ARRAY</i.test(col.type)) properties.push(["Mode", col.mode || "REPEATED"]);
      if (col.description) properties.push(["Description", col.description]);
      view.append(inspectorFields(properties));
    } else {
      const tabs = element("div", "schema-tabs");
      for (const name of ["Columns", "DDL", "Properties"]) {
        const button = action(name, () => { tab = name; render(); });
        button.setAttribute("aria-pressed", name === tab);
        tabs.append(button);
      }
      view.append(action("Query table", actions.query), tabs);
      if (tab === "Columns") {
        const metrics = element("div", "schema-metrics");
        for (const [label, value] of [["Columns", fields().length], ["Estimated rows", data.estimatedRows?.toLocaleString() ?? "—"]]) {
          const metric = element("div", "", label);
          metric.append(element("strong", "", String(value)));
          metrics.append(metric);
        }
        view.append(metrics, tree());
      } else if (tab === "Properties") {
        const props = [["Kind", kind], ["Path", path], ["Engine", engine], ["Columns", fields().length]];
        if (data.partitionCount != null) props.push(["Partitions", data.partitionCount]);
        if (data.partitioning) props.push(["Partitioning", data.partitioning]);
        if (data.clustering?.length) props.push(["Clustering", data.clustering.join(" → ")]);
        if (data.indexes?.length) props.push(["Indexes", data.indexes.join("\n")]);
        if (data.constraints?.length) props.push(["Constraints", data.constraints.join("\n")]);
        if (data.description) props.push(["Description", data.description]);
        view.append(inspectorFields(props));
      } else {
        const ddl = data.ddl || (kind === "Table" && fields().length ? schemaDDL(fields, actions, engine) : "");
        if (!ddl) view.append(element("p", "", "The connection did not return a definition."));
        else {
          if (!data.ddl) view.append(element("p", "", "Generated from column types. Constraints and storage options are omitted."));
          view.append(action("Copy DDL", () => navigator.clipboard.writeText(ddl).then(() => report("DDL copied."), handle)), element("pre", "", ddl));
        }
      }
    }
    current = showInspector(view);
  }

  function select(col) {
    selected = col;
    tab = "Columns";
    render();
  }
  function update(result, message) {
    data = result;
    error = message;
    if (result) fields = schemaFields(result.columns);
    if (current?.()) render();
  }
  return {select, update};
}
