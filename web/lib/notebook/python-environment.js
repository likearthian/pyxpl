function storageKey(path) {
  const normalized = /^[a-z]:[\\/]|^\\\\/i.test(path) ? path.replaceAll("/", "\\").toLowerCase() : path;
  return "pyxpl:notebook-python:" + normalized;
}

export function notebookEnvironment(path) {
  if (!path) return null;
  try {
    const saved = JSON.parse(localStorage.getItem(storageKey(path)));
    if (typeof saved?.python === "string" && saved.python) {
      return {python: saved.python, bundledRuntime: saved.bundledRuntime === true};
    }
  } catch {}
  return null;
}

export function rememberNotebookEnvironment(path, environment) {
  if (!path) return;
  try {
    const key = storageKey(path);
    if (environment) localStorage.setItem(key, JSON.stringify(environment));
    else localStorage.removeItem(key);
  } catch {}
}
