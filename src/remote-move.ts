import { posix } from "node:path";
import type { RemoteTransport } from "./transport";

export function scopedRemotePath(rootPath: string, value: string, allowRoot = false) {
  const normalize = (value: string) => posix.normalize(value).replace(/\/+$/, "") || "/";
  const root = normalize(rootPath);
    if (!value.trim() || /[\\\0\r\n]/.test(value)) throw new Error("Укажите корректный удалённый путь.");
    const result = normalize(value.startsWith("/") || value === root || (root !== "." && value.startsWith(root + "/")) ? value : posix.join(root, value));
    const relative = posix.relative(root, result);
    if (relative === ".." || relative.startsWith("../") || posix.isAbsolute(relative)) throw new Error("Путь выходит за пределы remotePath проекта.");
    if (!relative && !allowRoot) throw new Error("Нельзя переименовать или заменить корень проекта.");
    return result;
}

export function relocationPaths(rootPath: string, path: string, targetPath: string) {
  const source = scopedRemotePath(rootPath, path);
  const target = scopedRemotePath(rootPath, targetPath);
  return checkedRelocationPaths(source, target);
}

export function checkedRelocationPaths(source: string, target: string) {
  if (source === target) throw new Error("Новый путь совпадает с текущим.");
  if (target.startsWith(source + "/")) throw new Error("Нельзя переместить папку внутрь самой себя.");
  return { source, target };
}

export function renamedPath(path: string, name: string): string {
  if (!name.trim() || name === "." || name === ".." || /[/\\\0\r\n]/.test(name)) throw new Error("Имя не должно содержать разделители пути.");
  return posix.join(posix.dirname(path), name);
}

export async function relocateRemote(transport: RemoteTransport, source: string, target: string) {
  if (!await transport.stat(source)) throw new Error("Исходный файл или папка больше не существует.");
  if (await transport.stat(target)) throw new Error("По этому пути уже существует файл или папка. Выберите другое имя.");
  const parent = await transport.stat(posix.dirname(target));
  if (!parent?.isDirectory) throw new Error("Папка назначения не существует.");
  await transport.rename(source, target);
}

export function creationPaths(root: string, parentPath: string, name: string) {
  const parent = scopedRemotePath(root, parentPath || ".", true);
  const target = renamedPath(posix.join(parent, "_"), name);
  return { parent, target };
}

export async function createRemoteEntry(transport: RemoteTransport, parent: string, target: string, kind: "file" | "directory", options: { filePerm?: number; dirPerm?: number } = {}) {
  if (!(await transport.stat(parent))?.isDirectory) throw new Error("Папка назначения не существует.");
  if (await transport.stat(target)) throw new Error("Файл или папка с таким именем уже существует.");
  if (kind === "directory") await transport.mkdir(target, options.dirPerm);
  else await transport.upload(target, Buffer.alloc(0), options);
}
