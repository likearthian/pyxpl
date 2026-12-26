export function wslLocation(value = "") {
  const windowsPath = value.replaceAll("/", "\\");
  if (!windowsPath.startsWith("\\\\")) return null;
  let parts = windowsPath.split("\\").filter(Boolean);
  if (parts[0] === "?" && parts[1]?.toLowerCase() === "unc") parts = parts.slice(2);
  const [host, distro, ...folders] = parts;
  if (!distro || !["wsl.localhost", "wsl$"].includes(host?.toLowerCase())) return null;
  return {distro, path: "/" + folders.join("/")};
}

export function workspacePathKey(path = "") {
  const location = wslLocation(path);
  if (location) return "//wsl.localhost/" + location.distro.toLowerCase() + location.path;
  return /^[a-z]:[\\/]|^\\\\/i.test(path) ? path.replaceAll("/", "\\").toLowerCase() : path;
}
