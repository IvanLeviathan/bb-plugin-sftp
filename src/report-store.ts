import { randomUUID } from "node:crypto";
import type { BbPluginApi } from "@get-bb/plugin-sdk";
import type { ReportPublisher, TransferSummary } from "./transfer-report";
import { automaticReportForMessage, invalidateAutomaticReports, type AutomaticReportRow } from "./automatic-reports";
import { loadConfig } from "./config";
import { resolveProjectHost } from "./context";
import { reportDisplayPaths } from "./report-paths";

type ReportContext = { threadId?: string; projectId?: string; manual?: boolean };
type SavedReport = { summary: TransferSummary; createdAt: number };

async function configuredReportRoot(bb: BbPluginApi, context: ReportContext): Promise<{ remotePath: string; localRoot: string } | undefined> {
  try {
    const loaded = await loadConfig(bb, await resolveProjectHost(bb, context));
    return { remotePath: loaded.config.remotePath, localRoot: loaded.projectRoot };
  }
  catch { return undefined; }
}

function database(bb: BbPluginApi) {
  const db = bb.storage.database();
  db.exec("CREATE TABLE IF NOT EXISTS sftp_transfer_reports (id TEXT PRIMARY KEY, thread_id TEXT, project_id TEXT, created_at INTEGER NOT NULL, summary TEXT NOT NULL)");
  const columns = db.prepare("PRAGMA table_info(sftp_transfer_reports)").all() as { name: string }[];
  if (!columns.some(column => column.name === "automatic")) db.exec("ALTER TABLE sftp_transfer_reports ADD COLUMN automatic INTEGER NOT NULL DEFAULT 0");
  if (!columns.some(column => column.name === "turn_id")) db.exec("ALTER TABLE sftp_transfer_reports ADD COLUMN turn_id TEXT");
  db.exec("CREATE INDEX IF NOT EXISTS sftp_reports_by_turn ON sftp_transfer_reports (thread_id, turn_id, automatic)");
  return db;
}

export function notifyReportChange(bb: BbPluginApi, threadId: string) {
  invalidateAutomaticReports(threadId);
  try { bb.realtime.publish(`reports:${threadId}`, {}); } catch { /* Mounted messages also refresh when they are realized. */ }
}

export function rpcReportPublisher(bb: BbPluginApi, context: ReportContext) {
  return context.manual ? undefined : reportPublisher(bb, context);
}

export function reportPublisher(bb: BbPluginApi, context: ReportContext): ReportPublisher {
  return async summary => {
    let projectId = context.projectId;
    if (context.threadId) projectId = (await bb.sdk.threads.get({ threadId: context.threadId })).projectId ?? undefined;
    if (!context.threadId && !projectId) throw new Error("A report needs a thread or project context.");
    const id = randomUUID();
    let turnId: string | null = null;
    if (context.threadId) {
      try {
        const [started] = await bb.sdk.threads.events.list({ threadId: context.threadId, types: ["turn/started"], order: "desc", limit: "1" });
        if (started?.scope.kind === "turn") turnId = started.scope.turnId;
      } catch { /* The timeline's turn boundaries provide a timestamp fallback. */ }
    }
    database(bb).prepare("INSERT INTO sftp_transfer_reports (id, thread_id, project_id, created_at, summary, automatic, turn_id) VALUES (?, ?, ?, ?, ?, ?, ?)")
      .run(id, context.threadId ?? null, projectId ?? null, Date.now(), JSON.stringify(summary), context.threadId ? 1 : 0, turnId);
    if (context.threadId) notifyReportChange(bb, context.threadId);
    return { previewDirective: `::sftp-report{id="${id}"}` };
  };
}

export function automaticTransferReport(bb: BbPluginApi, threadId: string, turnId: string) {
  return automaticReportForMessage(bb, threadId, turnId, async () => {
    const rows = database(bb).prepare("SELECT id, turn_id, created_at, summary FROM sftp_transfer_reports WHERE thread_id = ? AND automatic = 1 AND (turn_id = ? OR turn_id IS NULL) ORDER BY created_at, rowid").all(threadId, turnId) as
      { id: string; turn_id: string | null; created_at: number; summary: string }[];
    const reports = rows.map(row => ({ id: row.id, turnId: row.turn_id, createdAt: row.created_at, summary: JSON.parse(row.summary) })) as AutomaticReportRow[];
    const fallback = reports.some(report => !report.summary.remotePath || !report.summary.localRoot) ? await configuredReportRoot(bb, { threadId }) : undefined;
    return reports.map(report => {
      const root = report.summary.remotePath ?? fallback?.remotePath;
      return root ? { ...report, summary: reportDisplayPaths(report.summary, root, report.summary.localRoot ?? fallback?.localRoot) } : report;
    });
  });
}

export async function readTransferReport(bb: BbPluginApi, id: string, threadId: string): Promise<SavedReport> {
  const row = database(bb).prepare("SELECT thread_id, project_id, created_at, summary FROM sftp_transfer_reports WHERE id = ?").get(id) as
    { thread_id: string | null; project_id: string | null; created_at: number; summary: string } | undefined;
  if (!row) throw new Error("Отчёт SFTP не найден.");
  const thread = await bb.sdk.threads.get({ threadId });
  if (row.thread_id ? row.thread_id !== threadId : !row.project_id || row.project_id !== thread.projectId) throw new Error("Отчёт относится к другому чату или проекту.");
  let summary = JSON.parse(row.summary) as TransferSummary;
  const fallback = !summary.remotePath || !summary.localRoot ? await configuredReportRoot(bb, { threadId }) : undefined;
  const root = summary.remotePath ?? fallback?.remotePath;
  if (root) summary = reportDisplayPaths(summary, root, summary.localRoot ?? fallback?.localRoot);
  return { summary, createdAt: row.created_at };
}
