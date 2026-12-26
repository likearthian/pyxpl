const storageKey = "pyxpl:notebook-session";

export function loadNotebookSession() {
  try {
    const session = JSON.parse(localStorage.getItem(storageKey));
    if (!session || typeof session.project !== "string" || !Array.isArray(session.notebooks)) return null;
    const notebooks = session.notebooks
      .filter((notebook) => typeof notebook?.path === "string" && /\.ipynb$/i.test(notebook.path))
      .map(({path, temporary}) => ({path, temporary: temporary === true}));
    return {project: session.project, active: session.active, notebooks};
  } catch {
    return null;
  }
}

export function saveNotebookSession(project, tabs, active) {
  const notebooks = tabs.filter((tab) => tab.kind === "notebook" && tab.path)
    .map(({path, temporary}) => ({path, temporary: Boolean(temporary)}));
  try {
    localStorage.setItem(storageKey, JSON.stringify({project, active, notebooks}));
  } catch {}
}
