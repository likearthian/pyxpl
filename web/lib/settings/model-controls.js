export const effortLabels = {none: "None", minimal: "Minimal", low: "Low", medium: "Medium", high: "High", xhigh: "Extra high", max: "Maximum"};

export function isKnownEffort(value) {
  return Object.hasOwn(effortLabels, value);
}

export function renderModelOptions(select, catalog, selected) {
  const label = catalog?.defaultModel ? "Default (" + catalog.defaultModel + ")" : "Provider default";
  const options = [new Option(label, "")];
  for (const item of catalog?.models || []) {
    const value = selected === "opencode-go/" + item.id ? selected : item.id;
    const name = item.name && item.name !== item.id ? item.name + " (" + item.id + ")" : item.id;
    options.push(new Option(name, value));
  }
  if (selected && !options.some((option) => option.value === selected)) {
    options.push(new Option(selected + " (saved)", selected));
  }
  select.replaceChildren(...options);
  select.value = selected;
}

export function renderEffortOptions(select, catalog, model, saved, showSaved = false) {
  const selected = model.replace(/^opencode-go\//, "") || catalog?.defaultModel;
  const item = catalog?.models?.find((entry) => entry.id === selected);
  const levels = [...new Set(item?.efforts || [])].filter(isKnownEffort);
  if (!item && showSaved && isKnownEffort(saved)) levels.push(saved);
  const label = effortLabels[item?.defaultEffort];
  select.replaceChildren(
    new Option(label ? "Model default (" + label + ")" : "Model default", ""),
    ...levels.map((level) => new Option(effortLabels[level], level)),
  );
  select.value = levels.includes(saved) ? saved : "";
  select.disabled = levels.length === 0;
  return Boolean(item && saved && !levels.includes(saved));
}
