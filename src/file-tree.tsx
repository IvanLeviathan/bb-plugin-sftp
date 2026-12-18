import { type MouseEvent, type ReactNode, type Ref } from "react";
import { experimental_Icon as BBIcon } from "@get-bb/plugin-sdk/app";
import { fileIconType } from "./file-icon-types";
import { fileIconArtwork } from "./file-icon-artwork";
import { comparisonLabels, formatBytes, formatMtime, type ComparisonStatus } from "./comparison";

export type TreeEntry = {
  path: string;
  relativePath: string;
  name: string;
  type: "file" | "directory";
  size?: number;
  mtime?: number;
};
export type MenuPosition = { x: number; y: number; trigger: HTMLElement | null };

export type SortKey = "name" | "size" | "mtime";
export type SortDirection = "asc" | "desc";
export type SortSpec = { key: SortKey; direction: SortDirection };
export type GitFileStatus = "modified" | "untracked" | "ignored";

export function sortEntries<T extends TreeEntry>(entries: T[], sort: SortSpec = { key: "name", direction: "asc" }): T[] {
  const dir = sort.direction === "asc" ? 1 : -1;
  return [...entries].sort((a, b) => {
    if (a.type !== b.type) return a.type === "directory" ? -1 : 1;
    if (sort.key === "size") {
      const diff = (a.size ?? 0) - (b.size ?? 0);
      if (diff !== 0) return diff * dir;
    } else if (sort.key === "mtime") {
      const diff = (a.mtime ?? 0) - (b.mtime ?? 0);
      if (diff !== 0) return diff * dir;
    }
    return a.name.localeCompare(b.name) * dir;
  });
}

export function ComparisonDot({ name, status, onCheck }: {
  name: string;
  status?: ComparisonStatus;
  onCheck?: () => void;
}) {
  if (!status || status === "unknown") return <span className="sftp-dot-slot" aria-hidden="true" />;
  const label = comparisonLabels[status];
  const dot = (
    <span
      role="img"
      aria-label={label}
      title={onCheck ? undefined : label}
      className={`sftp-comparison-dot is-${status}`}
    />
  );
  if (!onCheck) return <span className="sftp-dot-slot">{dot}</span>;
  return (
    <button
      type="button"
      className="sftp-dot-button"
      aria-label={`Проверить статус: ${name}`}
      title={`${label} · Проверить`}
      disabled={status === "pending"}
      onClick={(event) => {
        event.stopPropagation();
        onCheck();
      }}
    >
      {dot}
    </button>
  );
}

export function FileTreeRow({
  entry,
  depth,
  expanded = false,
  loading = false,
  disabled = false,
  menuDisabled = false,
  selected = false,
  comparisonStatus,
  gitStatus,
  sideBadge,
  onCheckStatus,
  className = "",
  rowRef,
  label,
  onToggle,
  onOpen,
  onSelect,
  onMenu,
}: {
  entry: TreeEntry;
  depth: number;
  expanded?: boolean;
  loading?: boolean;
  disabled?: boolean;
  menuDisabled?: boolean;
  selected?: boolean;
  comparisonStatus?: ComparisonStatus;
  gitStatus?: GitFileStatus;
  sideBadge?: "local" | "server" | "both";
  onCheckStatus?: () => void;
  className?: string;
  rowRef?: Ref<HTMLLIElement>;
  label?: ReactNode;
  onToggle?: () => void;
  onOpen: () => void;
  onSelect?: (event: MouseEvent<HTMLButtonElement>) => void;
  onMenu: (position: MenuPosition) => void;
}) {
  const directory = entry.type === "directory";
  const iconType = directory ? undefined : fileIconType(entry.name);
  const artwork = iconType ? fileIconArtwork[iconType] : undefined;
  const sizeLabel = !directory ? formatBytes(entry.size) : "";
  const mtimeLabel = formatMtime(entry.mtime);
  const toggleHandler = onToggle ?? onOpen;
  const gitClass = gitStatus ? ` is-git-${gitStatus}` : "";
  const sideLabel = sideBadge === "local" ? "L" : sideBadge === "server" ? "S" : sideBadge === "both" ? "L·S" : "";
  const sideTitle = sideBadge === "local" ? "Только локально" : sideBadge === "server" ? "Только на сервере" : sideBadge === "both" ? "Есть с обеих сторон" : undefined;
  return (
    <li
      ref={rowRef}
      data-tree-path={entry.relativePath}
      data-selected={selected ? "true" : undefined}
      className={`sftp-row${selected ? " is-selected" : ""}${sideBadge ? ` is-side-${sideBadge}` : ""} ${className}`}
      style={{ paddingInlineStart: 6 + depth * 16 }}
      onContextMenu={(event) => {
        event.preventDefault();
        event.stopPropagation();
        if (!menuDisabled) {
          onMenu({
            x: event.clientX,
            y: event.clientY,
            trigger: event.target instanceof HTMLElement ? event.target.closest("button") : null,
          });
        }
      }}
    >
      {directory ? (
        <button
          className="sftp-tree-toggle"
          type="button"
          data-select-row
          aria-label={`${expanded ? "Свернуть" : "Раскрыть"} ${entry.name}`}
          aria-expanded={expanded}
          disabled={disabled || loading}
          onClick={toggleHandler}
        >
          {loading ? "…" : <BBIcon name={expanded ? "ChevronDown" : "ChevronRight"} aria-hidden="true" />}
        </button>
      ) : (
        <span className="sftp-tree-toggle sftp-tree-spacer" aria-hidden="true" />
      )}
      <button
        className="sftp-entry-name"
        type="button"
        data-select-row
        title={entry.relativePath}
        disabled={disabled || loading}
        onClick={(event) => {
          if (onSelect && (event.shiftKey || event.ctrlKey || event.metaKey)) {
            onSelect(event);
            return;
          }
          onSelect?.(event);
          onOpen();
        }}
      >
        {artwork ? (
          <img src={artwork} className="sftp-entry-icon sftp-file-icon" alt="" />
        ) : (
          <BBIcon name={directory ? (expanded ? "FolderOpen" : "Folder") : "File"} className="sftp-entry-icon" aria-hidden="true" />
        )}
        <span className={`sftp-entry-text${gitClass}`}>{label ?? entry.name}</span>
      </button>
      {sideLabel && <span className={`sftp-side-badge is-${sideBadge}`} title={sideTitle}>{sideLabel}</span>}
      {sizeLabel && <span className="sftp-entry-size">{sizeLabel}</span>}
      {mtimeLabel && <span className="sftp-entry-mtime" title={mtimeLabel}>{mtimeLabel}</span>}
      <ComparisonDot name={entry.name} status={comparisonStatus} onCheck={onCheckStatus} />
      <button
        className="sftp-row-menu-trigger"
        type="button"
        aria-label={`Действия: ${entry.name}`}
        title="Действия"
        aria-haspopup="menu"
        disabled={menuDisabled}
        onClick={(event) => {
          const rect = event.currentTarget.getBoundingClientRect();
          onMenu({ x: rect.left, y: rect.bottom, trigger: event.currentTarget });
        }}
      >
        <span aria-hidden="true">⋮</span>
      </button>
    </li>
  );
}
