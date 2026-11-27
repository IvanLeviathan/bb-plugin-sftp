import { Fragment, useEffect, useState, type ReactNode, type Ref } from "react";
import { experimental_Icon as BBIcon } from "@get-bb/plugin-sdk/app";
import { fileIconType } from "./file-icon-types";
import { fileIconArtwork } from "./file-icon-artwork";

export type TreeEntry = { path: string; relativePath: string; name: string; type: "file" | "directory" };
export type MenuPosition = { x: number; y: number; trigger: HTMLElement | null };

export function sortEntries<T extends TreeEntry>(entries: T[]): T[] {
  return [...entries].sort((a, b) => a.type === b.type ? a.name.localeCompare(b.name) : a.type === "directory" ? -1 : 1);
}

export function FileTreeRow({ entry, depth, expanded = false, loading = false, disabled = false, menuDisabled = false, className = "", rowRef, label, onOpen, onMenu }: {
  entry: TreeEntry; depth: number; expanded?: boolean; loading?: boolean; disabled?: boolean; menuDisabled?: boolean;
  className?: string; rowRef?: Ref<HTMLLIElement>; label?: ReactNode;
  onOpen: () => void; onMenu: (position: MenuPosition) => void;
}) {
  const directory = entry.type === "directory";
  const iconType = directory ? undefined : fileIconType(entry.name);
  const artwork = iconType ? fileIconArtwork[iconType] : undefined;
  return <li ref={rowRef} className={`sftp-row ${className}`} style={{ paddingInlineStart: depth * 14 }} onContextMenu={(event) => {
    event.preventDefault(); event.stopPropagation();
    if (!menuDisabled) onMenu({ x: event.clientX, y: event.clientY, trigger: event.target instanceof HTMLElement ? event.target.closest("button") : null });
  }}>
    {directory
      ? <button className="sftp-tree-toggle" type="button" aria-label={`${expanded ? "Свернуть" : "Раскрыть"} ${entry.name}`} aria-expanded={expanded} disabled={disabled || loading} onClick={onOpen}>
        {loading ? "…" : <BBIcon name={expanded ? "ChevronDown" : "ChevronRight"} aria-hidden="true" />}
      </button>
      : <span className="sftp-tree-toggle sftp-tree-spacer" aria-hidden="true" />}
    <button className="sftp-entry-name" type="button" title={entry.name} onClick={onOpen} disabled={disabled || loading}>
      {artwork ? <img src={artwork} className="sftp-entry-icon sftp-file-icon" alt="" />
        : <BBIcon name={directory ? (expanded ? "FolderOpen" : "Folder") : "File"} className="sftp-entry-icon" aria-hidden="true" />}
      <span>{label ?? entry.name}</span>
    </button>
    <button className="sftp-row-menu-trigger" type="button" aria-label={`Действия: ${entry.name}`} title="Действия" aria-haspopup="menu" disabled={menuDisabled} onClick={(event) => {
      const rect = event.currentTarget.getBoundingClientRect();
      onMenu({ x: rect.left, y: rect.bottom, trigger: event.currentTarget });
    }}><span aria-hidden="true">⋮</span></button>
  </li>;
}

type LocalListing = { entries: TreeEntry[] };
type LocalTreeProps = {
  revision: number;
  reveal: { path: string } | null;
  list: (path: string) => Promise<LocalListing>;
  onOpen: (entry: TreeEntry) => void;
  onMenu: (entry: TreeEntry | null, position: MenuPosition) => void;
  busy: boolean;
};

export function LocalFileTree(props: LocalTreeProps) {
  return <ul className="sftp-list" aria-label="Файлы и папки проекта" onContextMenu={(event) => {
    if (props.busy) return;
    event.preventDefault();
    props.onMenu(null, { x: event.clientX, y: event.clientY, trigger: null });
  }}><LocalFolderRows {...props} path="" depth={0} /></ul>;
}

function LocalFolderRows({ path, depth, ...props }: LocalTreeProps & { path: string; depth: number }) {
  const { revision, reveal, list, onOpen, onMenu, busy } = props;
  const [listing, setListing] = useState<LocalListing | null>(null);
  const [expanded, setExpanded] = useState<string[]>([]);
  const [error, setError] = useState("");
  useEffect(() => {
    let current = true;
    void list(path).then((result) => {
      if (!current) return;
      setListing({ ...result, entries: sortEntries(result.entries) });
      setError("");
    }).catch((failure: unknown) => { if (current) setError(String(failure)); });
    return () => { current = false; };
  }, [list, path, revision]);

  useEffect(() => {
    if (!reveal || (path && !reveal.path.startsWith(`${path}/`))) return;
    const child = reveal.path.slice(path ? path.length + 1 : 0).split("/")[0];
    if (child) {
      const childPath = path ? `${path}/${child}` : child;
      setExpanded((previous) => previous.includes(childPath) ? previous : [...previous, childPath]);
    }
  }, [path, reveal]);

  if (error) return <li role="alert" className="sftp-tree-message">{error}</li>;
  if (!listing) return <li role="status" className="sftp-tree-message">Загружаю файлы…</li>;
  if (!listing.entries.length) return <li className="sftp-tree-message" style={{ paddingInlineStart: 12 + depth * 14 }}>Папка пуста</li>;

  return <>{listing.entries.map((entry) => {
    const isExpanded = expanded.includes(entry.relativePath);
    return <Fragment key={entry.relativePath}>
      <FileTreeRow entry={entry} depth={depth} expanded={isExpanded} menuDisabled={busy} onOpen={() => {
        if (entry.type === "file") onOpen(entry);
        else setExpanded((previous) => isExpanded ? previous.filter((item) => item !== entry.relativePath) : [...previous, entry.relativePath]);
      }} onMenu={(position) => onMenu(entry, position)} />
      {isExpanded && <LocalFolderRows {...props} path={entry.relativePath} depth={depth + 1} />}
    </Fragment>;
  })}</>;
}
