import { Fragment, useCallback, useEffect, useId, useLayoutEffect, useMemo, useRef, useState, type KeyboardEvent as ReactKeyboardEvent } from "react";
import { definePluginApp, experimental_copyToClipboard, experimental_Icon as BBIcon, experimental_FileLink as BBFileLink, useBbContext, useBbNavigate, useRpc, useSdk, type ExperimentalThreadTabProps } from "@get-bb/plugin-sdk/app";
import type { PluginPendingInteractionProps } from "@get-bb/plugin-sdk";
import type { rpcContract } from "./server";
import type { FilePreview } from "./src/preview";
import { FileTreeRow, sortEntries, type GitFileStatus, type MenuPosition, type SortKey, type SortSpec, type TreeEntry } from "./src/file-tree";
import { treeMatches, ancestorFolders, highlightedParts } from "./src/tree-search";
import { buildComparisonMaps, isIgnoredByConfig, mapLocalToRemote, mapRemoteToLocal, mergeHybridEntries, normalizeComparisonPath, remoteMappingPrefix } from "./src/comparison";
import { computeLineDiff, type DiffResult } from "./src/line-diff";
import { clearDirtyDraft, getDirtyDraft, setDirtyDraft } from "./src/draft-store";
import { FileWorkbench, type WorkbenchSideState, type WorkbenchView } from "./src/file-workbench";
import { focusFileTree, navigateFileTree, parentRelativePath, rangeSelectPaths, useRightCtrlRefresh, type KeyNavRow } from "./src/file-tree-keyboard";
import { TransferReportCard, AutomaticTransferReport } from "./src/report-card";
import type { TransferSummary } from "./src/transfer-report";
import { explorerRemotePath, isMappedRemotePath } from "./src/explorer-paths";
import { startSshAction } from "./src/ssh-action";
import "./app.css";

type Entry = TreeEntry & { size: number; mtime: number };
type ProjectOption = { id: string; name: string };
type ExplorerSelection = { projectId: string | null; profile: string | null; path: string; browserRoot: string | null; expandedPaths: string[] };
type ExplorerVisit = {
  selection: ExplorerSelection;
  projects: ProjectOption[];
  tree: {
    scope: string;
    entries: Record<string, Entry[]>;
    remoteRoot: string;
    profiles: string[];
    activeProfile: string;
    downloadOnOpen: boolean | "confirm";
  } | null;
};

type LogEntry = {
  id: number;
  time: string;
  level: "running" | "ok" | "error";
  message: string;
};

function formatLogTime(): string {
  const d = new Date();
  const p = (n: number) => String(n).padStart(2, "0");
  return `${p(d.getHours())}:${p(d.getMinutes())}:${p(d.getSeconds())}`;
}

type SplitState = { ratio: number };
const splitStorageKey = "bb-sftp:split-ratio";

function readSplitRatio(): number {
  try {
    const raw = window.localStorage.getItem(splitStorageKey);
    if (!raw) return 0.5;
    const parsed = JSON.parse(raw) as Partial<SplitState>;
    if (typeof parsed.ratio === "number" && parsed.ratio >= 0.2 && parsed.ratio <= 0.8) return parsed.ratio;
  } catch { /* ignore */ }
  return 0.5;
}

function storeSplitRatio(ratio: number) {
  try { window.localStorage.setItem(splitStorageKey, JSON.stringify({ ratio })); } catch { /* ignore */ }
}

// BB unmounts the navigation panel when the user leaves it. Keep listings in memory for that visit.
let lastExplorerVisit: ExplorerVisit | undefined;

function remoteTreeScope(projectId?: string | null, threadId?: string | null, profile?: string | null) {
  return JSON.stringify([projectId ?? null, threadId ?? null, profile ?? null]);
}

function cleanRel(value: string): string {
  return value === "." ? "" : value.replace(/^\.\//, "").replace(/^\/+/, "").replace(/\/+$/, "");
}

function pathSegments(value: string): string[] {
  const cleaned = cleanRel(value);
  return cleaned ? cleaned.split("/").filter(Boolean) : [];
}

type PreviewTarget = { side: "local"; entry: TreeEntry } | { side: "remote"; entry: Entry };
type PreviewScope = { projectId?: string; threadId?: string; profile?: string; manual?: boolean };
type RemoteIssue = { kind: "missing"; configPath: string } | { kind: "failed"; message: string };
type SelectOption = { value: string; label: string };
type MenuAction = { label: string; run: () => void };
type ExplorerMenu = MenuPosition & ({ side: "local"; entry: TreeEntry | null } | { side: "remote"; entry: Entry | null });
type TransferResult = { report?: TransferSummary; truncated?: boolean; fileTarget?: { kind: "host"; hostId: string; path: string }; localPath?: string; emptyFolders?: number };
type FlatRow<T extends TreeEntry> = KeyNavRow & { entry: T; depth: number };

function flattenTree<T extends TreeEntry>(
  entriesByFolder: Record<string, T[]>,
  rootPath: string,
  expanded: readonly string[],
): FlatRow<T>[] {
  const result: FlatRow<T>[] = [];
  const visit = (folder: string, depth: number) => {
    for (const entry of entriesByFolder[folder] ?? []) {
      const rel = cleanRel(entry.relativePath);
      const isDirectory = entry.type === "directory";
      const isExpanded = isDirectory && expanded.includes(rel);
      result.push({ path: rel, isDirectory, expanded: isExpanded, entry, depth });
      if (isExpanded) visit(rel, depth + 1);
    }
  };
  visit(rootPath, 0);
  return result;
}

function ContextMenu({ x, y, trigger, actions, onClose }: MenuPosition & { actions: MenuAction[]; onClose: () => void }) {
  const menu = useRef<HTMLDivElement>(null);
  useLayoutEffect(() => {
    const element = menu.current!;
    const rect = element.getBoundingClientRect();
    element.style.left = `${Math.max(8, Math.min(x, window.innerWidth - rect.width - 8))}px`;
    element.style.top = `${Math.max(8, Math.min(y, window.innerHeight - rect.height - 8))}px`;
    element.querySelector<HTMLButtonElement>("button")?.focus();
  }, [x, y, actions.length]);
  useEffect(() => {
    const outside = (event: PointerEvent) => { if (!menu.current?.contains(event.target as Node)) onClose(); };
    const scrolled = (event: Event) => { if (!menu.current?.contains(event.target as Node)) onClose(); };
    document.addEventListener("pointerdown", outside);
    document.addEventListener("scroll", scrolled, true);
    window.addEventListener("resize", onClose);
    return () => { document.removeEventListener("pointerdown", outside); document.removeEventListener("scroll", scrolled, true); window.removeEventListener("resize", onClose); };
  }, [onClose]);
  return <div ref={menu} className="sftp-context-menu" role="menu" aria-label="Действия" style={{ left: x, top: y }} onContextMenu={(event) => event.preventDefault()} onKeyDown={(event) => {
    if (event.key === "Escape" || event.key === "Tab") {
      if (event.key === "Escape") { event.stopPropagation(); trigger?.focus(); }
      onClose(); return;
    }
    const buttons = Array.from(menu.current!.querySelectorAll<HTMLButtonElement>("button"));
    const index = buttons.indexOf(document.activeElement as HTMLButtonElement);
    const next = event.key === "ArrowDown" ? (index + 1) % buttons.length : event.key === "ArrowUp" ? (index - 1 + buttons.length) % buttons.length : event.key === "Home" ? 0 : event.key === "End" ? buttons.length - 1 : -1;
    if (next >= 0) { event.preventDefault(); buttons[next]?.focus(); }
  }}>{actions.map((action) => <button type="button" role="menuitem" key={action.label} onClick={() => { onClose(); trigger?.focus(); action.run(); }}>{action.label}</button>)}</div>;
}

function BbSelect({
  value,
  options,
  onChange,
  ariaLabel,
  disabled = false,
}: {
  value: string;
  options: SelectOption[];
  onChange: (value: string) => void;
  ariaLabel: string;
  disabled?: boolean;
}) {
  const root = useRef<HTMLDivElement>(null);
  const [open, setOpen] = useState(false);
  const [activeIndex, setActiveIndex] = useState(0);
  const listId = useId();
  const selectedIndex = Math.max(0, options.findIndex((option) => option.value === value));
  const selected = options.find((option) => option.value === value);

  useEffect(() => {
    if (!open) return;
    const closeOutside = (event: PointerEvent) => {
      if (!root.current?.contains(event.target as Node)) setOpen(false);
    };
    document.addEventListener("pointerdown", closeOutside);
    return () => document.removeEventListener("pointerdown", closeOutside);
  }, [open]);

  function handleKeyDown(event: ReactKeyboardEvent<HTMLButtonElement>) {
    if (event.key === "ArrowDown" || event.key === "ArrowUp") {
      event.preventDefault();
      if (!open) {
        setActiveIndex(selectedIndex);
        setOpen(true);
      } else {
        setActiveIndex((index) => (index + (event.key === "ArrowDown" ? 1 : -1) + options.length) % options.length);
      }
    } else if (event.key === "Home" || event.key === "End") {
      event.preventDefault();
      setOpen(true);
      setActiveIndex(event.key === "Home" ? 0 : options.length - 1);
    } else if (event.key === "Enter" || event.key === " ") {
      event.preventDefault();
      if (open) {
        const option = options[activeIndex];
        if (option) onChange(option.value);
        setOpen(false);
      } else {
        setActiveIndex(selectedIndex);
        setOpen(true);
      }
    } else if (event.key === "Escape") {
      setOpen(false);
    } else if (event.key.length === 1 && !event.ctrlKey && !event.metaKey && !event.altKey) {
      const match = options.findIndex((option) => option.label.toLocaleLowerCase().startsWith(event.key.toLocaleLowerCase()));
      if (match >= 0) {
        setActiveIndex(match);
        setOpen(true);
      }
    }
  }

  return <div className="sftp-select" ref={root}>
    <button
      className="sftp-select-trigger"
      type="button"
      role="combobox"
      aria-label={ariaLabel}
      aria-haspopup="listbox"
      aria-expanded={open}
      aria-controls={listId}
      aria-activedescendant={open ? `${listId}-option-${activeIndex}` : undefined}
      disabled={disabled}
      onClick={() => { setActiveIndex(selectedIndex); setOpen((value) => !value); }}
      onKeyDown={handleKeyDown}
      onBlur={(event) => { if (!event.currentTarget.parentElement?.contains(event.relatedTarget as Node | null)) setOpen(false); }}
    >
      <span>{selected?.label ?? options[0]?.label ?? ""}</span>
      <svg aria-hidden="true" viewBox="0 0 12 12"><path d="m3 4.5 3 3 3-3" /></svg>
    </button>
    {open && <div className="sftp-select-popover" id={listId} role="listbox" aria-label={ariaLabel}>
      {options.map((option, index) => <div
        className={`sftp-select-option${index === activeIndex ? " is-active" : ""}${option.value === value ? " is-selected" : ""}`}
        id={`${listId}-option-${index}`}
        key={option.value || "empty"}
        role="option"
        aria-selected={option.value === value}
        onMouseEnter={() => setActiveIndex(index)}
        onMouseDown={(event) => event.preventDefault()}
        onClick={() => { onChange(option.value); setOpen(false); }}
      >{option.label}</div>)}
    </div>}
  </div>;
}

function PaneBreadcrumbs({
  label,
  path,
  onNavigate,
  disabled,
}: {
  label: string;
  path: string;
  onNavigate: (next: string) => void;
  disabled?: boolean;
}) {
  const segments = pathSegments(path);
  return (
    <nav className="sftp-breadcrumbs" aria-label={label}>
      <button
        type="button"
        className="sftp-crumb"
        aria-current={segments.length === 0 ? "location" : undefined}
        disabled={disabled}
        title="Корень"
        onClick={() => onNavigate("")}
      >
        Root
      </button>
      {segments.length > 0 && (
        <button
          type="button"
          className="sftp-crumb sftp-crumb-up"
          aria-label="На уровень вверх"
          title="На уровень вверх"
          disabled={disabled}
          onClick={() => onNavigate(parentRelativePath(path))}
        >
          <BBIcon name="ArrowUp" aria-hidden="true" />
        </button>
      )}
      {segments.map((segment, index) => {
        const target = segments.slice(0, index + 1).join("/");
        return (
          <Fragment key={target}>
            <span className="sftp-crumb-sep" aria-hidden="true">/</span>
            <button
              type="button"
              className="sftp-crumb sftp-crumb-seg"
              aria-current={index === segments.length - 1 ? "location" : undefined}
              disabled={disabled}
              title={target}
              onClick={() => onNavigate(target)}
            >
              {segment}
            </button>
          </Fragment>
        );
      })}
    </nav>
  );
}

function SshCredentialPrompt({ interaction, submit, cancel }: PluginPendingInteractionProps) {
  const [secret, setSecret] = useState("");
  const payload = interaction.payload as { host?: string; prompt?: string };
  return <form onSubmit={(event) => { event.preventDefault(); void submit({ secret }); setSecret(""); }} style={{ display: "grid", gap: 8 }}>
    <strong>{payload.prompt ?? "SSH credential"}</strong>
    <span style={{ opacity: 0.75 }}>Для {payload.host ?? "SSH серверa"}. Введённое значение используется только для текущего соединения.</span>
    <input autoFocus type="password" autoComplete="off" value={secret} onChange={(event) => setSecret(event.target.value)} aria-label={payload.prompt ?? "SSH credential"} />
    <div style={{ display: "flex", gap: 8 }}>
      <button type="submit" disabled={!secret}>Продолжить</button>
      <button type="button" onClick={() => void cancel()}>Отмена</button>
    </div>
  </form>;
}

function RemoteExplorer({
  lockedProjectId,
  lockedThreadId,
}: {
  lockedProjectId?: string;
  lockedThreadId?: string;
} = {}) {
  const { projectId: contextProjectId, threadId: contextThreadId } = useBbContext();
  const routeProjectId = lockedProjectId ?? contextProjectId;
  const threadId = lockedThreadId ?? contextThreadId;
  const rpc = useRpc<typeof rpcContract>();
  const sdk = useSdk();
  const navigate = useBbNavigate();
  const [previousVisit] = useState(() => lockedThreadId || lockedProjectId ? undefined : lastExplorerVisit);
  const saved = previousVisit?.selection;
  const initialProjectId = routeProjectId || (lockedThreadId ? "" : saved?.projectId || "");
  const savedScope = remoteTreeScope(initialProjectId, threadId, saved?.profile);
  const savedTree = previousVisit?.tree?.scope === savedScope ? previousVisit.tree : null;
  const loadedTreeScope = useRef(savedTree?.scope);
  const lastRequestedScope = useRef(savedTree?.scope);
  const [projects, setProjects] = useState<ProjectOption[]>(previousVisit?.projects ?? []);
  const uploadInput = useRef<HTMLInputElement>(null);
  const [selectedProjectId, setSelectedProjectId] = useState(initialProjectId);
  const [projectsLoading, setProjectsLoading] = useState(true);
  const [uiStateReady, setUiStateReady] = useState(!!previousVisit);
  const [profile, setProfile] = useState(saved?.profile ?? undefined);
  const [activeProfile, setActiveProfile] = useState(savedTree?.activeProfile ?? "");
  const [profiles, setProfiles] = useState<string[]>(savedTree?.profiles ?? []);
  const [currentPath, setCurrentPath] = useState(saved?.path ?? "");
  const [browserRootPath, setBrowserRootPath] = useState<string | null>(saved?.browserRoot ?? null);
  const previousBrowserRoot = useRef<string | null>(saved?.browserRoot ?? null);

  // Split pane & view mode state
  const panesContainer = useRef<HTMLDivElement>(null);
  const [splitRatio, setSplitRatio] = useState<number>(() => readSplitRatio());
  const draggingSplit = useRef(false);
  const [viewMode, setViewMode] = useState<"split" | "hybrid">("split");
  const [sort, setSort] = useState<SortSpec>({ key: "name", direction: "asc" });
  const [gitStatuses, setGitStatuses] = useState<Record<string, GitFileStatus>>({});
  const [hybridViewRoot, setHybridViewRoot] = useState("");
  const [hybridExpanded, setHybridExpanded] = useState<string[]>([]);
  const [hybridSearchText, setHybridSearchText] = useState("");
  const [hybridSelection, setHybridSelection] = useState<string[]>([]);

  // Local pane state
  const [localEntries, setLocalEntries] = useState<Record<string, TreeEntry[]>>({});
  const [localExpanded, setLocalExpanded] = useState<string[]>([]);
  const [localViewRoot, setLocalViewRoot] = useState("");
  const [localLoadingFolder, setLocalLoadingFolder] = useState("");
  const [localLoadingRoot, setLocalLoadingRoot] = useState(false);
  const [localError, setLocalError] = useState("");
  const [localSearchText, setLocalSearchText] = useState("");
  const [localSearchIndex, setLocalSearchIndex] = useState(0);
  const [localSelection, setLocalSelection] = useState<string[]>([]);
  const localActivePath = useRef<string | null>(null);
  const localAnchorPath = useRef<string | null>(null);
  const localListRef = useRef<HTMLUListElement>(null);
  const localSearchInput = useRef<HTMLInputElement>(null);
  const localRowsRef = useRef(new Map<string, HTMLLIElement>());
  const localRefreshRequest = useRef(0);

  // Remote pane state
  const [treeEntries, setTreeEntries] = useState<Record<string, Entry[]>>(savedTree?.entries ?? {});
  const [expandedPaths, setExpandedPaths] = useState<string[]>(saved?.expandedPaths ?? []);
  const [remoteViewRoot, setRemoteViewRoot] = useState("");
  const [searchText, setSearchText] = useState("");
  const [searchIndex, setSearchIndex] = useState(0);
  const [remoteSelection, setRemoteSelection] = useState<string[]>([]);
  const remoteActivePath = useRef<string | null>(null);
  const remoteAnchorPath = useRef<string | null>(null);
  const searchInput = useRef<HTMLInputElement>(null);
  const treeList = useRef<HTMLUListElement>(null);
  const treeRows = useRef(new Map<string, HTMLLIElement>());
  const pendingSearchScroll = useRef<string | null>(null);
  const pendingLocalSearchScroll = useRef<string | null>(null);

  const [checkingAll, setCheckingAll] = useState(false);
  const [loadingFolder, setLoadingFolder] = useState("");
  const emptySide = (): WorkbenchSideState => ({
    preview: null, loading: false, error: "", draft: "", editing: false, saving: false, saveError: "", notice: "", conflict: false,
  });
  const [workbench, setWorkbench] = useState<{
    relativePath: string;
    name: string;
    view: WorkbenchView;
    localEntry?: TreeEntry;
    remoteEntry?: Entry;
    scope: PreviewScope;
  } | null>(null);
  const [wbLocal, setWbLocal] = useState<WorkbenchSideState>(emptySide);
  const [wbRemote, setWbRemote] = useState<WorkbenchSideState>(emptySide);
  const [wbDiffLoading, setWbDiffLoading] = useState(false);
  const [wbDiffError, setWbDiffError] = useState("");
  const [wbDiffResult, setWbDiffResult] = useState<DiffResult | null>(null);
  const previewRequest = useRef(0);
  const [relocation, setRelocation] = useState<{ entry: Entry; mode: "rename" | "move"; value: string } | null>(null);
  const [relocationError, setRelocationError] = useState("");
  const [contextMenu, setContextMenu] = useState<ExplorerMenu | null>(null);
  const [creation, setCreation] = useState<{ side: "local" | "remote"; folder: TreeEntry | null; kind: "file" | "directory"; name: string } | null>(null);
  const [creationError, setCreationError] = useState("");
  const [downloadOnOpen, setDownloadOnOpen] = useState<boolean | "confirm">(savedTree?.downloadOnOpen ?? false);
  const [downloadedFile, setDownloadedFile] = useState<{ kind: "host"; hostId: string; path: string } | null>(null);
  const [downloadRequest, setDownloadRequest] = useState<{ entry: Entry; open: boolean; localPath: string } | null>(null);
  const refreshRequest = useRef(0);
  const [projectRemoteRoot, setProjectRemoteRoot] = useState<string | null>(savedTree?.remoteRoot ?? null);
  const [ignorePatterns, setIgnorePatterns] = useState<string[]>([]);
  const [transferStatus, setTransferStatus] = useState("");
  const [remoteIssue, setRemoteIssue] = useState<RemoteIssue | null>(null);
  const [remoteLoading, setRemoteLoading] = useState(false);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");
  const [activityLog, setActivityLog] = useState<LogEntry[]>([]);
  const [logOpen, setLogOpen] = useState(false);
  const logSeq = useRef(0);
  const logBodyRef = useRef<HTMLDivElement>(null);

  function addLog(level: LogEntry["level"], message: string): number {
    const id = ++logSeq.current;
    const entry: LogEntry = { id, time: formatLogTime(), level, message };
    setActivityLog((prev) => [...prev.slice(-99), entry]);
    return id;
  }

  function updateLog(id: number, level: LogEntry["level"], message?: string) {
    setActivityLog((prev) => prev.map((entry) => entry.id === id ? { ...entry, level, ...(message ? { message } : {}) } : entry));
  }

  useEffect(() => {
    if (logOpen && logBodyRef.current) {
      logBodyRef.current.scrollTop = logBodyRef.current.scrollHeight;
    }
  }, [logOpen, activityLog.length]);
  const effectiveProjectId = selectedProjectId || routeProjectId || undefined;
  const treeScope = remoteTreeScope(effectiveProjectId, threadId, profile);
  const hasWorkspace = !!(effectiveProjectId || threadId);
  const remoteBusy = busy || remoteLoading;
  const canTransfer = loadedTreeScope.current === treeScope && !!projectRemoteRoot && !remoteLoading;
  const workspaceScope = useMemo(() => ({
    ...(effectiveProjectId ? { projectId: effectiveProjectId } : {}),
    ...(threadId ? { threadId } : {}),
  }), [effectiveProjectId, threadId]);
  const listLocal = useCallback((path: string) => rpc.call("local_list", { ...workspaceScope, path }), [rpc, workspaceScope]);
  const invocation = {
    manual: true,
    ...workspaceScope,
    ...(profile ? { profile } : {}),
  };

  function browserPath(path = "") {
    if (!browserRootPath) throw new Error("Дождитесь загрузки корня сервера.");
    return explorerRemotePath(browserRootPath, path);
  }

  // Matches for both panes (EN <-> RU layout-aware)
  const matches = useMemo(() => treeMatches(treeEntries, searchText), [treeEntries, searchText]);
  const matchIndex = matches.length ? searchIndex % matches.length : 0;
  const activeMatchPath = matches[matchIndex]?.relativePath;

  const localMatches = useMemo(() => treeMatches(localEntries, localSearchText), [localEntries, localSearchText]);
  const localMatchIndex = localMatches.length ? localSearchIndex % localMatches.length : 0;
  const activeLocalMatchPath = localMatches[localMatchIndex]?.relativePath;

  // Flat visible rows for keyboard navigation & Shift range select (sorted by active sort spec)
  const sortedLocalEntries = useMemo(() => {
    const result: Record<string, TreeEntry[]> = {};
    for (const [folder, entries] of Object.entries(localEntries)) result[folder] = sortEntries(entries, sort);
    return result;
  }, [localEntries, sort]);
  const sortedRemoteEntries = useMemo(() => {
    const result: Record<string, Entry[]> = {};
    for (const [folder, entries] of Object.entries(treeEntries)) result[folder] = sortEntries(entries, sort);
    return result;
  }, [treeEntries, sort]);

  const flatLocalRows = useMemo(() => flattenTree(sortedLocalEntries, localViewRoot, localExpanded), [sortedLocalEntries, localViewRoot, localExpanded]);
  const flatRemoteRows = useMemo(() => flattenTree(sortedRemoteEntries, remoteViewRoot, expandedPaths), [sortedRemoteEntries, remoteViewRoot, expandedPaths]);

  // Relative prefix from browserRootPath (e.g. "/") to sftp.json remotePath (e.g. "/home/bitrix/www")
  const mappingPrefix = useMemo(
    () => remoteMappingPrefix(browserRootPath, projectRemoteRoot),
    [browserRootPath, projectRemoteRoot],
  );

  // Hybrid flattened tree rows (always anchored at local root <-> mapped remotePath)
  const hybridRows = useMemo(() => {
    const result: Array<{
      name: string;
      relativePath: string;
      type: "file" | "directory";
      local?: TreeEntry;
      remote?: Entry;
      side: "local" | "server" | "both";
      status: "same" | "changed" | "local" | "server" | "pending" | "unknown" | "ignored";
      depth: number;
      expanded: boolean;
    }> = [];
    const query = hybridSearchText.trim();
    const visit = (folder: string, depth: number) => {
      const remoteFolder = mapLocalToRemote(folder, mappingPrefix);
      const bothLoaded =
        remoteFolder !== null &&
        Object.prototype.hasOwnProperty.call(localEntries, folder) &&
        Object.prototype.hasOwnProperty.call(treeEntries, remoteFolder);
      const merged = mergeHybridEntries(
        localEntries[folder] ?? [],
        remoteFolder !== null ? (treeEntries[remoteFolder] ?? []) : [],
        folder,
        bothLoaded,
      );
      merged.sort((a, b) => {
        if (a.type !== b.type) return a.type === "directory" ? -1 : 1;
        const dir = sort.direction === "asc" ? 1 : -1;
        if (sort.key === "size") {
          const d = (a.local?.size ?? a.remote?.size ?? 0) - (b.local?.size ?? b.remote?.size ?? 0);
          if (d !== 0) return d * dir;
        } else if (sort.key === "mtime") {
          const d = (a.local?.mtime ?? a.remote?.mtime ?? 0) - (b.local?.mtime ?? b.remote?.mtime ?? 0);
          if (d !== 0) return d * dir;
        }
        return a.name.localeCompare(b.name) * dir;
      });
      for (const row of merged) {
        const isExpanded = row.type === "directory" && hybridExpanded.includes(row.relativePath);
        if (!query || highlightedParts(row.name, query).some((p) => p.match)) {
          result.push({ ...row, depth, expanded: isExpanded });
        }
        if (isExpanded) visit(row.relativePath, depth + 1);
      }
    };
    visit(hybridViewRoot, 0);
    return result;
  }, [localEntries, treeEntries, hybridViewRoot, hybridExpanded, hybridSearchText, sort, mappingPrefix]);

  function toggleSort(key: SortKey) {
    setSort((prev) => prev.key === key ? { key, direction: prev.direction === "asc" ? "desc" : "asc" } : { key, direction: "asc" });
  }

  function resolveGitStatus(relativePath: string): GitFileStatus | undefined {
    const clean = cleanRel(relativePath);
    if (gitStatuses[clean]) return gitStatuses[clean];
    const parts = clean.split("/");
    for (let i = parts.length - 1; i >= 1; i--) {
      const parent = parts.slice(0, i).join("/");
      if (gitStatuses[parent] === "ignored") return "ignored";
      if (gitStatuses[parent] === "untracked") return "untracked";
    }
    return undefined;
  }

  // Comparison status maps between loaded local & mapped remote folders
  const comparison = useMemo(() => {
    const localMap = new Map(Object.entries(localEntries));
    const remoteMap = new Map(Object.entries(treeEntries));
    return buildComparisonMaps(localMap, remoteMap, mappingPrefix, ignorePatterns);
  }, [localEntries, treeEntries, mappingPrefix, ignorePatterns]);

  useEffect(() => {
    setContextMenu(null); setCreation(null); setDownloadRequest(null); setDownloadedFile(null);
    setLoadingFolder(""); setTransferStatus(""); setSearchText(""); setSearchIndex(0);
    setRemoteSelection([]); setRemoteViewRoot("");
  }, [effectiveProjectId, threadId, profile]);

  useEffect(() => {
    setLocalEntries({}); setLocalExpanded([]); setLocalViewRoot(""); setLocalError("");
    setLocalSearchText(""); setLocalSearchIndex(0); setLocalSelection([]);
    localActivePath.current = null; localAnchorPath.current = null;
  }, [effectiveProjectId, threadId]);

  useLayoutEffect(() => {
    pendingSearchScroll.current = activeMatchPath ?? null;
    if (!activeMatchPath) return;
    const parents = ancestorFolders(activeMatchPath);
    setExpandedPaths((previous) => parents.every((path) => previous.includes(path)) ? previous : [...new Set([...previous, ...parents])]);
  }, [activeMatchPath]);

  useLayoutEffect(() => {
    const path = pendingSearchScroll.current;
    const list = treeList.current;
    const row = path ? treeRows.current.get(path) : undefined;
    if (!list || !row) return;
    const bounds = list.getBoundingClientRect();
    const target = row.getBoundingClientRect();
    list.scrollTo({ top: list.scrollTop + target.top - bounds.top - (bounds.height - target.height) / 2, behavior: window.matchMedia("(prefers-reduced-motion: reduce)").matches ? "auto" : "smooth" });
    pendingSearchScroll.current = null;
  }, [activeMatchPath, expandedPaths]);

  useLayoutEffect(() => {
    pendingLocalSearchScroll.current = activeLocalMatchPath ?? null;
    if (!activeLocalMatchPath) return;
    const parents = ancestorFolders(activeLocalMatchPath);
    setLocalExpanded((previous) => parents.every((path) => previous.includes(path)) ? previous : [...new Set([...previous, ...parents])]);
  }, [activeLocalMatchPath]);

  useLayoutEffect(() => {
    const path = pendingLocalSearchScroll.current;
    const list = localListRef.current;
    const row = path ? localRowsRef.current.get(path) : undefined;
    if (!list || !row) return;
    const bounds = list.getBoundingClientRect();
    const target = row.getBoundingClientRect();
    list.scrollTo({ top: list.scrollTop + target.top - bounds.top - (bounds.height - target.height) / 2, behavior: window.matchMedia("(prefers-reduced-motion: reduce)").matches ? "auto" : "smooth" });
    pendingLocalSearchScroll.current = null;
  }, [activeLocalMatchPath, localExpanded]);

  function stepSearch(direction: number) {
    if (matches.length) setSearchIndex((previous) => (previous % matches.length + direction + matches.length) % matches.length);
  }
  function stepLocalSearch(direction: number) {
    if (localMatches.length) setLocalSearchIndex((previous) => (previous % localMatches.length + direction + localMatches.length) % localMatches.length);
  }

  // Drag splitter handlers
  function startSplitDrag(event: React.PointerEvent<HTMLDivElement>) {
    event.preventDefault();
    draggingSplit.current = true;
    event.currentTarget.setPointerCapture(event.pointerId);
  }
  function moveSplitDrag(event: React.PointerEvent<HTMLDivElement>) {
    if (!draggingSplit.current || !panesContainer.current) return;
    const rect = panesContainer.current.getBoundingClientRect();
    if (rect.width <= 0) return;
    const next = Math.max(0.2, Math.min(0.8, (event.clientX - rect.left) / rect.width));
    setSplitRatio(next);
  }
  function endSplitDrag() {
    if (!draggingSplit.current) return;
    draggingSplit.current = false;
    storeSplitRatio(splitRatio);
  }

  useEffect(() => {
    if (previousVisit) return;
    let cancelled = false;
    void rpc.call("ui_state_get", {}).then((saved) => {
      if (cancelled) return;
      if (!routeProjectId && !lockedThreadId) setSelectedProjectId(saved.projectId ?? "");
      if (!lockedProjectId && !lockedThreadId) {
        setProfile(saved.profile ?? undefined);
        setCurrentPath(saved.path);
        previousBrowserRoot.current = saved.browserRoot;
        setBrowserRootPath(saved.browserRoot);
        setExpandedPaths(saved.expandedPaths);
      }
    }).catch((e) => { if (!cancelled) setError(String(e)); })
      .finally(() => { if (!cancelled) setUiStateReady(true); });
    return () => { cancelled = true; };
  }, [rpc, previousVisit, routeProjectId, lockedProjectId]);

  const selection = useMemo<ExplorerSelection>(() => ({
    projectId: effectiveProjectId ?? null,
    profile: profile ?? null,
    path: currentPath,
    browserRoot: browserRootPath,
    expandedPaths,
  }), [effectiveProjectId, profile, currentPath, browserRootPath, expandedPaths]);

  const isThreadTab = !!(lockedProjectId || lockedThreadId);
  useLayoutEffect(() => {
    if (!uiStateReady || isThreadTab) return;
    const tree = loadedTreeScope.current === treeScope && projectRemoteRoot
      ? { scope: treeScope, entries: treeEntries, remoteRoot: projectRemoteRoot, profiles, activeProfile, downloadOnOpen }
      : null;
    lastExplorerVisit = { selection, tree, projects };
  }, [uiStateReady, isThreadTab, selection, projects, treeScope, projectRemoteRoot, treeEntries, profiles, activeProfile, downloadOnOpen]);

  useEffect(() => {
    if (uiStateReady && !isThreadTab) void rpc.call("ui_state_set", selection).catch((e) => setError(String(e)));
  }, [rpc, uiStateReady, isThreadTab, selection]);

  useEffect(() => {
    let cancelled = false;
    setProjectsLoading(true);
    void sdk.projects.list({ includePersonal: true }).then((result) => {
      if (cancelled) return;
      setProjects(result.map((project) => ({ id: project.id, name: project.name })));
    }).catch((e) => { if (!cancelled) setError(String(e)); })
      .finally(() => { if (!cancelled) setProjectsLoading(false); });
    return () => { cancelled = true; };
  }, [sdk]);

  // Local folder loaders
  const readLocalFolder = useCallback(async (path = "") => {
    const result = await listLocal(path);
    return sortEntries(result.entries as TreeEntry[]);
  }, [listLocal]);

  const reloadLocal = useCallback(async (foldersToRefresh: string[] = [localViewRoot, ...localExpanded]) => {
    if (!hasWorkspace) return;
    const request = ++localRefreshRequest.current;
    const unique = [...new Set(["", ...foldersToRefresh])];
    setLocalLoadingRoot(true);
    setLocalError("");
    try {
      const results = await Promise.all(unique.map(async (folder) => {
        try { return [folder, await readLocalFolder(folder)] as const; }
        catch { return null; }
      }));
      if (request !== localRefreshRequest.current) return;
      const next = Object.fromEntries(results.filter((item): item is readonly [string, TreeEntry[]] => item !== null));
      setLocalEntries((prev) => ({ ...prev, ...next }));
    } catch (e) {
      if (request === localRefreshRequest.current) setLocalError(String(e));
    } finally {
      if (request === localRefreshRequest.current) setLocalLoadingRoot(false);
    }
  }, [hasWorkspace, localViewRoot, localExpanded, readLocalFolder]);

  const loadGitStatus = useCallback(async () => {
    if (!hasWorkspace) { setGitStatuses({}); return; }
    try {
      const result = await rpc.call("local_git_status", workspaceScope);
      setGitStatuses(result.statuses ?? {});
    } catch {
      setGitStatuses({});
    }
  }, [hasWorkspace, rpc, workspaceScope]);

  useEffect(() => {
    if (!uiStateReady || !hasWorkspace) return;
    void reloadLocal([""]);
    void loadGitStatus();
  }, [uiStateReady, hasWorkspace, effectiveProjectId, threadId]);

  async function toggleLocalFolder(entry: TreeEntry) {
    const path = cleanRel(entry.relativePath);
    if (localExpanded.includes(path)) {
      setLocalExpanded((prev) => prev.filter((item) => item !== path));
      return;
    }
    if (!Object.prototype.hasOwnProperty.call(localEntries, path)) {
      setLocalLoadingFolder(path);
      setLocalError("");
      try {
        const entries = await readLocalFolder(path);
        setLocalEntries((prev) => ({ ...prev, [path]: entries }));
      } catch (e) { setLocalError(String(e)); return; }
      finally { setLocalLoadingFolder((prev) => prev === path ? "" : prev); }
    }
    setLocalExpanded((prev) => prev.includes(path) ? prev : [...prev, path]);
  }

  async function navigateLocal(path: string) {
    const target = cleanRel(path);
    setLocalViewRoot(target);
    setLocalSelection([]);
    localActivePath.current = null;
    localAnchorPath.current = null;
    if (!Object.prototype.hasOwnProperty.call(localEntries, target)) {
      setLocalLoadingFolder(target);
      try {
        const entries = await readLocalFolder(target);
        setLocalEntries((prev) => ({ ...prev, [target]: entries }));
      } catch (e) { setLocalError(String(e)); }
      finally { setLocalLoadingFolder((prev) => prev === target ? "" : prev); }
    }
  }

  // Remote folder loaders
  async function readRemoteFolder(root: string, path = "") {
    const listing = await rpc.call("remote_list", { ...invocation, path: explorerRemotePath(root, path) }) as { rootPath: string; entries?: Entry[] };
    return { root: listing.rootPath, entries: sortEntries(listing.entries ?? []) };
  }

  async function readOpenRemoteFolders(root: string, paths: string[]) {
    const folders = await Promise.all(paths.map(async (path) => {
      try { return [path, (await readRemoteFolder(root, path)).entries] as const; }
      catch { return null; }
    }));
    return Object.fromEntries(folders.filter((folder) => folder !== null));
  }

  async function refresh() {
    const request = ++refreshRequest.current;
    setRemoteIssue(null);
    if (!hasWorkspace) { setTreeEntries({}); setProfiles([]); setProjectRemoteRoot(null); setRemoteLoading(false); return; }
    setRemoteLoading(true);
    try {
      const config = await rpc.call("explorer_config", invocation);
      if (request !== refreshRequest.current) return;
      if (config.status === "missing") {
        setRemoteIssue({ kind: "missing", configPath: config.configPath });
        setProjectRemoteRoot(null);
        setBrowserRootPath(null);
        previousBrowserRoot.current = null;
        setCurrentPath("");
        setRemoteViewRoot("");
        setTreeEntries({});
        setExpandedPaths([]);
        setProfiles([]);
        setProfile(undefined);
        return;
      }
      const remoteRoot = config.remotePath;
      if (!remoteRoot) throw new Error("В sftp.json не задан корень проекта.");
      const configuredRoot = config.rootPath ?? remoteRoot;
      const { root, entries } = await readRemoteFolder(configuredRoot);
      const rootChanged = previousBrowserRoot.current !== null ? previousBrowserRoot.current !== root : !!config.rootPath;
      const prefix = remoteMappingPrefix(root, remoteRoot);
      const openList = rootChanged ? [] : expandedPaths;
      const toFetch = prefix && !openList.includes(prefix) ? [...openList, prefix] : openList;
      const children = await readOpenRemoteFolders(root, toFetch);
      if (request !== refreshRequest.current) return;
      if (rootChanged) {
        setCurrentPath(""); setRemoteViewRoot(""); setSearchText(""); setSearchIndex(0);
      }
      setTreeEntries({ "": entries, ...children });
      setExpandedPaths(rootChanged ? [] : Object.keys(children).filter((p) => expandedPaths.includes(p)));
      setProfiles(config.profiles);
      setActiveProfile(config.active);
      if (!config.profiles.length) setProfile(undefined);
      else if (profile && !config.profiles.includes(profile)) setProfile(config.active || undefined);
      setDownloadOnOpen(config.downloadOnOpen);
      setIgnorePatterns(config.ignore ?? []);
      previousBrowserRoot.current = root;
      setBrowserRootPath(root);
      loadedTreeScope.current = treeScope;
      setProjectRemoteRoot(remoteRoot);
    } catch (e) { if (request === refreshRequest.current) { setProjectRemoteRoot(null); setRemoteIssue({ kind: "failed", message: String(e) }); } }
    finally { if (request === refreshRequest.current) setRemoteLoading(false); }
  }

  useEffect(() => {
    if (!uiStateReady || lastRequestedScope.current === treeScope) return;
    lastRequestedScope.current = treeScope;
    void refresh();
  }, [uiStateReady, treeScope]);

  function resetRemoteSelection() {
    ++refreshRequest.current;
    previousBrowserRoot.current = null;
    setBrowserRootPath(null);
    setProjectRemoteRoot(null);
    setCurrentPath("");
    setRemoteViewRoot("");
    setRemoteSelection([]);
    setTreeEntries({});
    setExpandedPaths([]);
  }

  function refreshAll() {
    setError("");
    void reloadLocal();
    void loadGitStatus();
    void refresh();
  }

  // remove old duplicate openDiff definition
  void 0;

  async function toggleHybridFolder(relativePath: string) {
    const target = cleanRel(relativePath);
    if (hybridExpanded.includes(target)) {
      setHybridExpanded((prev) => prev.filter((item) => item !== target));
      return;
    }
    const remoteTarget = mapLocalToRemote(target, mappingPrefix);
    const tasks: Promise<unknown>[] = [];
    if (!Object.prototype.hasOwnProperty.call(localEntries, target)) {
      tasks.push(readLocalFolder(target).then((entries) => setLocalEntries((prev) => ({ ...prev, [target]: entries }))).catch(() => setLocalEntries((prev) => ({ ...prev, [target]: [] }))));
    }
    if (browserRootPath && remoteTarget !== null && !Object.prototype.hasOwnProperty.call(treeEntries, remoteTarget)) {
      tasks.push(readRemoteFolder(browserRootPath, remoteTarget).then((res) => setTreeEntries((prev) => ({ ...prev, [remoteTarget]: res.entries }))).catch(() => setTreeEntries((prev) => ({ ...prev, [remoteTarget]: [] }))));
    }
    await Promise.all(tasks);
    setHybridExpanded((prev) => prev.includes(target) ? prev : [...prev, target]);
  }

  async function navigateHybrid(path: string) {
    const target = cleanRel(path);
    setHybridViewRoot(target);
    setHybridSelection([]);
    const remoteTarget = mapLocalToRemote(target, mappingPrefix);
    const tasks: Promise<unknown>[] = [];
    if (!Object.prototype.hasOwnProperty.call(localEntries, target)) {
      tasks.push(readLocalFolder(target).then((entries) => setLocalEntries((prev) => ({ ...prev, [target]: entries }))).catch(() => setLocalEntries((prev) => ({ ...prev, [target]: [] }))));
    }
    if (browserRootPath && remoteTarget !== null && !Object.prototype.hasOwnProperty.call(treeEntries, remoteTarget)) {
      tasks.push(readRemoteFolder(browserRootPath, remoteTarget).then((res) => setTreeEntries((prev) => ({ ...prev, [remoteTarget]: res.entries }))).catch(() => setTreeEntries((prev) => ({ ...prev, [remoteTarget]: [] }))));
    }
    await Promise.all(tasks);
  }

  // Check all: sync every open/expanded folder using the remotePath mapping prefix
  async function checkAllComparison() {
    if (!hasWorkspace || !browserRootPath || checkingAll) return;
    setCheckingAll(true);
    setError("");
    const logId = addLog("running", "Проверяю открытые папки (Check all)…");
    try {
      const localFolders = new Set<string>([localViewRoot, ...localExpanded, ...hybridExpanded]);
      for (const remoteFolder of [remoteViewRoot, ...expandedPaths]) {
        const mapped = mapRemoteToLocal(remoteFolder, mappingPrefix);
        if (mapped !== null) localFolders.add(mapped);
      }
      const missingLocal = [...localFolders].filter((folder) => !Object.prototype.hasOwnProperty.call(localEntries, folder));
      const missingRemote = [...localFolders]
        .map((folder) => mapLocalToRemote(folder, mappingPrefix))
        .filter((folder): folder is string => folder !== null && !Object.prototype.hasOwnProperty.call(treeEntries, folder));

      const [loadedLocal, loadedRemote] = await Promise.all([
        Promise.all(missingLocal.map(async (folder) => {
          try { return [folder, await readLocalFolder(folder)] as const; }
          catch { return [folder, []] as const; }
        })),
        Promise.all(missingRemote.map(async (folder) => {
          try { return [folder, (await readRemoteFolder(browserRootPath, folder)).entries] as const; }
          catch { return [folder, []] as const; }
        })),
      ]);
      if (loadedLocal.length) setLocalEntries((prev) => ({ ...prev, ...Object.fromEntries(loadedLocal) }));
      if (loadedRemote.length) setTreeEntries((prev) => ({ ...prev, ...Object.fromEntries(loadedRemote) }));
      setTransferStatus(`Проверено папок: ${localFolders.size}`);
      updateLog(logId, "ok", `Check all: проверено папок — ${localFolders.size}`);
    } catch (e) { setError(String(e)); updateLog(logId, "error", `Ошибка Check all: ${String(e)}`); }
    finally { setCheckingAll(false); }
  }

  async function recheckFolderPair(relPath: string, side: "local" | "remote" = "local") {
    const clean = normalizeComparisonPath(relPath);
    const localParent = side === "local"
      ? parentRelativePath(clean)
      : parentRelativePath(mapRemoteToLocal(clean, mappingPrefix) ?? "");
    const remoteParent = side === "remote"
      ? parentRelativePath(clean)
      : mapLocalToRemote(localParent, mappingPrefix);
    const tasks: Promise<unknown>[] = [];
    if (side === "local" || mapRemoteToLocal(clean, mappingPrefix) !== null) {
      tasks.push(
        readLocalFolder(localParent).then((entries) => setLocalEntries((prev) => ({ ...prev, [localParent]: entries }))).catch(() => undefined),
      );
    }
    if (browserRootPath && remoteParent !== null) {
      tasks.push(
        readRemoteFolder(browserRootPath, remoteParent).then((res) => setTreeEntries((prev) => ({ ...prev, [remoteParent]: res.entries }))).catch(() => undefined),
      );
    }
    await Promise.all(tasks);
  }

  async function toggleFolder(entry: Entry) {
    const request = refreshRequest.current;
    const path = cleanRel(entry.relativePath);
    setCurrentPath(path);
    if (expandedPaths.includes(path)) {
      setExpandedPaths((paths) => paths.filter((item) => item !== path));
      setCurrentPath(parentRelativePath(path));
      return;
    }
    if (!Object.prototype.hasOwnProperty.call(treeEntries, path)) {
      setLoadingFolder(path);
      setError("");
      try {
        const result = await readRemoteFolder(browserPath(), path);
        if (request !== refreshRequest.current) return;
        setTreeEntries((previous) => ({ ...previous, [path]: result.entries }));
      } catch (e) { if (request === refreshRequest.current) setError(String(e)); return; }
      finally { setLoadingFolder((previous) => previous === path ? "" : previous); }
    }
    setExpandedPaths((paths) => paths.includes(path) ? paths : [...paths, path]);
  }

  async function navigateRemote(path: string) {
    const target = cleanRel(path);
    setRemoteViewRoot(target);
    setCurrentPath(target);
    setRemoteSelection([]);
    remoteActivePath.current = null;
    remoteAnchorPath.current = null;
    if (browserRootPath && !Object.prototype.hasOwnProperty.call(treeEntries, target)) {
      setLoadingFolder(target);
      try {
        const result = await readRemoteFolder(browserRootPath, target);
        setTreeEntries((prev) => ({ ...prev, [target]: result.entries }));
      } catch (e) { setError(String(e)); }
      finally { setLoadingFolder((prev) => prev === target ? "" : prev); }
    }
  }

  const localRefreshShortcut = useRightCtrlRefresh(localListRef, () => void reloadLocal());
  const remoteRefreshShortcut = useRightCtrlRefresh(treeList, () => void refresh());

  function selectLocalRow(path: string, keys: { shiftKey: boolean; ctrlKey: boolean; metaKey: boolean }) {
    localActivePath.current = path;
    if (keys.shiftKey && localAnchorPath.current !== null) {
      setLocalSelection(rangeSelectPaths(flatLocalRows, localAnchorPath.current, path));
      return;
    }
    localAnchorPath.current = path;
    setLocalSelection((prev) => keys.ctrlKey || keys.metaKey
      ? (prev.includes(path) ? prev.filter((item) => item !== path) : [...prev, path])
      : [path]);
  }

  function selectRemoteRow(path: string, keys: { shiftKey: boolean; ctrlKey: boolean; metaKey: boolean }) {
    remoteActivePath.current = path;
    if (keys.shiftKey && remoteAnchorPath.current !== null) {
      setRemoteSelection(rangeSelectPaths(flatRemoteRows, remoteAnchorPath.current, path));
      return;
    }
    remoteAnchorPath.current = path;
    setRemoteSelection((prev) => keys.ctrlKey || keys.metaKey
      ? (prev.includes(path) ? prev.filter((item) => item !== path) : [...prev, path])
      : [path]);
  }

  function beginDownload(entry: Entry, open = false) {
    if (projectRemoteRoot && !isMappedRemotePath(projectRemoteRoot, entry.path)) {
      setDownloadRequest({ entry, open, localPath: entry.name });
    } else {
      downloadRemote(entry, open);
    }
  }

  function downloadRemote(entry: Entry, open: boolean, localPath?: string) {
    if (entry.type === "directory") void downloadDirectory(entry, localPath);
    else void download(entry, open, localPath);
  }

  function showTransfer(result: TransferResult, direction: "upload" | "download") {
    const report = result.report;
    if (!report) return;
    const counts = [direction === "upload" ? `Файлов загружено: ${report.uploaded}` : `Файлов скачано: ${report.downloaded}`];
    if (result.emptyFolders) counts.push(`Пустых папок перенесено: ${result.emptyFolders}`);
    if (report.conflicts.length) counts.push(`Конфликтов: ${report.conflicts.length}`);
    if (report.skipped) counts.push(`Пропущено: ${report.skipped}`);
    if (result.truncated) counts.push("Достигнут предел операции");
    setTransferStatus(counts.join(" · "));
    if (report.errors.length) setError((report.displayErrors ?? report.errors).join("\n"));
  }

  async function downloadDirectory(entry: Entry, localPath?: string) {
    setBusy(true); setError("");
    setDownloadedFile(null); setTransferStatus("");
    const logId = addLog("running", `Скачиваю папку: ${entry.path}`);
    try {
      const result = await rpc.call("folder_download", { ...invocation, path: entry.path, ...(localPath ? { localPath } : {}) });
      showTransfer(result, "download");
      updateLog(logId, "ok", `Скачана папка: ${entry.name}`);
    } catch (e) { setError(String(e)); updateLog(logId, "error", `Ошибка скачивания ${entry.name}: ${String(e)}`); }
    finally { void reloadLocal(); setBusy(false); }
  }

  async function loadWorkbenchSide(
    side: "local" | "remote",
    relPath: string,
    remotePath: string | undefined,
    scope: PreviewScope,
    request: number,
    preferEdit: boolean,
  ) {
    const setSide = side === "local" ? setWbLocal : setWbRemote;
    setSide((prev) => ({ ...prev, loading: true, error: "", saveError: "", conflict: false, notice: "" }));
    try {
      const result = side === "local"
        ? await rpc.call("local_preview", { ...scope, path: relPath })
        : await rpc.call("file_preview", { ...scope, path: remotePath! });
      if (request !== previewRequest.current) return;
      const savedDraft = getDirtyDraft(treeScope, side, relPath);
      const restore = savedDraft !== undefined && result.kind === "text" && savedDraft.content !== result.content;
      if (!restore && savedDraft !== undefined) clearDirtyDraft(treeScope, side, relPath);
      setSide({
        preview: result,
        loading: false,
        error: "",
        draft: restore ? savedDraft.content : result.content,
        editing: restore || (preferEdit && result.kind === "text" && !!result.sha256),
        saving: false,
        saveError: "",
        notice: restore ? "Восстановлен несохранённый черновик" : "",
        conflict: false,
      });
    } catch (e) {
      if (request === previewRequest.current) {
        setSide((prev) => ({ ...prev, loading: false, error: String(e) }));
      }
    }
  }

  async function computeWorkbenchDiff(relPath: string, remotePath: string, scope: PreviewScope, request: number) {
    setWbDiffLoading(true);
    setWbDiffError("");
    setWbDiffResult(null);
    try {
      const [localRes, remoteRes] = await Promise.all([
        rpc.call("local_preview", { ...scope, path: relPath }),
        rpc.call("file_preview", { ...scope, path: remotePath }),
      ]);
      if (request !== previewRequest.current) return;
      if (localRes.kind !== "text" || remoteRes.kind !== "text") {
        setWbDiffError("Diff доступен только для текстовых файлов.");
        return;
      }
      const localDraft = getDirtyDraft(treeScope, "local", relPath)?.content ?? localRes.content;
      const remoteDraft = getDirtyDraft(treeScope, "remote", relPath)?.content ?? remoteRes.content;
      setWbDiffResult(computeLineDiff(localDraft, remoteDraft));
    } catch (e) {
      if (request === previewRequest.current) setWbDiffError(String(e));
    } finally {
      if (request === previewRequest.current) setWbDiffLoading(false);
    }
  }

  function mappedRemoteFullPath(localRel: string): string | undefined {
    const base = projectRemoteRoot ?? browserRootPath;
    if (!base) return undefined;
    return explorerRemotePath(base, localRel);
  }

  async function openPreview(target: PreviewTarget, edit = false, scope: PreviewScope = target.side === "local" ? workspaceScope : invocation) {
    const { side, entry } = target;
    const rawRel = cleanRel(entry.relativePath);
    const rel = side === "remote" ? (mapRemoteToLocal(rawRel, mappingPrefix) ?? rawRel) : rawRel;
    if (side === "remote") setCurrentPath(parentRelativePath(rawRel));
    const request = ++previewRequest.current;
    const remotePath = side === "remote" ? entry.path : mappedRemoteFullPath(rel);
    setWorkbench({
      relativePath: rel,
      name: entry.name,
      view: side,
      localEntry: side === "local" ? entry : undefined,
      remoteEntry: side === "remote" ? entry : undefined,
      scope,
    });
    setWbLocal(emptySide());
    setWbRemote(emptySide());
    setWbDiffError("");
    setWbDiffResult(null);
    await loadWorkbenchSide(side, rel, remotePath, scope, request, edit);
  }

  async function openDiff(relativePath: string, name: string, localEntry?: TreeEntry, remoteEntry?: Entry) {
    if (!browserRootPath && !projectRemoteRoot) { setError("Дождитесь загрузки корня сервера."); return; }
    const rawRel = cleanRel(relativePath);
    const rel = remoteEntry && !localEntry ? (mapRemoteToLocal(rawRel, mappingPrefix) ?? rawRel) : rawRel;
    const remotePath = remoteEntry?.path ?? mappedRemoteFullPath(rel);
    if (!remotePath) { setError("Путь вне remotePath."); return; }
    const request = ++previewRequest.current;
    setWorkbench({
      relativePath: rel,
      name,
      view: "diff",
      localEntry,
      remoteEntry,
      scope: invocation,
    });
    setWbLocal(emptySide());
    setWbRemote(emptySide());
    await computeWorkbenchDiff(rel, remotePath, invocation, request);
  }

  function changeWorkbenchView(nextView: WorkbenchView) {
    if (!workbench) return;
    const { relativePath, remoteEntry, scope } = workbench;
    setWorkbench((prev) => prev ? { ...prev, view: nextView } : null);
    const remotePath = remoteEntry?.path ?? mappedRemoteFullPath(relativePath);
    const request = previewRequest.current;
    if (nextView === "local" && !wbLocal.preview && !wbLocal.loading) {
      void loadWorkbenchSide("local", relativePath, remotePath, scope, request, false);
    } else if (nextView === "remote" && !wbRemote.preview && !wbRemote.loading && remotePath) {
      void loadWorkbenchSide("remote", relativePath, remotePath, invocation, request, false);
    } else if (nextView === "diff" && remotePath) {
      void computeWorkbenchDiff(relativePath, remotePath, invocation, request);
    }
  }

  function closePreview() {
    if (wbLocal.saving || wbRemote.saving) return;
    previewRequest.current++;
    setWorkbench(null);
  }

  function startWorkbenchEdit(side: "local" | "remote") {
    const setSide = side === "local" ? setWbLocal : setWbRemote;
    setSide((prev) => prev.preview ? { ...prev, editing: true, draft: prev.draft || prev.preview.content } : prev);
  }

  function changeWorkbenchDraft(side: "local" | "remote", value: string) {
    if (!workbench) return;
    const setSide = side === "local" ? setWbLocal : setWbRemote;
    setSide((prev) => {
      if (prev.preview && value !== prev.preview.content) {
        setDirtyDraft({ scope: treeScope, side, path: workbench.relativePath, content: value });
      } else {
        clearDirtyDraft(treeScope, side, workbench.relativePath);
      }
      return { ...prev, draft: value, notice: "", saveError: "" };
    });
  }

  async function saveWorkbench(side: "local" | "remote", overwrite = false) {
    if (!workbench) return;
    const sideState = side === "local" ? wbLocal : wbRemote;
    const setSide = side === "local" ? setWbLocal : setWbRemote;
    const isDirty = !!sideState.preview && sideState.editing && sideState.draft !== sideState.preview.content;
    if (!sideState.preview?.sha256 || !sideState.editing || sideState.saving || !isDirty) return;
    setSide((prev) => ({ ...prev, saving: true, saveError: "", notice: "" }));
    try {
      const targetRemotePath = workbench.remoteEntry?.path ?? mappedRemoteFullPath(workbench.relativePath) ?? sideState.preview.path;
      const input = { ...invocation, content: sideState.draft, expectedSha256: sideState.preview.sha256, overwrite };
      const result = side === "local"
        ? await rpc.call("local_save", { ...input, path: workbench.relativePath })
        : await rpc.call("file_save", { ...input, path: targetRemotePath });
      addLog("ok", `Сохранено ${side === "local" ? "локально" : "на сервере"}: ${workbench.relativePath}`);
      clearDirtyDraft(treeScope, side, workbench.relativePath);
      setSide((prev) => ({
        ...prev,
        preview: prev.preview ? { ...prev.preview, content: prev.draft, size: result.size, sha256: result.sha256 } : null,
        saving: false,
        conflict: false,
        notice: result.warning ?? (side === "local" ? "Сохранено локально" : "Сохранено на сервере"),
      }));
      if (side === "remote") {
        setTreeEntries((previous) => Object.fromEntries(Object.entries(previous).map(([folder, entries]) => [folder, entries.map((item) => item.path === targetRemotePath ? { ...item, size: result.size } : item)])));
      } else {
        setLocalEntries((previous) => Object.fromEntries(Object.entries(previous).map(([folder, entries]) => [folder, entries.map((item) => cleanRel(item.relativePath) === workbench.relativePath ? { ...item, size: result.size } : item)])));
      }
    } catch (e) {
      if (String(e).includes(`editor_${side}_changed`)) setSide((prev) => ({ ...prev, saving: false, conflict: true }));
      else setSide((prev) => ({ ...prev, saving: false, saveError: String(e) }));
    }
  }

  async function download(entry: Entry, confirmOpen: boolean, localPath?: string) {
    if (entry.type !== "file") return;
    if (confirmOpen && downloadOnOpen === "confirm" && !window.confirm(`Скачать ${entry.name} с сервера?`)) return;
    setBusy(true); setError("");
    setDownloadedFile(null); setTransferStatus("");
    const logId = addLog("running", `Скачиваю файл: ${entry.path}`);
    try {
      const result = await rpc.call("file_download", { ...invocation, path: entry.path, ...(localPath ? { localPath } : {}) }) as TransferResult;
      if (!result.fileTarget) throw new Error("Файл скачан, но путь для открытия недоступен.");
      setDownloadedFile(result.fileTarget);
      updateLog(logId, "ok", `Скачан файл: ${entry.name}`);
      if (confirmOpen) {
        closePreview();
        const options = { target: result.fileTarget, location: null };
        if (!navigate.experimental_openFilePreview(options) && !navigate.experimental_openFileExternally(options)) {
          throw new Error(`Файл скачан в ${result.localPath}, но открыть его автоматически не удалось. Используйте ссылку на скачанный файл.`);
        }
      }
    }
    catch (e) { setError(String(e)); updateLog(logId, "error", `Ошибка скачивания ${entry.name}: ${String(e)}`); }
    finally { void reloadLocal(); setBusy(false); }
  }

  async function transferLocal(entry: TreeEntry, direction: "upload" | "download") {
    const directory = entry.type === "directory";
    if (direction === "download" && !window.confirm(directory
      ? `Скачать «${entry.name}» с сервера? Совпадающие файлы в локальной папке будут заменены.`
      : `Заменить локальный файл «${entry.name}» версией с сервера?`)) return;
    const input = { ...invocation, kind: entry.type, path: entry.relativePath, direction };
    setBusy(true); setError(""); setDownloadedFile(null); setTransferStatus("");
    const logId = addLog("running", `${direction === "upload" ? "Загружаю на сервер" : "Скачиваю с сервера"}: ${entry.relativePath}`);
    try {
      let result: TransferResult;
      try { result = await rpc.call("local_transfer", input); }
      catch (error) {
        if (directory || direction !== "upload" || !/remote_changed_since_last_sync|remote_exists_without_baseline/.test(String(error))) throw error;
        if (!window.confirm(`«${entry.name}» уже существует на сервере или изменился после синхронизации. Перезаписать серверную версию?`)) {
          updateLog(logId, "ok", `Отменено пользователем: ${entry.relativePath}`);
          return;
        }
        result = await rpc.call("local_transfer", { ...input, resolution: "overwrite" });
      }
      showTransfer(result, direction);
      updateLog(logId, "ok", `${direction === "upload" ? "Загружено" : "Скачано"}: ${entry.relativePath}`);
    } catch (error) { setError(String(error)); updateLog(logId, "error", `Ошибка ${direction === "upload" ? "загрузки" : "скачивания"} ${entry.relativePath}: ${String(error)}`); }
    finally {
      if (direction === "download") void reloadLocal();
      else if (browserRootPath) await reloadRemoteTree(browserRootPath);
      setBusy(false);
    }
  }

  async function transferLocalBatch(entries: TreeEntry[], direction: "upload" | "download") {
    if (!entries.length) return;
    if (entries.length === 1) { await transferLocal(entries[0]!, direction); return; }
    if (direction === "download" && !window.confirm(`Скачать выбранные элементы (${entries.length}) с сервера? Совпадающие локальные файлы будут заменены.`)) return;
    setBusy(true); setError(""); setDownloadedFile(null); setTransferStatus("");
    let done = 0;
    const errors: string[] = [];
    const logId = addLog("running", `${direction === "upload" ? "Пакетная загрузка" : "Пакетное скачивание"}: ${entries.length} шт.`);
    try {
      for (const entry of entries) {
        const input = { ...invocation, kind: entry.type, path: entry.relativePath, direction };
        try {
          try { await rpc.call("local_transfer", input); }
          catch (err) {
            if (entry.type === "directory" || direction !== "upload" || !/remote_changed_since_last_sync|remote_exists_without_baseline/.test(String(err))) throw err;
            await rpc.call("local_transfer", { ...input, resolution: "overwrite" });
          }
          done++;
        } catch (err) {
          errors.push(`${entry.name}: ${String(err)}`);
        }
      }
      setTransferStatus(`${direction === "upload" ? "Загружено" : "Скачано"}: ${done}/${entries.length}`);
      updateLog(logId, errors.length ? "error" : "ok", `${direction === "upload" ? "Загружено" : "Скачано"}: ${done}/${entries.length}`);
      if (errors.length) setError(errors.join("\n"));
    } finally {
      if (direction === "download") void reloadLocal();
      else if (browserRootPath) await reloadRemoteTree(browserRootPath);
      setBusy(false);
    }
  }

  async function reloadRemoteTree(root: string, paths = expandedPaths) {
    try {
      const [{ entries }, children] = await Promise.all([readRemoteFolder(root), readOpenRemoteFolders(root, paths)]);
      setTreeEntries({ "": entries, ...children });
      setExpandedPaths(Object.keys(children));
    } catch (failure) { setError((previous) => previous || String(failure)); }
  }

  async function uploadSelected(file?: File) {
    if (!file) return;
    setBusy(true); setError("");
    const logId = addLog("running", `Загружаю файл: ${file.name}`);
    try {
      if (file.size > 20 * 1024 * 1024) throw new Error("Максимальный размер файла — 20 МБ.");
      const bytes = new Uint8Array(await file.arrayBuffer());
      let binary = "";
      for (let start = 0; start < bytes.length; start += 0x8000) binary += String.fromCharCode(...bytes.subarray(start, start + 0x8000));
      const contentBase64 = btoa(binary);
      const path = [currentPath, file.name].filter(Boolean).join("/");
      const remotePath = browserPath(path);
      try { await rpc.call("file_upload_content", { ...invocation, path, remotePath, contentBase64 }); }
      catch (conflict) {
        if (!String(conflict).includes("remote_") && !String(conflict).toLowerCase().includes("conflict")) throw conflict;
        if (!window.confirm(`${file.name} уже существует на сервере или менялся после синхронизации. Перезаписать удалённую версию?`)) {
          updateLog(logId, "ok", `Отменено: ${file.name}`);
          return;
        }
        await rpc.call("file_upload_content", { ...invocation, path, remotePath, contentBase64, resolution: "overwrite" });
      }
      updateLog(logId, "ok", `Загружен файл: ${remotePath}`);
      await refresh();
    } catch (e) { setError(String(e)); updateLog(logId, "error", `Ошибка загрузки ${file.name}: ${String(e)}`); }
    finally { setBusy(false); }
  }

  async function removeRemote(entry: Entry) {
    if (!window.confirm(`Удалить ${entry.name}${entry.type === "directory" ? " и всё содержимое" : ""} с сервера?`)) return;
    setBusy(true); setError("");
    const logId = addLog("running", `Удаляю с сервера: ${entry.path}`);
    try {
      await rpc.call("remote_delete", { ...invocation, path: entry.path });
      updateLog(logId, "ok", `Удалено: ${entry.path}`);
      await refresh();
    }
    catch (e) { setError(String(e)); updateLog(logId, "error", `Ошибка удаления ${entry.path}: ${String(e)}`); }
    finally { setBusy(false); }
  }

  function beginRelocation(entry: Entry, mode: "rename" | "move") {
    setRelocationError("");
    setRelocation({ entry, mode, value: mode === "rename" ? entry.name : entry.relativePath.split("/").slice(0, -1).join("/") || "." });
  }

  async function submitRelocation() {
    if (!relocation || busy) return;
    const { entry, mode, value } = relocation;
    if (!value.trim()) { setRelocationError("Заполните поле."); return; }
    setBusy(true); setRelocationError("");
    try {
      const result = (mode === "rename"
        ? await rpc.call("remote_rename", { ...invocation, path: entry.path, name: value })
        : await rpc.call("remote_move", { ...invocation, path: entry.path, targetPath: browserPath(`${value.replace(/\/+$/, "")}/${entry.name}`) })) as { warning?: string };
      setRelocation(null);
      const source = cleanRel(entry.relativePath);
      const insideSource = (path: string) => path === source || path.startsWith(source + "/");
      const remaining = expandedPaths.filter((path) => !insideSource(path));
      setExpandedPaths(remaining);
      if (insideSource(currentPath)) setCurrentPath("");
      if (browserRootPath) await reloadRemoteTree(browserRootPath, remaining);
      if (result.warning) setError(result.warning);
    } catch (e) { setRelocationError(String(e)); setError(String(e)); }
    finally { setBusy(false); }
  }

  function beginCreation(side: "local" | "remote", folder: TreeEntry | null, kind: "file" | "directory") {
    setCreationError("");
    setCreation({ side, folder, kind, name: "" });
  }

  async function submitCreation() {
    if (!creation || busy) return;
    if (!creation.name.trim()) { setCreationError("Укажите имя."); return; }
    setBusy(true); setCreationError("");
    try {
      if (creation.side === "local") {
        const path = creation.folder?.relativePath ?? localViewRoot;
        await rpc.call("local_create", { ...invocation, parentPath: path, name: creation.name, kind: creation.kind });
        const normalized = cleanRel(path);
        if (normalized) setLocalExpanded((prev) => prev.includes(normalized) ? prev : [...prev, normalized]);
        const entries = await readLocalFolder(normalized);
        setLocalEntries((prev) => ({ ...prev, [normalized]: entries }));
        setCreation(null);
        return;
      }
      await rpc.call("remote_create", { ...invocation, parentPath: browserPath(creation.folder?.path ?? remoteViewRoot), name: creation.name, kind: creation.kind });
      const parent = cleanRel(creation.folder?.relativePath ?? remoteViewRoot);
      setCreation(null);
      if (parent) setExpandedPaths((paths) => paths.includes(parent) ? paths : [...paths, parent]);
      const result = await rpc.call("remote_list", { ...invocation, path: browserPath(parent) }) as { entries?: Entry[] };
      setTreeEntries((previous) => ({ ...previous, [parent]: sortEntries(result.entries ?? []) }));
    } catch (e) { setCreationError(String(e)); }
    finally { setBusy(false); }
  }

  function copyPath(value: string) {
    void experimental_copyToClipboard({ text: value || "." }).then(() => {
      setTransferStatus(`Скопировано: ${value || "."}`);
    }).catch(() => {
      setError("Не удалось скопировать путь.");
    });
  }

  function selectedLocalEntries(): TreeEntry[] {
    const byPath = new Map(flatLocalRows.map((row) => [row.path, row.entry]));
    return localSelection.map((path) => byPath.get(path)).filter((entry): entry is TreeEntry => !!entry);
  }

  function menuActions(menu: ExplorerMenu): MenuAction[] {
    const actions: MenuAction[] = [];
    const { entry } = menu;
    if (!entry || entry.type === "directory") {
      const targetRoot = menu.side === "local" ? localViewRoot : (currentPath || remoteViewRoot);
      const folder = entry ?? (targetRoot ? { path: targetRoot, relativePath: targetRoot, name: targetRoot.split("/").pop()!, type: "directory" as const } : null);
      actions.push(
        { label: "Новый файл", run: () => beginCreation(menu.side, folder, "file") },
        { label: "Новая папка", run: () => beginCreation(menu.side, folder, "directory") },
      );
    }
    if (menu.side === "local") {
      const target = menu.entry;
      const batch = target && localSelection.includes(cleanRel(target.relativePath)) && localSelection.length > 1
        ? selectedLocalEntries()
        : target ? [target] : [];
      if (target?.type === "file") {
        actions.push(
          { label: "Просмотр", run: () => void openPreview({ side: "local", entry: target }) },
          { label: "Редактировать", run: () => void openPreview({ side: "local", entry: target }, true) },
        );
        if (canTransfer) {
          actions.push({ label: "Сравнить с сервером (Diff)", run: () => void openDiff(target.relativePath, target.name, target) });
        }
      }
      if (batch.length && canTransfer) {
        const label = batch.length > 1 ? `выбранные (${batch.length})` : (batch[0]!.type === "directory" ? "папку" : "файл");
        actions.push(
          { label: `Загрузить ${label} на сервер`, run: () => void transferLocalBatch(batch, "upload") },
          { label: `Скачать ${label} с сервера`, run: () => void transferLocalBatch(batch, "download") },
        );
      }
      if (target) {
        actions.push(
          { label: "Копировать относительный путь", run: () => copyPath(cleanRel(target.relativePath)) },
          { label: "Копировать путь", run: () => copyPath(target.path) },
        );
      }
      return actions;
    }
    if (menu.entry) {
      const target = menu.entry;
      actions.push(
        { label: "Переименовать", run: () => beginRelocation(target, "rename") },
        { label: "Переместить", run: () => beginRelocation(target, "move") },
      );
      if (target.type === "directory") {
        actions.push(
          { label: "Скачать папку", run: () => beginDownload(target) },
          { label: "Удалить папку", run: () => void removeRemote(target) },
        );
      } else {
        actions.push(
          { label: "Просмотр", run: () => void openPreview({ side: "remote", entry: target }) },
          { label: "Редактировать", run: () => void openPreview({ side: "remote", entry: target }, true) },
          { label: "Сравнить с локальным (Diff)", run: () => void openDiff(target.relativePath, target.name, undefined, target) },
          { label: "Скачать файл", run: () => beginDownload(target) },
          { label: "Открыть локально", run: () => beginDownload(target, true) },
          { label: "Удалить", run: () => void removeRemote(target) },
        );
      }
      actions.push(
        { label: "Копировать относительный путь", run: () => copyPath(cleanRel(target.relativePath)) },
        { label: "Копировать путь", run: () => copyPath(target.path) },
      );
    }
    return actions;
  }

  function renderLocalRows(): React.ReactNode {
    return flatLocalRows.map((row) => {
      const { entry, depth, expanded, path } = row;
      const isDirectory = entry.type === "directory";
      const isLoading = localLoadingFolder === path;
      const isSelected = localSelection.includes(path);
      const status = comparison.local.get(normalizeComparisonPath(entry.relativePath));
      const ignored = status === "ignored" || isIgnoredByConfig(entry.relativePath, ignorePatterns);
      return (
        <FileTreeRow
          key={entry.relativePath}
          entry={entry}
          depth={depth}
          expanded={expanded}
          loading={isLoading}
          disabled={busy}
          menuDisabled={busy}
          selected={isSelected}
          comparisonStatus={ignored ? "ignored" : status}
          gitStatus={ignored ? undefined : resolveGitStatus(entry.relativePath)}
          onCheckStatus={() => void recheckFolderPair(entry.relativePath)}
          rowRef={(node) => { if (node) localRowsRef.current.set(entry.relativePath, node); else localRowsRef.current.delete(entry.relativePath); }}
          className={`${entry.relativePath === activeLocalMatchPath ? "sftp-search-active" : ""}${ignored ? " sftp-row-ignored" : ""}`}
          label={highlightedParts(entry.name, localSearchText).map((part, index) => part.match ? <mark key={index}>{part.text}</mark> : <Fragment key={index}>{part.text}</Fragment>)}
          onSelect={(event) => selectLocalRow(path, event)}
          onToggle={() => void toggleLocalFolder(entry)}
          onOpen={() => isDirectory ? void toggleLocalFolder(entry) : void openPreview({ side: "local", entry })}
          onMenu={(position) => setContextMenu({ ...position, side: "local", entry })}
        />
      );
    });
  }

  function renderRemoteRows(): React.ReactNode {
    return flatRemoteRows.map((row) => {
      const { entry, depth, expanded, path } = row;
      const isDirectory = entry.type === "directory";
      const isLoading = loadingFolder === path;
      const isSelected = remoteSelection.includes(path);
      const status = comparison.remote.get(normalizeComparisonPath(entry.relativePath));
      const isMappedRoot = mappingPrefix !== null && mappingPrefix !== "" && path === mappingPrefix;
      const isMappedAncestor = mappingPrefix !== null && mappingPrefix !== "" && mappingPrefix.startsWith(`${path}/`);
      const isMappedInside = mappingPrefix !== null && (mappingPrefix === "" || path.startsWith(`${mappingPrefix}/`));
      const mappingClass = isMappedRoot
        ? " sftp-row-mapped-root"
        : isMappedAncestor
          ? " sftp-row-mapped-ancestor"
          : !isMappedInside && mappingPrefix !== null
            ? " sftp-row-unmapped"
            : "";
      return (
        <FileTreeRow
          key={entry.path}
          entry={entry}
          depth={depth}
          expanded={expanded}
          loading={isLoading}
          disabled={remoteBusy || !canTransfer}
          menuDisabled={remoteBusy || !canTransfer}
          selected={isSelected}
          comparisonStatus={status}
          onCheckStatus={() => void recheckFolderPair(entry.relativePath, "remote")}
          rowRef={(node) => { if (node) treeRows.current.set(entry.relativePath, node); else treeRows.current.delete(entry.relativePath); }}
          className={`${isDirectory && path === currentPath ? "is-current" : ""}${entry.relativePath === activeMatchPath ? " sftp-search-active" : ""}${mappingClass}`}
          label={highlightedParts(entry.name, searchText).map((part, index) => part.match ? <mark key={index}>{part.text}</mark> : <Fragment key={index}>{part.text}</Fragment>)}
          onSelect={(event) => selectRemoteRow(path, event)}
          onToggle={() => void toggleFolder(entry)}
          onOpen={() => isDirectory ? void toggleFolder(entry) : void openPreview({ side: "remote", entry })}
          onMenu={(position) => setContextMenu({ ...position, side: "remote", entry })}
        />
      );
    });
  }

  return <main className="sftp-explorer" onKeyDown={(event) => {
    if ((event.ctrlKey || event.metaKey) && event.key.toLowerCase() === "f" && !(event.target as HTMLElement).closest("[role=dialog]")) {
      const inLocal = (event.target as HTMLElement).closest("[data-pane='local']") !== null;
      const targetInput = inLocal ? localSearchInput.current : searchInput.current ?? localSearchInput.current;
      if (targetInput) {
        event.preventDefault(); event.stopPropagation();
        targetInput.focus(); targetInput.select();
      }
    }
  }}>
    <header className="sftp-header">
      <h1>SFTP Explorer</h1>
      <div className="sftp-toolbar">
        <div className="sftp-toolbar-selects">
          <BbSelect
            ariaLabel="Проект"
            value={effectiveProjectId ?? ""}
            disabled={projectsLoading || !uiStateReady || busy}
            options={[{ value: "", label: "Выбрать проект…" }, ...projects.map((project) => ({ value: project.id, label: project.name }))]}
            onChange={(projectId) => {
              if ((projectId || routeProjectId || "") === (effectiveProjectId ?? "")) return;
              resetRemoteSelection();
              setSelectedProjectId(projectId);
              setProfile(undefined);
              setProfiles([]);
            }}
          />
          {profiles.length > 1 && <BbSelect ariaLabel="Профиль" value={profile ?? activeProfile} disabled={remoteBusy} options={profiles.map((name) => ({ value: name, label: name }))} onChange={(name) => {
            if (name === (profile ?? activeProfile)) return;
            resetRemoteSelection();
            setProfile(name);
          }} />}
        </div>
        <div className="sftp-toolbar-actions">
          <div className="sftp-sort-group" role="group" aria-label="Сортировка">
            {([["name", "Имя"], ["size", "Размер"], ["mtime", "Дата"]] as const).map(([key, label]) => (
              <button
                key={key}
                type="button"
                className={`sftp-toolbar-button sftp-toolbar-pill${sort.key === key ? " is-active" : ""}`}
                aria-pressed={sort.key === key}
                onClick={() => toggleSort(key)}
              >
                {label}{sort.key === key ? (sort.direction === "asc" ? " ↑" : " ↓") : ""}
              </button>
            ))}
          </div>
          <div className="sftp-sort-group" role="group" aria-label="Режим отображения">
            <button
              type="button"
              className={`sftp-toolbar-button sftp-toolbar-pill${viewMode === "split" ? " is-active" : ""}`}
              aria-pressed={viewMode === "split"}
              onClick={() => setViewMode("split")}
            >
              2 панели
            </button>
            <button
              type="button"
              className={`sftp-toolbar-button sftp-toolbar-pill${viewMode === "hybrid" ? " is-active" : ""}`}
              aria-pressed={viewMode === "hybrid"}
              onClick={() => setViewMode("hybrid")}
            >
              Гибрид
            </button>
          </div>
          <button
            className="sftp-toolbar-button sftp-toolbar-pill"
            type="button"
            title="Сравнить все открытые папки по размеру"
            aria-label="Сравнить все"
            disabled={remoteBusy || !canTransfer || checkingAll}
            onClick={() => void checkAllComparison()}
          >
            {checkingAll ? "Проверка…" : "Check all"}
          </button>
          <button className="sftp-toolbar-button" type="button" title="Загрузить файл на сервер" aria-label="Загрузить файл на сервер" disabled={busy || !canTransfer} onClick={() => uploadInput.current?.click()}><BBIcon name="sftp-upload" aria-hidden="true" /></button>
          <input ref={uploadInput} aria-label="Выбрать файл для загрузки" type="file" disabled={busy || !canTransfer} onChange={(e) => { void uploadSelected(e.currentTarget.files?.[0]); e.currentTarget.value = ""; }} />
          <button className="sftp-toolbar-button" type="button" title="Открыть SSH-терминал" aria-label="Открыть SSH-терминал" disabled={remoteBusy || !hasWorkspace || remoteIssue?.kind === "missing"} onClick={async () => {
            setError("");
            try {
              const terminal = await rpc.call("ssh_open", invocation) as { terminalId: string };
              navigate.experimental_openTerminal({ terminalId: terminal.terminalId });
            } catch (e) { setError(String(e)); }
          }}><BBIcon name="Terminal" aria-hidden="true" /></button>
          <button className="sftp-toolbar-button" type="button" title="Обновить обе панели" aria-label="Обновить обе панели" onClick={refreshAll} disabled={!uiStateReady || !hasWorkspace || remoteBusy}><BBIcon name="sftp-refresh" aria-hidden="true" /></button>
        </div>
      </div>
    </header>
    {error && <pre className="sftp-explorer-error" role="alert">{error}</pre>}
    {downloadedFile && <p className="sftp-download-status" role="status">Скачано <BBFileLink target={downloadedFile} location={null}>{downloadedFile.path}</BBFileLink></p>}
    {transferStatus && <p className="sftp-download-status" role="status">{transferStatus}</p>}
    {viewMode === "hybrid" ? (
      <section className="sftp-pane sftp-hybrid-pane" aria-label="Гибридное дерево файлов">
        <div className="sftp-pane-header">
          <h2 className="sftp-pane-title"><BBIcon name="FolderOpen" aria-hidden="true" />Общее дерево (локально ↔ сервер)</h2>
          <div className="sftp-pane-controls">
            {hybridSelection.length > 0 && <span className="sftp-selection-count" aria-live="polite">{hybridSelection.length} выбр.</span>}
            <button className="sftp-pane-action" type="button" title="Обновить обе стороны" aria-label="Обновить обе стороны" disabled={!hasWorkspace || !uiStateReady || remoteBusy} onClick={refreshAll}>
              <BBIcon name="sftp-refresh" aria-hidden="true" />
            </button>
          </div>
        </div>
        <div className="sftp-pane-bar">
          <PaneBreadcrumbs label="Путь гибридного дерева" path={hybridViewRoot} onNavigate={(next) => void navigateHybrid(next)} disabled={busy} />
          <div className="sftp-search sftp-search-compact">
            <BBIcon name="Search" aria-hidden="true" />
            <input
              aria-label="Поиск в гибридном дереве"
              placeholder="Поиск (EN/RU)…"
              value={hybridSearchText}
              onChange={(event) => setHybridSearchText(event.currentTarget.value)}
            />
            {hybridSearchText && <button type="button" aria-label="Очистить поиск" onClick={() => setHybridSearchText("")}><BBIcon name="X" aria-hidden="true" /></button>}
          </div>
        </div>
        <ul className="sftp-list" aria-label="Объединённый список файлов">
          {!hasWorkspace && <li className="sftp-tree-message">Выберите проект</li>}
          {hasWorkspace && hybridRows.length === 0 && <li className="sftp-tree-message">{remoteLoading || localLoadingRoot ? "Загружаю…" : "Нет файлов"}</li>}
          {hasWorkspace && hybridRows.map((row) => {
            const entry: TreeEntry = row.local ?? row.remote ?? { path: row.relativePath, relativePath: row.relativePath, name: row.name, type: row.type };
            const isSelected = hybridSelection.includes(row.relativePath);
            return (
              <FileTreeRow
                key={row.relativePath}
                entry={entry}
                depth={row.depth}
                expanded={row.expanded}
                selected={isSelected}
                sideBadge={row.side}
                comparisonStatus={row.status}
                gitStatus={row.local ? resolveGitStatus(row.relativePath) : undefined}
                onCheckStatus={() => void recheckFolderPair(row.relativePath)}
                label={highlightedParts(row.name, hybridSearchText).map((part, index) => part.match ? <mark key={index}>{part.text}</mark> : <Fragment key={index}>{part.text}</Fragment>)}
                onSelect={() => setHybridSelection([row.relativePath])}
                onToggle={() => void toggleHybridFolder(row.relativePath)}
                onOpen={() => {
                  if (row.type === "directory") void toggleHybridFolder(row.relativePath);
                  else if (row.local && row.remote) void openDiff(row.relativePath, row.name, row.local, row.remote);
                  else if (row.local) void openPreview({ side: "local", entry: row.local });
                  else if (row.remote) void openPreview({ side: "remote", entry: row.remote });
                }}
                onMenu={(position) => {
                  if (row.local) setContextMenu({ ...position, side: "local", entry: row.local });
                  else if (row.remote) setContextMenu({ ...position, side: "remote", entry: row.remote });
                }}
              />
            );
          })}
        </ul>
      </section>
    ) : (
    <div
      ref={panesContainer}
      className="sftp-panes"
      style={{ ["--sftp-split" as string]: `${(splitRatio * 100).toFixed(2)}%` }}
    >
      <section className="sftp-pane" data-pane="local" aria-labelledby="sftp-local-title" {...localRefreshShortcut} onClickCapture={(event) => focusFileTree(event, localListRef.current)}>
        <div className="sftp-pane-header">
          <h2 id="sftp-local-title" className="sftp-pane-title"><BBIcon name="Folder" aria-hidden="true" />Локальные файлы</h2>
          <div className="sftp-pane-controls">
            {localSelection.length > 0 && <span className="sftp-selection-count" aria-live="polite">{localSelection.length} выбр.</span>}
            {localSelection.length > 0 && canTransfer && (
              <button
                className="sftp-pane-action"
                type="button"
                title="Загрузить выбранные на сервер"
                aria-label="Загрузить выбранные на сервер"
                disabled={busy}
                onClick={() => void transferLocalBatch(selectedLocalEntries(), "upload")}
              >
                <BBIcon name="sftp-upload" aria-hidden="true" />
              </button>
            )}
            <button className="sftp-pane-action" type="button" title="Обновить локальные файлы" aria-label="Обновить локальные файлы" disabled={!hasWorkspace || !uiStateReady || localLoadingRoot} onClick={() => void reloadLocal()}>
              <BBIcon name="sftp-refresh" aria-hidden="true" />
            </button>
            <button className="sftp-pane-action" type="button" title="Создать в локальном проекте" aria-label="Создать в локальном проекте" aria-haspopup="menu" disabled={!hasWorkspace || !uiStateReady || busy} onClick={(event) => {
              const rect = event.currentTarget.getBoundingClientRect();
              setContextMenu({ x: rect.left, y: rect.bottom, trigger: event.currentTarget, side: "local", entry: null });
            }}><BBIcon name="Plus" aria-hidden="true" /></button>
          </div>
        </div>
        {hasWorkspace && uiStateReady && (
          <div className="sftp-pane-bar">
            <PaneBreadcrumbs label="Путь локальной папки" path={localViewRoot} onNavigate={(next) => void navigateLocal(next)} disabled={busy} />
            <div className="sftp-search sftp-search-compact">
              <BBIcon name="Search" aria-hidden="true" />
              <input
                ref={localSearchInput}
                aria-label="Найти файл или папку локально"
                placeholder="Поиск (EN/RU)…"
                value={localSearchText}
                onChange={(event) => { setLocalSearchText(event.currentTarget.value); setLocalSearchIndex(0); }}
                onKeyDown={(event) => {
                  if (event.key === "Enter") { event.preventDefault(); stepLocalSearch(event.shiftKey ? -1 : 1); }
                  if (event.key === "Escape") { event.preventDefault(); setLocalSearchText(""); setLocalSearchIndex(0); localListRef.current?.focus(); }
                }}
              />
              {localSearchText.trim() && <span className="sftp-search-count" role="status" aria-live="polite">{localMatches.length ? `${localMatchIndex + 1}/${localMatches.length}` : "0"}</span>}
              {localSearchText && <button type="button" aria-label="Очистить поиск" title="Очистить поиск (Escape)" onClick={() => { setLocalSearchText(""); setLocalSearchIndex(0); localSearchInput.current?.focus(); }}><BBIcon name="X" aria-hidden="true" /></button>}
            </div>
          </div>
        )}
        <ul
          ref={localListRef}
          className="sftp-list"
          tabIndex={hasWorkspace ? 0 : undefined}
          aria-label="Файлы и папки проекта"
          onKeyDown={(event) => navigateFileTree(event, {
            rows: flatLocalRows,
            currentPath: localActivePath.current,
            toggleFolder: (row) => void toggleLocalFolder(row.entry),
            activate: (row) => row.isDirectory ? void toggleLocalFolder(row.entry) : void openPreview({ side: "local", entry: row.entry }),
            select: (row, keys) => selectLocalRow(row.path, keys),
            revealParent: () => { if (localViewRoot) void navigateLocal(parentRelativePath(localViewRoot)); },
            switchTree: () => { treeList.current?.focus(); return true; },
            search: {
              query: localSearchText,
              change: (value) => { setLocalSearchText(value); setLocalSearchIndex(0); },
              step: (dir) => stepLocalSearch(dir),
            },
          })}
          onContextMenu={(event) => {
            if (busy || !hasWorkspace) return;
            event.preventDefault();
            setContextMenu({ x: event.clientX, y: event.clientY, trigger: null, side: "local", entry: null });
          }}
        >
          {(!hasWorkspace || !uiStateReady) && <li className="sftp-tree-message">{projectsLoading || !uiStateReady ? "Загружаю проекты…" : "Выберите проект"}</li>}
          {hasWorkspace && uiStateReady && localError && <li role="alert" className="sftp-tree-message">{localError}</li>}
          {hasWorkspace && uiStateReady && localLoadingRoot && !localEntries[localViewRoot] && <li role="status" className="sftp-tree-message">Загружаю файлы…</li>}
          {hasWorkspace && uiStateReady && !localLoadingRoot && !localError && localEntries[localViewRoot]?.length === 0 && <li className="sftp-tree-message">Папка пуста</li>}
          {hasWorkspace && uiStateReady && renderLocalRows()}
        </ul>
      </section>

      <div
        className="sftp-splitter"
        role="separator"
        aria-orientation="vertical"
        aria-label="Изменить ширину панелей"
        title="Перетащите для изменения ширины (двойной клик — сбросить 50/50)"
        onPointerDown={startSplitDrag}
        onPointerMove={moveSplitDrag}
        onPointerUp={endSplitDrag}
        onPointerCancel={endSplitDrag}
        onDoubleClick={() => { setSplitRatio(0.5); storeSplitRatio(0.5); }}
      />

      <section className="sftp-pane" data-pane="remote" aria-labelledby="sftp-remote-title" {...remoteRefreshShortcut} onClickCapture={(event) => focusFileTree(event, treeList.current)}>
        <div className="sftp-pane-header">
          <div className="sftp-pane-title-wrap">
            <h2 id="sftp-remote-title" className="sftp-pane-title"><BBIcon name="sftp/explorer" className="sftp-pane-icon" aria-hidden="true" />Файлы на сервере</h2>
            {projectRemoteRoot && (
              <button
                type="button"
                className="sftp-portal-root-chip"
                title={`Корень проекта на сервере: ${projectRemoteRoot}`}
                disabled={remoteBusy || mappingPrefix === null}
                onClick={() => {
                  if (mappingPrefix === null) return;
                  void navigateRemote(mappingPrefix);
                }}
              >
                {projectRemoteRoot}
              </button>
            )}
          </div>
          <div className="sftp-pane-controls">
            {remoteSelection.length > 0 && <span className="sftp-selection-count" aria-live="polite">{remoteSelection.length} выбр.</span>}
            <button className="sftp-pane-action" type="button" title="Обновить файлы сервера" aria-label="Обновить файлы сервера" disabled={!hasWorkspace || !uiStateReady || remoteBusy} onClick={() => void refresh()}>
              <BBIcon name="sftp-refresh" aria-hidden="true" />
            </button>
            <button className="sftp-pane-action" type="button" title="Создать на сервере" aria-label="Создать на сервере" aria-haspopup="menu" disabled={remoteBusy || !canTransfer} onClick={(event) => {
              const rect = event.currentTarget.getBoundingClientRect();
              setContextMenu({ x: rect.left, y: rect.bottom, trigger: event.currentTarget, side: "remote", entry: null });
            }}><BBIcon name="Plus" aria-hidden="true" /></button>
          </div>
        </div>
        {loadedTreeScope.current === treeScope && projectRemoteRoot && (
          <div className="sftp-pane-bar">
            <PaneBreadcrumbs label="Путь папки на сервере" path={remoteViewRoot} onNavigate={(next) => void navigateRemote(next)} disabled={remoteBusy} />
            <div className="sftp-search sftp-search-compact">
              <BBIcon name="Search" aria-hidden="true" />
              <input
                ref={searchInput}
                aria-label="Найти файл или папку на сервере"
                placeholder="Поиск (EN/RU)…"
                value={searchText}
                onChange={(event) => { setSearchText(event.currentTarget.value); setSearchIndex(0); }}
                onKeyDown={(event) => {
                  if (event.key === "Enter") { event.preventDefault(); stepSearch(event.shiftKey ? -1 : 1); }
                  if (event.key === "Escape") { event.preventDefault(); setSearchText(""); setSearchIndex(0); treeList.current?.focus(); }
                }}
              />
              {searchText.trim() && <span className="sftp-search-count" role="status" aria-live="polite">{matches.length ? `${matchIndex + 1}/${matches.length}` : "0"}</span>}
              {searchText && <button type="button" aria-label="Очистить поиск" title="Очистить поиск (Escape)" onClick={() => { setSearchText(""); setSearchIndex(0); searchInput.current?.focus(); }}><BBIcon name="X" aria-hidden="true" /></button>}
            </div>
          </div>
        )}
        <ul
          ref={treeList}
          className="sftp-list"
          tabIndex={projectRemoteRoot ? 0 : undefined}
          aria-label="Файлы и папки сервера"
          onKeyDown={(event) => navigateFileTree(event, {
            rows: flatRemoteRows,
            currentPath: remoteActivePath.current,
            toggleFolder: (row) => void toggleFolder(row.entry),
            activate: (row) => row.isDirectory ? void toggleFolder(row.entry) : void openPreview({ side: "remote", entry: row.entry }),
            select: (row, keys) => selectRemoteRow(row.path, keys),
            revealParent: () => { if (remoteViewRoot) void navigateRemote(parentRelativePath(remoteViewRoot)); },
            switchTree: () => { localListRef.current?.focus(); return true; },
            search: {
              query: searchText,
              change: (value) => { setSearchText(value); setSearchIndex(0); },
              step: (dir) => stepSearch(dir),
            },
          })}
          onContextMenu={(event) => {
            if (remoteBusy || !canTransfer) return;
            event.preventDefault();
            setContextMenu({ x: event.clientX, y: event.clientY, trigger: null, side: "remote", entry: null });
          }}
        >
          {remoteLoading && <li className="sftp-tree-message" role="status">Загружаю файлы сервера…</li>}
          {busy && !remoteLoading && <li className="sftp-tree-message" role="status">Выполняю операцию…</li>}
          {!remoteBusy && !hasWorkspace && !projectsLoading && <li className="sftp-tree-message">Выберите проект</li>}
          {remoteIssue?.kind === "missing" && <li className="sftp-tree-message" role="status">Подключение к серверу не настроено. Добавьте <code>{remoteIssue.configPath}</code> в проект.</li>}
          {remoteIssue?.kind === "failed" && <li className="sftp-tree-message" role="alert">{remoteIssue.message}</li>}
          {!remoteBusy && projectRemoteRoot && !treeEntries[remoteViewRoot]?.length && <li className="sftp-tree-message">Папка пуста</li>}
          {loadedTreeScope.current === treeScope && renderRemoteRows()}
        </ul>
      </section>
    </div>
    )}
    {contextMenu && !busy && (!remoteLoading || contextMenu.side === "local") && <ContextMenu key={contextMenu.side} {...contextMenu} actions={menuActions(contextMenu)} onClose={() => setContextMenu(null)} />}
    {downloadRequest && <div className="sftp-preview-backdrop sftp-download-backdrop" role="presentation" onMouseDown={(event) => { if (event.target === event.currentTarget) setDownloadRequest(null); }}>
      <form className="sftp-relocation-dialog" role="dialog" aria-modal="true" aria-labelledby="sftp-download-title" onSubmit={(event) => {
        event.preventDefault();
        const localPath = downloadRequest.localPath.trim();
        if (!localPath || busy) return;
        setDownloadRequest(null);
        downloadRemote(downloadRequest.entry, downloadRequest.open, localPath);
      }} onKeyDown={(event) => { if (event.key === "Escape") { event.stopPropagation(); setDownloadRequest(null); } }}>
        <strong id="sftp-download-title">Скачать «{downloadRequest.entry.name}»</strong>
        <p>Совпадающие файлы по этому пути будут заменены.</p>
        <label htmlFor="sftp-download-path">Путь внутри локального проекта</label>
        <input id="sftp-download-path" autoFocus required value={downloadRequest.localPath} onChange={(event) => setDownloadRequest({ ...downloadRequest, localPath: event.currentTarget.value })} />
        <footer><button type="button" onClick={() => setDownloadRequest(null)}>Отмена</button><button type="submit" disabled={!downloadRequest.localPath.trim()}>Скачать</button></footer>
      </form>
    </div>}
    {creation && <div className="sftp-preview-backdrop" role="presentation" onMouseDown={(event) => { if (event.target === event.currentTarget && !busy) setCreation(null); }}>
      <form className="sftp-relocation-dialog" role="dialog" aria-modal="true" aria-labelledby="sftp-create-title" onSubmit={(event) => { event.preventDefault(); void submitCreation(); }} onKeyDown={(event) => { if (event.key === "Escape" && !busy) setCreation(null); }}>
        <strong id="sftp-create-title">{creation.kind === "file" ? "Новый файл" : "Новая папка"}</strong>
        <p>{creation.side === "local" ? "Локально" : "На сервере"} · {creation.folder?.relativePath || "Корень дерева"}</p>
        <label htmlFor="sftp-create-name">Имя</label>
        <input id="sftp-create-name" autoFocus disabled={busy} value={creation.name} onChange={(event) => setCreation({ ...creation, name: event.currentTarget.value })} placeholder={creation.kind === "file" ? "index.php" : "Новая папка"} />
        {creationError && <pre role="alert">{creationError}</pre>}
        <footer><button type="button" disabled={busy} onClick={() => setCreation(null)}>Отмена</button><button type="submit" disabled={busy}>{busy ? "Создаю…" : "Создать"}</button></footer>
      </form>
    </div>}
    {relocation && <div className="sftp-preview-backdrop" role="presentation" onMouseDown={(event) => { if (event.target === event.currentTarget && !busy) setRelocation(null); }}>
      <form className="sftp-relocation-dialog" role="dialog" aria-modal="true" aria-labelledby="sftp-relocation-title" onSubmit={(event) => { event.preventDefault(); void submitRelocation(); }} onKeyDown={(event) => { if (event.key === "Escape" && !busy) setRelocation(null); }}>
        <strong id="sftp-relocation-title">{relocation.mode === "rename" ? "Переименовать" : "Переместить"}: {relocation.entry.name}</strong>
        <label htmlFor="sftp-relocation-value">{relocation.mode === "rename" ? "Новое имя" : "Папка назначения"}</label>
        <input id="sftp-relocation-value" autoFocus disabled={busy} value={relocation.value} onFocus={(event) => event.currentTarget.select()} onChange={(event) => setRelocation({ ...relocation, value: event.currentTarget.value })} />
        {relocation.mode === "move" && <p>Путь от корня дерева, например <code>images/archive</code>. Точка <code>.</code> — корень дерева. Папка должна существовать.</p>}
        {relocationError && <pre role="alert">{relocationError}</pre>}
        <footer><button type="button" disabled={busy} onClick={() => setRelocation(null)}>Отмена</button><button type="submit" disabled={busy}>{busy ? "Выполняю…" : relocation.mode === "rename" ? "Переименовать" : "Переместить"}</button></footer>
      </form>
    </div>}
    {workbench && (
      <FileWorkbench
        relativePath={workbench.relativePath}
        name={workbench.name}
        view={workbench.view}
        onViewChange={changeWorkbenchView}
        canCompare={canTransfer && !!browserRootPath}
        canTransfer={canTransfer}
        busy={busy}
        local={wbLocal}
        remote={wbRemote}
        diffLoading={wbDiffLoading}
        diffError={wbDiffError}
        diffResult={wbDiffResult}
        onStartEdit={startWorkbenchEdit}
        onDraftChange={changeWorkbenchDraft}
        onSave={(side, overwrite) => void saveWorkbench(side, overwrite)}
        onReload={(side) => {
          const remotePath = workbench.remoteEntry?.path ?? mappedRemoteFullPath(workbench.relativePath);
          clearDirtyDraft(treeScope, side, workbench.relativePath);
          void loadWorkbenchSide(side, workbench.relativePath, remotePath, side === "local" ? workspaceScope : invocation, previewRequest.current, true);
        }}
        onDismissConflict={(side) => (side === "local" ? setWbLocal : setWbRemote)((prev) => ({ ...prev, conflict: false }))}
        onUpload={() => {
          const target = workbench.localEntry ?? { path: workbench.relativePath, relativePath: workbench.relativePath, name: workbench.name, type: "file" as const };
          void transferLocal(target, "upload");
        }}
        onDownload={() => {
          const target = workbench.localEntry ?? { path: workbench.relativePath, relativePath: workbench.relativePath, name: workbench.name, type: "file" as const };
          void transferLocal(target, "download");
        }}
        onClose={closePreview}
      />
    )}
    <footer className={`sftp-activity-bar${logOpen ? " is-open" : ""}`} aria-label="Лог операций">
      <div className="sftp-activity-head">
        <button
          type="button"
          className="sftp-activity-toggle"
          aria-expanded={logOpen}
          onClick={() => setLogOpen((open) => !open)}
        >
          <span className={`sftp-activity-dot is-${activityLog.at(-1)?.level ?? "idle"}`} aria-hidden="true" />
          <span className="sftp-activity-title">
            {activityLog.length > 0
              ? `${activityLog.at(-1)!.time}  ${activityLog.at(-1)!.message}`
              : "Лог операций: готов"}
          </span>
          <span className="sftp-activity-count">{activityLog.length ? `(${activityLog.length})` : ""}</span>
          <BBIcon name={logOpen ? "ChevronDown" : "ChevronUp"} aria-hidden="true" />
        </button>
        {activityLog.length > 0 && (
          <button
            type="button"
            className="sftp-activity-clear"
            title="Очистить лог"
            onClick={() => setActivityLog([])}
          >
            Очистить
          </button>
        )}
      </div>
      {logOpen && (
        <div ref={logBodyRef} className="sftp-activity-body" role="log" aria-live="polite">
          {activityLog.length === 0 ? (
            <div className="sftp-activity-empty">Операций пока не было</div>
          ) : (
            activityLog.map((item) => (
              <div key={item.id} className={`sftp-activity-line is-${item.level}`}>
                <span className="sftp-activity-time">{item.time}</span>
                <span className="sftp-activity-msg">{item.message}</span>
              </div>
            ))
          )}
        </div>
      )}
    </footer>
  </main>;
}

function ThreadExplorerTab({ threadId }: ExperimentalThreadTabProps) {
  return <RemoteExplorer lockedThreadId={threadId} />;
}

function NavRemoteExplorer() {
  return <RemoteExplorer />;
}

export default definePluginApp((app) => {
  app.slots.experimental_tab(startSshAction);
  app.slots.experimental_tab({
    id: "thread-explorer",
    context: { kind: "thread" },
    availability: "fixed",
    title: "SFTP Explorer",
    icon: "sftp/explorer",
    component: ThreadExplorerTab,
  });
  app.slots.messageDirective({ id: "sftp-report", component: TransferReportCard });
  app.slots.experimental_messageMetadata({ id: "sftp-transfer-summary", placement: "above", component: AutomaticTransferReport });
  app.experimental_icons.register({ name: "sftp-refresh", component: ({ className }) => <svg className={className} viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.6" strokeLinecap="round" strokeLinejoin="round"><path d="M20 7v5h-5" /><path d="M20 12a8 8 0 1 0-2.35 5.65" /></svg> });
  app.experimental_icons.register({ name: "sftp-upload", component: ({ className }) => <svg className={className} viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.6" strokeLinecap="round" strokeLinejoin="round"><path d="M12 16V3m-5 5 5-5 5 5M4 16v4a1 1 0 0 0 1 1h14a1 1 0 0 0 1-1v-4" /></svg> });
  app.slots.navPanel({ id: "remote-explorer", title: "SFTP Explorer", icon: "sftp/explorer", path: "remote", component: NavRemoteExplorer });
  app.slots.pendingInteraction({ id: "ssh-credentials", component: SshCredentialPrompt });
});
