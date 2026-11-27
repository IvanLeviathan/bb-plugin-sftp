import { useEffect, useState } from "react";
import { experimental_Icon as Icon, useRealtime, useRpc } from "@get-bb/plugin-sdk/app";
import type { ExperimentalMessageMetadataProps, PluginMessageDirectiveProps } from "@get-bb/plugin-sdk";
import type { rpcContract } from "../server";
import type { TransferSummary } from "./transfer-report";

export function TransferReportCard({ attributes, message }: PluginMessageDirectiveProps) {
  const rpc = useRpc<typeof rpcContract>();
  const [report, setReport] = useState<TransferSummary>();
  const [error, setError] = useState("");
  const id = attributes.id;
  useEffect(() => {
    let active = true;
    setReport(undefined); setError("");
    if (!id || !/^[a-f0-9-]{36}$/i.test(id)) { setError("Некорректный отчёт SFTP."); return; }
    void rpc.call("transfer_report_get", { id, threadId: message.threadId }).then(result => {
      if (active) setReport(result.summary as TransferSummary);
    }).catch(failure => { if (active) setError(String(failure)); });
    return () => { active = false; };
  }, [rpc, id, message.threadId]);
  return <TransferReportView key={id} report={report} error={error} />;
}

export function AutomaticTransferReport({ message }: ExperimentalMessageMetadataProps) {
  return message.role === "assistant" && message.turnId ? <AutomaticReport message={message} /> : null;
}

function AutomaticReport({ message }: ExperimentalMessageMetadataProps) {
  const rpc = useRpc<typeof rpcContract>();
  const [revision, setRevision] = useState(0);
  const [report, setReport] = useState<TransferSummary>();
  useRealtime(`reports:${message.threadId}`, () => setRevision(value => value + 1));
  useEffect(() => {
    let active = true;
    void rpc.call("transfer_report_automatic", { threadId: message.threadId, turnId: message.turnId! }).then(result => {
      if (active) setReport(result.messageId === message.id && result.summary ? result.summary as TransferSummary : undefined);
    }).catch(() => { if (active) setReport(undefined); });
    return () => { active = false; };
  }, [rpc, message.id, message.threadId, message.turnId, revision]);
  return report ? <div className="sftp-automatic-report"><TransferReportView report={report} /></div> : null;
}

function TransferReportView({ report, error = "" }: { report?: TransferSummary; error?: string }) {
  const [limit, setLimit] = useState(50);
  const failed = Boolean(report && (report.errors.length || report.conflicts.length));
  return <section className={`sftp-report-card${failed ? " sftp-report-card-warning" : ""}`} aria-label="Отчёт SFTP">
    <header><Icon name="Server" /><strong>SFTP</strong><span>{error ? "Отчёт недоступен" : !report ? "Загрузка отчёта…" : failed ? "Требует внимания" : "Готово"}</span></header>
    {error && <p role="alert">{error}</p>}
    {report && <>
      <div className="sftp-report-counts">
        <span>↑ Загружено <b>{report.uploaded}</b></span><span>↓ Скачано <b>{report.downloaded}</b></span><span>chown <b>{report.ownershipChanged}</b></span>
        <span>Ошибок <b>{report.errors.length}</b></span><span>Конфликтов <b>{report.conflicts.length}</b></span>{report.skipped > 0 && <span>Пропущено <b>{report.skipped}</b></span>}
      </div>
      {report.files.length > 0 && <details><summary>Файлы · {report.files.length}</summary><ul>{report.files.slice(0, limit).map(row => <li key={row.path}>
        <div><span>{row.uploaded && "↑ "}{row.downloaded && "↓ "}</span><code title={row.path}>{row.displayPath ?? row.path}</code></div>
        {row.chown && <small className="sftp-report-owner">✓ chown → <code>{row.chown}</code></small>}
        {row.chownError && <small role="alert">✗ chown: {row.displayChownError ?? row.chownError}</small>}
      </li>)}</ul>{limit < report.files.length && <button type="button" onClick={() => setLimit(limit + 100)}>Показать ещё</button>}</details>}
      {report.errors.length > 0 && <details open><summary>Ошибки · {report.errors.length}</summary><ul>{(report.displayErrors ?? report.errors).slice(0, 50).map((text, index) => <li key={index} title={report.errors[index]}>{text}</li>)}</ul></details>}
      {report.conflicts.length > 0 && <details open><summary>Конфликты · {report.conflicts.length}</summary><ul>{report.conflicts.slice(0, 50).map((row, index) => <li key={index}><code title={String(row.path ?? row.remotePath ?? "")}>{String(row.displayPath ?? row.path ?? row.remotePath ?? "")}</code> — {String(row.reason ?? "требуется выбор версии")}</li>)}</ul></details>}
    </>}
  </section>;
}
