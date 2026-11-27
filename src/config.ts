import { parse, printParseErrorCode, type ParseError } from "jsonc-parser/lib/esm/main.js";
import type { BbPluginApi } from "@get-bb/plugin-sdk";
import { hostJoin, hostRelative, type ProjectHost } from "./context";
import { configuredChown } from "./ownership";
import { remoteRelative } from "./browser-paths";

export type SftpConfig = Record<string, any> & {
  protocol: "sftp" | "ftp" | "local";
  host?: string;
  username?: string;
  remotePath: string;
  rootPath?: string;
  chown?: string;
  port?: number;
  context?: string;
  profiles?: Record<string, Record<string, any>>;
};

export interface LoadedConfig {
  bb: BbPluginApi;
  hostId: string;
  projectRoot: string;
  stateDir: string;
  configPath: string;
  profile: string;
  profiles: string[];
  contexts: string[];
  config: SftpConfig;
  signal?: AbortSignal;
  threadId?: string;
}

export class SftpConfigMissingError extends Error {
  readonly relativePath: string;

  constructor(configPath: string, relativePath: string) {
    super(`SFTP config not found. Create ${configPath}; existing .vscode/sftp.json takes priority.`);
    this.relativePath = relativePath;
  }
}

const defaults: Record<string, any> = {
  protocol: "sftp",
  remotePath: "./",
  uploadOnSave: false,
  useTempFile: false,
  openSsh: false,
  downloadOnOpen: false,
  ignore: [],
  concurrency: 4,
  connectTimeout: 10000,
  interactiveAuth: false,
  secure: false,
  passive: false,
  remoteTimeOffsetInHours: 0,
  checkRemoteFileBeforeUpload: true,
  syncOption: {},
  watcher: {},
  remoteExplorer: { order: 0 },
};

function parseJsonc(text: string, filePath: string): unknown {
  const errors: ParseError[] = [];
  const result = parse(text, errors, { allowTrailingComma: true, disallowComments: false });
  if (errors.length) {
    const error = errors[0];
    throw new Error(`Invalid ${filePath}: ${printParseErrorCode(error.error)} at offset ${error.offset}`);
  }
  return result;
}

function decodedContent(file: { content: string; contentEncoding: "base64" | "utf8" }): string {
  return file.contentEncoding === "base64"
    ? Buffer.from(file.content, "base64").toString("utf8")
    : file.content;
}

async function readProjectFile(bb: BbPluginApi, host: ProjectHost, path: string): Promise<string> {
  const file = await bb.sdk.files.read({ hostId: host.hostId, path, signal: host.signal });
  return decodedContent(file);
}

async function vscodeDirectoryExists(bb: BbPluginApi, host: ProjectHost): Promise<boolean> {
  const result = await bb.sdk.files.listPaths({
    hostId: host.hostId,
    path: host.rootPath,
    includeFiles: false,
    includeDirectories: true,
    includeHidden: true,
    limit: 1000,
    signal: host.signal,
  });
  return result.paths.some((entry) => {
    const normalized = entry.path.replace(/\\/g, "/").replace(/\/$/, "");
    return normalized === ".vscode" || normalized === hostJoin(host.rootPath, ".vscode").replace(/\\/g, "/");
  });
}

function chooseContext(entries: Record<string, any>[], root: string, localPath?: string): Record<string, any> {
  if (!localPath) return entries[0];
  let best: { length: number; entry: Record<string, any> } | undefined;
  for (const entry of entries) {
    const context = String(entry.context ?? "").replace(/^[/\\]+/, "");
    const contextRoot = context ? hostJoin(root, context) : root;
    const relative = hostRelative(contextRoot, localPath);
    if (relative !== null && (!best || contextRoot.length > best.length)) {
      best = { length: contextRoot.length, entry };
    }
  }
  return best?.entry ?? entries[0];
}

export async function loadConfig(
  bb: BbPluginApi,
  host: ProjectHost,
  options: { profile?: string; localPath?: string } = {},
): Promise<LoadedConfig> {
  const vscodeConfigPath = hostJoin(host.rootPath, ".vscode", "sftp.json");
  const vscodeStateDir = hostJoin(host.rootPath, ".vscode");
  let stateDir = vscodeStateDir;
  let configPath = vscodeConfigPath;
  let content: string;
  try {
    content = await readProjectFile(bb, host, vscodeConfigPath);
  } catch (error) {
    const bbStateDir = hostJoin(host.rootPath, ".bb");
    const bbConfigPath = hostJoin(bbStateDir, "sftp.json");
    const { existence } = await bb.sdk.hosts.pathsExist({
      hostId: host.hostId, signal: host.signal, paths: [vscodeConfigPath, vscodeStateDir, bbConfigPath],
    });
    if (existence[vscodeConfigPath]) throw error;
    if (existence[vscodeStateDir] && await vscodeDirectoryExists(bb, host)) throw new SftpConfigMissingError(vscodeConfigPath, ".vscode/sftp.json");
    if (!existence[bbConfigPath]) throw new SftpConfigMissingError(bbConfigPath, ".bb/sftp.json");
    stateDir = bbStateDir;
    configPath = bbConfigPath;
    content = await readProjectFile(bb, host, configPath);
  }

  const raw = parseJsonc(content, configPath);
  const entries = (Array.isArray(raw) ? raw : [raw]).filter((entry): entry is Record<string, any> => !!entry && typeof entry === "object" && !Array.isArray(entry));
  if (!entries.length) throw new Error(`${configPath} must contain a config object or a non-empty array of configs.`);
  const selected = chooseContext(entries, host.rootPath, options.localPath);
  const merged: Record<string, any> = { ...defaults, ...selected };
  const profiles = (merged.profiles ?? {}) as Record<string, Record<string, any>>;
  const defaultProfile = merged.defaultProfile as string | undefined;
  // `name` labels a single VS Code SFTP config; it is not a selectable
  // profile. Ignore a stale UI profile when this config has no profile map.
  const profile = Object.keys(profiles).length
    ? options.profile ?? defaultProfile ?? Object.keys(profiles)[0]
    : undefined;
  delete merged.profiles;
  delete merged.defaultProfile;
  if (profile) {
    const selectedProfile = profiles[profile];
    if (!selectedProfile) throw new Error(`Unknown SFTP profile "${profile}". Available: ${Object.keys(profiles).join(", ") || "none"}.`);
    const inheritedIgnore = Array.isArray(merged.ignore) ? merged.ignore : [];
    Object.assign(merged, selectedProfile);
    merged.ignore = [...inheritedIgnore, ...(Array.isArray(selectedProfile.ignore) ? selectedProfile.ignore : [])];
  }
  if (!["sftp", "ftp", "local"].includes(String(merged.protocol))) {
    throw new Error(`Unsupported protocol "${String(merged.protocol)}".`);
  }
  if (merged.protocol !== "local" && (!merged.host || !merged.username)) {
    throw new Error("SFTP/FTP config requires host and username.");
  }
  if (merged.openSsh && !merged.useTempFile) {
    throw new Error("openSsh requires useTempFile=true, as in VS Code SFTP.");
  }
  if (merged.rootPath != null && (typeof merged.rootPath !== "string" || !merged.rootPath.trim() || /[\0\r\n]/.test(merged.rootPath))) {
    throw new Error("rootPath must be a non-empty SSH directory path.");
  }
  configuredChown(merged);
  return {
    bb,
    hostId: host.hostId,
    projectRoot: host.rootPath,
    stateDir,
    configPath,
    profile: profile ?? String(merged.name ?? "default"),
    profiles: Object.keys(profiles),
    contexts: [...new Set(entries.map((entry) => String(entry.context ?? "").replace(/^[/\\]+/, "")))],
    config: merged as SftpConfig,
    signal: host.signal,
    threadId: host.threadId,
  };
}

export function remotePathForLocal(loaded: LoadedConfig, localPath: string): string {
  const context = String(loaded.config.context ?? "").replace(/^[/\\]+/, "");
  const localRoot = context ? hostJoin(loaded.projectRoot, context) : loaded.projectRoot;
  const relative = hostRelative(localRoot, localPath);
  if (relative === null) throw new Error(`Local path is outside config context: ${localPath}`);
  return remoteJoin(loaded.config.remotePath, relative.replace(/\\/g, "/"));
}

export function localPathForRemote(loaded: LoadedConfig, remotePath: string): string {
  const context = String(loaded.config.context ?? "").replace(/^[/\\]+/, "");
  const localRoot = context ? hostJoin(loaded.projectRoot, context) : loaded.projectRoot;
  const remoteRoot = normalizeRemotePath(loaded.config.remotePath);
  const target = normalizeRemotePath(remotePath);
  const relative = remoteRelative(remoteRoot, target);
  if (relative === null || relative === ".." || relative.startsWith("../")) {
    throw new Error(`Remote path escapes configured remotePath: ${remotePath}`);
  }
  return relative ? hostJoin(localRoot, ...relative.split("/")) : localRoot;
}

export function remoteJoin(root: string, relative: string): string {
  if (!relative || relative === ".") return normalizeRemotePath(root);
  return normalizeRemotePath(`${root.replace(/\/$/, "")}/${relative.replace(/^\//, "")}`);
}

export function normalizeRemotePath(path: string): string {
  if (/^[A-Za-z]:[\\/]/.test(path)) path = path.replace(/\\/g, "/");
  const absolute = path.startsWith("/");
  const parts: string[] = [];
  for (const part of path.split("/")) {
    if (!part || part === ".") continue;
    if (part === "..") {
      if (!parts.length) throw new Error(`Remote path escapes root: ${path}`);
      parts.pop();
    } else {
      parts.push(part);
    }
  }
  return `${absolute ? "/" : ""}${parts.join("/")}` || (absolute ? "/" : ".");
}

export { decodedContent };
