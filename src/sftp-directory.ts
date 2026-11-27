import { posix } from "node:path";

/** Files create their own parents. Only directory leaves without files need an explicit mkdir. */
export function emptyFolderLeaves(files: string[], directories: string[]): string[] {
  const leaves = new Set([".", ...directories]);
  for (const path of [...files, ...directories]) {
    let parent = posix.dirname(path);
    while (parent !== ".") {
      leaves.delete(parent);
      parent = posix.dirname(parent);
    }
    leaves.delete(".");
  }
  return [...leaves];
}

type DirectoryOperations = {
  stat(path: string): Promise<{ isDirectory: boolean } | null>;
  mkdir(path: string, mode?: number): Promise<void>;
};

/** Share parent creation within a connection, and tolerate another connection winning mkdir. */
export function createDirectoryEnsurer(operations: DirectoryOperations) {
  const pending = new Map<string, Promise<void>>();
  const ensure = (path: string, mode?: number): Promise<void> => {
    const target = posix.normalize(path || ".");
    if (target === "." || target === "/") return Promise.resolve();
    const existing = pending.get(target);
    if (existing) return existing;
    const work = (async () => {
      const current = await operations.stat(target);
      if (current?.isDirectory) return;
      if (current) throw new Error(`SFTP: вместо каталога ${target} существует файл.`);
      await ensure(posix.dirname(target), mode);
      try { await operations.mkdir(target, mode); }
      catch (error) {
        // OpenSSH may return only SSH_FX_FAILURE when mkdir loses a race.
        // Success requires observing a directory, not matching the error text.
        if ((await operations.stat(target).catch(() => null))?.isDirectory) return;
        throw new Error(`SFTP: не удалось создать каталог ${target}: ${String(error)}`, { cause: error });
      }
    })();
    pending.set(target, work);
    const release = () => { if (pending.get(target) === work) pending.delete(target); };
    work.then(release, release);
    return work;
  };
  return ensure;
}
