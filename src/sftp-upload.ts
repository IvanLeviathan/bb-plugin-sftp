import { randomUUID } from "node:crypto";
import type { SFTPWrapper, Stats } from "ssh2";

type UploadSftp = Pick<SFTPWrapper, "open" | "write" | "close" | "unlink" | "rename" | "ext_openssh_rename" | "stat">;
function call<T>(operation: (done: (error?: Error | null, result?: T) => void) => void, signal?: AbortSignal): Promise<T> {
  signal?.throwIfAborted();
  return new Promise((resolve, reject) => {
    let settled = false;
    const finish = (error?: Error | null, result?: T) => {
      if (settled) return;
      settled = true; clearTimeout(timer); signal?.removeEventListener("abort", abort);
      if (error) reject(error); else resolve(result as T);
    };
    const abort = () => finish(new Error("Загрузка отменена."));
    const timer = setTimeout(() => finish(new Error("SFTP-сервер не подтвердил запись файла за 30 секунд.")), 30_000);
    timer.unref?.();
    signal?.addEventListener("abort", abort, { once: true });
    try { operation(finish); } catch (error) { finish(error instanceof Error ? error : new Error(String(error))); }
  });
}

/** Await server acknowledgements, including CLOSE, before publishing a temporary file. */
export async function uploadSftpBytes(sftp: UploadSftp, path: string, content: Buffer, options: { filePerm?: number; useTempFile?: boolean; openSsh?: boolean } = {}, signal?: AbortSignal) {
  const temporary = options.useTempFile ? `${path}.bb-${randomUUID()}.new` : path;
  const request = <T>(operation: (done: (error?: Error | null, result?: T) => void) => void) => call(operation, signal);
  let handle: Buffer | undefined;
  let created = false;
  try {
    signal?.throwIfAborted();
    created = true;
    handle = await request<Buffer>((done) => sftp.open(temporary, "w", options.filePerm === undefined ? {} : { mode: options.filePerm }, done));
    for (let offset = 0; offset < content.length; offset += 32 * 1024) {
      signal?.throwIfAborted();
      const length = Math.min(32 * 1024, content.length - offset);
      await request<void>((done) => sftp.write(handle!, content, offset, length, offset, done));
    }
    signal?.throwIfAborted();
    const closing = handle;
    handle = undefined;
    await request<void>((done) => sftp.close(closing, done));
    signal?.throwIfAborted();
    if (options.useTempFile) {
      if (options.openSsh) await request<void>((done) => sftp.ext_openssh_rename(temporary, path, done));
      else {
        // Try the ordinary rename first, without deleting the previous file.
        try { await request<void>((done) => sftp.rename(temporary, path, done)); }
        catch (error) {
          const previous = await request<Stats>((done) => sftp.stat(path, done)).catch(() => null);
          if (!previous || previous.isDirectory()) throw error;
          const backup = `${path}.bb-${randomUUID()}.bak`;
          await request<void>((done) => sftp.rename(path, backup, done));
          try { await request<void>((done) => sftp.rename(temporary, path, done)); }
          catch (publishError) {
            try { await call<void>((done) => sftp.rename(backup, path, done)); }
            catch { throw new Error(`Замена ${path} не завершена. Предыдущая версия сохранена в ${backup}. ${String(publishError)}`); }
            throw publishError;
          }
          try { await call<void>((done) => sftp.unlink(backup, done)); }
          catch { throw new Error(`Файл ${path} записан, но резервную копию ${backup} удалить не удалось.`); }
        }
      }
    }
  } catch (error) {
    if (handle) { try { await call<void>((done) => sftp.close(handle!, done)); } catch { /* original operation error takes priority */ } }
    if (options.useTempFile && created) { try { await call<void>((done) => sftp.unlink(temporary, done)); } catch { /* connection may already be closed */ } }
    throw error;
  }
}
