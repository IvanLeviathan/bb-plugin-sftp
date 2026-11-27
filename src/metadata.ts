import type { BbPluginApi } from "@get-bb/plugin-sdk";
import { hostJoin } from "./context";
import { decodedContent, type LoadedConfig } from "./config";

export interface FileSnapshot {
  mtime: number;
  size: number;
}

type Metadata = Record<string, FileSnapshot>;
const writes = new Map<string, Promise<void>>();

async function updateStore(bb: BbPluginApi, loaded: LoadedConfig, change: (data: Metadata) => boolean): Promise<void> {
  const path = hostJoin(loaded.stateDir, ".sftp-metadata.json");
  const lockKey = `${loaded.hostId}:${/^[A-Za-z]:/.test(path) ? path.replace(/\\/g, "/").toLowerCase() : path}`;
  const previous = writes.get(lockKey) ?? Promise.resolve();
  let release!: () => void;
  const pending = new Promise<void>(resolve => { release = resolve; });
  const tail = previous.then(() => pending);
  writes.set(lockKey, tail);
  await previous;
  try {
    for (let attempt = 0; attempt < 4; attempt++) {
      const store = await readStore(bb, loaded);
      if (!change(store.data)) return;
      const result = await bb.sdk.files.write({ hostId: loaded.hostId, path, rootPath: loaded.projectRoot,
        content: JSON.stringify(store.data, null, 2) + "\n", contentEncoding: "utf8", createParents: true, expectedSha256: store.sha256 });
      if (result.outcome === "written") return;
    }
    throw new Error("SFTP metadata changed repeatedly while saving; retry the operation.");
  } finally {
    release();
    if (writes.get(lockKey) === tail) writes.delete(lockKey);
  }
}

function key(profile: string, remotePath: string): string {
  return `${profile}:${remotePath.replace(/\/$/, "") || "/"}`;
}

async function readStore(bb: BbPluginApi, loaded: LoadedConfig): Promise<{ data: Metadata; sha256: string | null }> {
  const path = hostJoin(loaded.stateDir, ".sftp-metadata.json");
  try {
    const file = await bb.sdk.files.read({ hostId: loaded.hostId, path, signal: loaded.signal });
    const parsed = JSON.parse(decodedContent(file).replace(/^\uFEFF/, "")) as Metadata;
    if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) throw new Error("Expected a metadata object.");
    return { data: parsed, sha256: file.sha256 };
  } catch (error) {
    if (!/ENOENT|no such file|not found|does not exist/i.test(String(error))) throw new Error(`Cannot read SFTP metadata ${path}: ${String(error)}`);
    return { data: {}, sha256: null };
  }
}

export async function getSnapshot(
  bb: BbPluginApi,
  loaded: LoadedConfig,
  remotePath: string,
): Promise<FileSnapshot | null> {
  const store = await readStore(bb, loaded);
  return store.data[key(loaded.profile, remotePath)] ?? null;
}

export async function saveSnapshot(
  bb: BbPluginApi,
  loaded: LoadedConfig,
  remotePath: string,
  snapshot: FileSnapshot,
): Promise<void> {
  await updateStore(bb, loaded, data => {
    const snapshotKey = key(loaded.profile, remotePath);
    const value = { mtime: Math.floor(snapshot.mtime), size: snapshot.size };
    if (data[snapshotKey]?.mtime === value.mtime && data[snapshotKey]?.size === value.size) return false;
    data[snapshotKey] = value;
    return true;
  });
}

export async function removeSnapshot(
  bb: BbPluginApi,
  loaded: LoadedConfig,
  remotePath: string,
  recursive = false,
): Promise<void> {
  await updateStore(bb, loaded, data => {
    const snapshotKey = key(loaded.profile, remotePath);
    let changed = false;
    for (const storedKey of Object.keys(data)) {
      if (storedKey === snapshotKey || (recursive && storedKey.startsWith(snapshotKey + "/"))) { delete data[storedKey]; changed = true; }
    }
    return changed;
  });
}
