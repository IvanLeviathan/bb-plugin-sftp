import type { BbPluginApi } from "@get-bb/plugin-sdk";
import { posix, win32 } from "node:path";

export interface Invocation {
  threadId?: string;
  projectId?: string;
  cwd?: string;
  signal?: AbortSignal;
}

export interface ProjectHost {
  hostId: string;
  rootPath: string;
  environmentId?: string;
  threadId?: string;
  signal?: AbortSignal;
}

export function hostJoin(root: string, ...parts: string[]): string {
  const win = /^[A-Za-z]:[\\/]/.test(root) || root.includes("\\");
  const separator = win ? "\\" : "/";
  const trim = (value: string, left: boolean, right: boolean) => {
    let result = value;
    if (left) result = result.replace(/^[\\/]+/, "");
    if (right) result = result.replace(/[\\/]+$/, "");
    return result;
  };
  const all = [root, ...parts].filter(Boolean);
  if (all.length === 0) return root;
  const first = trim(all[0], false, true);
  return [first, ...all.slice(1).map((part) => trim(part, true, true))]
    .filter(Boolean)
    .join(separator);
}

export function hostRelative(root: string, target: string): string | null {
  const win = /^[A-Za-z]:[\\/]/.test(root) || root.includes("\\");
  const normalize = (value: string) => value.replace(/[\\/]+/g, "/").replace(/\/$/, "");
  const a = normalize(root);
  const b = normalize(target);
  const base = win ? a.toLowerCase() : a;
  const candidate = win ? b.toLowerCase() : b;
  if (candidate === base) return "";
  if (!candidate.startsWith(base + "/")) return null;
  return b.slice(a.length).replace(/^\//, "");
}

/** Resolve a path sent by the workspace tree on the environment's platform. */
export function workspacePath(root: string, relative: string): string {
  const windows = /^[A-Za-z]:[\\/]/.test(root) || root.startsWith("\\\\");
  if (/^[\\/]|[\\\0]|^[A-Za-z]:/.test(relative) || relative.split("/").includes("..") || (windows && relative.includes(":"))) {
    throw new Error("Укажите путь внутри локального проекта.");
  }
  return (windows ? win32 : posix).resolve(root, relative);
}

export function workspaceEntryPath(root: string, parent: string, name: string): string {
  if (!name.trim() || name === "." || name === ".." || /[\\/\0\r\n]/.test(name)) throw new Error("Укажите допустимое имя файла или папки.");
  if ((/^[A-Za-z]:[\\/]/.test(root) || root.startsWith("\\\\")) && (/[<>:"|?*]|[. ]$/.test(name) || /^(?:con|prn|aux|nul|com[1-9]|lpt[1-9])(?:\.|$)/i.test(name))) {
    throw new Error("Windows не поддерживает это имя файла или папки.");
  }
  return workspacePath(root, parent ? `${parent}/${name}` : name);
}

export async function resolveProjectHost(
  bb: BbPluginApi,
  invocation: Invocation,
): Promise<ProjectHost> {
  const signal = invocation.signal;
  let environmentId: string | null = null;
  if (invocation.threadId) {
    const thread = await bb.sdk.threads.get({ threadId: invocation.threadId, signal });
    if (!invocation.projectId || thread.projectId === invocation.projectId) environmentId = thread.environmentId;
  }
  if (!environmentId && invocation.projectId) {
    const environments = await bb.sdk.environments.list({
      projectId: invocation.projectId,
      status: "ready",
      limit: 20,
      signal,
    });
    const selected = environments.find((item) => item.path);
    environmentId = selected?.id ?? null;
  }
  if (!environmentId) {
    throw new Error("This SFTP operation needs a thread or project with a ready environment.");
  }
  const environment = await bb.sdk.environments.get({ environmentId, signal });
  if (!environment.path) throw new Error("The current environment has no project path.");
  return { hostId: environment.hostId, rootPath: environment.path, environmentId, threadId: invocation.threadId, signal };
}

