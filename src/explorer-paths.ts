/** Turn tree-relative UI state into an explicit remote path before invoking project APIs. */
export function explorerRemotePath(root: string, value = ""): string {
  const base = root.replace(/\/+$/, "") || "/";
  if (value.startsWith("/") || (base !== "/" && (value === base || value.startsWith(base + "/")))) return value;
  return `${base === "/" ? "" : base}/${value}`;
}
