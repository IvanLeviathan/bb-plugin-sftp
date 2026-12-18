export type DraftSide = "local" | "remote";

export interface DirtyDraft {
  scope: string;
  side: DraftSide;
  path: string;
  content: string;
}

const drafts = new Map<string, DirtyDraft>();

function draftKey(scope: string, side: DraftSide, path: string): string {
  return `${scope}:${side}:${path}`;
}

export function getDirtyDraft(scope: string, side: DraftSide, path: string): DirtyDraft | undefined {
  return drafts.get(draftKey(scope, side, path));
}

export function setDirtyDraft(draft: DirtyDraft): void {
  drafts.set(draftKey(draft.scope, draft.side, draft.path), draft);
}

export function clearDirtyDraft(scope: string, side: DraftSide, path: string): void {
  drafts.delete(draftKey(scope, side, path));
}

export function hasDirtyDraft(scope: string, side: DraftSide, path: string): boolean {
  return drafts.has(draftKey(scope, side, path));
}

export function resetDraftStore(): void {
  drafts.clear();
}
