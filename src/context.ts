import type { BbPluginApi } from "@get-bb/plugin-sdk";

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

export async function resolveProjectHost(
  bb: BbPluginApi,
  invocation: Invocation,
): Promise<ProjectHost> {
  const signal = invocation.signal;
  let environmentId: string | null = null;
  if (invocation.threadId) {
    const thread = await bb.sdk.threads.get({ threadId: invocation.threadId, signal });
    environmentId = thread.environmentId;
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

