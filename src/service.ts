import ignoreFactory from "ignore";
import { createHash } from "node:crypto";
import { ListingSessions } from "./listing-sessions";
import type { BbPluginApi } from "@get-bb/plugin-sdk";
import type { LoadedConfig } from "./config";
import { decodedContent, remotePathForLocal, localPathForRemote, normalizeRemotePath, remoteJoin } from "./config";
import { hostJoin, hostRelative, workspacePath, type ProjectHost } from "./context";
import { getSnapshot, removeSnapshot, saveSnapshot } from "./metadata";
import { openTransport, type RemoteStat, type RemoteTransport } from "./transport";
import { filePreview, previewLimit, unavailablePreview, TEXT_PREVIEW_LIMIT, type FilePreview } from "./preview";
import { checkedRelocationPaths, renamedPath, relocateRemote, creationPaths, createRemoteEntry } from "./remote-move";
import { resolveRemotePath } from "./remote-paths";
import { capabilityInvocation } from "./cli-commands";
import { resolveDownloadDestination, type DownloadDestination } from "./download-destination";
import { saveTextFile } from "./file-edit";
import { browserRoot, remoteRelative } from "./browser-paths";
import { recordTransfer } from "./transfer-report";
import { createDirectoryEnsurer, emptyFolderLeaves } from "./sftp-directory";

export const MAX_FILE_BYTES = 20 * 1024 * 1024;
const MAX_LIST_ROWS = 1000;
const listingSessions = new ListingSessions<RemoteTransport>();
export function closeListingSessions() { listingSessions.dispose(); }

async function mapLimit<T, R>(items: T[], limit: number, worker: (item: T) => Promise<R>): Promise<R[]> {
  const results = new Array<R>(items.length);
  let cursor = 0;
  const count = Math.max(1, Math.min(items.length || 1, Math.floor(limit) || 1));
  const settled = await Promise.allSettled(Array.from({ length: count }, async () => {
    while (true) {
      const index = cursor++;
      if (index >= items.length) return;
      try { results[index] = await worker(items[index]); }
      catch (error) {
        const item = items[index] as Record<string, unknown> | null;
        recordTransfer({ kind: "error", path: typeof item?.path === "string" ? item.path : "", error: String(error) });
        throw error;
      }
    }
  }));
  const failed = settled.find((outcome) => outcome.status === "rejected");
  if (failed?.status === "rejected") throw failed.reason;
  return results;
}

function transferConcurrency(loaded: LoadedConfig): number {
  if (loaded.config.protocol === "ftp") return 1;
  return Math.max(1, Math.min(32, Number(loaded.config.concurrency ?? 4)));
}

function uploadOptions(loaded: LoadedConfig) {
  return {
    filePerm: loaded.config.filePerm ? Number.parseInt(String(loaded.config.filePerm), 8) : undefined,
    dirPerm: loaded.config.dirPerm ? Number.parseInt(String(loaded.config.dirPerm), 8) : undefined,
    useTempFile: Boolean(loaded.config.useTempFile),
    openSsh: Boolean(loaded.config.openSsh),
  };
}

export interface OperationContext {
  host: ProjectHost;
  loaded: LoadedConfig;
}

function normalizedRemoteStat(loaded: LoadedConfig, stat: RemoteStat): RemoteStat {
  const offset = Number(loaded.config.remoteTimeOffsetInHours ?? 0) * 3600;
  return { ...stat, mtime: Math.floor(stat.mtime - offset) };
}

async function ignoredMatcher(bb: BbPluginApi, loaded: LoadedConfig) {
  const matcher = ignoreFactory();
  const patterns = Array.isArray(loaded.config.ignore) ? loaded.config.ignore : [];
  if (patterns.length) matcher.add(patterns.map(String));
  if (loaded.config.ignoreFile) {
    const path = String(loaded.config.ignoreFile);
    const ignorePath = /^[A-Za-z]:[\\/]/.test(path) || path.startsWith("/") ? path : hostJoin(loaded.projectRoot, path);
    try {
      const file = await bb.sdk.files.read({ hostId: loaded.hostId, path: ignorePath, signal: loaded.signal });
      matcher.add(decodedContent(file));
    } catch {
      // An optional ignore file may not exist yet.
    }
  }
  return matcher;
}

async function readLocalFile(bb: BbPluginApi, loaded: LoadedConfig, path: string): Promise<{ content: Buffer; size: number; mtime: number }> {
  const file = await bb.sdk.files.read({ hostId: loaded.hostId, path, rootPath: loaded.projectRoot, signal: loaded.signal });
  if (file.sizeBytes > MAX_FILE_BYTES) throw new Error(`File exceeds ${MAX_FILE_BYTES} bytes: ${path}`);
  const content = file.contentEncoding === "base64" ? Buffer.from(file.content, "base64") : Buffer.from(file.content, "utf8");
  return { content, size: file.sizeBytes, mtime: Math.floor((file.modifiedAtMs ?? 0) / 1000) };
}

async function writeLocalFile(bb: BbPluginApi, loaded: LoadedConfig, path: string, bytes: Buffer, remotePath: string, destination?: DownloadDestination): Promise<DownloadDestination> {
  if (bytes.byteLength > MAX_FILE_BYTES) throw new Error(`File exceeds ${MAX_FILE_BYTES} bytes: ${path}`);
  destination ??= await resolveDownloadDestination(bb, loaded, path);
  const result = await bb.sdk.files.write({
    hostId: destination.hostId,
    path: destination.path,
    rootPath: destination.rootPath,
    content: bytes.toString("base64"),
    contentEncoding: "base64",
    createParents: true,
  });
  if (result.outcome !== "written") throw new Error(`Could not write local file ${path}: ${result.outcome}`);
  recordTransfer({ kind: "download", path: remotePath, localPath: destination.path, size: bytes.length });
  return destination;
}

function projectRelative(loaded: LoadedConfig, localPath: string): string {
  const context = String(loaded.config.context ?? "").replace(/^[/\\]+/, "");
  const localRoot = context ? hostJoin(loaded.projectRoot, context) : loaded.projectRoot;
  const relative = hostRelative(localRoot, localPath);
  if (relative === null) throw new Error(`Path is outside the configured context: ${localPath}`);
  return relative.replace(/\\/g, "/");
}

async function listLocalEntries(bb: BbPluginApi, loaded: LoadedConfig, root: string, includeDirectories = false) {
  const result = await bb.sdk.files.listPaths({
    hostId: loaded.hostId,
    path: root,
    includeFiles: true,
    includeDirectories,
    includeHidden: true,
    limit: 10000,
    signal: loaded.signal,
  });
  return result.paths.slice(0, MAX_LIST_ROWS).map((entry) => {
    const relativePath = entry.path.replace(/\\/g, "/");
    return { path: workspacePath(root, relativePath), relativePath, kind: entry.kind };
  });
}

async function collectRemote(transport: RemoteTransport, loaded: LoadedConfig, root: string, recursive: boolean): Promise<RemoteStat[]> {
  const rows: RemoteStat[] = [];
  const visit = async (directory: string) => {
    for (const entry of await transport.list(directory)) {
      if (rows.length >= MAX_LIST_ROWS) return;
      const normalized = normalizedRemoteStat(loaded, entry);
      rows.push(normalized);
      if (recursive && entry.isDirectory) await visit(entry.path);
    }
  };
  await visit(root);
  return rows;
}

export async function previewRemoteFile(loaded: LoadedConfig, remotePath: string): Promise<FilePreview> {
  remotePath = resolveRemotePath(loaded.config, remotePath, false);
  const transport = await openTransport(loaded);
  try {
    const stat = await transport.stat(remotePath);
    if (!stat || stat.isDirectory) throw new Error(`Remote file not found: ${remotePath}`);
    const limit = previewLimit(remotePath);
    if (stat.size > limit) return unavailablePreview(remotePath, stat.size, `Файл превышает лимит просмотра (${limit / 1024 / 1024} МБ). Скачайте его для открытия.`);
    const bytes = await transport.download(remotePath);
    const result = filePreview(remotePath, bytes);
    return result.kind === "text" ? { ...result, sha256: createHash("sha256").update(bytes).digest("hex") } : result;
  } finally { transport.close(); }
}

export function listProfiles(loaded: LoadedConfig): { active: string; profiles: string[]; configPath: string } {
  return { active: loaded.profiles.length ? loaded.profile : "", profiles: loaded.profiles, configPath: loaded.configPath };
}

export async function saveEditedFile(bb: BbPluginApi, loaded: LoadedConfig, path: string, content: string, expectedSha256: string, overwrite = false) {
  const target = resolveRemotePath(loaded.config, path, false);
  const transport = await openTransport(loaded);
  let result;
  try { result = await saveTextFile(transport, target, content, { expectedSha256, overwrite, maxBytes: TEXT_PREVIEW_LIMIT, ...uploadOptions(loaded) }); }
  finally { transport.close(); }
  // Editing the remote file does not update the existing local copy.
  let warning: string | undefined;
  try { await removeSnapshot(bb, loaded, target); }
  catch { warning = "Файл сохранён. Историю синхронизации обновить не удалось; скачайте файл перед следующей загрузкой."; }
  return { ...result, ...(warning ? { warning } : {}) };
}

export function getCapabilities() {
  return [
    { method: "methods_list (sftp_methods)", description: "List methods and capabilities." },
    { method: "profiles_list (sftp_profiles)", description: "List configured SFTP profiles." },
    { method: "config_get", description: "Get the selected config with secrets redacted." },
    { method: "remote_list (sftp_list)", description: "List remote files and directories." },
    { method: "file_upload (sftp_upload)", description: "Upload a local file with remote-change conflict detection. Returns report/reportText with confirmed uploads and chown; summarize these in chat." },
    { method: "file_upload_content", description: "Upload base64 file content with remote-change conflict detection. Returns report/reportText with confirmed uploads and chown; summarize these in chat." },
    { method: "file_download (sftp_download)", description: "Download a remote file into the project or an explicit localPath in the current thread's BB storage (threadId required). Only project copies update the sync baseline. Returns report/reportText." },
    { method: "file_preview", description: "Preview a remote file. UTF-8 text includes sha256 for subsequent editing." },
    { method: "file_save", description: "Save edited UTF-8 text, max 256 KiB. Inputs: path, content, expectedSha256 from file_preview; overwrite defaults false. Concurrent edits cause editor_remote_changed." },
    { method: "folder_upload (sftp_upload_folder)", description: "Upload a directory recursively." },
    { method: "folder_download (sftp_download_folder)", description: "Download a directory recursively." },
    { method: "project_download (sftp_project_download)", description: "Download the configured remotePath." },
    { method: "project_sync (sftp_sync)", description: "Synchronize in one or both directions." },
    { method: "remote_delete (sftp_delete)", description: "Delete a remote file or directory." },
    { method: "remote_rename (sftp_rename)", description: "Rename a remote file or folder. Inputs: path, name. Existing destinations are rejected." },
    { method: "remote_move (sftp_move)", description: "Move a remote file or folder. Inputs: path, targetPath (full new path, absolute or relative to remotePath). Parent must exist." },
    { method: "remote_create (sftp_create)", description: "Create an empty file or directory. Inputs: parentPath (empty for root), name, kind: file|directory. Existing names are rejected." },
    { method: "watch_start (sftp_watch_start)", description: "Start BB host-native file watching for this project." },
    { method: "watch_stop (sftp_watch_stop)", description: "Stop the BB host-native watcher for this profile." },
    { method: "ssh_open (sftp_ssh_open)", description: "Open the profile's SSH command in a BB terminal." },
  ].map(capability => ({ ...capability, ...capabilityInvocation(capability.method) }));
}

export async function listRemote(
  bb: BbPluginApi,
  loaded: LoadedConfig,
  remotePath = "",
  recursive = false,
  base: "project" | "browser" = "project",
): Promise<{ rootPath: string; entries: Array<Record<string, unknown>>; truncated: boolean }> {
  const root = base === "browser" ? browserRoot(loaded.config) : normalizeRemotePath(loaded.config.remotePath);
  const target = resolveRemotePath(loaded.config, remotePath);
  const matcher = await ignoredMatcher(bb, loaded);
  const excludes = (loaded.config.remoteExplorer?.filesExclude ?? []) as string[];
  const excludeMatcher = ignoreFactory().add(excludes);
  const sessionKey = createHash("sha256").update(JSON.stringify({ host: loaded.hostId, root: loaded.projectRoot, profile: loaded.profile, config: loaded.config })).digest("hex");
  return listingSessions.run(sessionKey, () => openTransport(loaded), async (transport) => {
    const entries = await collectRemote(transport, loaded, target, recursive);
    const filtered = entries.filter((item) => {
      const projectRel = remoteRelative(loaded.config.remotePath, item.path);
      const rel = projectRel || remoteRelative(root, item.path) || "";
      return (!projectRel || !matcher.ignores(projectRel)) && (!rel || !excludeMatcher.ignores(rel));
    });
    return {
      rootPath: root,
      entries: filtered.slice(0, MAX_LIST_ROWS).map((item) => ({ path: item.path, relativePath: remoteRelative(root, item.path) ?? item.path, name: item.path.split("/").pop(), type: item.isDirectory ? "directory" : "file", size: item.size, mtime: item.mtime })),
      truncated: entries.length >= MAX_LIST_ROWS,
    };
  }, loaded.signal);
}

export class RemoteConflictError extends Error {
  constructor(readonly remotePath: string, readonly reason: "remote_changed_since_last_sync" | "remote_exists_without_baseline" | "both_sides_changed") {
    super(`Remote file conflict at ${remotePath}: ${reason}`);
  }
}

async function resolveUploadConflict(
  bb: BbPluginApi,
  loaded: LoadedConfig,
  transport: RemoteTransport,
  remotePath: string,
  resolution?: "overwrite" | "download" | "cancel",
  force = false,
): Promise<"upload" | "download" | "cancel"> {
  const remote = await transport.stat(remotePath);
  if (!remote || remote.isDirectory || force || loaded.config.checkRemoteFileBeforeUpload === false) return "upload";
  const actual = normalizedRemoteStat(loaded, remote);
  const baseline = await getSnapshot(bb, loaded, remotePath);
  const reason = baseline
    ? actual.mtime !== baseline.mtime || actual.size !== baseline.size ? "remote_changed_since_last_sync" : null
    : "remote_exists_without_baseline";
  if (!reason) return "upload";
  if (resolution === "overwrite") return "upload";
  if (resolution === "download") return "download";
  if (resolution === "cancel") return "cancel";
  throw new RemoteConflictError(remotePath, reason);
}

export async function uploadFile(
  bb: BbPluginApi,
  loaded: LoadedConfig,
  localPath: string,
  options: { remotePath?: string; resolution?: "overwrite" | "download" | "cancel"; force?: boolean } = {},
): Promise<Record<string, unknown>> {
  const relative = projectRelative(loaded, localPath);
  const matcher = await ignoredMatcher(bb, loaded);
  if (matcher.ignores(relative)) return { status: "ignored", path: localPath };
  const target = resolveRemotePath(loaded.config, options.remotePath ?? remotePathForLocal(loaded, localPath), false);
  const local = await readLocalFile(bb, loaded, localPath);
  const transport = await openTransport(loaded);
  try {
    const action = await resolveUploadConflict(bb, loaded, transport, target, options.resolution, Boolean(options.force));
    if (action === "cancel") return { status: "cancelled", path: target };
    if (action === "download") return downloadFile(bb, loaded, target, localPath);
    await transport.upload(target, local.content, uploadOptions(loaded));
    const updated = await transport.stat(target);
    if (updated) await saveSnapshot(bb, loaded, target, normalizedRemoteStat(loaded, updated));
    return { status: "uploaded", path: target, size: local.size };
  } finally { transport.close(); }
}

export async function uploadContent(
  bb: BbPluginApi,
  loaded: LoadedConfig,
  relativeRemotePath: string,
  content: Buffer,
  options: { resolution?: "overwrite" | "download" | "cancel"; force?: boolean; remotePath?: string } = {},
): Promise<Record<string, unknown>> {
  if (content.byteLength > MAX_FILE_BYTES) throw new Error(`File exceeds ${MAX_FILE_BYTES} bytes.`);
  const relative = relativeRemotePath.replace(/\\/g, "/").replace(/^\/+/, "");
  const target = resolveRemotePath(loaded.config, options.remotePath ?? relativeRemotePath, false);
  const matcher = await ignoredMatcher(bb, loaded);
  const projectRelativePath = remoteRelative(loaded.config.remotePath, target);
  if (projectRelativePath && matcher.ignores(projectRelativePath)) return { status: "ignored", path: relative };
  const transport = await openTransport(loaded);
  try {
    const action = await resolveUploadConflict(bb, loaded, transport, target, options.resolution, Boolean(options.force));
    if (action !== "upload") return { status: action === "cancel" ? "cancelled" : "conflict", path: target };
    await transport.upload(target, content, uploadOptions(loaded));
    const updated = await transport.stat(target);
    if (updated) await saveSnapshot(bb, loaded, target, normalizedRemoteStat(loaded, updated));
    return { status: "uploaded", path: target, size: content.byteLength };
  } finally { transport.close(); }
}

export async function downloadFile(
  bb: BbPluginApi,
  loaded: LoadedConfig,
  remotePath: string,
  localPath?: string,
): Promise<Record<string, unknown>> {
  remotePath = resolveRemotePath(loaded.config, remotePath, false);
  localPath ??= localPathForRemote(loaded, remotePath);
  const destination = await resolveDownloadDestination(bb, loaded, localPath);
  const transport = await openTransport(loaded);
  try {
    const remote = await transport.stat(remotePath);
    if (!remote || remote.isDirectory) throw new Error(`Remote file not found: ${remotePath}`);
    if (remote.size > MAX_FILE_BYTES) throw new Error(`Remote file exceeds ${MAX_FILE_BYTES} bytes: ${remotePath}`);
    const content = await transport.download(remotePath);
    await writeLocalFile(bb, loaded, localPath, content, remotePath, destination);
    const actual = normalizedRemoteStat(loaded, remote);
    if (destination.inProject) await saveSnapshot(bb, loaded, remotePath, actual);
    return { status: "downloaded", remotePath, localPath: destination.path, size: content.length, fileTarget: { kind: "host", hostId: destination.hostId, path: destination.path } };
  } finally { transport.close(); }
}

async function transferFolder(
  bb: BbPluginApi,
  loaded: LoadedConfig,
  sourceLocal: string,
  targetRemote: string,
  direction: "upload" | "download",
  force = false,
): Promise<{ results: Array<Record<string, unknown>>; truncated: boolean; emptyFolders: number }> {
  const matcher = await ignoredMatcher(bb, loaded);
  const transport = await openTransport(loaded);
  try {
    const results: Array<Record<string, unknown>> = [];
    if (direction === "upload") {
      const { existence } = await bb.sdk.hosts.pathsExist({ hostId: loaded.hostId, paths: [sourceLocal], signal: loaded.signal });
      if (!existence[sourceLocal]) throw new Error(`Локальная папка не найдена: ${sourceLocal}`);
      const entries = await listLocalEntries(bb, loaded, sourceLocal, true);
      const files = entries.filter((entry) => entry.kind === "file" && !matcher.ignores(entry.relativePath));
      const folders = entries.filter((entry) => entry.kind === "directory" && !matcher.ignores(`${entry.relativePath}/`)).map((entry) => entry.relativePath);
      const emptyFolders = emptyFolderLeaves(files.map((file) => file.relativePath), folders);
      const ensureDirectory = createDirectoryEnsurer({ stat: (path) => transport.stat(path), mkdir: (path, mode) => transport.mkdir(path, mode) });
      const options = uploadOptions(loaded);
      for (const folder of emptyFolders) await ensureDirectory(remoteJoin(targetRemote, folder), options.dirPerm);
      const transferred = await mapLimit(files, transferConcurrency(loaded), async (entry) => {
        const remote = remoteJoin(targetRemote, entry.relativePath);
        const local = await readLocalFile(bb, loaded, entry.path);
        let resolution: "upload" | "download" | "cancel";
        try { resolution = await resolveUploadConflict(bb, loaded, transport, remote, undefined, force); }
        catch (error) {
          if (error instanceof RemoteConflictError) return { status: "conflict", path: remote, reason: error.reason };
          throw error;
        }
        if (resolution !== "upload") return { status: "skipped", path: remote };
        await transport.upload(remote, local.content, options);
        const updated = await transport.stat(remote);
        if (updated) await saveSnapshot(bb, loaded, remote, normalizedRemoteStat(loaded, updated));
        return { status: "uploaded", path: remote, size: local.size };
      });
      results.push(...transferred);
      return { results, truncated: entries.length >= MAX_LIST_ROWS, emptyFolders: emptyFolders.length };
    }
    if (loaded.config.protocol === "local" && !(await transport.stat(targetRemote))?.isDirectory) {
      throw new Error(`Папка на сервере не найдена: ${targetRemote}`);
    }
    const entries = (await collectRemote(transport, loaded, targetRemote, true)).map((entry) => {
      const relative = remoteRelative(targetRemote, entry.path);
      if (!relative) throw new Error(`Некорректный путь в папке на сервере: ${entry.path}`);
      return { ...entry, relative };
    });
    const files = entries.filter((entry) => !entry.isDirectory && !matcher.ignores(entry.relative));
    const folders = entries.filter((entry) => entry.isDirectory && !matcher.ignores(`${entry.relative}/`)).map((entry) => entry.relative);
    const emptyFolders = emptyFolderLeaves(files.map((file) => file.relative), folders);
    for (const folder of emptyFolders) {
      const destination = await resolveDownloadDestination(bb, loaded, workspacePath(sourceLocal, folder));
      await bb.sdk.files.mkdir({ hostId: destination.hostId, rootPath: destination.rootPath, path: destination.path, recursive: true });
    }
    const transferred = await mapLimit(files, transferConcurrency(loaded), async (entry) => {
      const local = workspacePath(sourceLocal, entry.relative);
      if (entry.size > MAX_FILE_BYTES) {
        return { status: "skipped", path: entry.path, reason: "file exceeds transfer size limit" };
      }
      const destination = await resolveDownloadDestination(bb, loaded, local);
      const content = await transport.download(entry.path);
      await writeLocalFile(bb, loaded, local, content, entry.path, destination);
      if (destination.inProject) await saveSnapshot(bb, loaded, entry.path, normalizedRemoteStat(loaded, entry));
      return { status: "downloaded", path: entry.path, localPath: destination.path, size: content.length, fileTarget: { kind: "host", hostId: destination.hostId, path: destination.path } };
    });
    results.push(...transferred);
    return { results, truncated: entries.length >= MAX_LIST_ROWS, emptyFolders: emptyFolders.length };
  } finally { transport.close(); }
}

export async function uploadFolder(bb: BbPluginApi, loaded: LoadedConfig, localPath: string, force = false) {
  const relative = projectRelative(loaded, localPath);
  if (relative && (await ignoredMatcher(bb, loaded)).ignores(`${relative}/`)) return { results: [], truncated: false, emptyFolders: 0 };
  return transferFolder(bb, loaded, localPath, remotePathForLocal(loaded, localPath), "upload", force);
}

export async function downloadFolder(bb: BbPluginApi, loaded: LoadedConfig, remotePath: string, localPath?: string) {
  remotePath = resolveRemotePath(loaded.config, remotePath);
  return transferFolder(bb, loaded, localPath ?? localPathForRemote(loaded, remotePath), remotePath, "download");
}

export async function downloadProject(bb: BbPluginApi, loaded: LoadedConfig) {
  const context = String(loaded.config.context ?? "").replace(/^[/\\]+/, "");
  const localRoot = context ? hostJoin(loaded.projectRoot, context) : loaded.projectRoot;
  return downloadFolder(bb, loaded, normalizeRemotePath(loaded.config.remotePath), localRoot);
}

export async function deleteRemote(bb: BbPluginApi, loaded: LoadedConfig, remotePath: string): Promise<Record<string, unknown>> {
  remotePath = resolveRemotePath(loaded.config, remotePath, false);
  const transport = await openTransport(loaded);
  const removeTree = async (path: string): Promise<void> => {
    const current = await transport.stat(path);
    if (!current) return;
    if (current.isDirectory) {
      for (const child of await transport.list(path)) await removeTree(child.path);
      await transport.rmdir(path);
    } else await transport.remove(path);
    await removeSnapshot(bb, loaded, path);
  };
  try {
    const current = await transport.stat(remotePath);
    if (!current) return { status: "missing", path: remotePath };
    await removeTree(remotePath);
    return { status: "deleted", path: remotePath };
  } finally { transport.close(); }
}

export async function moveRemote(bb: BbPluginApi, loaded: LoadedConfig, path: string, destination: { targetPath: string } | { name: string }): Promise<Record<string, unknown>> {
  const resolved = resolveRemotePath(loaded.config, path, false);
  const targetPath = "name" in destination ? renamedPath(resolved, destination.name) : destination.targetPath;
  const { source, target } = checkedRelocationPaths(resolved, resolveRemotePath(loaded.config, targetPath, false));
  const transport = await openTransport(loaded);
  try { await relocateRemote(transport, source, target); }
  finally { transport.close(); }
  // Local files keep their paths, so their previous sync baselines are no longer valid.
  let warning: string | undefined;
  try {
    await removeSnapshot(bb, loaded, source, true);
    await removeSnapshot(bb, loaded, target, true);
  } catch { warning = "Файл перемещён, но не удалось очистить историю синхронизации. Скачайте файл перед следующей загрузкой."; }
  return { status: "moved", path: source, targetPath: target, ...(warning ? { warning } : {}) };
}

export async function createRemote(loaded: LoadedConfig, parentPath: string, name: string, kind: "file" | "directory"): Promise<Record<string, unknown>> {
  const resolvedParent = resolveRemotePath(loaded.config, parentPath);
  const { parent, target } = creationPaths(resolvedParent, "", name);
  const transport = await openTransport(loaded);
  try { await createRemoteEntry(transport, parent, target, kind, { filePerm: loaded.config.filePerm, dirPerm: loaded.config.dirPerm }); }
  finally { transport.close(); }
  return { status: "created", path: target, type: kind };
}

export async function syncProject(
  bb: BbPluginApi,
  loaded: LoadedConfig,
  direction: "localToRemote" | "remoteToLocal" | "bothDirections",
  localRoot?: string,
  force = false,
): Promise<{ results: Array<Record<string, unknown>>; conflicts: Array<Record<string, unknown>>; truncated: boolean }> {
  const context = String(loaded.config.context ?? "").replace(/^[/\\]+/, "");
  const contextRoot = context ? hostJoin(loaded.projectRoot, context) : loaded.projectRoot;
  const root = localRoot ?? contextRoot;
  const remoteRoot = localRoot ? remotePathForLocal(loaded, localRoot) : normalizeRemotePath(loaded.config.remotePath);
  const matcher = await ignoredMatcher(bb, loaded);
  const [localFiles, transport] = [await listLocalEntries(bb, loaded, root), await openTransport(loaded)];
  try {
    const remoteRows = await collectRemote(transport, loaded, remoteRoot, true);
    const remoteFiles = remoteRows.filter((row) => !row.isDirectory);
    const localByRelative = new Map<string, string>();
    for (const file of localFiles) {
      const rel = file.relativePath.replace(/\\/g, "/");
      if (!matcher.ignores(rel)) localByRelative.set(rel, file.path);
    }
    const remoteByRelative = new Map<string, RemoteStat>();
    for (const file of remoteFiles) {
      const rel = file.path.slice(remoteRoot === "." ? 0 : remoteRoot.length + 1);
      if (!matcher.ignores(rel)) remoteByRelative.set(rel, file);
    }
    const options = loaded.config.syncOption ?? {};
    const results: Array<Record<string, unknown>> = [];
    const conflicts: Array<Record<string, unknown>> = [];
    const relatives = [...new Set([...localByRelative.keys(), ...remoteByRelative.keys()])].sort();
    for (const relative of relatives) {
      const localPath = localByRelative.get(relative);
      const remote = remoteByRelative.get(relative);
      const remotePath = remote?.path ?? remoteJoin(remoteRoot, relative);
      if (!localPath && remote) {
        if ((direction === "remoteToLocal" || direction === "bothDirections") && !options.skipCreate) {
          const destination = root === loaded.projectRoot ? localPathForRemote(loaded, remotePath) : hostJoin(root, relative);
          const content = await transport.download(remotePath);
          await writeLocalFile(bb, loaded, destination, content, remotePath);
          await saveSnapshot(bb, loaded, remotePath, remote);
          results.push({ status: "downloaded", path: remotePath, localPath: destination });
        }
        continue;
      }
      if (localPath && !remote) {
        if ((direction === "localToRemote" || direction === "bothDirections") && !options.skipCreate) {
          const local = await readLocalFile(bb, loaded, localPath);
          await transport.upload(remotePath, local.content, uploadOptions(loaded));
          const updated = await transport.stat(remotePath);
          if (updated) await saveSnapshot(bb, loaded, remotePath, normalizedRemoteStat(loaded, updated));
          results.push({ status: "uploaded", path: remotePath, size: local.size });
        }
        continue;
      }
      if (!localPath || !remote || options.ignoreExisting) continue;
      const local = await readLocalFile(bb, loaded, localPath);
      const remoteStat = normalizedRemoteStat(loaded, remote);
      if (local.size === remoteStat.size && local.mtime === remoteStat.mtime) continue;
      if (options.update) {
        const localIsNewer = local.mtime > remoteStat.mtime;
        if (direction !== "remoteToLocal" && localIsNewer) {
          await transport.upload(remotePath, local.content, uploadOptions(loaded));
          results.push({ status: "uploaded", path: remotePath });
        } else if (direction !== "localToRemote" && !localIsNewer) {
          await writeLocalFile(bb, loaded, localPath, await transport.download(remotePath), remotePath);
          results.push({ status: "downloaded", path: remotePath });
        }
        const updated = await transport.stat(remotePath);
        if (updated) await saveSnapshot(bb, loaded, remotePath, normalizedRemoteStat(loaded, updated));
        continue;
      }
      if (direction === "localToRemote") {
        try { await resolveUploadConflict(bb, loaded, transport, remotePath, undefined, force); }
        catch (error) {
          if (error instanceof RemoteConflictError) { conflicts.push({ path: remotePath, reason: error.reason }); continue; }
          throw error;
        }
        await transport.upload(remotePath, local.content, uploadOptions(loaded));
        results.push({ status: "uploaded", path: remotePath });
      } else if (direction === "remoteToLocal") {
        await writeLocalFile(bb, loaded, localPath, await transport.download(remotePath), remotePath);
        results.push({ status: "downloaded", path: remotePath });
      } else {
        const baseline = await getSnapshot(bb, loaded, remotePath);
        const remoteChanged = !baseline || baseline.mtime !== remoteStat.mtime || baseline.size !== remoteStat.size;
        const localChanged = !baseline || baseline.mtime !== local.mtime || baseline.size !== local.size;
        if (remoteChanged && !localChanged) {
          await writeLocalFile(bb, loaded, localPath, await transport.download(remotePath), remotePath);
          results.push({ status: "downloaded", path: remotePath });
        } else if (localChanged && !remoteChanged) {
          await transport.upload(remotePath, local.content, uploadOptions(loaded));
          results.push({ status: "uploaded", path: remotePath });
        } else conflicts.push({ path: remotePath, reason: "both_sides_changed" });
      }
      const updated = await transport.stat(remotePath);
      if (updated) await saveSnapshot(bb, loaded, remotePath, normalizedRemoteStat(loaded, updated));
    }
    if (options.delete && direction !== "bothDirections") {
      if (direction === "localToRemote") {
        for (const [rel, remote] of remoteByRelative) if (!localByRelative.has(rel)) {
          await transport.remove(remote.path);
          await removeSnapshot(bb, loaded, remote.path);
          results.push({ status: "deletedRemote", path: remote.path });
        }
      } else {
        for (const [rel, local] of localByRelative) if (!remoteByRelative.has(rel)) {
          await bb.sdk.files.remove({ hostId: loaded.hostId, path: local, rootPath: loaded.projectRoot });
          results.push({ status: "deletedLocal", path: local });
        }
      }
    }
    return { results, conflicts, truncated: localFiles.length >= MAX_LIST_ROWS || remoteRows.length >= MAX_LIST_ROWS };
  } finally { transport.close(); }
}

export function redactedConfig(loaded: LoadedConfig): Record<string, unknown> {
  const config = { ...loaded.config };
  for (const secret of ["password", "passphrase"]) if (secret in config) config[secret] = "<redacted>";
  delete config.uploadOnSave;
  delete config.profiles;
  return { projectRoot: loaded.projectRoot, configPath: loaded.configPath, stateDir: loaded.stateDir, profile: loaded.profile, config };
}
