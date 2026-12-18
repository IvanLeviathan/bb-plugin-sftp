import { defineRpcContract } from "@get-bb/plugin-sdk";
import { createHash } from "node:crypto";
import ignoreFactory from "ignore";
import picomatch from "picomatch";
import { z } from "zod";
import type { BbPluginApi, PluginAgentToolContext, PluginCliContext } from "@get-bb/plugin-sdk";
import { loadConfig, remotePathForLocal, SftpConfigMissingError } from "./src/config";
import { resolveProjectHost, hostJoin, hostRelative, workspacePath, workspaceEntryPath } from "./src/context";
import { hostContract, watchSignals, workspaceEntry, gitStatusKind } from "./src/host-contract";
import { filePreview, TEXT_PREVIEW_LIMIT } from "./src/preview";
import { saveLocalTextFile } from "./src/file-edit";
import { buildSshTerminalArgv } from "./src/ssh-terminal";
import { transferPresentation, reportAgentTransfer, withTransferReport, setReportRemotePath } from "./src/transfer-report";
import { reportPublisher, rpcReportPublisher, readTransferReport, automaticTransferReport, notifyReportChange } from "./src/report-store";
import { clearAutomaticReportCache } from "./src/automatic-reports";
import { CLI_COMMANDS, resolveCliCommand, cliUsage, cliHelp } from "./src/cli-commands";
import {
  deleteRemote,
  createRemote,
  closeListingSessions,
  moveRemote,
  downloadFile,
  downloadFolder,
  downloadProject,
  getCapabilities,
  listProfiles,
  listRemote,
  previewRemoteFile,
  saveEditedFile,
  redactedConfig,
  syncProject,
  uploadFile,
  uploadContent,
  uploadFolder,
} from "./src/service";

const optionalProfile = z.string().optional();
const rpcContext = {
  manual: z.boolean().optional(),
  threadId: z.string().optional(),
  projectId: z.string().optional(),
  profile: optionalProfile,
};
const entryKind = z.enum(["file", "directory"]);
const previewResult = z.object({ path: z.string(), content: z.string(), size: z.number(), kind: z.enum(["text", "image", "audio", "video", "unsupported"]), dataUrl: z.string().optional(), message: z.string().optional(), sha256: z.string().optional() });
const editorInput = { ...rpcContext, content: z.string().max(TEXT_PREVIEW_LIMIT), expectedSha256: z.string().regex(/^[a-f0-9]{64}$/), overwrite: z.boolean().default(false) };
const editorResult = z.object({ status: z.string(), path: z.string(), size: z.number(), sha256: z.string(), warning: z.string().optional() });
export const rpcContract = defineRpcContract({
  transfer_report_automatic: { input: z.object({ threadId: z.string().min(1), turnId: z.string().min(1) }), output: z.object({ messageId: z.string().nullable(), summary: z.unknown().nullable() }) },
  transfer_report_get: { input: z.object({ id: z.string().uuid(), threadId: z.string().min(1) }), output: z.object({ summary: z.unknown(), createdAt: z.number() }) },
  methods_list: { input: z.object({}).nullable().transform(() => ({})), output: z.array(z.object({ method: z.string(), description: z.string(), rpcMethod: z.string(), agentTool: z.string().nullable(), cliCommand: z.string().nullable(), cli: z.string().nullable(), usage: z.string() })) },
  ui_state_get: { input: z.object({}).nullable().transform(() => ({})), output: z.object({ projectId: z.string().nullable(), profile: z.string().nullable(), path: z.string(), browserRoot: z.string().nullable(), expandedPaths: z.array(z.string()) }) },
  ui_state_set: { input: z.object({ projectId: z.string().nullable(), profile: z.string().nullable(), path: z.string(), browserRoot: z.string().nullable().optional(), expandedPaths: z.array(z.string()).optional() }), output: z.object({ saved: z.boolean() }) },
  profiles_list: { input: z.object(rpcContext), output: z.record(z.string(), z.unknown()) },
  config_get: { input: z.object(rpcContext), output: z.record(z.string(), z.unknown()) },
  explorer_config: { input: z.object(rpcContext), output: z.discriminatedUnion("status", [
    z.object({ status: z.literal("missing"), configPath: z.string() }),
    z.object({ status: z.literal("configured"), active: z.string(), profiles: z.array(z.string()), remotePath: z.string(), rootPath: z.string().optional(), downloadOnOpen: z.union([z.boolean(), z.literal("confirm")]), ignore: z.array(z.string()).optional() }),
  ]) },
  local_list: { input: z.object({ ...rpcContext, path: z.string().default("") }), output: z.object({ hostId: z.string(), entries: z.array(workspaceEntry) }) },
  local_git_status: { input: z.object(rpcContext), output: z.object({ statuses: z.record(z.string(), gitStatusKind) }) },
  local_preview: { input: z.object({ ...rpcContext, path: z.string().min(1) }), output: previewResult },
  local_save: { input: z.object({ ...editorInput, path: z.string().min(1) }), output: editorResult },
  local_create: { input: z.object({ ...rpcContext, parentPath: z.string().default(""), name: z.string().min(1), kind: entryKind }), output: z.object({ path: z.string() }) },
  local_transfer: { input: z.object({ ...rpcContext, path: z.string().min(1), kind: entryKind, direction: z.enum(["upload", "download"]), resolution: z.literal("overwrite").optional() }), output: z.record(z.string(), z.unknown()) },
  remote_list: { input: z.object({ ...rpcContext, path: z.string().optional(), recursive: z.boolean().optional() }), output: z.record(z.string(), z.unknown()) },
  file_upload: { input: z.object({ ...rpcContext, path: z.string(), remotePath: z.string().optional(), resolution: z.enum(["overwrite", "download", "cancel"]).optional(), force: z.boolean().optional() }), output: z.record(z.string(), z.unknown()) },
  file_upload_content: { input: z.object({ ...rpcContext, path: z.string(), contentBase64: z.string(), remotePath: z.string().optional(), resolution: z.enum(["overwrite", "download", "cancel"]).optional(), force: z.boolean().optional() }), output: z.record(z.string(), z.unknown()) },
  file_download: { input: z.object({ ...rpcContext, path: z.string(), localPath: z.string().optional() }), output: z.record(z.string(), z.unknown()) },
  file_preview: { input: z.object({ ...rpcContext, path: z.string() }), output: previewResult },
  file_save: { input: z.object({ ...editorInput, path: z.string() }), output: editorResult },
  folder_upload: { input: z.object({ ...rpcContext, path: z.string(), force: z.boolean().optional() }), output: z.record(z.string(), z.unknown()) },
  folder_download: { input: z.object({ ...rpcContext, path: z.string(), localPath: z.string().optional() }), output: z.record(z.string(), z.unknown()) },
  project_download: { input: z.object(rpcContext), output: z.record(z.string(), z.unknown()) },
  project_sync: { input: z.object({ ...rpcContext, direction: z.enum(["localToRemote", "remoteToLocal", "bothDirections"]).default("bothDirections"), path: z.string().optional(), force: z.boolean().optional() }), output: z.record(z.string(), z.unknown()) },
  remote_delete: { input: z.object({ ...rpcContext, path: z.string() }), output: z.record(z.string(), z.unknown()) },
  remote_rename: { input: z.object({ ...rpcContext, path: z.string(), name: z.string() }), output: z.record(z.string(), z.unknown()) },
  remote_move: { input: z.object({ ...rpcContext, path: z.string(), targetPath: z.string() }), output: z.record(z.string(), z.unknown()) },
  remote_create: { input: z.object({ ...rpcContext, parentPath: z.string().default(""), name: z.string(), kind: z.enum(["file", "directory"]) }), output: z.record(z.string(), z.unknown()) },
  watch_start: { input: z.object(rpcContext), output: z.record(z.string(), z.unknown()) },
  watch_stop: { input: z.object(rpcContext), output: z.record(z.string(), z.unknown()) },
  ssh_open: { input: z.object(rpcContext), output: z.record(z.string(), z.unknown()) },
  ssh_available: { input: z.object({ threadId: z.string().min(1) }), output: z.boolean() },
  ssh_open_thread: { input: z.object({ threadId: z.string().min(1) }), output: z.object({ terminalId: z.string() }) },
});

type Invocation = { threadId?: string; projectId?: string; profile?: string; signal?: AbortSignal; manual?: boolean };

async function operationContext(bb: BbPluginApi, input: Invocation, localPath?: string) {
  const host = await resolveProjectHost(bb, input);
  const loaded = await loadConfig(bb, host, { profile: input.profile, localPath });
  setReportRemotePath(loaded.config.remotePath, loaded.projectRoot);
  return { host, loaded };
}

function localPath(root: string, path: string): string {
  return /^[A-Za-z]:[\\/]/.test(path) || path.startsWith("/") || path.startsWith("\\") ? path : hostJoin(root, path);
}

async function openSshTerminal(bb: BbPluginApi, input: Invocation, threadId?: string) {
  const host = await resolveProjectHost(bb, input);
  const loaded = await loadConfig(bb, host, { profile: input.profile });
  if (loaded.config.protocol !== "sftp") throw new Error("Open SSH terminal is only available for SFTP profiles.");
  if (!host.environmentId) throw new Error("An environment-scoped SSH terminal is not available here.");
  const argv = buildSshTerminalArgv(loaded.config);
  const terminal = await bb.sdk.terminals.create({
    cols: 100,
    rows: 30,
    scope: threadId ? { kind: "thread", threadId } : { kind: "environment", environmentId: host.environmentId },
    title: `SSH ${loaded.config.name ?? loaded.profile}`,
    start: { mode: "argv", argv },
  });
  return { status: "started", terminalId: terminal.id, host: loaded.config.host };
}

function toolResult(value: unknown) {
  return { content: [{ type: "text" as const, text: JSON.stringify(value, null, 2) }], parameters: {} };
}

function registerAgentTools(bb: BbPluginApi) {
  const base = { threadId: z.string().optional(), projectId: z.string().optional(), profile: z.string().optional() };
  const register = (name: string, description: string, shape: Record<string, z.ZodTypeAny>, run: (params: any, ctx: PluginAgentToolContext) => Promise<unknown>) => {
    const presentation = transferPresentation(name);
    bb.agents.registerTool({ name, description, ...(presentation ? { presentation } : {}), parameters: z.object({ ...base, ...shape }), execute: async (params, ctx) => {
      if (presentation) return reportAgentTransfer(() => run(params, ctx), reportPublisher(bb, ctx));
      try { return toolResult(await run(params, ctx)); }
      catch (error) { return { ...toolResult({ error: String(error) }), isError: true }; }
    } });
  };
  register("sftp_methods", "List SFTP plugin RPC methods and agent tools.", {}, async () => getCapabilities());
  register("sftp_profiles", "List the active SFTP profile and configured profiles.", {}, async (p, ctx) => {
    const { loaded } = await operationContext(bb, { ...p, ...ctx }); return listProfiles(loaded);
  });
  register("sftp_list", "List remote files. Relative paths (including empty) start at remotePath. Absolute paths stay absolute.", { path: z.string().optional(), recursive: z.boolean().optional() }, async (p, ctx) => {
    const { loaded } = await operationContext(bb, { ...p, ...ctx }); return listRemote(bb, loaded, p.path, p.recursive);
  });
  register("sftp_upload", "Upload a project file; detect remote changes since its last download/sync.", { path: z.string(), remotePath: z.string().optional(), resolution: z.enum(["overwrite", "download", "cancel"]).optional(), force: z.boolean().optional() }, async (p, ctx) => {
    const { host, loaded } = await operationContext(bb, { ...p, ...ctx }, p.path); return uploadFile(bb, loaded, localPath(host.rootPath, p.path), p);
  });
  register("sftp_download", "Download a remote file into the project or an explicit path in the current thread's BB storage. Artifact copies do not update the project sync baseline.", { path: z.string(), localPath: z.string().optional() }, async (p, ctx) => {
    const { host, loaded } = await operationContext(bb, { ...p, ...ctx }); return downloadFile(bb, loaded, p.path, p.localPath ? localPath(host.rootPath, p.localPath) : undefined);
  });
  register("sftp_upload_folder", "Upload a project folder recursively.", { path: z.string(), force: z.boolean().optional() }, async (p, ctx) => {
    const { host, loaded } = await operationContext(bb, { ...p, ...ctx }, p.path); return uploadFolder(bb, loaded, localPath(host.rootPath, p.path), p.force);
  });
  register("sftp_download_folder", "Download a remote folder recursively into the project or the current thread's BB storage, selected by localPath.", { path: z.string(), localPath: z.string().optional() }, async (p, ctx) => {
    const { host, loaded } = await operationContext(bb, { ...p, ...ctx }); return downloadFolder(bb, loaded, p.path, p.localPath ? localPath(host.rootPath, p.localPath) : undefined);
  });
  register("sftp_project_download", "Download the configured remotePath into the project.", {}, async (p, ctx) => {
    const { loaded } = await operationContext(bb, { ...p, ...ctx }); return downloadProject(bb, loaded);
  });
  register("sftp_sync", "Synchronize the project with the remote server in one or both directions.", { direction: z.enum(["localToRemote", "remoteToLocal", "bothDirections"]).optional(), path: z.string().optional(), force: z.boolean().optional() }, async (p, ctx) => {
    const { host, loaded } = await operationContext(bb, { ...p, ...ctx }, p.path); return syncProject(bb, loaded, p.direction ?? "bothDirections", p.path ? localPath(host.rootPath, p.path) : undefined, p.force);
  });
  register("sftp_delete", "Delete a remote file or directory recursively.", { path: z.string() }, async (p, ctx) => {
    const { loaded } = await operationContext(bb, { ...p, ...ctx }); return deleteRemote(bb, loaded, p.path);
  });
  register("sftp_rename", "Rename a remote file or folder without replacing an existing destination.", { path: z.string(), name: z.string() }, async (p, ctx) => {
    const { loaded } = await operationContext(bb, { ...p, ...ctx }); return moveRemote(bb, loaded, p.path, { name: p.name });
  });
  register("sftp_create", "Create an empty remote file or directory. Relative parentPath starts at remotePath; empty means portal root. Absolute paths stay absolute. Existing names are rejected.", { parentPath: z.string().optional(), name: z.string(), kind: z.enum(["file", "directory"]) }, async (p, ctx) => {
    const { loaded } = await operationContext(bb, { ...p, ...ctx }); return createRemote(loaded, p.parentPath ?? "", p.name, p.kind);
  });
  register("sftp_move", "Move a remote file or folder. path and targetPath are absolute or relative to remotePath. targetPath includes the new filename. Destination parent must exist.", { path: z.string(), targetPath: z.string() }, async (p, ctx) => {
    const { loaded } = await operationContext(bb, { ...p, ...ctx }); return moveRemote(bb, loaded, p.path, { targetPath: p.targetPath });
  });
  register("sftp_watch_start", "Start automatic upload/delete watching using watcher.files and watcher settings.", {}, async (p, ctx) => {
    const { host, loaded } = await operationContext(bb, { ...p, ...ctx });
    if (!ctx.projectId) throw new Error("Watcher requires a project context.");
    return startWatcher(bb, host.hostId, ctx.projectId, loaded);
  });
  register("sftp_watch_stop", "Stop the automatic watcher for this project profile.", {}, async (p, ctx) => {
    const { host, loaded } = await operationContext(bb, { ...p, ...ctx }); return stopWatcher(bb, host.hostId, loaded);
  });
  register("sftp_ssh_open", "Open an SSH terminal for the current SFTP profile.", {}, async (p, ctx) => openSshTerminal(bb, { ...p, ...ctx }));
}

async function rpcContextFor(bb: BbPluginApi, input: Invocation, signal: AbortSignal) {
  const invocation = { ...input, signal };
  return operationContext(bb, invocation);
}

interface WatchState {
  hostId: string;
  projectId: string;
  rootPath: string;
  loaded: Awaited<ReturnType<typeof loadConfig>>;
  matcher: (path: string) => boolean;
}

const watcherStates = new Map<string, WatchState>();

function localAbsolute(root: string, value: string): string {
  return /^[A-Za-z]:[\\/]/.test(value) || value.startsWith("/") || value.startsWith("\\") ? value : hostJoin(root, value);
}

function watcherRoot(loaded: Awaited<ReturnType<typeof loadConfig>>): string {
  const context = String(loaded.config.context ?? "").replace(/^[/\\]+/, "");
  return context ? hostJoin(loaded.projectRoot, context) : loaded.projectRoot;
}

async function startWatcher(bb: BbPluginApi, hostId: string, projectId: string, loaded: Awaited<ReturnType<typeof loadConfig>>) {
  const config = loaded.config.watcher ?? {};
  const patterns = config.files;
  if (patterns !== false && patterns != null && patterns !== "" && typeof patterns !== "string") throw new Error("watcher.files must be a glob string or false, matching VS Code SFTP.");
  const hasWatcherGlob = typeof patterns === "string" && patterns.length > 0;
  if (!((config.autoUpload || config.autoDelete) && hasWatcherGlob)) return { status: "disabled", reason: "No enabled watcher glob action (uploadOnSave is deprecated and ignored)." };
  const rootPath = watcherRoot(loaded);
  const watchId = createHash("sha256").update(`${hostId}\n${rootPath}\n${loaded.profile}`).digest("hex").slice(0, 32);
  const client = bb.hosts.experimental_client({ contract: hostContract, experimental_signals: watchSignals });
  const matcher = hasWatcherGlob ? picomatch(patterns.replace(/\\/g, "/"), { dot: true }) : () => false;
  watcherStates.set(watchId, { hostId, projectId, rootPath, loaded, matcher });
  try {
    return await client.call("start", { watchId, rootPath, ignoredPaths: (loaded.config.ignore ?? []).map(String) }, { hostId });
  } catch (error) {
    watcherStates.delete(watchId);
    throw error;
  }
}

async function stopWatcher(bb: BbPluginApi, hostId: string, loaded: Awaited<ReturnType<typeof loadConfig>>) {
  const rootPath = watcherRoot(loaded);
  const watchId = createHash("sha256").update(`${hostId}\n${rootPath}\n${loaded.profile}`).digest("hex").slice(0, 32);
  const client = bb.hosts.experimental_client({ contract: hostContract, experimental_signals: watchSignals });
  const result = await client.call("stop", { watchId }, { hostId });
  watcherStates.delete(watchId);
  return result;
}

function attachWatcherSignals(bb: BbPluginApi) {
  const client = bb.hosts.experimental_client({ contract: hostContract, experimental_signals: watchSignals });
  client.experimental_onSignal("changed", async ({ hostId, payload }) => {
    const state = watcherStates.get(payload.watchId);
    if (!state || state.hostId !== hostId) return;
    const { loaded, rootPath, matcher } = state;
    for (const change of payload.changes) {
      const local = localAbsolute(rootPath, change.path);
      const relative = hostRelative(rootPath, local)?.replace(/\\/g, "/");
      if (relative === null || relative === undefined) continue;
      try {
        const ignoreMatcher = ignoreFactory().add((loaded.config.ignore ?? []).map(String));
        if (loaded.config.ignoreFile) {
          const ignorePath = localAbsolute(loaded.projectRoot, String(loaded.config.ignoreFile));
          try {
            const ignoreFile = await bb.sdk.files.read({ hostId: loaded.hostId, path: ignorePath });
            ignoreMatcher.add(ignoreFile.contentEncoding === "base64" ? Buffer.from(ignoreFile.content, "base64").toString("utf8") : ignoreFile.content);
          } catch { /* optional */ }
        }
        if (ignoreMatcher.ignores(relative)) continue;
        const matchesWatcher = matcher(relative);
        if (change.type === "delete" && matchesWatcher && loaded.config.watcher?.autoDelete) {
          const remote = remotePathForLocal(loaded, local);
          const outcome = await deleteRemote(bb, loaded, remote);
          bb.log.info(`SFTP watcher deleted ${remote}: ${String(outcome.status)}`);
        } else if (change.type !== "delete" && matchesWatcher && loaded.config.watcher?.autoUpload) {
          const outcome = await uploadFile(bb, loaded, local);
          bb.log.info(`SFTP watcher upload ${local}: ${String(outcome.status)}`);
        }
      } catch (error) {
        bb.log.warn(`SFTP watcher could not process ${local}: ${String(error)}`);
      }
    }
  });
}

export default function (bb: BbPluginApi) {
  bb.onDispose(closeListingSessions);
  bb.onDispose(clearAutomaticReportCache);
  bb.events.on("thread.idle", ({ thread }) => notifyReportChange(bb, thread.id));
  bb.events.on("turn.failed", event => notifyReportChange(bb, event.threadId));
  attachWatcherSignals(bb);
  bb.events.on("thread.active", async ({ thread }) => {
    try {
      const environmentId = thread.environmentId;
      if (!environmentId || !thread.projectId) return;
      const environment = await bb.sdk.environments.get({ environmentId });
      if (!environment.path) return;
      const host = { hostId: environment.hostId, rootPath: environment.path, threadId: thread.id };
      const loaded = await loadConfig(bb, host);
      for (const context of loaded.contexts) {
        const contextRoot = context ? hostJoin(host.rootPath, context) : host.rootPath;
        const selected = await loadConfig(bb, host, { localPath: contextRoot });
        if (selected.config.watcher?.autoUpload || selected.config.watcher?.autoDelete) {
          await startWatcher(bb, environment.hostId, thread.projectId, selected);
        }
      }
    } catch (error) {
      bb.log.warn(`SFTP watcher setup failed: ${String(error)}`);
    }
  });
  registerAgentTools(bb);
  const agentTools = ["sftp_methods", "sftp_profiles", "sftp_list", "sftp_upload", "sftp_download", "sftp_upload_folder", "sftp_download_folder", "sftp_project_download", "sftp_sync", "sftp_delete", "sftp_rename", "sftp_create", "sftp_move", "sftp_watch_start", "sftp_watch_stop", "sftp_ssh_open"];
  bb.agents.configure(() => ({ tools: agentTools, skills: ["sftp-sync"], instructions: "Prefer native sftp_* tools for transfers so BB shows SFTP operation rows. uploadOnSave is deprecated and ignored by the plugin: never treat it as permission to auto-upload files, and follow project rules that require asking before uploading or downloading. Every relative remote path in CLI/tools/RPC starts at remotePath, including create/list/preview/download/delete/move. rootPath sets Explorer/SSH browsing only. Absolute remote paths stay absolute. methods separates RPC method names from cli/usage fields; use the latter for CLI invocation. BB automatically renders one SFTP transfer summary card above the latest assistant message in the operation turn, including CLI/RPC operations, ownership changes and conflicts. You do not need to emit previewDirective; it is an optional fallback for explicitly placing a card. In RPC transfers include the current threadId so BB can associate the summary with this conversation. If a reportWarning is returned, show reportText. When native tools are unavailable, use bb plugin run sftp or discoverable SFTP RPC; their results include report and reportText. Use those confirmed facts in your chat response; shell/RPC output alone is not a user-facing report. Never claim ownership changed unless report confirms it. Manual Explorer actions do not need chat reports." }));
  bb.agents.contributeInstructions(() => "For SFTP CLI calls, use bb plugin run sftp <command>, not the short bb sftp alias: the latter aborts after output with UV_HANDLE_CLOSING on the tested Windows BB 0.49.0 / Node 25.8.0 installation. RPC is also available. After a CLI crash, inspect the remote state before repeating a write because it may already have succeeded. Do not mask nonzero exit codes.");
  const reportRpc = (context: Invocation, remotePath: string, localRoot: string) => (run: () => Promise<unknown>) => withTransferReport(run, rpcReportPublisher(bb, context), remotePath, localRoot);
  bb.rpc.register(rpcContract, {
    transfer_report_automatic: async input => automaticTransferReport(bb, input.threadId, input.turnId),
    transfer_report_get: async input => readTransferReport(bb, input.id, input.threadId),
    methods_list: async () => getCapabilities(),
    ui_state_get: async () => {
      const saved = await bb.storage.kv.get<{ projectId?: string | null; profile?: string | null; path?: string; browserRoot?: string | null; expandedPaths?: string[] }>("sftp-explorer-state");
      return { projectId: saved?.projectId ?? null, profile: saved?.profile ?? null, path: saved?.path ?? "", browserRoot: saved?.browserRoot ?? null, expandedPaths: saved?.expandedPaths ?? [] };
    },
    ui_state_set: async (input) => {
      await bb.storage.kv.set("sftp-explorer-state", input);
      return { saved: true };
    },
    profiles_list: async (input, ctx) => { const { loaded } = await rpcContextFor(bb, input, ctx.experimental_signal); return listProfiles(loaded); },
    config_get: async (input, ctx) => { const { loaded } = await rpcContextFor(bb, input, ctx.experimental_signal); return redactedConfig(loaded); },
    explorer_config: async (input, ctx) => {
      try {
        const { loaded } = await rpcContextFor(bb, input, ctx.experimental_signal);
        const { active, profiles } = listProfiles(loaded);
        const { remotePath, rootPath, downloadOnOpen, ignore } = loaded.config;
        const ignoreList = Array.isArray(ignore) ? ignore.map(String) : [];
        return { status: "configured" as const, active, profiles, remotePath, ...(rootPath ? { rootPath } : {}), downloadOnOpen: downloadOnOpen === "confirm" ? "confirm" as const : downloadOnOpen === true, ignore: ignoreList };
      } catch (error) {
        if (error instanceof SftpConfigMissingError) return { status: "missing" as const, configPath: error.relativePath };
        throw error;
      }
    },
    local_list: async (input, ctx) => {
      const signal = ctx.experimental_signal;
      const { hostId, rootPath } = await resolveProjectHost(bb, { ...input, signal });
      const client = bb.hosts.experimental_client({ contract: hostContract });
      const entries = await client.call("listDirectory", { rootPath, path: input.path }, { hostId, signal });
      return { hostId, entries };
    },
    local_git_status: async (input, ctx) => {
      const signal = ctx.experimental_signal;
      const { hostId, rootPath } = await resolveProjectHost(bb, { ...input, signal });
      const client = bb.hosts.experimental_client({ contract: hostContract });
      return client.call("gitStatus", { rootPath }, { hostId, signal });
    },
    local_preview: async (input, ctx) => {
      const signal = ctx.experimental_signal;
      const { hostId, rootPath } = await resolveProjectHost(bb, { ...input, signal });
      const path = workspacePath(rootPath, input.path);
      const file = await bb.sdk.files.read({ hostId, rootPath, path, signal });
      const preview = filePreview(path, Buffer.from(file.content, file.contentEncoding), "Откройте файл в подходящем приложении.");
      return preview.kind === "text" ? { ...preview, sha256: file.sha256 } : preview;
    },
    local_save: async (input, ctx) => {
      const host = await resolveProjectHost(bb, { ...input, signal: ctx.experimental_signal });
      const path = workspacePath(host.rootPath, input.path);
      return saveLocalTextFile(bb, host, path, input.content, { expectedSha256: input.expectedSha256, overwrite: input.overwrite, maxBytes: TEXT_PREVIEW_LIMIT });
    },
    local_create: async (input, ctx) => {
      const { hostId, rootPath } = await resolveProjectHost(bb, { ...input, signal: ctx.experimental_signal });
      const path = workspaceEntryPath(rootPath, input.parentPath, input.name);
      const collision = `Файл или папка «${input.name}» уже существует.`;
      if (input.kind === "directory") {
        try { await bb.sdk.files.mkdir({ hostId, rootPath, path, recursive: false }); }
        catch (error) {
          if (/EEXIST|path_exists/.test(String(error))) throw new Error(collision, { cause: error });
          throw error;
        }
      } else {
        const result = await bb.sdk.files.write({ hostId, rootPath, path, content: "", createParents: false, expectedSha256: null });
        if (result.outcome !== "written") throw new Error(collision);
      }
      return { path };
    },
    local_transfer: async (input, ctx) => {
      const host = await resolveProjectHost(bb, { ...input, signal: ctx.experimental_signal });
      const path = workspacePath(host.rootPath, input.path);
      if (!hostRelative(host.rootPath, path)) throw new Error("Выберите файл или папку внутри проекта.");
      const loaded = await loadConfig(bb, host, { profile: input.profile, localPath: path });
      return reportRpc(input, loaded.config.remotePath, loaded.projectRoot)(() => {
        if (input.direction === "upload") {
          return input.kind === "directory" ? uploadFolder(bb, loaded, path) : uploadFile(bb, loaded, path, { resolution: input.resolution });
        }
        const remotePath = remotePathForLocal(loaded, path);
        return input.kind === "directory" ? downloadFolder(bb, loaded, remotePath, path) : downloadFile(bb, loaded, remotePath, path);
      });
    },
    remote_list: async (input, ctx) => { const { loaded } = await rpcContextFor(bb, input, ctx.experimental_signal); return listRemote(bb, loaded, input.path, input.recursive, input.manual ? "browser" : "project"); },
    file_upload: async (input, ctx) => {
      const { host, loaded } = await operationContext(bb, { ...input, signal: ctx.experimental_signal }, input.path);
      return reportRpc(input, loaded.config.remotePath, loaded.projectRoot)(() => uploadFile(bb, loaded, localPath(host.rootPath, input.path), input));
    },
    file_upload_content: async (input, ctx) => {
      const { loaded } = await rpcContextFor(bb, input, ctx.experimental_signal);
      return reportRpc(input, loaded.config.remotePath, loaded.projectRoot)(() => uploadContent(bb, loaded, input.path, Buffer.from(input.contentBase64, "base64"), input));
    },
    file_download: async (input, ctx) => { const { host, loaded } = await rpcContextFor(bb, input, ctx.experimental_signal); return reportRpc(input, loaded.config.remotePath, loaded.projectRoot)(() => downloadFile(bb, loaded, input.path, input.localPath ? localPath(host.rootPath, input.localPath) : undefined)); },
    file_preview: async (input, ctx) => { const { loaded } = await rpcContextFor(bb, input, ctx.experimental_signal); return previewRemoteFile(loaded, input.path); },
    file_save: async (input, ctx) => { const { loaded } = await rpcContextFor(bb, input, ctx.experimental_signal); return saveEditedFile(bb, loaded, input.path, input.content, input.expectedSha256, input.overwrite); },
    folder_upload: async (input, ctx) => {
      const { host, loaded } = await operationContext(bb, { ...input, signal: ctx.experimental_signal }, input.path);
      return reportRpc(input, loaded.config.remotePath, loaded.projectRoot)(() => uploadFolder(bb, loaded, localPath(host.rootPath, input.path), input.force));
    },
    folder_download: async (input, ctx) => { const { host, loaded } = await rpcContextFor(bb, input, ctx.experimental_signal); return reportRpc(input, loaded.config.remotePath, loaded.projectRoot)(() => downloadFolder(bb, loaded, input.path, input.localPath ? localPath(host.rootPath, input.localPath) : undefined)); },
    project_download: async (input, ctx) => { const { loaded } = await rpcContextFor(bb, input, ctx.experimental_signal); return reportRpc(input, loaded.config.remotePath, loaded.projectRoot)(() => downloadProject(bb, loaded)); },
    project_sync: async (input, ctx) => {
      const { host, loaded } = await operationContext(bb, { ...input, signal: ctx.experimental_signal }, input.path);
      return reportRpc(input, loaded.config.remotePath, loaded.projectRoot)(() => syncProject(bb, loaded, input.direction, input.path ? localPath(host.rootPath, input.path) : undefined, input.force));
    },
    remote_delete: async (input, ctx) => { const { loaded } = await rpcContextFor(bb, input, ctx.experimental_signal); return deleteRemote(bb, loaded, input.path); },
    remote_rename: async (input, ctx) => { const { loaded } = await rpcContextFor(bb, input, ctx.experimental_signal); return moveRemote(bb, loaded, input.path, { name: input.name }); },
    remote_move: async (input, ctx) => { const { loaded } = await rpcContextFor(bb, input, ctx.experimental_signal); return moveRemote(bb, loaded, input.path, { targetPath: input.targetPath }); },
    remote_create: async (input, ctx) => { const { loaded } = await rpcContextFor(bb, input, ctx.experimental_signal); return reportRpc(input, loaded.config.remotePath, loaded.projectRoot)(() => createRemote(loaded, input.parentPath, input.name, input.kind)); },
    watch_start: async (input, ctx) => {
      const host = await resolveProjectHost(bb, { ...input, signal: ctx.experimental_signal });
      if (!input.projectId) throw new Error("watch_start requires projectId or a threadId tied to a project.");
      const loaded = await loadConfig(bb, host, { profile: input.profile });
      return startWatcher(bb, host.hostId, input.projectId, loaded);
    },
    watch_stop: async (input, ctx) => {
      const { host, loaded } = await operationContext(bb, { ...input, signal: ctx.experimental_signal });
      return stopWatcher(bb, host.hostId, loaded);
    },
    ssh_open: async (input, ctx) => openSshTerminal(bb, { ...input, signal: ctx.experimental_signal }),
    ssh_available: async ({ threadId }, ctx) => {
      const host = await resolveProjectHost(bb, { threadId, signal: ctx.experimental_signal });
      try {
        const { config } = await loadConfig(bb, host);
        return config.protocol === "sftp";
      } catch (error) {
        if (error instanceof SftpConfigMissingError) return false;
        throw error;
      }
    },
    ssh_open_thread: async ({ threadId }, ctx) => {
      const { terminalId } = await openSshTerminal(bb, { threadId, signal: ctx.experimental_signal }, threadId);
      return { terminalId };
    },
  }, { experimental_discoverable: true, experimental_description: "SFTP/FTP transfer and synchronization operations for BB projects." });

  bb.cli.register({
    name: "sftp",
    summary: "Transfer and synchronize project files over SFTP/FTP",
    commands: CLI_COMMANDS.map(command => ({ name: command.name, summary: `SFTP ${command.name}`, usage: cliUsage(command) })),
    async run(argv: string[], ctx: PluginCliContext) {
      const [requested = "methods", ...args] = argv;
      const definition = resolveCliCommand(requested);
      if (!definition) return { exitCode: 2, stderr: `Unknown CLI command: ${requested}. Run bb plugin run sftp methods; use its cli/usage fields. RPC calls use bb plugin rpc call sftp <method>.` };
      const command = definition.name;
      if (args.includes("--help") || args.includes("-h")) return { exitCode: 0, stdout: cliHelp(definition) };
      const flag = (name: string) => { const index = args.indexOf(`--${name}`); return index >= 0 ? args[index + 1] : undefined; };
      const valueFlags = new Set(["--profile", "--remote", "--resolution", "--direction", "--kind"]);
      const positional = args.filter((arg, index) => !arg.startsWith("--") && !valueFlags.has(args[index - 1]));
      const profile = flag("profile");
      try {
        if (command === "methods") return { exitCode: 0, stdout: JSON.stringify(getCapabilities(), null, 2) };
        const host = await resolveProjectHost(bb, ctx);
        const loaded = await loadConfig(bb, host, { profile });
        const run = async () => {
          let result: unknown;
          switch (command) {
            case "profiles": result = listProfiles(loaded); break;
            case "config": result = redactedConfig(loaded); break;
            case "ls": result = await listRemote(bb, loaded, positional[0], args.includes("--recursive")); break;
            case "preview": result = await previewRemoteFile(loaded, positional[0] ?? ""); break;
            case "upload": result = await uploadFile(bb, loaded, localPath(host.rootPath, positional[0] ?? ""), { remotePath: flag("remote"), resolution: flag("resolution") as "overwrite" | "download" | "cancel" | undefined, force: args.includes("--force") }); break;
            case "download": result = await downloadFile(bb, loaded, positional[0] ?? "", positional[1] ? localPath(host.rootPath, positional[1]) : undefined); break;
            case "upload-folder": result = await uploadFolder(bb, loaded, localPath(host.rootPath, positional[0] ?? ""), args.includes("--force")); break;
            case "download-folder": result = await downloadFolder(bb, loaded, positional[0] ?? "", positional[1] ? localPath(host.rootPath, positional[1]) : undefined); break;
            case "download-project": result = await downloadProject(bb, loaded); break;
            case "sync": result = await syncProject(bb, loaded, (flag("direction") as "localToRemote" | "remoteToLocal" | "bothDirections") ?? "bothDirections", positional[0] ? localPath(host.rootPath, positional[0]) : undefined, args.includes("--force")); break;
            case "delete": result = await deleteRemote(bb, loaded, positional[0] ?? ""); break;
            case "rename": result = await moveRemote(bb, loaded, positional[0] ?? "", { name: positional[1] ?? "" }); break;
            case "move": result = await moveRemote(bb, loaded, positional[0] ?? "", { targetPath: positional[1] ?? "" }); break;
            case "create": result = await createRemote(loaded, positional[0] ?? "", positional[1] ?? "", z.enum(["file", "directory"]).parse(flag("kind") ?? "file")); break;
            case "touch": result = await createRemote(loaded, positional[0] ?? "", positional[1] ?? "", "file"); break;
            case "mkdir": result = await createRemote(loaded, positional[0] ?? "", positional[1] ?? "", "directory"); break;
            case "watch":
              if (!ctx.projectId) throw new Error("The watch command requires a project context.");
              result = await startWatcher(bb, host.hostId, ctx.projectId, loaded);
              break;
            case "watch-stop": result = await stopWatcher(bb, host.hostId, loaded); break;
            case "ssh-open": result = await openSshTerminal(bb, { ...ctx, profile }); break;
            default: throw new Error(`Unknown command: ${command}. Run bb plugin run sftp methods.`);
          }
          return result;
        };
        const result = ["upload", "download", "upload-folder", "download-folder", "download-project", "sync", "create", "touch", "mkdir"].includes(command) ? await withTransferReport(run, reportPublisher(bb, ctx), loaded.config.remotePath, loaded.projectRoot) : await run();
        return { exitCode: 0, stdout: JSON.stringify(result, null, 2) };
      } catch (error) { return { exitCode: 1, stderr: String(error) }; }
    },
  });
}
