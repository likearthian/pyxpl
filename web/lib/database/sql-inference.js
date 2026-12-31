const word = token => token?.kind === "word" ? token.text.toUpperCase() : "";
const ident = token => token?.kind === "quoted" || /^[\p{L}_][\p{L}\p{N}_$]*$/u.test(token?.text || "");
const stops = new Set("WHERE HAVING QUALIFY GROUP ORDER LIMIT OFFSET WINDOW RETURNING SET ON USING".split(" "));
const aliasStops = new Set([...stops, ..."AS FROM JOIN LEFT RIGHT FULL INNER OUTER CROSS NATURAL UNION EXCEPT INTERSECT SELECT TABLE VALUES".split(" ")]);
const queryStart = token => ["SELECT","WITH"].includes(word(token));

export function sqlIdentifier(token, bigquery) {
  const raw = token.text;
  const quoted = token.kind === "quoted";
  const name = quoted ? raw.slice(1, token.closed ? -1 : undefined).replaceAll(raw[0] + raw[0],raw[0]) : raw;
  return {name, key:bigquery || !quoted ? name.toLowerCase() : name};
}

function packedTokens(tokens) {
  const root = {items:[]};
  const stack = [root];
  for (const token of tokens) {
    const parent = stack.at(-1);
    if (token.kind === "symbol" && ["(","["].includes(token.text)) {
      const group = {...token, items:[], end:Infinity};
      parent.items.push(group);
      stack.push(group);
    } else if (stack.length > 1 && token.kind === "symbol" &&
        token.text === (parent.text === "(" ? ")" : "]")) {
      parent.end = token.to;
      stack.pop();
    } else parent.items.push(token);
  }
  return root.items;
}

export function inferSQL(tokens, cursor, catalog, bigquery = catalog?.bigquery) {
  const identify = token => sqlIdentifier(token,bigquery);
  const queries = [];
  const metadata = new Map();
  const maxDepth = 16;
  const maxScopes = 128;
  if (tokens.length > 32768) return empty();

  function empty() {
    return {sources:[], bindings:[], output:[], fields:async () => []};
  }
  function parse(items, from, to, inherited, outer, depth) {
    if (depth >= maxDepth || queries.length >= maxScopes) return [];
    const bindings = new Map(inherited);
    let i = 0;
    if (word(items[i]) === "WITH") {
      const recursive = word(items[i+1]) === "RECURSIVE";
      i += recursive ? 2 : 1;
      while (ident(items[i])) {
        const token = items[i++];
        const columns = items[i]?.items ? items[i++].items.filter(ident).map(x => identify(x).name) : [];
        if (word(items[i]) !== "AS") break;
        i++;
        if (word(items[i]) === "NOT") i++;
        if (word(items[i]) === "MATERIALIZED") i++;
        const group = items[i++];
        if (!group?.items) break;
        const binding = {...identify(token), from:token.from, columns, query:null};
        if (recursive) bindings.set(binding.key,binding);
        binding.query = parse(group.items,group.to,group.end,bindings,outer,depth+1)[0];
        bindings.set(binding.key,binding);
        if (items[i]?.text !== ",") break;
        i++;
      }
    }
    const parsed = [];
    let start = i, startOffset = i ? items[i-1]?.end ?? items[i-1]?.to ?? from : from;
    for (; i <= items.length && queries.length < maxScopes; i++) {
      if (i !== items.length && !["UNION","INTERSECT","EXCEPT"].includes(word(items[i]))) continue;
      const branch = items.slice(start,i);
      const end = items[i]?.from ?? to;
      const query = {from:startOffset,to:end,depth,outer,bindings, sources:[], output:[]};
      queries.push(query);
      parsed.push(query);
      populate(query,branch,depth);
      startOffset = items[i]?.to ?? end;
      if (["ALL","DISTINCT"].includes(word(items[i+1]))) i++;
      start = i+1;
    }
    return parsed;
  }

  function populate(query, items, depth) {
    const derived = new Set();
    let inFrom = false, projection = -1, projectionEnd = items.length;
    for (let i = 0; i < items.length; i++) {
      const token = items[i], keyword = word(token);
      if (keyword === "SELECT" && projection < 0) {
        projection = i+1;
        if (["ALL","DISTINCT"].includes(word(items[projection]))) projection++;
      }
      if (keyword === "FROM" || stops.has(keyword)) projectionEnd = Math.min(projectionEnd,i);
      if (stops.has(keyword)) inFrom = false;
      if (!["FROM","JOIN","UPDATE","INTO"].includes(keyword) && !(inFrom && token.text === ",")) continue;
      inFrom = true;
      let j = i+1;
      const lateral = word(items[j]) === "LATERAL";
      if (lateral || word(items[j]) === "ONLY") j++;
      const first = items[j++];
      if (!first) continue;
      const source = {from:first.from,to:first.to,aliasFrom:null, columns:[],parts:[]};
      if (first.items && queryStart(first.items[0])) {
        derived.add(first);
        source.to = first.end;
        const visible = lateral ? {...query,sources:query.sources.slice()} : query.outer;
        source.query = parse(first.items,first.to,first.end,query.bindings,visible,depth+1)[0];
      } else if (ident(first) && !aliasStops.has(word(first))) {
        const names = [identify(first)];
        while (items[j]?.text === "." && ident(items[j+1])) {
          names.push(identify(items[j+1]));
          source.to = items[j+1].to;
          j += 2;
        }
        if (items[j]?.items) continue;
        source.parts = names.flatMap(({name},index) => bigquery && index === 0 && first.text.startsWith("`") ? name.split(".") : [name]);
        source.binding = names.length === 1 && source.parts.length === 1 ? query.bindings.get(names[0].key) : null;
        source.name = source.parts.at(-1);
        source.key = source.parts.length === names.length ? names.at(-1).key : source.name.toLowerCase();
      } else continue;
      if (word(items[j]) === "AS") j++;
      const alias = items[j];
      if (ident(alias) && !aliasStops.has(word(alias))) {
        Object.assign(source,identify(alias),{aliasFrom:alias.from});
        if (items[++j]?.items) source.columns = items[j++].items.filter(ident).map(x => identify(x).name);
      }
      if (source.name) query.sources.push(source);
      i = j-1;
    }
    if (projection >= 0) {
      let entry = [];
      for (const token of [...items.slice(projection,projectionEnd),{text:","}]) {
        if (token.text !== ",") entry.push(token);
        else if (entry.length) {
          const alias = word(entry.at(-2)) === "AS" && ident(entry.at(-1)) ? identify(entry.pop()).name : null;
          if (alias) entry.pop();
          const columnPath = entry.every((part,i) => i % 2 ? part.text === "." : ident(part) || part.text === "*")
            ? entry.filter((_,i) => i % 2 === 0).map(part => part.text === "*" ? {name:"*",key:"*"} : identify(part))
            : [];
          query.output.push({alias,path:columnPath});
          entry = [];
        }
      }
    }
    const groups = items.filter(token => token.items);
    while (groups.length) {
      const token = groups.pop();
      if (derived.has(token)) continue;
      if (queryStart(token.items[0])) parse(token.items,token.to,token.end,query.bindings,query,depth+1);
      else for (const child of token.items) if (child.items) groups.push(child);
    }
  }

  function visible(query) {
    const locals = new Set(query.sources.map(source => source.key));
    return query.sources.concat(query.outer ? visible(query.outer).filter(source => !locals.has(source.key)) : []);
  }

  function fieldName(field, name) {
    return bigquery ? field.name.toLowerCase() === name.key : field.name === name.key;
  }

  async function project(query, trail) {
    if (!query) return [];
    const fields = [];
    for (const item of query.output) {
      const {path,alias} = item;
      const last = path.at(-1);
      const qualified = path.length > 1 && visible(query).some(source => source.key === path[0].key);
      const relative = qualified ? path.slice(1) : path;
      const sources = qualified ? visible(query).filter(source => source.key === path[0].key) : query.sources;
      if (last?.name === "*") {
        if (path.length === 1 || qualified && path.length === 2) {
          fields.push(...(await Promise.all(sources.map(source => resolve(source,trail)))).flat());
        }
      } else if (last || alias) {
        const name = alias || last.name;
        const groups = relative.length ? await Promise.all(sources.map(source => resolve(source,trail))) : [];
        const parent = relative.slice(0,-1).map(part => part.name).join(".");
        const candidates = groups.flatMap(group => group.filter(field =>
          (field.parent || "") === parent && fieldName({...field,name:field.name.split(".").at(-1)},last)
        ).map(field => ({field,group})));
        if (candidates.length === 1) {
          const {field,group} = candidates[0];
          fields.push({...field,name,parent:undefined});
          const prefix = field.name + ".";
          for (const child of group) if (child.name.startsWith(prefix) && child.parent) {
            fields.push({...child,name:name + child.name.slice(field.name.length),parent:name + child.parent.slice(field.name.length)});
          }
        } else fields.push({name,type:"SQL projection"});
      }
    }
    return fields;
  }

  async function resolve(source, trail = new Set()) {
    if (trail.has(source) || trail.size >= maxDepth) return [];
    const next = new Set([...trail,source]);
    let fields;
    if (source.binding || !source.parts.length) {
      fields = await project(source.binding?.query || source.query,next);
    } else {
      const key = JSON.stringify(source.parts);
      if (!metadata.has(key)) {
        if (!catalog?.columns || metadata.size >= 8) return [];
        metadata.set(key,Promise.resolve().then(() => catalog.columns(source.parts)).catch(() => []));
      }
      fields = await metadata.get(key);
    }
    const columns = source.columns.length ? source.columns : source.binding?.columns || [];
    const renames = new Map();
    let index = 0;
    for (const field of fields) if (!field.parent && columns[index]) renames.set(field.name,columns[index++]);
    const renamed = fields.map(field => {
      const top = field.parent ? field.parent.split(".")[0] : field.name;
      const name = renames.get(top);
      return name ? {...field,name:name + field.name.slice(top.length),parent:field.parent && name + field.parent.slice(top.length)} : field;
    });
    if (columns.length > renamed.filter(field => !field.parent).length) {
      for (const name of columns) if (!renamed.some(field => field.name === name)) renamed.push({name,type:"SQL projection"});
    }
    if (!source.binding && source.parts.length) return renamed;
    const counts = new Map();
    for (const field of renamed) if (!field.parent) counts.set(field.name,(counts.get(field.name) || 0) + 1);
    return renamed.filter(field => counts.get(field.parent ? field.parent.split(".")[0] : field.name) === 1);
  }

  parse(packedTokens(tokens),0,Infinity,new Map(),null,0);
  const scope = queries.filter(query => cursor >= query.from && cursor <= query.to)
    .reduce((best, query) => !best || query.depth >= best.depth ? query : best,null);
  if (!scope) return empty();
  return {sources:visible(scope), bindings:[...scope.bindings.values()], output:scope.output, fields:resolve};
}
