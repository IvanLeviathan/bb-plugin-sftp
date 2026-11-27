import type { BbPluginApi } from "@get-bb/plugin-sdk";
import { mergeTransferSummaries, type TransferSummary } from "./transfer-report";
type TimelineRow = Extract<Awaited<ReturnType<BbPluginApi["sdk"]["threads"]["timeline"]>>, { rows: unknown }>["rows"][number];

export type AutomaticReport = { messageId: string | null; summary: TransferSummary | null };
export type AutomaticReportRow = { id: string; createdAt: number; turnId: string | null; summary: TransferSummary };
type AssistantRow = { id: string; createdAt: number; turnId: string | null; text: string };

function conversations(rows: readonly TimelineRow[]): AssistantRow[] {
  return rows.flatMap(row => row.kind === "turn" ? conversations(row.children ?? [])
    : row.kind === "conversation" && row.role === "assistant" ? [row] : []);
}

function explicitReportIds(text: string): string[] {
  const ids: string[] = [];
  let fence: { character: string; length: number } | undefined;
  for (const line of text.split(/\r?\n/)) {
    const code = /^ {0,3}(`{3,}|~{3,})/.exec(line);
    if (code) {
      if (!fence) fence = { character: code[1][0], length: code[1].length };
      else if (fence.character === code[1][0] && code[1].length >= fence.length) fence = undefined;
      continue;
    }
    if (!fence) {
      const match = /^ {0,3}::sftp-report\{id="([a-f0-9-]+)"\}\s*$/i.exec(line);
      if (match) ids.push(match[1]);
    }
  }
  return ids;
}

/** Attach one summary to the latest assistant message in this turn, without changing its text. */
export function selectAutomaticReport(rows: readonly TimelineRow[], turnId: string, reports: AutomaticReportRow[]): AutomaticReport {
  const turn = rows.find(row => row.kind === "turn" && row.turnId === turnId);
  const messages = conversations(rows).filter(message => message.turnId === turnId).sort((a, b) => a.createdAt - b.createdAt);
  const latest = messages.at(-1);
  if (!latest) return { messageId: null, summary: null };
  const explicitIds = new Set(messages.flatMap(message => explicitReportIds(message.text)));
  const selected = reports.filter(report => !explicitIds.has(report.id) && (report.turnId === turnId ||
    (!report.turnId && turn?.kind === "turn" && report.createdAt >= turn.createdAt && report.createdAt <= (turn.completedAt ?? Infinity))));
  return selected.length ? { messageId: latest.id, summary: mergeTransferSummaries(selected.map(report => report.summary)) } : { messageId: null, summary: null };
}

const cache = new Map<string, { until: number; pending: Promise<AutomaticReport> }>();
export function invalidateAutomaticReports(threadId: string) {
  for (const key of cache.keys()) if (key.startsWith(threadId + ":")) cache.delete(key);
}
export function clearAutomaticReportCache() { cache.clear(); }

export function automaticReportForMessage(bb: BbPluginApi, threadId: string, turnId: string, reports: () => AutomaticReportRow[] | Promise<AutomaticReportRow[]>): Promise<AutomaticReport> {
  const key = `${threadId}:${turnId}`;
  const existing = cache.get(key);
  if (existing && existing.until > Date.now()) return existing.pending;
  const pending = (async () => {
    const stored = await reports();
    if (!stored.length) return { messageId: null, summary: null };
    const timeline = await bb.sdk.threads.timeline({ threadId, segmentLimit: "50", includeNestedRows: "true", deferContent: "true" });
    return selectAutomaticReport(timeline.rows, turnId, stored);
  })();
  cache.set(key, { pending, until: Date.now() + 1000 });
  if (cache.size > 200) cache.delete(cache.keys().next().value!);
  pending.catch(() => { if (cache.get(key)?.pending === pending) cache.delete(key); });
  return pending;
}
