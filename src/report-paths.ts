import { remoteRelative } from "./browser-paths";
import type { TransferSummary } from "./transfer-report";

export function reportPath(remotePath: string, path: string): string {
  if (!remotePath || !path) return path;
  return remoteRelative(remotePath, path) ?? path;
}

export function reportDiagnostic(text: string, remotePath: string, localRoot?: string): string {
  let leadingPath = false;
  for (const root of [localRoot, remotePath]) {
    const base = root?.replace(/[\\/]+$/, "");
    if (!base) continue;
    const pattern = base.split(/[\\/]+/).map(part => part.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")).join("[\\\\/]");
    text = text.replace(new RegExp(`(^|[\\s\"'(])${pattern}[\\\\/]`, /^[A-Za-z]:/.test(base) ? "gi" : "g"), (_match, prefix: string) => {
      if (!prefix) leadingPath = true;
      return prefix;
    });
  }
  const separator = text.indexOf(": ");
  return leadingPath && separator >= 0 ? text.slice(0, separator).replace(/\\/g, "/") + text.slice(separator) : text;
}

/** Keep absolute machine paths and add the portal-relative presentation separately. */
export function reportDisplayPaths(summary: TransferSummary, remotePath: string, localRoot = summary.localRoot): TransferSummary {
  return { ...summary, remotePath, ...(localRoot ? { localRoot } : {}),
    displayErrors: summary.errors.map(error => reportDiagnostic(error, remotePath, localRoot)),
    files: summary.files.map(row => ({ ...row, displayPath: row.displayPath ?? (reportPath(remotePath, row.path) || "."),
      ...(row.chownError ? { displayChownError: reportDiagnostic(row.chownError, remotePath, localRoot) } : {}) })),
    conflicts: summary.conflicts.map(row => ({ ...row, displayPath: row.displayPath ?? (reportPath(remotePath, String(row.path ?? row.remotePath ?? "")) || ".") })),
  };
}
