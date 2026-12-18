import { useRef, type KeyboardEvent, type MouseEvent, type RefObject } from "react";

export type KeyNavRow = {
  path: string;
  isDirectory: boolean;
  expanded?: boolean;
};

export function parentRelativePath(value: string): string {
  const normalized = value.replace(/\\/g, "/").replace(/\/+$/, "");
  const index = normalized.lastIndexOf("/");
  return index >= 0 ? normalized.slice(0, index) : "";
}

export function revealTreeRow(tree: HTMLElement | null, path: string): void {
  if (!tree) return;
  const rows = Array.from(tree.querySelectorAll<HTMLElement>("[data-tree-path]"));
  const target = rows.find((row) => row.dataset.treePath === path);
  target?.scrollIntoView?.({ block: "nearest" });
}

export function focusFileTree(event: MouseEvent<HTMLElement>, tree: HTMLElement | null): void {
  const target = event.target as Element;
  if (!event.currentTarget.contains(target)) return;
  const control = target.closest("button,input,select,textarea,a,[role=menuitem]");
  if (control === null || control.hasAttribute("data-select-row")) {
    tree?.focus({ preventScroll: true });
  }
}

export function rangeSelectPaths(
  rows: readonly { path: string }[],
  anchor: string | null,
  target: string,
): string[] {
  if (anchor === null) return [target];
  const start = rows.findIndex((row) => row.path === anchor);
  const end = rows.findIndex((row) => row.path === target);
  if (start < 0 || end < 0) return [target];
  return rows.slice(Math.min(start, end), Math.max(start, end) + 1).map((row) => row.path);
}

export function useRightCtrlRefresh(tree: RefObject<HTMLElement | null>, refresh: () => void) {
  const pressed = useRef(false);
  const cancel = () => { pressed.current = false; };
  return {
    onKeyDownCapture(event: KeyboardEvent<HTMLElement>) {
      if (event.code !== "ControlRight") cancel();
      else if (!event.repeat) {
        pressed.current = event.target === tree.current && !event.altKey && !event.metaKey && !event.shiftKey;
      }
    },
    onKeyUp(event: KeyboardEvent<HTMLElement>) {
      if (event.code !== "ControlRight") return;
      const shouldRefresh = pressed.current && event.target === tree.current && !event.ctrlKey;
      cancel();
      if (shouldRefresh) refresh();
    },
    onPointerDownCapture: cancel,
    onBlur: cancel,
  };
}

export function navigateFileTree<Row extends KeyNavRow>(
  event: KeyboardEvent<HTMLElement>,
  options: {
    rows: readonly Row[];
    currentPath: string | null;
    toggleFolder: (row: Row) => void;
    activate: (row: Row) => void;
    select: (row: Row, keys: { shiftKey: boolean; ctrlKey: boolean; metaKey: boolean }) => void;
    revealParent: () => void;
    switchTree?: (backward: boolean) => boolean;
    search?: {
      query: string;
      change: (query: string) => void;
      step: (direction: -1 | 1) => void;
    };
  },
): void {
  const { rows, currentPath, toggleFolder, activate, select, revealParent, switchTree, search } = options;
  if (event.target !== event.currentTarget || event.nativeEvent.isComposing || event.altKey || event.ctrlKey || event.metaKey) return;
  if (event.key === "Tab") {
    if (switchTree?.(event.shiftKey)) event.preventDefault();
    return;
  }
  if (search) {
    if (search.query !== "" && (event.key === "ArrowLeft" || event.key === "ArrowRight" || event.key === "Enter")) {
      search.change("");
    }
    if (search.query !== "" && !event.shiftKey) {
      if (event.key === "Escape") {
        event.stopPropagation();
        search.change("");
        event.preventDefault();
        return;
      }
      if (event.key === "Backspace") {
        search.change([...search.query].slice(0, -1).join(""));
        event.preventDefault();
        return;
      }
      if (event.key === "ArrowUp" || event.key === "ArrowDown") {
        search.step(event.key === "ArrowDown" ? 1 : -1);
        event.preventDefault();
        return;
      }
    }
    if ([...event.key].length === 1 && (event.key !== " " || search.query !== "")) {
      search.change(search.query + event.key);
      event.preventDefault();
      return;
    }
  }
  if (!["ArrowUp", "ArrowDown", "ArrowLeft", "ArrowRight", "Enter"].includes(event.key) || rows.length === 0) return;
  event.preventDefault();

  const index = rows.findIndex((row) => row.path === currentPath);
  const current = rows[index];
  const move = (row: Row | undefined) => {
    if (!row) return;
    select(row, { shiftKey: event.shiftKey, ctrlKey: false, metaKey: false });
    revealTreeRow(event.currentTarget, row.path);
  };
  if (!current) {
    move(rows[0]);
    return;
  }
  switch (event.key) {
    case "ArrowUp":
      move(rows[index - 1]);
      break;
    case "ArrowDown":
      move(rows[index + 1]);
      break;
    case "ArrowRight":
      if (current.isDirectory && !current.expanded) toggleFolder(current);
      else move(rows[index + 1]);
      break;
    case "ArrowLeft":
      if (current.isDirectory && current.expanded) toggleFolder(current);
      else {
        const parent = rows.find((row) => row.path === parentRelativePath(current.path));
        if (parent) move(parent);
        else revealParent();
      }
      break;
    case "Enter":
      activate(current);
      break;
  }
}
