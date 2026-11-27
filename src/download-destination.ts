import { posix, win32 } from "node:path";
import type { BbPluginApi } from "@get-bb/plugin-sdk";

type DownloadContext = { hostId: string; projectRoot: string; threadId?: string; signal?: AbortSignal };
export type DownloadDestination = { hostId: string; path: string; rootPath: string; inProject: boolean };
type StorageLocation = { hostId: string; storageRootPath: string };
const storageLocations = new WeakMap<DownloadContext, { threadId: string; pending: Promise<StorageLocation> }>();

function within(root: string, target: string): { path: string; rootPath: string } | undefined {
  const windows = (path: string) => /^[A-Za-z]:/.test(path) || path.startsWith("\\\\");
  if (windows(root) !== windows(target)) return;
  const paths = windows(root) ? win32 : posix;
  if (!paths.isAbsolute(root) || !paths.isAbsolute(target)) return;
  const rootPath = paths.resolve(root), path = paths.resolve(target);
  const relative = paths.relative(rootPath, path);
  if (relative === ".." || relative.startsWith(".." + paths.sep) || paths.isAbsolute(relative)) return;
  return { path, rootPath };
}

/** Downloads may target the project machine or the current thread's SDK-owned artifact storage. */
export async function resolveDownloadDestination(bb: BbPluginApi, context: DownloadContext, path: string): Promise<DownloadDestination> {
  const project = within(context.projectRoot, path);
  if (project) return { ...project, hostId: context.hostId, inProject: true };
  if (!context.threadId) throw new Error("Для скачивания вне проекта в хранилище треда передайте threadId.");
  let entry = storageLocations.get(context);
  if (!entry || entry.threadId !== context.threadId) {
    entry = { threadId: context.threadId, pending: bb.sdk.threads.storageLocation({ threadId: context.threadId, signal: context.signal }) };
    storageLocations.set(context, entry);
    const pending = entry;
    pending.pending.catch(() => { if (storageLocations.get(context) === pending) storageLocations.delete(context); });
  }
  const location = await entry.pending;
  const storage = within(location.storageRootPath, path);
  if (storage) return { ...storage, hostId: location.hostId, inProject: false };
  throw new Error(`Путь скачивания находится вне проекта и хранилища текущего треда: ${path}`);
}
