import { posix } from "node:path";
import { browserRoot, remoteRelative } from "./browser-paths";
import { scopedRemotePath } from "./remote-move";

type RemoteRoots = { remotePath: string; rootPath?: string; protocol?: string };

/** Relative agent/API paths always name project files; absolute paths also support Explorer. */
export function resolveRemotePath(config: RemoteRoots, value = "", allowRoot = true): string {
  if (config.protocol === "local") {
    config = { ...config, remotePath: config.remotePath.replace(/\\/g, "/"), ...(config.rootPath ? { rootPath: config.rootPath.replace(/\\/g, "/") } : {}) };
    value = value.replace(/\\/g, "/");
  }
  if (/[\\\0\r\n]/.test(value) || (value && !value.trim())) throw new Error("Укажите корректный удалённый путь.");
  const project = posix.normalize(config.remotePath).replace(/\/+$/, "") || "/";
  const browser = browserRoot(config);
  const path = value.startsWith("/") || (config.protocol === "local" && /^[A-Za-z]:\//.test(value)) ? posix.normalize(value).replace(/\/+$/, "") || "/"
    : scopedRemotePath(project, value || ".", true);
  if (remoteRelative(project, path) === null && remoteRelative(browser, path) === null) throw new Error("Путь выходит за пределы remotePath и rootPath проекта.");
  if (!allowRoot && (path === project || path === browser)) throw new Error("Нельзя удалить, переименовать или заменить корень проекта.");
  return path;
}
