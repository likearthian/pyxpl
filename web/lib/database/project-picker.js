import {element, iconButton} from "../../components/dom.js";

export function defaultProject(profile) {
  return profile.project || profile.billingProject || "";
}

export function configuredProjects(profile) {
  return [...new Set([defaultProject(profile), ...profile.projects ?? []].filter(Boolean))];
}

export function choiceButton(kind, shown, total, open) {
  const button = element("button", "catalog-count", shown + " of " + total);
  button.type = "button";
  button.title = "Choose " + kind;
  button.setAttribute("aria-label", button.title);
  button.setAttribute("aria-haspopup", "dialog");
  button.onclick = event => {
    event.preventDefault();
    event.stopPropagation();
    open(button);
  };
  return button;
}

// Keep changes local until Apply. A project's disclosure previews datasets
// independently from its visibility checkbox.
export function chooseCatalog(anchor, {kind, known, hidden, defaultID, discover, preview, save}) {
  const dialog = element("dialog", "catalog-picker");
  const title = "Choose " + kind;
  dialog.setAttribute("aria-label", title);
  const header = element("div", "catalog-bar");
  header.append(element("strong", "", title));
  const filter = element("input");
  filter.type = "search";
  filter.placeholder = "Filter " + kind;
  filter.setAttribute("aria-label", filter.placeholder);
  const list = element("div", "catalog-options");
  const message = element("div", "catalog-error");
  message.setAttribute("role", "alert");
  const footer = element("div", "catalog-bar");
  const status = element("small");
  const cancel = element("button", "pill", "Cancel");
  const apply = element("button", "primary", "Apply");
  footer.append(status, cancel, apply);
  dialog.append(header, filter, list, message, footer);
  const selected = new Set(known.filter(id => !hidden.includes(id)));
  const expanded = new Set();
  const previews = new Map();
  let ids = known;
  let saving = false;
  let loading = false;

  function checkbox(text, checked, change) {
    const label = element("label");
    const box = element("input");
    box.type = "checkbox";
    box.checked = checked;
    box.onchange = () => change(box.checked);
    label.append(box, text);
    return label;
  }

  function draw() {
    const query = filter.value.trim().toLowerCase();
    const matches = ids.filter(id => id.toLowerCase().includes(query));
    const set = (id, value) => value ? selected.add(id) : selected.delete(id);
    list.replaceChildren();
    if (!matches.length) {
      list.textContent = loading ? "Finding projects…" : "No " + kind + " found.";
      return;
    }
    const bulk = checkbox(query ? "All matching " + kind : "All " + kind, false, value => {
      matches.forEach(id => set(id, value));
      draw();
    });
    function updateBulk() {
      const count = matches.filter(id => selected.has(id)).length;
      bulk.firstChild.checked = count === matches.length;
      bulk.firstChild.indeterminate = count > 0 && count < matches.length;
    }
    updateBulk();
    list.append(bulk);
    for (const id of matches) {
      const row = element("div", "catalog-option");
      if (preview) {
        const toggle = iconButton("chevron", "Preview datasets in " + id, () => {
          if (expanded.has(id)) expanded.delete(id);
          else {
            expanded.add(id);
            if (!previews.has(id)) loadPreview(id);
          }
          draw();
        });
        toggle.setAttribute("aria-expanded", String(expanded.has(id)));
        row.append(toggle);
      }
      const suffix = id === defaultID ? " (default " + kind.slice(0, -1) + ")" : "";
      row.append(checkbox(id + suffix, selected.has(id), value => {
        set(id, value);
        updateBulk();
      }));
      list.append(row);
      if (expanded.has(id)) list.append(previews.get(id));
    }
  }

  async function loadPreview(id) {
    const detail = element("div", "catalog-preview", "Loading datasets…");
    previews.set(id, detail);
    try {
      const datasets = await preview(id);
      detail.textContent = datasets.join("\n") || "No datasets found.";
    } catch (error) {
      detail.textContent = error.message || String(error);
      detail.append(iconButton("refresh", "Retry", () => { loadPreview(id); draw(); }));
    }
  }

  function busy() {
    status.textContent = saving ? "Applying choices…" : loading ? "Finding projects…" : "Enter or click outside to apply";
    apply.disabled = saving || loading;
    cancel.disabled = saving;
    list.inert = header.inert = filter.disabled = saving;
  }

  async function refresh() {
    if (loading) return;
    loading = true;
    message.textContent = "";
    busy();
    draw();
    try {
      const found = await discover();
      ids = [...new Set([...known, ...selected, ...found])];
    } catch (error) {
      message.textContent = error.message || String(error);
    } finally {
      loading = false;
      busy();
      draw();
    }
  }

  if (discover) {
    header.append(iconButton("refresh", "Refresh project list", refresh),
      iconButton("chevron", "Expand loaded projects", () => { previews.forEach((_, id) => expanded.add(id)); draw(); }),
      iconButton("minus", "Collapse projects", () => { expanded.clear(); draw(); }));
  }
  filter.oninput = () => { draw(); list.scrollTop = 0; };
  cancel.onclick = () => dialog.close();
  dialog.oncancel = event => { if (saving) event.preventDefault(); };
  dialog.onclose = () => dialog.remove();
  apply.onclick = async () => {
    if (saving || loading) return;
    saving = true;
    busy();
    try {
      await save([...selected]);
      dialog.close();
    } catch (error) {
      message.textContent = error.message || String(error);
      saving = false;
      busy();
    }
  };
  dialog.onkeydown = event => {
    if (event.key === "Enter" && event.target.tagName !== "BUTTON") {
      event.preventDefault();
      apply.click();
    }
  };
  dialog.onclick = event => {
    if (event.target !== dialog) return;
    const rect = dialog.getBoundingClientRect();
    if (event.clientX < rect.left || event.clientX > rect.right || event.clientY < rect.top || event.clientY > rect.bottom) apply.click();
  };
  const rect = anchor.getBoundingClientRect();
  document.body.append(dialog);
  dialog.showModal();
  dialog.style.left = Math.max(4, Math.min(innerWidth - dialog.offsetWidth - 4, rect.right - dialog.offsetWidth)) + "px";
  dialog.style.top = Math.max(4, Math.min(innerHeight - dialog.offsetHeight - 4, rect.bottom + 4)) + "px";
  filter.focus();
  busy();
  if (discover) refresh();
  else draw();
}
