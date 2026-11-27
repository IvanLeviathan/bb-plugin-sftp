import { createHash } from "node:crypto";
import type { BbPluginApi } from "@get-bb/plugin-sdk";
import type { ProjectHost } from "./context";
import type { RemoteTransport } from "./transport";

export class EditorConflictError extends Error {
  constructor(side: "local" | "remote" = "remote") {
    super(side === "local"
      ? "editor_local_changed: Локальный файл изменился или был удалён после открытия."
      : "editor_remote_changed: Файл на сервере изменился после открытия.");
  }
}

type EditorSaveOptions = { expectedSha256: string; overwrite?: boolean; maxBytes: number };

function editorBytes(content: string, maxBytes: number): Buffer {
  const bytes = Buffer.from(content, "utf8");
  if (bytes.length > maxBytes) throw new Error(`Лимит редактора — ${maxBytes / 1024} КБ.`);
  return bytes;
}

export async function saveLocalTextFile(bb: BbPluginApi, host: ProjectHost, path: string, content: string, options: EditorSaveOptions) {
  const bytes = editorBytes(content, options.maxBytes);
  const result = await bb.sdk.files.write({
    hostId: host.hostId,
    rootPath: host.rootPath,
    path,
    content: bytes.toString("base64"),
    contentEncoding: "base64",
    createParents: false,
    ...(!options.overwrite ? { expectedSha256: options.expectedSha256 } : {}),
  });
  if (result.outcome === "conflict") throw new EditorConflictError("local");
  return { status: "saved", path, size: result.sizeBytes, sha256: result.sha256 };
}

export async function saveTextFile(transport: RemoteTransport, path: string, content: string, options: EditorSaveOptions & { filePerm?: number; dirPerm?: number; useTempFile?: boolean; openSsh?: boolean }) {
  const bytes = editorBytes(content, options.maxBytes);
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
