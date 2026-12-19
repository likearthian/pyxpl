export const sourceText = (source) => Array.isArray(source) ? source.join("") : String(source ?? "");
export const escapeHTML = (value) => String(value).replace(/[&<>"']/g, (character) => ({"&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;"})[character]);
export const basename = (path) => path.split(/[\\/]/).filter(Boolean).at(-1) || path;
export const ansi = /\x1b\[[0-?]*[ -/]*[@-~]/g;
