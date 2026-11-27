import { AsyncLocalStorage } from "node:async_hooks";
import type { PluginAgentToolResult, PluginRowPresentation } from "@get-bb/plugin-sdk";
import { reportDisplayPaths } from "./report-paths";

export type TransferEvent = { kind: "upload" | "download" | "chown" | "error"; path: string; owner?: string; size?: number; localPath?: string; error?: string };
const activeReport = new AsyncLocalStorage<{ events: TransferEvent[]; remotePath?: string; localRoot?: string }>();
export function setReportRemotePath(remotePath: string, localRoot?: string) { const report = activeReport.getStore(); if (report) { report.remotePath = remotePath; report.localRoot = localRoot; } }
export function recordTransfer(event: TransferEvent) {
  const events = activeReport.getStore()?.events;
  if (!events) return;
  if (event.kind === "error" && events.some((previous) => previous.kind === "chown" && previous.error === event.error)) return;
  events.push(event);
}

const operations: Record<string, [string, string, string]> = {
  sftp_upload: ["Загружаю файл · SFTP", "Загрузка файла · SFTP", "upload"],
  sftp_upload_folder: ["Загружаю папку · SFTP", "Загрузка папки · SFTP", "upload"],
  sftp_download: ["Скачиваю файл · SFTP", "Скачивание файла · SFTP", "download"],
  sftp_download_folder: ["Скачиваю папку · SFTP", "Скачивание папки · SFTP", "download"],
  sftp_project_download: ["Скачиваю проект · SFTP", "Скачивание проекта · SFTP", "download"],
  sftp_sync: ["Синхронизирую файлы · SFTP", "Синхронизация · SFTP", "sync"],
  sftp_create: ["Создаю файл или папку · SFTP", "Создание · SFTP", "upload"],
};
export function transferPresentation(name: string): PluginRowPresentation | undefined {
  const operation = operations[name];
  return operation ? { label: { pending: operation[0], completed: operation[1] }, icon: { glyph: `sftp/${operation[2]}` }, tint: { light: "#3b789d", dark: "#74b8df" } } : undefined;
}
function object(value: unknown): Record<string, unknown> { return value !== null && typeof value === "object" && !Array.isArray(value) ? value as Record<string, unknown> : {}; }

function remoteConflict(failure: unknown): { path: string; reason: string } | undefined {
  const value = object(failure);
  return typeof value.remotePath === "string" && ["remote_changed_since_last_sync", "remote_exists_without_baseline", "both_sides_changed"].includes(String(value.reason))
    ? { path: value.remotePath, reason: String(value.reason) } : undefined;
}

export interface TransferSummary {
  uploaded: number; downloaded: number; ownershipChanged: number; errors: string[];
  conflicts: Record<string, unknown>[]; skipped: number; remotePath?: string; localRoot?: string; displayErrors?: string[];
  files: { path: string; displayPath?: string; uploaded?: boolean; downloaded?: boolean; chown?: string; chownError?: string; displayChownError?: string }[];
}

export function transferSummary(events: TransferEvent[], value: unknown, failure?: unknown): TransferSummary {
  const files = new Map<string, { path: string; uploaded?: boolean; downloaded?: boolean; chown?: string; chownError?: string }>();
  for (const event of events) {
    const row = files.get(event.path) ?? { path: event.path };
    if (event.kind === "upload" && !event.error) row.uploaded = true;
    if (event.kind === "download" && !event.error) row.downloaded = true;
    if (event.kind === "chown") { if (event.error) row.chownError = event.error; else row.chown = event.owner; }
    files.set(event.path, row);
  }
  const data = object(value);
  const results = Array.isArray(data.results) ? data.results.map(object) : [data];
  const exceptionConflict = remoteConflict(failure);
  const error = failure === undefined ? undefined : String(failure);
  const conflicts: Record<string, unknown>[] = [...results.filter((row) => row.status === "conflict"), ...(Array.isArray(data.conflicts) ? data.conflicts.map(object) : []), ...(exceptionConflict ? [exceptionConflict] : [])];
  const failures = new Map<string, string>(events.flatMap((event) => event.error && !(exceptionConflict && event.error === error) ? [[`${event.path}\0${event.error}`, event.path ? `${event.path}: ${event.error}` : event.error] as const] : []));
  if (error && !exceptionConflict && !events.some((event) => event.error === error)) failures.set(error, error);
  const rows = [...files.values()];
  return { uploaded: rows.filter((row) => row.uploaded).length, downloaded: rows.filter((row) => row.downloaded).length, ownershipChanged: rows.filter((row) => row.chown).length, errors: [...failures.values()], conflicts, skipped: results.filter((row) => ["ignored", "skipped", "cancelled"].includes(String(row.status))).length, files: rows };
}

export function mergeTransferSummaries(summaries: TransferSummary[]): TransferSummary {
  const files = new Map<string, TransferSummary["files"][number]>();
  for (const summary of summaries) for (const file of summary.files) files.set(file.path, { ...files.get(file.path), ...file });
  const rows = [...files.values()];
  const conflicts = new Map(summaries.flatMap(summary => summary.conflicts).map(row => [JSON.stringify([row.path ?? row.remotePath, row.reason]), row]));
  const roots = new Set(summaries.map(summary => summary.remotePath));
  const errorLabels = new Map<string, string>();
  for (const summary of summaries) summary.errors.forEach((error, index) => errorLabels.set(error, summary.displayErrors?.[index] ?? error));
  return { uploaded: rows.filter(row => row.uploaded).length, downloaded: rows.filter(row => row.downloaded).length,
    ownershipChanged: rows.filter(row => row.chown).length, files: rows, conflicts: [...conflicts.values()],
    errors: [...errorLabels.keys()], ...(summaries.some(summary => summary.displayErrors) ? { displayErrors: [...errorLabels.values()] } : {}),
    skipped: summaries.reduce((sum, summary) => sum + summary.skipped, 0),
    ...(roots.size === 1 && summaries[0]?.remotePath ? { remotePath: summaries[0].remotePath } : {}) };
}
export type ReportPublisher = (summary: TransferSummary) => Promise<{ previewDirective: string }>;

async function publishReport(summary: TransferSummary, publish?: ReportPublisher) {
  if (!publish) return {};
  try { return await publish(summary); }
  catch { return { reportWarning: "Карточку отчёта сохранить не удалось. Покажите reportText в чате." }; }
}

export function formatTransferReport(summary: ReturnType<typeof transferSummary>): string {
  const lines = [`SFTP · ↑ Загружено: ${summary.uploaded} · ↓ Скачано: ${summary.downloaded}`, `Смена владельца/группы: ${summary.ownershipChanged} · Ошибок: ${summary.errors.length} · Конфликтов: ${summary.conflicts.length} · Пропущено: ${summary.skipped}`];
  for (const row of summary.files.slice(0, 50)) {
    lines.push(`${row.uploaded ? "↑" : row.downloaded ? "↓" : "•"} ${row.displayPath ?? row.path}`);
    if (row.chown) lines.push(`  ✓ chown: ${row.chown} — ${row.chown.includes(":") ? "владелец и группа изменены" : "владелец изменён"}`);
    if (row.chownError) lines.push("  ✗ chown не выполнен");
  }
  if (summary.files.length > 50) lines.push(`…ещё ${summary.files.length - 50} файлов; полный список ниже.`);
  for (const failure of summary.displayErrors ?? summary.errors) lines.push(`Ошибка: ${failure}`);
  for (const conflict of summary.conflicts.slice(0, 20)) lines.push(`Конфликт: ${String(conflict.displayPath ?? conflict.path ?? conflict.remotePath ?? "")} — ${String(conflict.reason ?? "требуется выбор версии")}`);
  return lines.join("\n");
}

export async function collectTransferReport<T>(run: () => Promise<T>, remotePath?: string, localRoot?: string) {
  return activeReport.run({ events: [], remotePath, localRoot }, async () => {
    let value: T | undefined;
    let error: string | undefined;
    let failure: unknown;
    try { value = await run(); } catch (caught) { failure = caught; error = String(caught); }
    const report = activeReport.getStore()!;
    let summary = transferSummary(report.events, value, failure);
    if (report.remotePath) summary = reportDisplayPaths(summary, report.remotePath, report.localRoot);
    return { value, error, summary, reportText: formatTransferReport(summary) };
  });
}

/** RPC/CLI keep their original result fields and also expose confirmed transfer facts. */
export async function withTransferReport<T>(run: () => Promise<T>, publish?: ReportPublisher, remotePath?: string, localRoot?: string) {
  const { value, error, summary, reportText } = await collectTransferReport(run, remotePath, localRoot);
  const presentation = await publishReport(summary, publish);
  if (error) throw new Error(`${error}\n\n${reportText}${"previewDirective" in presentation ? `\n\n${presentation.previewDirective}` : ""}`);
  return { ...object(value), report: summary, reportText, ...presentation };
}

export async function reportAgentTransfer(run: () => Promise<unknown>, publish?: ReportPublisher): Promise<PluginAgentToolResult> {
  const { value, error, summary, reportText } = await collectTransferReport(run);
  const presentation = await publishReport(summary, publish);
  return { content: [
    { type: "text", text: `${reportText}${"previewDirective" in presentation ? `\n\nBB automatically attaches the transfer summary to your latest answer. Optional explicit card placement (outside code fences):\n${presentation.previewDirective}` : ""}` },
    { type: "text", text: JSON.stringify({ ...object(value), ...(error ? { error } : {}), report: summary, ...presentation }, null, 2) },
  ], ...(error || summary.errors.length || summary.conflicts.length ? { isError: true } : {}) };
}
