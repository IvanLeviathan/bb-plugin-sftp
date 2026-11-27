import { readdir, realpath } from "node:fs/promises";
import { isAbsolute, join, relative, sep } from "node:path";
import { workspacePath } from "./context";

export async function listWorkspaceDirectory(root: string, folder: string, signal: AbortSignal) {
  const directory = workspacePath(root, folder);
  const [realRoot, realDirectory] = await Promise.all([realpath(root), realpath(directory)]);
  const within = relative(realRoot, realDirectory);
  if (within === ".." || within.startsWith(`..${sep}`) || isAbsolute(within)) throw new Error("Папка находится вне локального проекта.");
  signal.throwIfAborted();
  const entries = await readdir(realDirectory, { withFileTypes: true });
  return entries.flatMap((entry) => {
    const type: "directory" | "file" | null = entry.isDirectory() ? "directory" : entry.isFile() ? "file" : null;
    const path = join(directory, entry.name);
    return type ? [{ path, relativePath: relative(root, path).split(sep).join("/"), name: entry.name, type }] : [];
  });
}
