/** Turn tree-relative UI state into an explicit remote path before invoking project APIs. */
export function explorerRemotePath(root: string, value = ""): string {
  const base = root.replace(/\\/g, "/").replace(/\/+$/, "") || "/";
  if (value.startsWith("/") || /^[A-Za-z]:\//.test(value) || (base !== "/" && (value === base || value.startsWith(base + "/")))) return value;
  return `${base === "/" ? "" : base}/${value}`;
}

export function isMappedRemotePath(root: string, path: string): boolean {
  const normalize = (value: string) => value.replace(/\\/g, "/").replace(/^\.\/+/, "").replace(/\/+$/, "") || (value.startsWith("/") ? "/" : ".");
  const base = normalize(root);
  const target = normalize(path);
  if (base === "/") return target.startsWith("/");
  if (base === ".") return !/^\/|^[A-Za-z]:\/|^\.\.(?:\/|$)/.test(target);
  return target === base || target.startsWith(`${base}/`);
}
