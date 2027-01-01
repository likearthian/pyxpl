import {handle, report} from "../workbench/notifications.js";
import {call} from "../api/workbench.js";
import {configuredProjects, defaultProject} from "./project-picker.js";

// The tree and editor share in-flight metadata requests, never query results.
export function createCatalog(connection) {
  const caches = new Map();
  const releases = new Map();
  function clear(id, invalidate = true) {
    caches.delete(id);
    const pending = (releases.get(id) || Promise.resolve())
      .then(() => call("ReleaseCatalog", id, invalidate)).catch(handle);
    releases.set(id, pending);
    pending.then(() => { if (releases.get(id) === pending) releases.delete(id); });
    return pending;
  }
  async function inspect(p, kind, project, schema, table, refresh, discover) {
    if (releases.has(p.id)) await releases.get(p.id);
    const target = {...connection(p)};
    if (p.preset === "bigquery") {
      target.project = project || p.project;
      target.dataset = "";
    }
    const result = await call("InspectDatabase", {
      profile:p.id, connection:target, kind, schema, table, refresh, discover,
    });
    if (result.warning) report(result.warning, true);
    return result;
  }
  function read(profile, key, request, refresh = false) {
    if (!caches.has(profile.id)) caches.set(profile.id, new Map());
    const cache = caches.get(profile.id);
    const id = JSON.stringify(key);
    let entry = cache.get(id);
    if (!entry || refresh || Date.now() - entry.time > 300000) {
      entry = {time:Date.now(), promise:request()};
      cache.set(id, entry);
      entry.promise.catch(() => { if (cache.get(id) === entry) cache.delete(id); });
      if (cache.size > 256) cache.delete(cache.keys().next().value);
    }
    return entry.promise;
  }
  function datasets(p, project, refresh) {
    return read(p, ["datasets", project], async () =>
      (await inspect(p, "datasets", project, "", "", refresh)).datasets || [], refresh);
  }
  function tables(p, project, schema, refresh, discover = false) {
    const key = p.preset === "bigquery" ? ["tables",project,schema] : ["tables"];
    return read(p, key, async () =>
      (await inspect(p, "tables", project, schema, "", refresh, discover)).tables || [], refresh || discover);
  }
  async function describe(p, project, schema, table, refresh) {
    const result = await inspect(p, "columns", project, schema, table, refresh);
    result.columns ??= [];
    return result;
  }

  function forEditor(p, projectHint, resume) {
    const bigquery = p.preset === "bigquery";
    const projects = configuredProjects(p).filter(id => !p.hiddenProjects?.includes(id));
    const primary = projectHint || defaultProject(p) || projects[0];
    if (primary && !projects.includes(primary)) projects.unshift(primary);
    const same = (a,b) => a?.toLowerCase() === b?.toLowerCase();
    const safe = promise => promise.catch(() => []);
    async function schemas(parts) {
      if (!bigquery) {
        const names = [...new Set((await safe(tables(p))).map(t => t.schema))];
        return names.map(name => ({name, kind:"schema", path:[name]}));
      }
      const selected = projects.filter(project => same(project,parts[0]));
      const scope = selected.length ? selected : projects.slice(0,16);
      const groups = await Promise.all(scope.map(async project => {
        const names = await safe(datasets(p,project));
        return names.filter(name => !p.hiddenDatasets?.[project]?.includes(name))
          .map(name => ({name, kind:"dataset", path:[project,name]}));
      }));
      return groups.flat();
    }
    async function relations(parts, prefix) {
      const refs = [];
      const list = await schemas(parts);
      if (!parts.length) {
        if (bigquery) for (const name of projects) refs.push({name, kind:"project", path:[name]});
        refs.push(...list);
      }
      if (!bigquery) {
        for (const {name,schema} of await safe(tables(p))) {
          if (!parts.length || (parts.length === 1 && same(schema,parts[0]))) {
            refs.push({name, kind:"table", path:[schema,name]});
          }
        }
        return refs;
      }
      // Avoid fetching every table in a large warehouse on the first keystroke.
      const smallCatalog = list.length <= 4 && prefix.length >= 2;
      const groups = await Promise.all(list.map(async item => {
        const [project,schema] = item.path;
        if (parts.length === 1 && same(parts[0],project)) return [item];
        const exact = parts.length === item.path.length && parts.every((v,i) => same(v,item.path[i]));
        const short = bigquery && parts.length === 1 && same(parts[0],schema);
        const preferred = p.dataset === schema && project === primary;
        const cached = caches.get(p.id)?.has(JSON.stringify(["tables",project,schema]));
        if (!exact && !short && (parts.length || (!preferred && !cached && !smallCatalog))) return [];
        return (await safe(tables(p,project,schema))).map(table =>
          ({name:table.name, kind:"table", path:[...item.path,table.name]}));
      }));
      return refs.concat(groups.flat());
    }
    async function object(parts, includeKind = true) {
      let table = parts.at(-1);
      let project, schema = parts.at(-2);
      let kind = "table";
      if (bigquery) {
        project = parts.at(-3) || primary;
        schema ||= p.dataset;
        if (!schema) {
          const found = (await relations([],table)).filter(r => r.kind === "table" && same(r.name,table));
          const best = found.find(r => r.path[0] === primary) || found[0];
          if (best) [project,schema] = best.path;
        }
        if (!schema || !project) return null;
        if (includeKind) {
          const found = (await safe(tables(p,project,schema))).find(t => same(t.name,table));
          if (found) {
            table = found.name;
            kind = found.kind || kind;
          }
        }
      } else {
        const found = (await safe(tables(p))).filter(t => same(t.name,table) && (!schema || same(t.schema,schema)));
        const match = found.find(t => t.schema === "public") || found[0];
        if (!match) return null;
        schema = match.schema;
        table = match.name;
        kind = match.kind || kind;
      }
      const meta = await describe(p,project,schema,table).catch(() => null);
      if (!meta) return null;
      return {path: [project,schema,table].filter(Boolean), kind, columns: meta.columns || []};
    }
    async function browseSchemas() {
      if (!bigquery || !primary) return [];
      const names = await datasets(p, primary);
      return names.filter(name => !p.hiddenDatasets?.[primary]?.includes(name))
        .map(name => [primary, name]);
    }
    async function browseTables(scope, onDataset) {
      if (!bigquery) return (await tables(p)).map(({schema, name}) => [schema, name].filter(Boolean));
      const groups = await Promise.allSettled(scope.map(async ([project, schema]) =>
        (await tables(p, project, schema)).map(({name}) => [project, schema, name])));
      groups.forEach((group, index) => onDataset?.(scope[index], group.status === "fulfilled"));
      if (groups.length && groups.every(group => group.status === "rejected")) throw groups[0].reason;
      return groups.flatMap(group => group.status === "fulfilled" ? group.value : []);
    }
    return {
      bigquery, dialect:p.preset, relations, object, browseSchemas, browseTables,
      columns: async parts => (await object(parts, false))?.columns || [],
      continue:resume,
    };
  }
  return {datasets, tables, describe, forEditor, clear};
}
