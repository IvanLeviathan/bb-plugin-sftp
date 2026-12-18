import { execFile } from "node:child_process";
import { readdir, realpath, stat } from "node:fs/promises";
import { isAbsolute, join, relative, sep } from "node:path";
import { workspacePath } from "./context";

export type LocalGitStatus = "modified" | "untracked" | "ignored";

export function parseGitPorcelainZ(output: string): Record<string, LocalGitStatus> {
  const statuses: Record<string, LocalGitStatus> = {};
  if (!output) return statuses;
  const tokens = output.split("\0");
  for (let i = 0; i < tokens.length; i++) {
    const entry = tokens[i];
    if (!entry || entry.length < 4) continue;
    const x = entry[0]!;
    const y = entry[1]!;
    let path = entry.slice(3).replace(/\\/g, "/").replace(/\/+$/, "");
    // Renames/copies emit the source path as the next NUL-separated token.
    if (x === "R" || x === "C" || y === "R" || y === "C") {
      i++;
    }
    if (!path) continue;
    if (x === "!" && y === "!") statuses[path] = "ignored";
    else if (x === "?" && y === "?") statuses[path] = "untracked";
    else statuses[path] = "modified";
  }
  return statuses;
}

export function readWorkspaceGitStatus(root: string, signal: AbortSignal): Promise<{ statuses: Record<string, LocalGitStatus> }> {
  return new Promise((resolve) => {
    if (signal.aborted) { resolve({ statuses: {} }); return; }
    execFile(
      "git",
      ["-C", root, "status", "--porcelain", "-z", "--ignored"],
      { signal, maxBuffer: 8 * 1024 * 1024, windowsHide: true },
      (error, stdout) => {
        if (error) {
          resolve({ statuses: {} });
          return;
        }
        resolve({ statuses: parseGitPorcelainZ(stdout) });
      },
    );
  });
}

export async function listWorkspaceDirectory(root: string, folder: string, signal: AbortSignal) {
  const directory = workspacePath(root, folder);
  const [realRoot, realDirectory] = await Promise.all([realpath(root), realpath(directory)]);
  const within = relative(realRoot, realDirectory);
  if (within === ".." || within.startsWith(`..${sep}`) || isAbsolute(within)) throw new Error("Папка находится вне локального проекта.");
  signal.throwIfAborted();
  const entries = await readdir(realDirectory, { withFileTypes: true });
  const results = await Promise.all(entries.map(async (entry) => {
    const type: "directory" | "file" | null = entry.isDirectory() ? "directory" : entry.isFile() ? "file" : null;
    if (!type) return null;
    const path = join(directory, entry.name);
    let size: number | undefined;
    let mtime: number | undefined;
    try {
      const info = await stat(join(realDirectory, entry.name));
      mtime = Math.floor(info.mtimeMs);
      if (type === "file") size = info.size;
    } catch {
      // Ignore transient stat failures (e.g. broken symlink or vanished entry).
    }
    return {
      path,
      relativePath: relative(root, path).split(sep).join("/"),
      name: entry.name,
      type,
      ...(size !== undefined ? { size } : {}),
      ...(mtime !== undefined ? { mtime } : {}),
    };
  }));
  return results.filter((entry): entry is NonNullable<typeof entry> => entry !== null);
}
