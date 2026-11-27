import { createHash } from "node:crypto";
import type { RemoteTransport } from "./transport";

export class EditorConflictError extends Error {
  constructor() { super("editor_remote_changed: Файл на сервере изменился после открытия."); }
}

export async function saveTextFile(transport: RemoteTransport, path: string, content: string, options: { expectedSha256: string; overwrite?: boolean; maxBytes: number; filePerm?: number; dirPerm?: number; useTempFile?: boolean; openSsh?: boolean }) {
  const bytes = Buffer.from(content, "utf8");
  if (bytes.length > options.maxBytes) throw new Error(`Лимит редактора — ${options.maxBytes / 1024} КБ.`);
  const current = await transport.stat(path);
  if (current?.isDirectory) throw new Error("По этому пути находится папка.");
  if (!options.overwrite) {
    if (!current || current.size > options.maxBytes) throw new EditorConflictError();
    const original = await transport.download(path);
    if (createHash("sha256").update(original).digest("hex") !== options.expectedSha256) throw new EditorConflictError();
  }
  await transport.upload(path, bytes, { filePerm: options.filePerm, dirPerm: options.dirPerm, useTempFile: options.useTempFile, openSsh: options.openSsh });
  return { status: "saved", path, size: bytes.length, sha256: createHash("sha256").update(bytes).digest("hex") };
}
