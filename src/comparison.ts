export type ComparisonStatus = "same" | "changed" | "local" | "server" | "pending" | "unknown" | "ignored";

export const comparisonLabels: Record<ComparisonStatus, string> = {
  same: "Одинаковый размер",
  changed: "Отличается",
  local: "Только локально",
  server: "Только на сервере",
  pending: "Проверка…",
  unknown: "Не проверено",
  ignored: "Игнорируется (sftp.json)",
};

export type ComparableEntry = {
  relativePath: string;
  type: "file" | "directory";
  size?: number;
};

export function normalizeComparisonPath(value: string): string {
  const cleaned = value.replace(/\\/g, "/").replace(/^\.\/+/, "").replace(/\/+$/, "");
  return cleaned === "." ? "" : cleaned;
}

/**
 * Compute the relative prefix from browserRootPath (e.g. "/") to project remotePath (e.g. "/home/bitrix/www").
 * Returns "" when they are the same root, or null when remoteRoot is outside browserRoot.
 */
export function remoteMappingPrefix(browserRoot: string | null | undefined, remoteRoot: string | null | undefined): string | null {
  if (!browserRoot || !remoteRoot) return "";
  const base = browserRoot.replace(/\\/g, "/").replace(/\/+$/, "") || "/";
  const target = remoteRoot.replace(/\\/g, "/").replace(/\/+$/, "") || "/";
  if (base === target) return "";
  if (base === "/") {
    return target.startsWith("/") ? target.slice(1) : target;
  }
  if (target.startsWith(`${base}/`)) {
    return target.slice(base.length + 1);
  }
  return null;
}

/** Map a browser-root-relative remote path to a local-project-relative path, or null if outside remotePath. */
export function mapRemoteToLocal(remoteRelPath: string, prefix: string | null): string | null {
  if (prefix === null) return null;
  const rel = normalizeComparisonPath(remoteRelPath);
  if (!prefix) return rel;
  if (rel === prefix) return "";
  if (rel.startsWith(`${prefix}/`)) return rel.slice(prefix.length + 1);
  return null;
}

/** Map a local-project-relative path to a browser-root-relative remote path, or null if unmapped. */
export function mapLocalToRemote(localRelPath: string, prefix: string | null): string | null {
  if (prefix === null) return null;
  const rel = normalizeComparisonPath(localRelPath);
  if (!prefix) return rel;
  return rel ? `${prefix}/${rel}` : prefix;
}

export function compareFilePair(
  local: ComparableEntry | undefined,
  remote: ComparableEntry | undefined,
): ComparisonStatus {
  if (!local && !remote) return "unknown";
  if (local && !remote) return "local";
  if (!local && remote) return "server";
  if (local!.type !== remote!.type) return "changed";
  if (local!.type === "directory") return "same";
  if (typeof local!.size === "number" && typeof remote!.size === "number") {
    return local!.size === remote!.size ? "same" : "changed";
  }
  return "unknown";
}

export type ComparisonMaps = {
  local: Map<string, ComparisonStatus>;
  remote: Map<string, ComparisonStatus>;
};

/**
 * Compare loaded local and remote folder listings by relative path and byte size.
 * Only compares entries inside folders that have been loaded on at least one side;
 * entries whose counterpart folder hasn't been loaded yet stay "unknown".
 */
/** Check whether a relative path matches any ignore entry from sftp.json. */
export function isIgnoredByConfig(relativePath: string, patterns: readonly string[]): boolean {
  if (!patterns.length) return false;
  const rel = normalizeComparisonPath(relativePath);
  if (!rel) return false;
  const segments = rel.split("/");
  for (const raw of patterns) {
    const pattern = raw.replace(/\\/g, "/").replace(/^\/+|\/+$/g, "").trim();
    if (!pattern) continue;
    // Exact relative match or inside an ignored folder
    if (rel === pattern || rel.startsWith(`${pattern}/`)) return true;
    // Single-segment name match (e.g. ".DS_Store", ".git", "AGENTS.md")
    if (!pattern.includes("/") && !pattern.includes("*") && !pattern.includes("?")) {
      if (segments.includes(pattern)) return true;
      continue;
    }
    // Simple glob match (*, **)
    const regexStr = pattern
      .replace(/[.+^${}()|[\]\\]/g, "\\$&")
      .replace(/\*\*/g, "\u0000")
      .replace(/\*/g, "[^/]*")
      .replace(/\?/g, "[^/]")
      .replace(/\u0000/g, ".*");
    const regex = new RegExp(`^${regexStr}(?:/.*)?$`);
    if (regex.test(rel)) return true;
    if (!pattern.includes("/") && segments.some((seg) => regex.test(seg))) return true;
  }
  return false;
}

export function buildComparisonMaps(
  localFolders: ReadonlyMap<string, readonly ComparableEntry[]>,
  remoteFolders: ReadonlyMap<string, readonly ComparableEntry[]>,
  mappingPrefix: string | null = "",
  ignorePatterns: readonly string[] = [],
): ComparisonMaps {
  const local = new Map<string, ComparisonStatus>();
  const remote = new Map<string, ComparisonStatus>();
  const localByPath = new Map<string, ComparableEntry>();
  const remoteByMappedPath = new Map<string, { entry: ComparableEntry; remoteRel: string }>();

  for (const entries of localFolders.values()) {
    for (const entry of entries) {
      localByPath.set(normalizeComparisonPath(entry.relativePath), entry);
    }
  }
  for (const entries of remoteFolders.values()) {
    for (const entry of entries) {
      const remoteRel = normalizeComparisonPath(entry.relativePath);
      const mapped = mapRemoteToLocal(remoteRel, mappingPrefix);
      if (mapped !== null) {
        remoteByMappedPath.set(mapped, { entry, remoteRel });
      }
    }
  }

  const allLocalPaths = new Set([...localByPath.keys(), ...remoteByMappedPath.keys()]);
  for (const localPath of allLocalPaths) {
    const localParent = localPath.includes("/") ? localPath.slice(0, localPath.lastIndexOf("/")) : "";
    const remoteParent = mapLocalToRemote(localParent, mappingPrefix);
    const l = localByPath.get(localPath);
    const r = remoteByMappedPath.get(localPath);
    const bothFoldersLoaded =
      mappingPrefix !== null &&
      remoteParent !== null &&
      localFolders.has(localParent) &&
      remoteFolders.has(remoteParent);
    if (!bothFoldersLoaded && !(l && r)) {
      if (l) local.set(localPath, "unknown");
      if (r) remote.set(r.remoteRel, "unknown");
      continue;
    }
    if (ignorePatterns.length && isIgnoredByConfig(localPath, ignorePatterns)) {
      if (l) local.set(localPath, "ignored");
      if (r) remote.set(r.remoteRel, "ignored");
      continue;
    }
    const status = compareFilePair(l, r?.entry);
    if (l) local.set(localPath, status);
    if (r) remote.set(r.remoteRel, status);
  }

  return { local, remote };
}

export function formatBytes(bytes: number | undefined): string {
  if (typeof bytes !== "number" || !Number.isFinite(bytes) || bytes < 0) return "";
  if (bytes < 1024) return `${bytes} B`;
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(bytes < 10 * 1024 ? 1 : 0)} KB`;
  if (bytes < 1024 * 1024 * 1024) return `${(bytes / (1024 * 1024)).toFixed(1)} MB`;
  return `${(bytes / (1024 * 1024 * 1024)).toFixed(1)} GB`;
}

/** Format a file or folder modification time (ms or Unix seconds) compactly for tree rows. */
export function formatMtime(value: number | undefined, nowMs: number = Date.now()): string {
  if (typeof value !== "number" || !Number.isFinite(value) || value <= 0) return "";
  // Normalize Unix seconds (e.g. from SFTP attrs) to milliseconds.
  const ms = value < 1e11 ? value * 1000 : value;
  const date = new Date(ms);
  if (Number.isNaN(date.getTime())) return "";
  const pad = (n: number) => String(n).padStart(2, "0");
  const time = `${pad(date.getHours())}:${pad(date.getMinutes())}`;
  const dayMonth = `${pad(date.getDate())}.${pad(date.getMonth() + 1)}`;
  const sameYear = date.getFullYear() === new Date(nowMs).getFullYear();
  return sameYear ? `${dayMonth} ${time}` : `${dayMonth}.${String(date.getFullYear()).slice(-2)} ${time}`;
}

export type HybridEntry<L extends ComparableEntry & { name: string }, R extends ComparableEntry & { name: string }> = {
  name: string;
  relativePath: string;
  type: "file" | "directory";
  local?: L;
  remote?: R;
  side: "local" | "server" | "both";
  status: ComparisonStatus;
};

export function mergeHybridEntries<
  L extends ComparableEntry & { name: string },
  R extends ComparableEntry & { name: string },
>(
  localEntries: readonly L[] = [],
  remoteEntries: readonly R[] = [],
  parentPath = "",
  bothLoaded = true,
): HybridEntry<L, R>[] {
  const map = new Map<string, { local?: L; remote?: R }>();
  for (const entry of localEntries) {
    map.set(entry.name, { local: entry });
  }
  for (const entry of remoteEntries) {
    const existing = map.get(entry.name);
    if (existing) existing.remote = entry;
    else map.set(entry.name, { remote: entry });
  }
  const rows: HybridEntry<L, R>[] = [];
  for (const [name, pair] of map.entries()) {
    const rel = parentPath ? `${parentPath}/${name}` : name;
    const isDir = pair.local?.type === "directory" || pair.remote?.type === "directory";
    const side: "local" | "server" | "both" = pair.local && pair.remote ? "both" : pair.local ? "local" : "server";
    const status = bothLoaded || (pair.local && pair.remote)
      ? compareFilePair(pair.local, pair.remote)
      : "unknown";
    rows.push({
      name,
      relativePath: rel,
      type: isDir ? "directory" : "file",
      local: pair.local,
      remote: pair.remote,
      side,
      status,
    });
  }
  return rows;
}
