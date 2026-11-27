import { Fragment, useCallback, useEffect, useId, useLayoutEffect, useMemo, useRef, useState, type KeyboardEvent as ReactKeyboardEvent } from "react";
import { definePluginApp, experimental_Icon as BBIcon, experimental_SourceCode as BBSourceCode, experimental_FileLink as BBFileLink, useBbContext, useBbNavigate, useRpc, useSdk } from "@get-bb/plugin-sdk/app";
import type { PluginPendingInteractionProps } from "@get-bb/plugin-sdk";
import type { rpcContract } from "./server";
import type { FilePreview } from "./src/preview";
import { FileTreeRow, LocalFileTree, sortEntries, type MenuPosition, type TreeEntry } from "./src/file-tree";
import { treeMatches, ancestorFolders, highlightedParts } from "./src/tree-search";
import { CodeEditor } from "./src/code-editor";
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

// BB unmounts the navigation panel when the user leaves it. Keep listings in memory for that visit.
let lastExplorerVisit: ExplorerVisit | undefined;

function remoteTreeScope(projectId?: string | null, threadId?: string | null, profile?: string | null) {
  return JSON.stringify([projectId ?? null, threadId ?? null, profile ?? null]);
}
type PreviewTarget = { side: "local"; entry: TreeEntry } | { side: "remote"; entry: Entry };
type PreviewScope = { projectId?: string; threadId?: string; profile?: string; manual?: boolean };
type RemoteIssue = { kind: "missing"; configPath: string } | { kind: "failed"; message: string };
type SelectOption = { value: string; label: string };
type MenuAction = { label: string; run: () => void };
type ExplorerMenu = MenuPosition & ({ side: "local"; entry: TreeEntry | null } | { side: "remote"; entry: Entry | null });
type TransferResult = { report?: TransferSummary; truncated?: boolean; fileTarget?: { kind: "host"; hostId: string; path: string }; localPath?: string; emptyFolders?: number };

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

function RemoteExplorer() {
  const { projectId: routeProjectId, threadId } = useBbContext();
  const rpc = useRpc<typeof rpcContract>();
  const sdk = useSdk();
  const navigate = useBbNavigate();
  const [previousVisit] = useState(() => lastExplorerVisit);
  const saved = previousVisit?.selection;
  const savedScope = remoteTreeScope(saved?.projectId || routeProjectId, threadId, saved?.profile);
  const savedTree = previousVisit?.tree?.scope === savedScope ? previousVisit.tree : null;
  const loadedTreeScope = useRef(savedTree?.scope);
  const lastRequestedScope = useRef(savedTree?.scope);
  const [projects, setProjects] = useState<ProjectOption[]>(previousVisit?.projects ?? []);
  const uploadInput = useRef<HTMLInputElement>(null);
  const [selectedProjectId, setSelectedProjectId] = useState(saved?.projectId ?? "");
  const [projectsLoading, setProjectsLoading] = useState(true);
  const [uiStateReady, setUiStateReady] = useState(!!previousVisit);
  const [profile, setProfile] = useState(saved?.profile ?? undefined);
  const [activeProfile, setActiveProfile] = useState(savedTree?.activeProfile ?? "");
  const [profiles, setProfiles] = useState<string[]>(savedTree?.profiles ?? []);
  const [currentPath, setCurrentPath] = useState(saved?.path ?? "");
  const [browserRootPath, setBrowserRootPath] = useState<string | null>(saved?.browserRoot ?? null);
  const previousBrowserRoot = useRef<string | null>(saved?.browserRoot ?? null);
  const [treeEntries, setTreeEntries] = useState<Record<string, Entry[]>>(savedTree?.entries ?? {});
  const [expandedPaths, setExpandedPaths] = useState<string[]>(saved?.expandedPaths ?? []);
  const [searchText, setSearchText] = useState("");
  const [searchIndex, setSearchIndex] = useState(0);
  const searchInput = useRef<HTMLInputElement>(null);
  const treeList = useRef<HTMLUListElement>(null);
  const treeRows = useRef(new Map<string, HTMLLIElement>());
  const pendingSearchScroll = useRef<string | null>(null);
  const matches = useMemo(() => treeMatches(treeEntries, searchText), [treeEntries, searchText]);
  const matchIndex = matches.length ? searchIndex % matches.length : 0;
  const activeMatchPath = matches[matchIndex]?.relativePath;
  const [loadingFolder, setLoadingFolder] = useState("");
  const [previewFile, setPreviewFile] = useState<(FilePreview & { target: PreviewTarget; scope: PreviewScope }) | null>(null);
  const previewRequest = useRef(0);
  const [previewLoading, setPreviewLoading] = useState(false);
  const [previewError, setPreviewError] = useState("");
  const [editing, setEditing] = useState(false);
  const [editorText, setEditorText] = useState("");
  const [editorSaving, setEditorSaving] = useState(false);
  const [editorError, setEditorError] = useState("");
  const [editorConflict, setEditorConflict] = useState(false);
  const [editorNotice, setEditorNotice] = useState("");
  const editorDirty = !!previewFile && editing && editorText !== previewFile.content;
  const localPreview = previewFile?.target.side === "local";
  const remotePreviewEntry = previewFile?.target.side === "remote" ? previewFile.target.entry : undefined;
  const saveLabel = localPreview ? "Сохранить локально" : "Сохранить на сервере";
  const [relocation, setRelocation] = useState<{ entry: Entry; mode: "rename" | "move"; value: string } | null>(null);
  const [relocationError, setRelocationError] = useState("");
  const [contextMenu, setContextMenu] = useState<ExplorerMenu | null>(null);
  const [creation, setCreation] = useState<{ side: "local" | "remote"; folder: TreeEntry | null; kind: "file" | "directory"; name: string } | null>(null);
  const [creationError, setCreationError] = useState("");
  const [downloadOnOpen, setDownloadOnOpen] = useState<boolean | "confirm">(savedTree?.downloadOnOpen ?? false);
  const [downloadedFile, setDownloadedFile] = useState<{ kind: "host"; hostId: string; path: string } | null>(null);
  const [downloadRequest, setDownloadRequest] = useState<{ entry: Entry; open: boolean; localPath: string } | null>(null);
  const [localRevision, setLocalRevision] = useState(0);
  const [localReveal, setLocalReveal] = useState<{ path: string } | null>(null);
  const refreshRequest = useRef(0);
  const [projectRemoteRoot, setProjectRemoteRoot] = useState<string | null>(savedTree?.remoteRoot ?? null);
  const [transferStatus, setTransferStatus] = useState("");
  const [remoteIssue, setRemoteIssue] = useState<RemoteIssue | null>(null);
  const [remoteLoading, setRemoteLoading] = useState(false);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");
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
  useEffect(() => { setContextMenu(null); setCreation(null); setDownloadRequest(null); setDownloadedFile(null); setLoadingFolder(""); setTransferStatus(""); setSearchText(""); setSearchIndex(0); }, [effectiveProjectId, threadId, profile]);
  useEffect(() => { setLocalReveal(null); }, [effectiveProjectId, threadId]);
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

  function stepSearch(direction: number) {
    if (matches.length) setSearchIndex((previous) => (previous % matches.length + direction + matches.length) % matches.length);
  }

  useEffect(() => {
    if (previousVisit) return;
    let cancelled = false;
    void rpc.call("ui_state_get", {}).then((saved) => {
      if (cancelled) return;
      setSelectedProjectId(saved.projectId ?? "");
      setProfile(saved.profile ?? undefined);
      setCurrentPath(saved.path);
      previousBrowserRoot.current = saved.browserRoot;
      setBrowserRootPath(saved.browserRoot);
      setExpandedPaths(saved.expandedPaths);
    }).catch((e) => { if (!cancelled) setError(String(e)); })
      .finally(() => { if (!cancelled) setUiStateReady(true); });
    return () => { cancelled = true; };
  }, [rpc, previousVisit]);

  const selection = useMemo<ExplorerSelection>(() => ({
    projectId: effectiveProjectId ?? null,
    profile: profile ?? null,
    path: currentPath,
    browserRoot: browserRootPath,
    expandedPaths,
  }), [effectiveProjectId, profile, currentPath, browserRootPath, expandedPaths]);

  useLayoutEffect(() => {
    if (!uiStateReady) return;
    const tree = loadedTreeScope.current === treeScope && projectRemoteRoot
      ? { scope: treeScope, entries: treeEntries, remoteRoot: projectRemoteRoot, profiles, activeProfile, downloadOnOpen }
      : null;
    lastExplorerVisit = { selection, tree, projects };
  }, [uiStateReady, selection, projects, treeScope, projectRemoteRoot, treeEntries, profiles, activeProfile, downloadOnOpen]);

  useEffect(() => {
    if (uiStateReady) void rpc.call("ui_state_set", selection).catch((e) => setError(String(e)));
  }, [rpc, uiStateReady, selection]);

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
      const children = rootChanged ? {} : await readOpenRemoteFolders(root, expandedPaths);
      if (request !== refreshRequest.current) return;
      if (rootChanged) {
        setCurrentPath(""); setSearchText(""); setSearchIndex(0);
      }
      setTreeEntries({ "": entries, ...children });
      setExpandedPaths(Object.keys(children));
      setProfiles(config.profiles);
      setActiveProfile(config.active);
      if (!config.profiles.length) setProfile(undefined);
      else if (profile && !config.profiles.includes(profile)) setProfile(config.active || undefined);
      setDownloadOnOpen(config.downloadOnOpen);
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
    setTreeEntries({});
    setExpandedPaths([]);
  }

  function refreshAll() {
    setError("");
    setLocalRevision((revision) => revision + 1);
    void refresh();
  }

  async function toggleFolder(entry: Entry) {
    const request = refreshRequest.current;
    const path = entry.relativePath === "." ? "" : entry.relativePath.replace(/^\.\//, "");
    setCurrentPath(path);
    if (expandedPaths.includes(path)) {
      setExpandedPaths((paths) => paths.filter((item) => item !== path));
      setCurrentPath(path.split("/").slice(0, -1).join("/"));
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
    try {
      const result = await rpc.call("folder_download", { ...invocation, path: entry.path, ...(localPath ? { localPath } : {}) });
      showTransfer(result, "download");
    } catch (e) { setError(String(e)); }
    finally { setLocalRevision((revision) => revision + 1); setBusy(false); }
  }

  async function openPreview(target: PreviewTarget, edit = false, scope: PreviewScope = target.side === "local" ? workspaceScope : invocation) {
    const { side, entry } = target;
    if (side === "remote") setCurrentPath(entry.relativePath.replace(/^\.\//, "").split("/").slice(0, -1).join("/"));
    const request = ++previewRequest.current;
    setPreviewFile({ target, scope, path: entry.path, content: "", kind: "text", size: side === "remote" ? entry.size : 0 });
    setPreviewError("");
    setEditing(false); setEditorText(""); setEditorError(""); setEditorNotice(""); setEditorConflict(false);
    setPreviewLoading(true);
    try {
      const result = side === "local"
        ? await rpc.call("local_preview", { ...scope, path: entry.relativePath })
        : await rpc.call("file_preview", { ...scope, path: entry.path });
      if (request === previewRequest.current) {
        setPreviewFile({ ...result, target, scope });
        setEditorText(result.content);
        setEditing(edit && result.kind === "text" && !!result.sha256);
      }
    } catch (e) { if (request === previewRequest.current) setPreviewError(String(e)); }
    finally { if (request === previewRequest.current) setPreviewLoading(false); }
  }

  function closePreview() {
    if (editorSaving) return;
    if (editorDirty && !window.confirm("Закрыть файл без сохранения изменений?")) return;
    previewRequest.current++;
    setPreviewFile(null);
  }

  function showMediaError(message: string, side: PreviewTarget["side"]) {
    setPreviewError(side === "local" ? message : `${message} Скачайте файл для открытия.`);
  }

  async function saveEditor(overwrite = false) {
    if (!previewFile?.sha256 || !editing || editorSaving || !editorDirty) return;
    const { side, entry } = previewFile.target;
    setEditorSaving(true); setEditorError(""); setEditorNotice("");
    try {
      const input = { ...previewFile.scope, content: editorText, expectedSha256: previewFile.sha256, overwrite };
      const result = side === "local"
        ? await rpc.call("local_save", { ...input, path: entry.relativePath })
        : await rpc.call("file_save", { ...input, path: previewFile.path });
      setPreviewFile((previous) => previous ? { ...previous, content: editorText, size: result.size, sha256: result.sha256 } : previous);
      setEditorConflict(false);
      setEditorNotice(result.warning ?? (side === "local" ? "Сохранено локально" : "Сохранено на сервере"));
      if (side === "remote") {
        setTreeEntries((previous) => Object.fromEntries(Object.entries(previous).map(([folder, entries]) => [folder, entries.map((entry) => entry.path === previewFile.path ? { ...entry, size: result.size } : entry)])));
      }
    } catch (e) {
      if (String(e).includes(`editor_${side}_changed`)) setEditorConflict(true);
      else setEditorError(String(e));
    } finally { setEditorSaving(false); }
  }

  async function download(entry: Entry, confirmOpen: boolean, localPath?: string) {
    if (entry.type !== "file") return;
    if (confirmOpen && downloadOnOpen === "confirm" && !window.confirm(`Скачать ${entry.name} с сервера?`)) return;
    setBusy(true); setError("");
    setDownloadedFile(null); setTransferStatus("");
    try {
      const result = await rpc.call("file_download", { ...invocation, path: entry.path, ...(localPath ? { localPath } : {}) }) as TransferResult;
      if (!result.fileTarget) throw new Error("Файл скачан, но путь для открытия недоступен.");
      setDownloadedFile(result.fileTarget);
      if (confirmOpen) {
        closePreview();
        const options = { target: result.fileTarget, location: null };
        if (!navigate.experimental_openFilePreview(options) && !navigate.experimental_openFileExternally(options)) {
          throw new Error(`Файл скачан в ${result.localPath}, но открыть его автоматически не удалось. Используйте ссылку на скачанный файл.`);
        }
      }
    }
    catch (e) { setError(String(e)); }
    finally { setLocalRevision((revision) => revision + 1); setBusy(false); }
  }

  async function transferLocal(entry: TreeEntry, direction: "upload" | "download") {
    const directory = entry.type === "directory";
    if (direction === "download" && !window.confirm(directory
      ? `Скачать «${entry.name}» с сервера? Совпадающие файлы в локальной папке будут заменены.`
      : `Заменить локальный файл «${entry.name}» версией с сервера?`)) return;
    const input = { ...invocation, kind: entry.type, path: entry.relativePath, direction };
    setBusy(true); setError(""); setDownloadedFile(null); setTransferStatus("");
    try {
      let result: TransferResult;
      try { result = await rpc.call("local_transfer", input); }
      catch (error) {
        if (directory || direction !== "upload" || !/remote_changed_since_last_sync|remote_exists_without_baseline/.test(String(error))) throw error;
        if (!window.confirm(`«${entry.name}» уже существует на сервере или изменился после синхронизации. Перезаписать серверную версию?`)) return;
        result = await rpc.call("local_transfer", { ...input, resolution: "overwrite" });
      }
      showTransfer(result, direction);
    } catch (error) { setError(String(error)); }
    finally {
      if (direction === "download") setLocalRevision((revision) => revision + 1);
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
        if (!window.confirm(`${file.name} уже существует на сервере или менялся после синхронизации. Перезаписать удалённую версию?`)) return;
        await rpc.call("file_upload_content", { ...invocation, path, remotePath, contentBase64, resolution: "overwrite" });
      }
      await refresh();
    } catch (e) { setError(String(e)); }
    finally { setBusy(false); }
  }

  async function removeRemote(entry: Entry) {
    if (!window.confirm(`Удалить ${entry.name}${entry.type === "directory" ? " и всё содержимое" : ""} с сервера?`)) return;
    setBusy(true); setError("");
    try { await rpc.call("remote_delete", { ...invocation, path: entry.path }); await refresh(); }
    catch (e) { setError(String(e)); }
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
      const source = entry.relativePath.replace(/^\.\//, "");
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
        const path = creation.folder?.relativePath ?? "";
        await rpc.call("local_create", { ...invocation, parentPath: path, name: creation.name, kind: creation.kind });
        setLocalReveal({ path });
        setLocalRevision((revision) => revision + 1);
        setCreation(null);
        return;
      }
      await rpc.call("remote_create", { ...invocation, parentPath: browserPath(creation.folder?.path ?? ""), name: creation.name, kind: creation.kind });
      const parent = creation.folder?.relativePath.replace(/^\.\//, "") ?? "";
      setCreation(null);
      if (parent) setExpandedPaths((paths) => paths.includes(parent) ? paths : [...paths, parent]);
      const result = await rpc.call("remote_list", { ...invocation, path: browserPath(parent) }) as { entries?: Entry[] };
      setTreeEntries((previous) => ({ ...previous, [parent]: sortEntries(result.entries ?? []) }));
    } catch (e) { setCreationError(String(e)); }
    finally { setBusy(false); }
  }

  function menuActions(menu: ExplorerMenu): MenuAction[] {
    const actions: MenuAction[] = [];
    const { entry } = menu;
    if (!entry || entry.type === "directory") {
      const folder = entry ?? (menu.side === "remote" && currentPath ? { path: currentPath, relativePath: currentPath, name: currentPath.split("/").pop()!, type: "directory" as const } : null);
      actions.push({ label: "Новый файл", run: () => beginCreation(menu.side, folder, "file") }, { label: "Новая папка", run: () => beginCreation(menu.side, folder, "directory") });
    }
    if (menu.side === "local") {
      const selected = menu.entry;
      if (selected?.type === "file") actions.push(
        { label: "Просмотр", run: () => void openPreview({ side: "local", entry: selected }) },
        { label: "Редактировать", run: () => void openPreview({ side: "local", entry: selected }, true) },
      );
      if (selected && canTransfer) {
        const object = selected.type === "directory" ? "папку" : "файл";
        actions.push({ label: `Загрузить ${object} на сервер`, run: () => void transferLocal(selected, "upload") },
          { label: `Скачать ${object} с сервера`, run: () => void transferLocal(selected, "download") });
      }
      return actions;
    }
    if (menu.entry) {
      const entry = menu.entry;
      actions.push({ label: "Переименовать", run: () => beginRelocation(entry, "rename") }, { label: "Переместить", run: () => beginRelocation(entry, "move") });
      if (entry.type === "directory") actions.push({ label: "Скачать папку", run: () => beginDownload(entry) }, { label: "Удалить папку", run: () => void removeRemote(entry) });
      else actions.push({ label: "Просмотр", run: () => void openPreview({ side: "remote", entry }) }, { label: "Редактировать", run: () => void openPreview({ side: "remote", entry }, true) }, { label: "Скачать файл", run: () => beginDownload(entry) }, { label: "Открыть локально", run: () => beginDownload(entry, true) }, { label: "Удалить", run: () => void removeRemote(entry) });
    }
    return actions;
  }

  function renderRows(folderPath = "", depth = 0): React.ReactNode {
    return (treeEntries[folderPath] ?? []).map((entry) => {
      const entryPath = entry.relativePath === "." ? "" : entry.relativePath.replace(/^\.\//, "");
      const isDirectory = entry.type === "directory";
      const isExpanded = expandedPaths.includes(entryPath);
      const isLoading = loadingFolder === entryPath;
      return <Fragment key={entry.path}>
        <FileTreeRow entry={entry} depth={depth} expanded={isExpanded} loading={isLoading} disabled={remoteBusy || !canTransfer} menuDisabled={remoteBusy || !canTransfer}
          rowRef={(node) => { if (node) treeRows.current.set(entry.relativePath, node); else treeRows.current.delete(entry.relativePath); }}
          className={`${isDirectory && entryPath === currentPath ? "is-current" : ""}${entry.relativePath === activeMatchPath ? " sftp-search-active" : ""}`}
          label={highlightedParts(entry.name, searchText).map((part, index) => part.match ? <mark key={index}>{part.text}</mark> : <Fragment key={index}>{part.text}</Fragment>)}
          onOpen={() => isDirectory ? void toggleFolder(entry) : void openPreview({ side: "remote", entry })} onMenu={(position) => setContextMenu({ ...position, side: "remote", entry })} />
        {isDirectory && isExpanded && renderRows(entryPath, depth + 1)}
      </Fragment>;
    });
  }

  return <main className="sftp-explorer" onKeyDown={(event) => {
    if (searchInput.current && (event.ctrlKey || event.metaKey) && event.key.toLowerCase() === "f" && !(event.target as HTMLElement).closest("[role=dialog]")) { event.preventDefault(); event.stopPropagation(); searchInput.current.focus(); searchInput.current.select(); }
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
    <div className="sftp-panes">
      <section className="sftp-pane" aria-labelledby="sftp-local-title">
        <div className="sftp-pane-header">
          <h2 id="sftp-local-title" className="sftp-pane-title"><BBIcon name="Folder" aria-hidden="true" />Локальные файлы</h2>
          <button className="sftp-pane-action" type="button" title="Создать в локальном проекте" aria-label="Создать в локальном проекте" aria-haspopup="menu" disabled={!hasWorkspace || !uiStateReady || busy} onClick={(event) => {
            const rect = event.currentTarget.getBoundingClientRect();
            setContextMenu({ x: rect.left, y: rect.bottom, trigger: event.currentTarget, side: "local", entry: null });
          }}><BBIcon name="Plus" aria-hidden="true" /></button>
        </div>
        {hasWorkspace && uiStateReady
          ? <LocalFileTree key={`${effectiveProjectId ?? ""}:${threadId ?? ""}`} list={listLocal} revision={localRevision} reveal={localReveal} busy={busy} onOpen={(entry) => void openPreview({ side: "local", entry })}
              onMenu={(entry, position) => setContextMenu({ ...position, side: "local", entry })} />
          : <p className="sftp-tree-message">{projectsLoading || !uiStateReady ? "Загружаю проекты…" : "Выберите проект"}</p>}
      </section>
      <section className="sftp-pane" aria-labelledby="sftp-remote-title">
        <div className="sftp-pane-header"><h2 id="sftp-remote-title" className="sftp-pane-title"><BBIcon name="sftp/explorer" className="sftp-pane-icon" aria-hidden="true" />Файлы на сервере</h2></div>
        {loadedTreeScope.current === treeScope && projectRemoteRoot && <div className="sftp-search">
          <BBIcon name="Search" aria-hidden="true" />
          <input ref={searchInput} aria-label="Найти файл или папку на сервере" placeholder="Найти на сервере…" value={searchText} onChange={(event) => { setSearchText(event.currentTarget.value); setSearchIndex(0); }} onKeyDown={(event) => {
            if (event.key === "Enter") { event.preventDefault(); stepSearch(event.shiftKey ? -1 : 1); }
            if (event.key === "Escape") { event.preventDefault(); setSearchText(""); setSearchIndex(0); treeList.current?.focus(); }
          }} />
          {searchText.trim() && <span className="sftp-search-count" role="status" aria-live="polite">{matches.length ? `${matchIndex + 1}/${matches.length}` : "Нет совпадений"}</span>}
          <button type="button" aria-label="Предыдущее совпадение" title="Предыдущее совпадение (Shift+Enter)" disabled={!matches.length} onClick={() => stepSearch(-1)}><BBIcon name="ChevronUp" aria-hidden="true" /></button>
          <button type="button" aria-label="Следующее совпадение" title="Следующее совпадение (Enter)" disabled={!matches.length} onClick={() => stepSearch(1)}><BBIcon name="ChevronDown" aria-hidden="true" /></button>
          {searchText && <button type="button" aria-label="Очистить поиск" title="Очистить поиск (Escape)" onClick={() => { setSearchText(""); setSearchIndex(0); searchInput.current?.focus(); }}><BBIcon name="X" aria-hidden="true" /></button>}
        </div>}
        <ul ref={treeList} className="sftp-list" tabIndex={projectRemoteRoot ? 0 : undefined} aria-label="Файлы и папки сервера" onKeyDown={(event) => {
          if (event.target !== event.currentTarget || event.ctrlKey || event.altKey || event.metaKey || event.nativeEvent.isComposing) return;
          if (event.key.length === 1) { event.preventDefault(); setSearchText((previous) => previous + event.key); setSearchIndex(0); searchInput.current?.focus(); }
        }} onContextMenu={(event) => {
          if (remoteBusy || !canTransfer) return;
          event.preventDefault(); setContextMenu({ x: event.clientX, y: event.clientY, trigger: null, side: "remote", entry: null });
        }}>
          {remoteLoading && <li className="sftp-tree-message" role="status">Загружаю файлы сервера…</li>}
          {busy && !remoteLoading && <li className="sftp-tree-message" role="status">Выполняю операцию…</li>}
          {!remoteBusy && !hasWorkspace && !projectsLoading && <li className="sftp-tree-message">Выберите проект</li>}
          {remoteIssue?.kind === "missing" && <li className="sftp-tree-message" role="status">Подключение к серверу не настроено. Добавьте <code>{remoteIssue.configPath}</code> в проект.</li>}
          {remoteIssue?.kind === "failed" && <li className="sftp-tree-message" role="alert">{remoteIssue.message}</li>}
          {!remoteBusy && projectRemoteRoot && !treeEntries[""]?.length && <li className="sftp-tree-message">Папка пуста</li>}
          {loadedTreeScope.current === treeScope && renderRows()}
        </ul>
      </section>
    </div>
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
    {previewFile && <div className="sftp-preview-backdrop" role="presentation" onMouseDown={(event) => { if (event.target === event.currentTarget) closePreview(); }}>
      <section className="sftp-preview-dialog" role="dialog" aria-modal="true" aria-label={`${editing ? "Редактор" : "Просмотр"} ${previewFile.path}`} onKeyDown={(event) => { if (event.key === "Escape" && !event.defaultPrevented) { event.stopPropagation(); closePreview(); } }}>
        <header className="sftp-preview-header"><strong title={previewFile.path}>{previewFile.target.entry.name}{editorDirty ? " •" : ""}</strong><div className="sftp-editor-actions">
          {!previewLoading && previewFile.kind === "text" && previewFile.sha256 && !previewError && (editing
            ? <button type="button" disabled={editorSaving || !editorDirty} title={`${saveLabel} (Ctrl+S)`} onClick={() => void saveEditor()}>{editorSaving ? "Сохраняю…" : saveLabel}</button>
            : <button type="button" onClick={() => { setEditorText(previewFile.content); setEditing(true); }}>Редактировать</button>)}
          <button type="button" className="sftp-preview-close" disabled={editorSaving} aria-label="Закрыть просмотр" autoFocus onClick={closePreview}><BBIcon name="X" aria-hidden="true" /></button>
        </div></header>
        {previewLoading ? <p>Загружаю файл…</p> : previewError ? <pre className="sftp-error" role="alert">{previewError}</pre>
          : previewFile.kind === "text" ? (editing ? <CodeEditor path={previewFile.path} value={editorText} readOnly={editorSaving} onChange={(value) => { setEditorText(value); setEditorNotice(""); }} onSave={() => void saveEditor()} /> : <BBSourceCode content={previewFile.content} path={previewFile.path} className="sftp-preview-code" />)
          : previewFile.kind === "unsupported" ? <p>{previewFile.message}</p>
          : <div className="sftp-preview-media">
            {previewFile.kind === "image" ? <img src={previewFile.dataUrl} alt={previewFile.target.entry.name} onError={() => showMediaError("Не удалось показать изображение.", previewFile.target.side)} />
              : previewFile.kind === "audio" ? <audio controls src={previewFile.dataUrl} onError={() => showMediaError("Этот аудиоформат не поддерживается.", previewFile.target.side)} />
              : <video controls playsInline src={previewFile.dataUrl} onError={() => showMediaError("Этот видеоформат не поддерживается.", previewFile.target.side)} />}
          </div>}
        {editorError && <pre className="sftp-editor-message" role="alert">{editorError}</pre>}
        {editorConflict && <div className="sftp-editor-conflict" role="alert"><p>{localPreview ? "Локальный файл изменился или был удалён после открытия." : "Файл на сервере изменился после открытия."} Ваши правки сохранены в редакторе.</p><div>
          <button type="button" disabled={editorSaving} onClick={() => { if (window.confirm(localPreview ? "Записать вашу версию в локальный файл?" : "Перезаписать изменившийся файл на сервере вашей версией?")) void saveEditor(true); }}>{localPreview ? "Перезаписать локальный файл" : "Перезаписать серверную версию"}</button>
          <button type="button" disabled={editorSaving} onClick={() => { if (window.confirm(localPreview ? "Отбросить ваши правки и загрузить текущую версию с диска?" : "Отбросить ваши правки и загрузить текущую версию сервера?")) void openPreview(previewFile.target, true, previewFile.scope); }}>{localPreview ? "Загрузить версию с диска" : "Загрузить версию сервера"}</button>
          <button type="button" disabled={editorSaving} onClick={() => setEditorConflict(false)}>Продолжить редактирование</button>
        </div></div>}
        <footer className="sftp-preview-footer"><span role="status">{editorSaving ? "Сохраняю…" : editorNotice || (editorDirty ? "Есть несохранённые изменения" : `${(previewFile.size / 1024).toLocaleString("ru-RU", { maximumFractionDigits: 1 })} КБ`)}</span>{remotePreviewEntry && <button type="button" disabled={busy || editorSaving} onClick={() => beginDownload(remotePreviewEntry)}>Скачать</button>}</footer>
      </section>
    </div>}
  </main>;
}

export default definePluginApp((app) => {
  app.slots.experimental_tab(startSshAction);
  app.slots.messageDirective({ id: "sftp-report", component: TransferReportCard });
  app.slots.experimental_messageMetadata({ id: "sftp-transfer-summary", placement: "above", component: AutomaticTransferReport });
  app.experimental_icons.register({ name: "sftp-refresh", component: ({ className }) => <svg className={className} viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.6" strokeLinecap="round" strokeLinejoin="round"><path d="M20 7v5h-5" /><path d="M20 12a8 8 0 1 0-2.35 5.65" /></svg> });
  app.experimental_icons.register({ name: "sftp-upload", component: ({ className }) => <svg className={className} viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.6" strokeLinecap="round" strokeLinejoin="round"><path d="M12 16V3m-5 5 5-5 5 5M4 16v4a1 1 0 0 0 1 1h14a1 1 0 0 0 1-1v-4" /></svg> });
  app.slots.navPanel({ id: "remote-explorer", title: "SFTP Explorer", icon: "sftp/explorer", path: "remote", component: RemoteExplorer });
  app.slots.pendingInteraction({ id: "ssh-credentials", component: SshCredentialPrompt });
});
