import { Fragment, useEffect, useLayoutEffect, useMemo, useRef, useState, type KeyboardEvent as ReactKeyboardEvent } from "react";
import { definePluginApp, experimental_Icon as BBIcon, experimental_SourceCode as BBSourceCode, experimental_FileLink as BBFileLink, useBbContext, useBbNavigate, useRpc, useSdk } from "@get-bb/plugin-sdk/app";
import type { PluginPendingInteractionProps } from "@get-bb/plugin-sdk";
import type { rpcContract } from "./server";
import type { FilePreview } from "./src/preview";
import { fileIconType } from "./src/file-icon-types";
import { fileIconArtwork } from "./src/file-icon-artwork";
import { treeMatches, ancestorFolders, highlightedParts } from "./src/tree-search";
import { CodeEditor } from "./src/code-editor";
import { TransferReportCard, AutomaticTransferReport } from "./src/report-card";
import { explorerRemotePath } from "./src/explorer-paths";
import "./app.css";

type Entry = { path: string; relativePath: string; name: string; type: "file" | "directory"; size: number; mtime: number };
type SelectOption = { value: string; label: string };
type MenuAction = { label: string; run: () => void };

function ContextMenu({ x, y, actions, onClose }: { x: number; y: number; actions: MenuAction[]; onClose: () => void }) {
  const menu = useRef<HTMLDivElement>(null);
  useLayoutEffect(() => {
    const element = menu.current!;
    const rect = element.getBoundingClientRect();
    element.style.left = `${Math.max(8, Math.min(x, window.innerWidth - rect.width - 8))}px`;
    element.style.top = `${Math.max(8, Math.min(y, window.innerHeight - rect.height - 8))}px`;
    element.querySelector<HTMLButtonElement>("button")?.focus();
  }, [x, y]);
  useEffect(() => {
    const outside = (event: PointerEvent) => { if (!menu.current?.contains(event.target as Node)) onClose(); };
    const scrolled = (event: Event) => { if (!menu.current?.contains(event.target as Node)) onClose(); };
    document.addEventListener("pointerdown", outside);
    document.addEventListener("scroll", scrolled, true);
    window.addEventListener("resize", onClose);
    return () => { document.removeEventListener("pointerdown", outside); document.removeEventListener("scroll", scrolled, true); window.removeEventListener("resize", onClose); };
  }, [onClose]);
  return <div ref={menu} className="sftp-context-menu" role="menu" aria-label="Действия" style={{ left: x, top: y }} onContextMenu={(event) => event.preventDefault()} onKeyDown={(event) => {
    if (event.key === "Escape" || event.key === "Tab") { onClose(); return; }
    const buttons = Array.from(menu.current!.querySelectorAll<HTMLButtonElement>("button"));
    const index = buttons.indexOf(document.activeElement as HTMLButtonElement);
    const next = event.key === "ArrowDown" ? (index + 1) % buttons.length : event.key === "ArrowUp" ? (index - 1 + buttons.length) % buttons.length : event.key === "Home" ? 0 : event.key === "End" ? buttons.length - 1 : -1;
    if (next >= 0) { event.preventDefault(); buttons[next]?.focus(); }
  }}>{actions.map((action) => <button type="button" role="menuitem" key={action.label} onClick={() => { onClose(); action.run(); }}>{action.label}</button>)}</div>;
}

function sortEntries(entries: Entry[]): Entry[] {
  return [...entries].sort((a, b) => a.type === b.type ? a.name.localeCompare(b.name) : a.type === "directory" ? -1 : 1);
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
  const listId = `sftp-listbox-${ariaLabel.replace(/[^a-z0-9]+/gi, "-").toLowerCase()}`;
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
  const [projects, setProjects] = useState<Array<{ id: string; name: string }>>([]);
  const uploadInput = useRef<HTMLInputElement>(null);
  const [selectedProjectId, setSelectedProjectId] = useState("");
  const [projectsLoading, setProjectsLoading] = useState(true);
  const [uiStateReady, setUiStateReady] = useState(false);
  const [profile, setProfile] = useState<string | undefined>();
  const [profiles, setProfiles] = useState<string[]>([]);
  const [currentPath, setCurrentPath] = useState("");
  const [browserRootPath, setBrowserRootPath] = useState<string | null>(null);
  const previousBrowserRoot = useRef<string | null>(null);
  const [treeEntries, setTreeEntries] = useState<Record<string, Entry[]>>({});
  const [expandedPaths, setExpandedPaths] = useState<string[]>([]);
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
  const [previewFile, setPreviewFile] = useState<(FilePreview & { entry: Entry }) | null>(null);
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
  const [relocation, setRelocation] = useState<{ entry: Entry; mode: "rename" | "move"; value: string } | null>(null);
  const [relocationError, setRelocationError] = useState("");
  const [contextMenu, setContextMenu] = useState<{ x: number; y: number; entry: Entry | null } | null>(null);
  const [creation, setCreation] = useState<{ folder: Entry | null; kind: "file" | "directory"; name: string } | null>(null);
  const [creationError, setCreationError] = useState("");
  const [downloadOnOpen, setDownloadOnOpen] = useState<boolean | "confirm">(false);
  const [downloadedFile, setDownloadedFile] = useState<{ kind: "host"; hostId: string; path: string } | null>(null);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");
  const effectiveProjectId = selectedProjectId || routeProjectId || undefined;
  const invocation = {
    manual: true,
    ...(effectiveProjectId ? { projectId: effectiveProjectId } : {}),
    ...(threadId ? { threadId } : {}),
    ...(profile ? { profile } : {}),
  };
  function browserPath(path = "") {
    if (!browserRootPath) throw new Error("Дождитесь загрузки корня сервера.");
    return explorerRemotePath(browserRootPath, path);
  }
  useEffect(() => { setContextMenu(null); setCreation(null); setDownloadedFile(null); setSearchText(""); setSearchIndex(0); }, [effectiveProjectId, threadId, profile]);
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
    let cancelled = false;
    void rpc.call("ui_state_get", {}).then((saved) => {
      if (cancelled) return;
      const sameProject = !routeProjectId || routeProjectId === saved.projectId;
      setSelectedProjectId(routeProjectId || saved.projectId || "");
      if (sameProject) {
        setProfile(saved.profile || undefined);
        setCurrentPath(saved.path);
        previousBrowserRoot.current = saved.browserRoot;
        setBrowserRootPath(saved.browserRoot);
      }
    }).catch((e) => { if (!cancelled) setError(String(e)); })
      .finally(() => { if (!cancelled) setUiStateReady(true); });
    return () => { cancelled = true; };
  }, [rpc, routeProjectId]);

  useEffect(() => {
    if (!uiStateReady || browserRootPath === null) return;
    void rpc.call("ui_state_set", {
      projectId: effectiveProjectId ?? null,
      profile: profile ?? null,
      path: currentPath,
      browserRoot: browserRootPath,
    }).catch((e) => setError(String(e)));
  }, [rpc, uiStateReady, effectiveProjectId, profile, currentPath, browserRootPath]);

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

  async function refresh() {
    if (!effectiveProjectId && !threadId) { setTreeEntries({}); setProfiles([]); return; }
    setBusy(true); setError("");
    try {
      const [profileResult, configResult] = await Promise.all([
        rpc.call("profiles_list", invocation),
        rpc.call("config_get", invocation),
      ]);
      const profileData = profileResult as { active: string; profiles: string[] };
      setProfiles(profileData.profiles ?? []);
      if (!profileData.profiles?.length) setProfile(undefined);
      else if ((!profile || !profileData.profiles.includes(profile)) && profileData.active) setProfile(profileData.active);
      const configData = configResult as { config?: { downloadOnOpen?: boolean | "confirm"; rootPath?: string; remotePath?: string } };
      setDownloadOnOpen(configData.config?.downloadOnOpen ?? false);
      const configuredRoot = configData.config?.rootPath ?? configData.config?.remotePath;
      if (!configuredRoot) throw new Error("В sftp.json не задан корень проекта.");
      const listing = await rpc.call("remote_list", { ...invocation, path: explorerRemotePath(configuredRoot) });
      const rootEntries = sortEntries((listing as { entries?: Entry[] }).entries ?? []);
      const root = (listing as { rootPath: string }).rootPath;
      const rootChanged = previousBrowserRoot.current !== null ? previousBrowserRoot.current !== root : !!configData.config?.rootPath;
      if (rootChanged) {
        setCurrentPath(""); setExpandedPaths([]); setSearchText(""); setSearchIndex(0);
        setTreeEntries({ "": rootEntries });
      } else setTreeEntries((previous) => ({ ...previous, "": rootEntries }));
      previousBrowserRoot.current = root;
      setBrowserRootPath(root);
    } catch (e) { setError(String(e)); }
    finally { setBusy(false); }
  }

  useEffect(() => { if (uiStateReady) void refresh(); }, [uiStateReady, effectiveProjectId, threadId, profile]);

  async function toggleFolder(entry: Entry) {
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
        const result = await rpc.call("remote_list", { ...invocation, path: browserPath(path) }) as { entries?: Entry[] };
        setTreeEntries((previous) => ({ ...previous, [path]: sortEntries(result.entries ?? []) }));
      } catch (e) { setError(String(e)); return; }
      finally { setLoadingFolder(""); }
    }
    setExpandedPaths((paths) => paths.includes(path) ? paths : [...paths, path]);
  }

  async function downloadDirectory(entry: Entry) {
    setBusy(true); setError("");
    try {
      await rpc.call("folder_download", { ...invocation, path: entry.path });
      await refresh();
    } catch (e) { setError(String(e)); }
    finally { setBusy(false); }
  }

  async function preview(entry: Entry, edit = false) {
    setCurrentPath(entry.relativePath.replace(/^\.\//, "").split("/").slice(0, -1).join("/"));
    const request = ++previewRequest.current;
    setPreviewFile({ path: entry.path, content: "", kind: "text", size: entry.size, entry });
    setPreviewError("");
    setEditing(edit); setEditorText(""); setEditorError(""); setEditorNotice(""); setEditorConflict(false);
    setPreviewLoading(true);
    try {
      const result = await rpc.call("file_preview", { ...invocation, path: entry.path }) as FilePreview;
      if (request === previewRequest.current) { setPreviewFile({ ...result, entry }); setEditorText(result.content); }
    } catch (e) { if (request === previewRequest.current) setPreviewError(String(e)); }
    finally { if (request === previewRequest.current) setPreviewLoading(false); }
  }

  function closePreview() {
    if (editorSaving) return;
    if (editorDirty && !window.confirm("Закрыть файл без сохранения изменений?")) return;
    previewRequest.current++;
    setPreviewFile(null);
  }

  async function saveEditor(overwrite = false) {
    if (!previewFile?.sha256 || !editing || editorSaving || !editorDirty) return;
    setEditorSaving(true); setEditorError(""); setEditorNotice("");
    try {
      const result = await rpc.call("file_save", { ...invocation, path: previewFile.path, content: editorText, expectedSha256: previewFile.sha256, overwrite });
      setPreviewFile((previous) => previous ? { ...previous, content: editorText, size: result.size, sha256: result.sha256 } : previous);
      setEditorConflict(false);
      setEditorNotice(result.warning ?? "Сохранено на сервере");
      setTreeEntries((previous) => Object.fromEntries(Object.entries(previous).map(([folder, entries]) => [folder, entries.map((entry) => entry.path === previewFile.path ? { ...entry, size: result.size } : entry)])));
    } catch (e) {
      if (String(e).includes("editor_remote_changed")) setEditorConflict(true);
      else setEditorError(String(e));
    } finally { setEditorSaving(false); }
  }

  async function download(entry: Entry, confirmOpen: boolean) {
    if (entry.type !== "file") return;
    if (confirmOpen && downloadOnOpen === "confirm" && !window.confirm(`Скачать ${entry.name} с сервера?`)) return;
    setBusy(true); setError("");
    setDownloadedFile(null);
    try {
      const result = await rpc.call("file_download", { ...invocation, path: entry.path }) as { localPath: string; fileTarget: { kind: "host"; hostId: string; path: string } };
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
    finally { setBusy(false); }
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
      setTreeEntries({});
      await refresh();
      setBusy(true);
      const listings = await Promise.all(remaining.map(async (path) => {
        const result = await rpc.call("remote_list", { ...invocation, path: browserPath(path) }) as { entries?: Entry[] };
        return [path, sortEntries(result.entries ?? [])] as const;
      }));
      setTreeEntries((previous) => ({ ...previous, ...Object.fromEntries(listings) }));
      if (result.warning) setError(result.warning);
    } catch (e) { setRelocationError(String(e)); setError(String(e)); }
    finally { setBusy(false); }
  }

  function beginCreation(folder: Entry | null, kind: "file" | "directory") {
    setCreationError("");
    setCreation({ folder, kind, name: "" });
  }

  async function submitCreation() {
    if (!creation || busy) return;
    if (!creation.name.trim()) { setCreationError("Укажите имя."); return; }
    setBusy(true); setCreationError("");
    try {
      await rpc.call("remote_create", { ...invocation, parentPath: browserPath(creation.folder?.path ?? ""), name: creation.name, kind: creation.kind });
      const parent = creation.folder?.relativePath.replace(/^\.\//, "") ?? "";
      setCreation(null);
      if (parent) setExpandedPaths((paths) => paths.includes(parent) ? paths : [...paths, parent]);
      const result = await rpc.call("remote_list", { ...invocation, path: browserPath(parent) }) as { entries?: Entry[] };
      setTreeEntries((previous) => ({ ...previous, [parent]: sortEntries(result.entries ?? []) }));
    } catch (e) { setCreationError(String(e)); setError(String(e)); }
    finally { setBusy(false); }
  }

  function menuActions(entry: Entry | null): MenuAction[] {
    const actions: MenuAction[] = [];
    if (!entry || entry.type === "directory") {
      const folder = entry ?? (currentPath ? { path: currentPath, relativePath: currentPath, name: currentPath.split("/").pop()!, type: "directory" as const, size: 0, mtime: 0 } : null);
      actions.push({ label: "Новый файл", run: () => beginCreation(folder, "file") }, { label: "Новый раздел", run: () => beginCreation(folder, "directory") });
    }
    if (entry) {
      actions.push({ label: "Переименовать", run: () => beginRelocation(entry, "rename") }, { label: "Переместить", run: () => beginRelocation(entry, "move") });
      if (entry.type === "directory") actions.push({ label: "Скачать папку", run: () => void downloadDirectory(entry) }, { label: "Удалить папку", run: () => void removeRemote(entry) });
      else actions.push({ label: "Просмотр", run: () => void preview(entry) }, { label: "Редактировать", run: () => void preview(entry, true) }, { label: "Скачать", run: () => void download(entry, false) }, { label: "Открыть локально", run: () => void download(entry, true) }, { label: "Удалить", run: () => void removeRemote(entry) });
    }
    return actions;
  }

  function renderRows(folderPath = "", depth = 0): React.ReactNode {
    return (treeEntries[folderPath] ?? []).map((entry) => {
      const entryPath = entry.relativePath === "." ? "" : entry.relativePath.replace(/^\.\//, "");
      const isDirectory = entry.type === "directory";
      const isExpanded = expandedPaths.includes(entryPath);
      const isLoading = loadingFolder === entryPath;
      const iconType = isDirectory ? undefined : fileIconType(entry.name);
      const iconSource = iconType ? fileIconArtwork[iconType] : undefined;
      return <Fragment key={entry.path}>
        <li ref={(node) => { if (node) treeRows.current.set(entry.relativePath, node); else treeRows.current.delete(entry.relativePath); }} className={`sftp-row${isDirectory && entryPath === currentPath ? " is-current" : ""}${entry.relativePath === activeMatchPath ? " sftp-search-active" : ""}`} style={{ paddingLeft: `${depth * 18}px` }} onContextMenu={(event) => { event.preventDefault(); event.stopPropagation(); if (!busy) setContextMenu({ x: event.clientX, y: event.clientY, entry }); }}>
          {isDirectory
            ? <button className="sftp-tree-toggle" type="button" aria-label={`${isExpanded ? "Свернуть" : "Раскрыть"} ${entry.name}`} aria-expanded={isExpanded} disabled={busy || isLoading} onClick={() => void toggleFolder(entry)}>{isLoading ? "…" : isExpanded ? "▾" : "▸"}</button>
            : <span className="sftp-tree-toggle sftp-tree-spacer" aria-hidden="true" />}
          <button className="sftp-entry-name" type="button" onClick={() => isDirectory ? void toggleFolder(entry) : void preview(entry)} disabled={busy && !isLoading}>
            {iconSource ? <img src={iconSource} className="sftp-entry-icon sftp-file-icon" alt="" aria-hidden="true" />
              : <BBIcon name={isDirectory ? (isExpanded ? "FolderOpen" : "Folder") : "File"} className="sftp-entry-icon" aria-hidden="true" />}
            <span>{highlightedParts(entry.name, searchText).map((part, index) => part.match ? <mark key={index}>{part.text}</mark> : <Fragment key={index}>{part.text}</Fragment>)}</span>
          </button>
          <button className="sftp-row-menu-trigger" type="button" aria-label={`Действия: ${entry.name}`} aria-haspopup="menu" disabled={busy} onClick={(event) => { const rect = event.currentTarget.getBoundingClientRect(); setContextMenu({ x: rect.left, y: rect.bottom, entry }); }}>⋮</button>
        </li>
        {isDirectory && isExpanded && renderRows(entryPath, depth + 1)}
      </Fragment>;
    });
  }

  return <main className="sftp-explorer" onKeyDown={(event) => {
    if ((event.ctrlKey || event.metaKey) && event.key.toLowerCase() === "f" && !(event.target as HTMLElement).closest("[role=dialog]")) { event.preventDefault(); event.stopPropagation(); searchInput.current?.focus(); searchInput.current?.select(); }
  }} onContextMenu={(event) => {
    if ((event.target as HTMLElement).closest("header, [role=dialog], [role=menu]")) return;
    event.preventDefault();
    if (!busy && (effectiveProjectId || threadId)) setContextMenu({ x: event.clientX, y: event.clientY, entry: null });
  }} style={{ padding: 16, color: "var(--bb-color-text-primary, inherit)", fontFamily: "var(--bb-font-sans, sans-serif)" }}>
    <header style={{ display: "flex", gap: 8, alignItems: "center", marginBottom: 12 }}>
      <strong style={{ flex: 1 }}>SFTP Explorer</strong>
      <label style={{ display: "flex", alignItems: "center", gap: 6 }}>
        Проект
        <BbSelect
          ariaLabel="Проект"
          value={effectiveProjectId ?? ""}
          disabled={projectsLoading || !uiStateReady || busy}
          options={[{ value: "", label: "Выбрать проект…" }, ...projects.map((project) => ({ value: project.id, label: project.name }))]}
          onChange={(projectId) => { setSelectedProjectId(projectId); setProfile(undefined); setCurrentPath(""); setTreeEntries({}); setExpandedPaths([]); }}
        />
      </label>
      {profiles.length > 1 && <BbSelect ariaLabel="Профиль" value={profile ?? ""} options={profiles.map((name) => ({ value: name, label: name }))} onChange={(name) => { setProfile(name); setCurrentPath(""); setTreeEntries({}); setExpandedPaths([]); }} />}
      <button className="sftp-toolbar-button" type="button" title="Загрузить файл на сервер" aria-label="Загрузить файл на сервер" disabled={busy} onClick={() => uploadInput.current?.click()}><BBIcon name="sftp-upload" aria-hidden="true" /></button>
      <input ref={uploadInput} aria-label="Загрузить файл" type="file" disabled={busy} style={{ display: "none" }} onChange={(e) => { void uploadSelected(e.currentTarget.files?.[0]); e.currentTarget.value = ""; }} />
      <button className="sftp-toolbar-button" type="button" title="Открыть SSH-терминал" aria-label="Открыть SSH-терминал" disabled={busy || (!threadId && !effectiveProjectId)} onClick={async () => {
        setError("");
        try {
          const terminal = await rpc.call("ssh_open", invocation) as { terminalId: string };
          navigate.experimental_openTerminal({ terminalId: terminal.terminalId });
        } catch (e) { setError(String(e)); }
      }}><BBIcon name="Terminal" aria-hidden="true" /></button>
      <button className="sftp-toolbar-button" type="button" title="Обновить" aria-label="Обновить" onClick={() => void refresh()} disabled={!uiStateReady || busy}><BBIcon name="sftp-refresh" aria-hidden="true" /></button>
    </header>
    <div className="sftp-search">
      <BBIcon name="Search" aria-hidden="true" />
      <input ref={searchInput} aria-label="Найти файл или папку в дереве" placeholder="Найти в дереве…" value={searchText} onChange={(event) => { setSearchText(event.currentTarget.value); setSearchIndex(0); }} onKeyDown={(event) => {
        if (event.key === "Enter") { event.preventDefault(); stepSearch(event.shiftKey ? -1 : 1); }
        if (event.key === "Escape") { event.preventDefault(); setSearchText(""); setSearchIndex(0); treeList.current?.focus(); }
      }} />
      {searchText.trim() && <span className="sftp-search-count" role="status" aria-live="polite">{matches.length ? `${matchIndex + 1}/${matches.length}` : "Нет совпадений"}</span>}
      <button type="button" aria-label="Предыдущее совпадение" title="Предыдущее совпадение (Shift+Enter)" disabled={!matches.length} onClick={() => stepSearch(-1)}><BBIcon name="ChevronUp" aria-hidden="true" /></button>
      <button type="button" aria-label="Следующее совпадение" title="Следующее совпадение (Enter)" disabled={!matches.length} onClick={() => stepSearch(1)}><BBIcon name="ChevronDown" aria-hidden="true" /></button>
      {searchText && <button type="button" aria-label="Очистить поиск" title="Очистить поиск (Escape)" onClick={() => { setSearchText(""); setSearchIndex(0); searchInput.current?.focus(); }}><BBIcon name="X" aria-hidden="true" /></button>}
    </div>
    {error && <pre role="alert" style={{ whiteSpace: "pre-wrap", color: "var(--bb-color-danger, #d44)" }}>{error}</pre>}
    {downloadedFile && <p className="sftp-download-status" role="status">Скачано: <BBFileLink target={downloadedFile} location={null}>{downloadedFile.path}</BBFileLink></p>}
    {projectsLoading && <p>Загружаю проекты…</p>}
    {!projectsLoading && !effectiveProjectId && !threadId && <p>Выбери проект — загружу дерево удалённого каталога из SFTP-конфига проекта.</p>}
    {busy && <p>Подключение к серверу…</p>}
    {!busy && (effectiveProjectId || threadId) && (treeEntries[""] ?? []).length === 0 && !error && <p>Папка пуста.</p>}
    <ul ref={treeList} className="sftp-list" tabIndex={0} aria-label="Файлы и папки сервера" onKeyDown={(event) => {
      if (event.ctrlKey || event.altKey || event.metaKey || event.nativeEvent.isComposing) return;
      if (event.key.length === 1) { event.preventDefault(); setSearchText((previous) => previous + event.key); setSearchIndex(0); searchInput.current?.focus(); }
    }}>
      {renderRows()}
    </ul>
    {contextMenu && !busy && <ContextMenu x={contextMenu.x} y={contextMenu.y} actions={menuActions(contextMenu.entry)} onClose={() => setContextMenu(null)} />}
    {creation && <div className="sftp-preview-backdrop" role="presentation" onMouseDown={(event) => { if (event.target === event.currentTarget && !busy) setCreation(null); }}>
      <form className="sftp-relocation-dialog" role="dialog" aria-modal="true" aria-labelledby="sftp-create-title" onSubmit={(event) => { event.preventDefault(); void submitCreation(); }} onKeyDown={(event) => { if (event.key === "Escape" && !busy) setCreation(null); }}>
        <strong id="sftp-create-title">{creation.kind === "file" ? "Новый файл" : "Новый раздел"}</strong>
        <p>В папке: {creation.folder?.relativePath ?? "Корень дерева"}</p>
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
        <header className="sftp-preview-header"><strong title={previewFile.path}>{previewFile.path.split("/").pop()}{editorDirty ? " •" : ""}</strong><div className="sftp-editor-actions">
          {!previewLoading && previewFile.kind === "text" && previewFile.sha256 && !previewError && (editing
            ? <button type="button" disabled={editorSaving || !editorDirty} title="Сохранить на сервере (Ctrl+S)" onClick={() => void saveEditor()}>{editorSaving ? "Сохраняю…" : "Сохранить на сервере"}</button>
            : <button type="button" onClick={() => { setEditorText(previewFile.content); setEditing(true); }}>Редактировать</button>)}
          <button type="button" className="sftp-preview-close" disabled={editorSaving} aria-label="Закрыть просмотр" onClick={closePreview}><BBIcon name="X" aria-hidden="true" /></button>
        </div></header>
        {previewLoading ? <p>Загружаю файл…</p> : previewError ? <pre className="sftp-error" role="alert">{previewError}</pre>
          : previewFile.kind === "text" ? (editing ? <CodeEditor path={previewFile.path} value={editorText} readOnly={editorSaving} onChange={(value) => { setEditorText(value); setEditorNotice(""); }} onSave={() => void saveEditor()} /> : <BBSourceCode content={previewFile.content} path={previewFile.path} className="sftp-preview-code" />)
          : previewFile.kind === "unsupported" ? <p>{previewFile.message}</p>
          : <div className="sftp-preview-media">
            {previewFile.kind === "image" ? <img src={previewFile.dataUrl} alt={previewFile.entry.name} onError={() => setPreviewError("Не удалось показать изображение. Скачайте файл для открытия.")} />
              : previewFile.kind === "audio" ? <audio controls src={previewFile.dataUrl} onError={() => setPreviewError("Этот аудиоформат не поддерживается. Скачайте файл для открытия.")} />
              : <video controls playsInline src={previewFile.dataUrl} onError={() => setPreviewError("Этот видеоформат не поддерживается. Скачайте файл для открытия.")} />}
          </div>}
        {editorError && <pre className="sftp-editor-message" role="alert">{editorError}</pre>}
        {editorConflict && <div className="sftp-editor-conflict" role="alert"><p>Файл на сервере изменился после открытия. Ваши правки сохранены в редакторе.</p><div>
          <button type="button" disabled={editorSaving} onClick={() => { if (window.confirm("Перезаписать изменившийся файл на сервере вашей версией?")) void saveEditor(true); }}>Перезаписать серверную версию</button>
          <button type="button" disabled={editorSaving} onClick={() => { if (window.confirm("Отбросить ваши правки и загрузить текущую версию сервера?")) void preview(previewFile.entry, true); }}>Загрузить версию сервера</button>
          <button type="button" disabled={editorSaving} onClick={() => setEditorConflict(false)}>Продолжить редактирование</button>
        </div></div>}
        <footer className="sftp-preview-footer"><span role="status">{editorSaving ? "Сохраняю…" : editorNotice || (editorDirty ? "Есть несохранённые изменения" : `${(previewFile.size / 1024).toLocaleString("ru-RU", { maximumFractionDigits: 1 })} КБ`)}</span><button type="button" disabled={busy || editorSaving} onClick={() => void download(previewFile.entry, false)}>Скачать</button></footer>
      </section>
    </div>}
  </main>;
}

export default definePluginApp((app) => {
  app.slots.messageDirective({ id: "sftp-report", component: TransferReportCard });
  app.slots.experimental_messageMetadata({ id: "sftp-transfer-summary", placement: "above", component: AutomaticTransferReport });
  app.experimental_icons.register({ name: "sftp-refresh", component: ({ className }) => <svg className={className} viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.6" strokeLinecap="round" strokeLinejoin="round"><path d="M20 7v5h-5" /><path d="M20 12a8 8 0 1 0-2.35 5.65" /></svg> });
  app.experimental_icons.register({ name: "sftp-upload", component: ({ className }) => <svg className={className} viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.6" strokeLinecap="round" strokeLinejoin="round"><path d="M12 16V3m-5 5 5-5 5 5M4 16v4a1 1 0 0 0 1 1h14a1 1 0 0 0 1-1v-4" /></svg> });
  app.slots.navPanel({ id: "remote-explorer", title: "SFTP Explorer", icon: "Server", path: "remote", component: RemoteExplorer });
  app.slots.pendingInteraction({ id: "ssh-credentials", component: SshCredentialPrompt });
});
