import { useCallback, useState } from "react";
import { experimental_copyToClipboard, experimental_Icon as BBIcon, experimental_SourceCode as BBSourceCode } from "@get-bb/plugin-sdk/app";
import type { FilePreview } from "./preview";
import type { DiffResult } from "./line-diff";
import { CodeEditor } from "./code-editor";

export type WorkbenchView = "local" | "remote" | "diff";
export type SaveIndicator = "clean" | "dirty" | "saving" | "error";

export interface WorkbenchSideState {
  preview: FilePreview | null;
  loading: boolean;
  error: string;
  draft: string;
  editing: boolean;
  saving: boolean;
  saveError: string;
  notice: string;
  conflict: boolean;
}

export function FileWorkbench({
  relativePath,
  name,
  view,
  onViewChange,
  canCompare,
  canTransfer,
  busy,
  local,
  remote,
  diffLoading,
  diffError,
  diffResult,
  onStartEdit,
  onDraftChange,
  onSave,
  onReload,
  onDismissConflict,
  onUpload,
  onDownload,
  onClose,
}: {
  relativePath: string;
  name: string;
  view: WorkbenchView;
  onViewChange: (view: WorkbenchView) => void;
  canCompare: boolean;
  canTransfer: boolean;
  busy: boolean;
  local: WorkbenchSideState;
  remote: WorkbenchSideState;
  diffLoading: boolean;
  diffError: string;
  diffResult: DiffResult | null;
  onStartEdit: (side: "local" | "remote") => void;
  onDraftChange: (side: "local" | "remote", value: string) => void;
  onSave: (side: "local" | "remote", overwrite?: boolean) => void;
  onReload: (side: "local" | "remote") => void;
  onDismissConflict: (side: "local" | "remote") => void;
  onUpload: () => void;
  onDownload: () => void;
  onClose: () => void;
}) {
  const [copied, setCopied] = useState(false);

  const activeSide: "local" | "remote" = view === "remote" ? "remote" : "local";
  const sideState = activeSide === "local" ? local : remote;
  const activeDirty = !!sideState.preview && sideState.editing && sideState.draft !== sideState.preview.content;
  const localDirty = !!local.preview && local.editing && local.draft !== local.preview.content;
  const remoteDirty = !!remote.preview && remote.editing && remote.draft !== remote.preview.content;

  const indicator: SaveIndicator = sideState.saving
    ? "saving"
    : sideState.saveError
      ? "error"
      : activeDirty
        ? "dirty"
        : "clean";

  const copyPath = useCallback(() => {
    void experimental_copyToClipboard({ text: relativePath }).then(() => {
      setCopied(true);
      window.setTimeout(() => setCopied(false), 1200);
    }).catch(() => undefined);
  }, [relativePath]);

  const indicatorLabel = indicator === "saving"
    ? "Сохраняю…"
    : indicator === "error"
      ? "Ошибка сохранения"
      : indicator === "dirty"
        ? "Не сохранено"
        : "";

  return (
    <section
      className="sftp-workbench"
      aria-label={`Файл ${relativePath}`}
      onKeyDown={(event) => {
        if (event.key === "Escape" && !event.defaultPrevented) {
          event.stopPropagation();
          onClose();
        }
      }}
    >
      <header className="sftp-wb-toolbar">
        <div className="sftp-wb-left">
          <button
            type="button"
            className="sftp-wb-path"
            title={`${relativePath} — нажмите, чтобы скопировать путь`}
            onClick={copyPath}
          >
            <BBIcon name="File" aria-hidden="true" />
            <span>{copied ? "Скопировано!" : relativePath}</span>
          </button>
          <div className="sftp-sort-group sftp-wb-tabs" role="tablist" aria-label="Вид файла">
            <button
              type="button"
              role="tab"
              aria-selected={view === "local"}
              className={`sftp-toolbar-button sftp-toolbar-pill${view === "local" ? " is-active" : ""}`}
              onClick={() => onViewChange("local")}
            >
              Local{localDirty ? " •" : ""}
            </button>
            <button
              type="button"
              role="tab"
              aria-selected={view === "remote"}
              className={`sftp-toolbar-button sftp-toolbar-pill${view === "remote" ? " is-active" : ""}`}
              disabled={!canCompare}
              onClick={() => onViewChange("remote")}
            >
              Server{remoteDirty ? " •" : ""}
            </button>
            <button
              type="button"
              role="tab"
              aria-selected={view === "diff"}
              className={`sftp-toolbar-button sftp-toolbar-pill${view === "diff" ? " is-active" : ""}`}
              disabled={!canCompare}
              onClick={() => onViewChange("diff")}
            >
              Diff
            </button>
          </div>
        </div>
        <div className="sftp-wb-right">
          {view !== "diff" && indicator !== "clean" && (
            <span className={`sftp-wb-status is-${indicator}`} role="status">
              <span className="sftp-wb-status-dot" aria-hidden="true" />
              {indicatorLabel}
            </span>
          )}
          {view === "diff" && diffResult && (
            <span className="sftp-diff-stats">
              <span className="is-added">+{diffResult.added}</span>{" "}
              <span className="is-removed">-{diffResult.removed}</span>
            </span>
          )}
          {view !== "diff" && (
            <button
              type="button"
              className="sftp-pane-action"
              title="Перезагрузить файл"
              aria-label="Перезагрузить файл"
              disabled={sideState.loading || sideState.saving}
              onClick={() => onReload(activeSide)}
            >
              <BBIcon name="sftp-refresh" aria-hidden="true" />
            </button>
          )}
          {view !== "diff" && sideState.preview?.kind === "text" && sideState.preview.sha256 && !sideState.error && (
            sideState.editing ? (
              <button
                type="button"
                className="sftp-toolbar-button sftp-toolbar-pill sftp-wb-save"
                disabled={sideState.saving || !activeDirty}
                title="Сохранить (Ctrl+S)"
                onClick={() => onSave(activeSide)}
              >
                {sideState.saving ? "Сохраняю…" : "Сохранить"}
              </button>
            ) : (
              <button
                type="button"
                className="sftp-toolbar-button sftp-toolbar-pill"
                onClick={() => onStartEdit(activeSide)}
              >
                Редактировать
              </button>
            )
          )}
          {canTransfer && view === "diff" && (
            <>
              <button type="button" className="sftp-toolbar-button sftp-toolbar-pill" disabled={busy} onClick={onUpload}>
                Upload
              </button>
              <button type="button" className="sftp-toolbar-button sftp-toolbar-pill" disabled={busy} onClick={onDownload}>
                Download
              </button>
            </>
          )}
          <button
            type="button"
            className="sftp-pane-action"
            title="Закрыть редактор (Escape)"
            aria-label="Закрыть редактор"
            onClick={onClose}
          >
            <BBIcon name="X" aria-hidden="true" />
          </button>
        </div>
      </header>

      <div className="sftp-wb-body">
        {view === "diff" ? (
          diffLoading ? (
            <p className="sftp-tree-message" role="status">Сравниваю локальную и серверную версии…</p>
          ) : diffError ? (
            <pre className="sftp-editor-message" role="alert">{diffError}</pre>
          ) : diffResult ? (
            <div className="sftp-diff-view" role="region" aria-label="Различия файлов">
              {diffResult.truncated && <p className="sftp-tree-message">Файл слишком большой — показан упрощённый diff.</p>}
              {diffResult.added === 0 && diffResult.removed === 0 ? (
                <p className="sftp-tree-message">Файлы полностью совпадают.</p>
              ) : (
                diffResult.lines.map((line, idx) => (
                  <div key={idx} className={`sftp-diff-line is-${line.kind}`}>
                    <span className="sftp-diff-ln">{line.localLine ?? ""}</span>
                    <span className="sftp-diff-ln">{line.remoteLine ?? ""}</span>
                    <span className="sftp-diff-sign">{line.kind === "added" ? "+" : line.kind === "removed" ? "-" : " "}</span>
                    <span className="sftp-diff-text">{line.text || " "}</span>
                  </div>
                ))
              )}
            </div>
          ) : (
            <p className="sftp-tree-message">Откройте файл, чтобы увидеть различия.</p>
          )
        ) : sideState.loading ? (
          <p className="sftp-tree-message" role="status">Загружаю {activeSide === "local" ? "локальный" : "серверный"} файл…</p>
        ) : sideState.error ? (
          <pre className="sftp-editor-message" role="alert">{sideState.error}</pre>
        ) : !sideState.preview ? (
          <p className="sftp-tree-message">Файл недоступен.</p>
        ) : sideState.preview.kind === "text" ? (
          sideState.editing ? (
            <CodeEditor
              path={`${activeSide}:${sideState.preview.path}`}
              value={sideState.draft}
              readOnly={sideState.saving}
              onChange={(value) => onDraftChange(activeSide, value)}
              onSave={() => onSave(activeSide)}
            />
          ) : (
            <BBSourceCode content={sideState.preview.content} path={sideState.preview.path} className="sftp-wb-source" />
          )
        ) : sideState.preview.kind === "unsupported" ? (
          <p className="sftp-tree-message">{sideState.preview.message}</p>
        ) : (
          <div className="sftp-preview-media sftp-wb-media">
            {sideState.preview.kind === "image" ? (
              <img src={sideState.preview.dataUrl} alt={name} />
            ) : sideState.preview.kind === "audio" ? (
              <audio controls src={sideState.preview.dataUrl} />
            ) : (
              <video controls playsInline src={sideState.preview.dataUrl} />
            )}
          </div>
        )}
      </div>

      {view !== "diff" && sideState.saveError && <pre className="sftp-editor-message" role="alert">{sideState.saveError}</pre>}
      {view !== "diff" && sideState.conflict && (
        <div className="sftp-editor-conflict" role="alert">
          <p>
            {activeSide === "local"
              ? "Локальный файл изменился после открытия."
              : "Файл на сервере изменился после открытия."}{" "}
            Ваши правки сохранены в черновике.
          </p>
          <div>
            <button type="button" disabled={sideState.saving} onClick={() => onSave(activeSide, true)}>
              {activeSide === "local" ? "Перезаписать локальный" : "Перезаписать на сервере"}
            </button>
            <button type="button" disabled={sideState.saving} onClick={() => onReload(activeSide)}>
              Загрузить свежую версию
            </button>
            <button type="button" onClick={() => onDismissConflict(activeSide)}>
              Продолжить правку
            </button>
          </div>
        </div>
      )}
      <footer className="sftp-wb-footer">
        <span role="status">
          {view === "diff"
            ? `${relativePath}`
            : sideState.saving
              ? "Сохраняю…"
              : sideState.notice || (sideState.preview ? `${(sideState.preview.size / 1024).toLocaleString("ru-RU", { maximumFractionDigits: 1 })} КБ · ${activeSide === "local" ? "Локально" : "На сервере"}` : "")}
        </span>
        {view === "remote" && canTransfer && (
          <button type="button" className="sftp-toolbar-button sftp-toolbar-pill" disabled={busy || sideState.saving} onClick={onDownload}>
            Скачать локально
          </button>
        )}
        {view === "local" && canTransfer && (
          <button type="button" className="sftp-toolbar-button sftp-toolbar-pill" disabled={busy || sideState.saving} onClick={onUpload}>
            Загрузить на сервер
          </button>
        )}
      </footer>
    </section>
  );
}
