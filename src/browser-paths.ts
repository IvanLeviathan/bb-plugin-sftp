import { posix } from "node:path";

export function browserRoot(config: { remotePath: string; rootPath?: string }): string {
  const path = config.rootPath ?? config.remotePath;
  return posix.normalize(/^[A-Za-z]:[\\/]/.test(path) ? path.replace(/\\/g, "/") : path).replace(/\/+$/, "") || "/";
}

export function remoteRelative(root: string, target: string): string | null {
  const base = posix.normalize(root), path = posix.normalize(target);
  if (posix.isAbsolute(base) !== posix.isAbsolute(path)) return null;
  const relative = posix.relative(base, path);
  return relative === ".." || relative.startsWith("../") || posix.isAbsolute(relative) ? null : relative;
}
