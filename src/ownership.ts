import type { Client, ClientChannel } from "ssh2";

export function configuredChown(config: { chown?: unknown; protocol?: unknown }): string | undefined {
  if (config.chown == null) return undefined;
  if (typeof config.chown !== "string" || !/^[A-Za-z0-9_][A-Za-z0-9_.-]*\$?(?::[A-Za-z0-9_][A-Za-z0-9_.-]*\$?)?$/.test(config.chown)) {
    throw new Error('chown должен содержать владельца или владельца и группу, например "bitrix:bitrix" либо "1000:1000".');
  }
  if (config.protocol !== "sftp") throw new Error("chown поддерживается для SFTP через SSH. Для FTP и local этот параметр недоступен.");
  return config.chown;
}

export function chownCommand(owner: string, path: string): string {
  const quote = (value: string) => "'" + value.replace(/'/g, "'\"'\"'") + "'";
  if (path.includes("\0")) throw new Error("Некорректный путь для chown.");
  return `chown -- ${quote(owner)} ${quote(path)}`;
}

/** Called after uploading/renaming the final file, on the same authenticated SSH connection. */
export async function chownUploadedFile(client: Pick<Client, "exec">, owner: string, path: string, signal?: AbortSignal, timeoutMs = 15_000): Promise<void> {
  try {
    signal?.throwIfAborted();
    const command = chownCommand(owner, path);
    await new Promise<void>((resolve, reject) => {
      let channel: ClientChannel | undefined;
      let settled = false;
      let stderr = "";
      const finish = (error?: Error) => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        signal?.removeEventListener("abort", abort);
        if (error) reject(error); else resolve();
      };
      const abort = () => { finish(new Error("Операция отменена.")); channel?.close(); };
      const timer = setTimeout(() => { finish(new Error("Сервер не подтвердил выполнение chown за отведённое время.")); channel?.close(); }, timeoutMs);
      timer.unref?.();
      signal?.addEventListener("abort", abort, { once: true });
      try {
        client.exec(command, (error, stream) => {
          if (error) { finish(error); return; }
          channel = stream;
          stream.once("error", (error: Error) => finish(error));
          if (settled) { stream.close(); return; }
          stream.stderr.on("data", (chunk: Buffer | string) => { stderr = (stderr + chunk.toString()).slice(0, 4096); });
          stream.once("close", (code: number | null, exitSignal?: string) => {
            finish(code === 0 ? undefined : new Error(stderr.trim() || `chown завершился с кодом ${code ?? "неизвестно"}${exitSignal ? ` (${exitSignal})` : ""}.`));
          });
          stream.resume();
        });
      } catch (error) { finish(error instanceof Error ? error : new Error(String(error))); }
    });
  } catch (error) {
    throw new Error(`Файл ${path} загружен, но chown ${owner} не выполнен: ${error instanceof Error ? error.message : String(error)}`);
  }
}
