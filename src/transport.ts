import { createHmac } from "node:crypto";
import { homedir } from "node:os";
import { PassThrough, Readable } from "node:stream";
import type { Client as SshClientType, ConnectConfig, FileEntry, SFTPWrapper } from "ssh2";
import { Client } from "ssh2";
import { Client as FtpClient, FileType } from "basic-ftp";
import type { LoadedConfig } from "./config";
import { hostJoin } from "./context";
import { decodedContent } from "./config";
import { configuredChown, chownUploadedFile } from "./ownership";
import { recordTransfer } from "./transfer-report";
import { uploadSftpBytes } from "./sftp-upload";
import { createDirectoryEnsurer } from "./sftp-directory";

export interface RemoteStat {
  path: string;
  size: number;
  mtime: number;
  isDirectory: boolean;
}

export interface RemoteTransport {
  close(): void;
  list(path: string): Promise<RemoteStat[]>;
  stat(path: string): Promise<RemoteStat | null>;
  download(path: string): Promise<Buffer>;
  upload(path: string, content: Buffer, options?: { filePerm?: number; dirPerm?: number; useTempFile?: boolean; openSsh?: boolean }): Promise<void>;
  mkdir(path: string, mode?: number): Promise<void>;
  remove(path: string): Promise<void>;
  rmdir(path: string): Promise<void>;
  rename(source: string, target: string): Promise<void>;
  chmod(path: string, mode: number): Promise<void>;
}

const MAX_TRANSFER_BYTES = 20 * 1024 * 1024;

function dirname(value: string): string {
  const normalized = value.replace(/\\/g, "/").replace(/\/$/, "");
  const index = normalized.lastIndexOf("/");
  return index <= 0 ? (normalized.startsWith("/") ? "/" : ".") : normalized.slice(0, index);
}

function joinRemote(root: string, child: string): string {
  return `${root.replace(/\/$/, "")}/${child.replace(/^\//, "")}` || "/";
}

async function expandHostHome(path: string, loaded: LoadedConfig): Promise<string> {
  if (path === "~" || path.startsWith("~/") || path.startsWith("~\\")) {
    const rootPath = loaded.projectRoot;
    const win = /^[A-Za-z]:[\\/]/.test(rootPath) || rootPath.includes("\\");
    const parts = rootPath.replace(/\\/g, "/").split("/").filter(Boolean);
    let home = "";
    if (win && parts.length >= 3 && /^[A-Za-z]:$/.test(parts[0]) && parts[1].toLowerCase() === "users") {
      home = `${parts[0]}/Users/${parts[2]}`;
    } else if (win && parts.length >= 2 && parts[0].toLowerCase() === "users") {
      home = `${parts[0]}:/${parts[1]}`;
    } else if (!win && (parts[0] === "home" || parts[0] === "Users") && parts[1]) {
      home = `/${parts[0]}/${parts[1]}`;
    }
    // Some BB environments place a checkout outside the home directory.
    // Ask BB for the home/default directory on the environment's actual host;
    // the plugin process may run on a different OS or machine.
    if (!home) {
      try {
        home = (await loaded.bb.sdk.hosts.directory({ hostId: loaded.hostId, signal: loaded.signal })).directory;
      } catch { /* use the local POSIX home only when it is the same OS */ }
    }
    if (!home && !win && process.platform !== "win32") home = homedir();
    if (!home) throw new Error(`Cannot resolve ~ in ${path} on the project host; configure an absolute path for this host.`);
    const suffix = path.slice(2).replace(/^[\\/]/, "");
    return suffix ? hostJoin(home, suffix) : home;
  }
  return path;
}

async function readHostText(loaded: LoadedConfig, path: string): Promise<string> {
  const file = await loaded.bb.sdk.files.read({ hostId: loaded.hostId, path, signal: loaded.signal });
  return decodedContent(file);
}

function hostPatternMatches(pattern: string, host: string): boolean {
  if (pattern.startsWith("|1|")) {
    const [, , salt64, hash64] = pattern.split("|");
    if (!salt64 || !hash64) return false;
    const salt = Buffer.from(salt64, "base64");
    const expected = Buffer.from(hash64, "base64");
    const actual = createHmac("sha1", salt).update(host).digest();
    return actual.length === expected.length && actual.equals(expected);
  }
  const escaped = pattern.replace(/[.*+?^${}()|[\]\\]/g, "\\$&").replace(/\\\*/g, ".*").replace(/\\\?/g, ".");
  const regex = new RegExp(`^${escaped}$`, "i");
  return regex.test(host);
}

function knownHostVerifier(host: string, port: number, knownHosts: string): (key: Buffer) => boolean {
  const hostTokens = port === 22 ? [host] : [`[${host}]:${port}`];
  const records = knownHosts.split(/\r?\n/).filter((line) => line.trim() && !line.trim().startsWith("#"));
  return (key: Buffer) => {
    for (const record of records) {
      const fields = record.trim().split(/\s+/);
      const offset = fields[0]?.startsWith("@") ? 1 : 0;
      const hosts = fields[offset]?.split(",") ?? [];
      const encodedKey = fields[offset + 2];
      if (!encodedKey || !Buffer.from(encodedKey, "base64").equals(key)) continue;
      const excluded = hosts.some((candidate) => candidate.startsWith("!") && hostTokens.some((token) => hostPatternMatches(candidate.slice(1), token)));
      const included = hosts.some((candidate) => !candidate.startsWith("!") && hostTokens.some((token) => hostPatternMatches(candidate, token)));
      if (!excluded && included) return true;
    }
    return false;
  };
}

function callback<T>(run: (done: (error: Error | null | undefined, result?: T) => void) => void): Promise<T> {
  return new Promise((resolve, reject) => {
    run((error, result) => error ? reject(error) : resolve(result as T));
  });
}

async function sshKnownHosts(loaded: LoadedConfig, config: Record<string, any>): Promise<string> {
  const defaultPath = await expandHostHome("~/.ssh/known_hosts", loaded);
  try { return await readHostText(loaded, defaultPath); } catch { /* maybe sshConfigPath is custom */ }
  if (config.sshConfigPath) {
    const sshConfig = await expandHostHome(String(config.sshConfigPath), loaded);
    const siblingKnownHosts = hostJoin(dirname(sshConfig), "known_hosts");
    try { return await readHostText(loaded, siblingKnownHosts); } catch { /* checked below */ }
  }
  throw new Error(`SSH known_hosts was not found on the project host at ${defaultPath}. Add the server host key before connecting.`);
}

function sshGlob(pattern: string, host: string): boolean {
  const escaped = pattern.replace(/[.+^${}()|[\]\\]/g, "\\$&").replace(/\\\*/g, ".*").replace(/\\\?/g, ".");
  return new RegExp(`^${escaped}$`, "i").test(host);
}

async function resolveSshConfig(loaded: LoadedConfig, source: Record<string, any>): Promise<Record<string, any>> {
  const result = { ...source };
  if (!source.sshConfigPath) return result;
  const configPath = await expandHostHome(String(source.sshConfigPath), loaded);
  const text = await readHostText(loaded, configPath);
  const alias = String(source.host);
  const options: Record<string, string> = {};
  let matches = true;
  for (const raw of text.split(/\r?\n/)) {
    const line = raw.replace(/\s+#.*$/, "").trim();
    if (!line || line.startsWith("#")) continue;
    const [key, ...valueParts] = line.replace(/\s*=\s*/, " ").split(/\s+/);
    const value = valueParts.join(" ").trim();
    if (!key || !value) continue;
    if (key.toLowerCase() === "host") {
      const patterns = value.split(/\s+/);
      matches = !patterns.some((pattern) => pattern.startsWith("!") && sshGlob(pattern.slice(1), alias)) && patterns.some((pattern) => !pattern.startsWith("!") && sshGlob(pattern, alias));
      continue;
    }
    const normalized = key.toLowerCase();
    if (matches && options[normalized] === undefined) options[normalized] = value;
  }
  result.host = options.hostname ?? source.host;
  result.username = source.username ?? options.user;
  result.port = source.port ?? (options.port ? Number(options.port) : undefined);
  result.privateKeyPath = source.privateKeyPath ?? options.identityfile?.replace(/^~(?=\/)/, "~");
  result.proxyJump = options.proxyjump && options.proxyjump.toLowerCase() !== "none" ? options.proxyjump : undefined;
  return result;
}

async function requestSshSecret(loaded: LoadedConfig, host: string, prompt: string): Promise<string> {
  if (!loaded.threadId) throw new Error(`SSH authentication requested input (${prompt}), but this operation has no active thread for a secure prompt.`);
  const result = await loaded.bb.ui.requestInput({
    threadId: loaded.threadId,
    rendererId: "ssh-credentials",
    title: `SSH authentication: ${host}`,
    payload: { host, prompt },
    timeoutMs: 120_000,
    describeSubmission: () => ({ title: "SSH credential submitted" }),
  }, { signal: loaded.signal });
  if (result.outcome !== "submitted") throw new Error("SSH authentication was cancelled.");
  const value = result.value as { secret?: unknown };
  if (typeof value?.secret !== "string" || value.secret.length === 0) throw new Error("SSH credential was empty.");
  return value.secret;
}

function parseJump(value: string, base: Record<string, any>): Record<string, any> {
  const at = value.lastIndexOf("@");
  const username = at >= 0 ? value.slice(0, at) : base.username;
  const hostPort = at >= 0 ? value.slice(at + 1) : value;
  const colon = hostPort.lastIndexOf(":");
  const hasPort = colon > 0 && /^\d+$/.test(hostPort.slice(colon + 1));
  const host = hasPort ? hostPort.slice(0, colon) : hostPort;
  return { ...base, host, username, port: hasPort ? Number(hostPort.slice(colon + 1)) : 22, proxyJump: undefined };
}

async function connectSshClient(loaded: LoadedConfig, config: Record<string, any>, sock?: NodeJS.ReadWriteStream): Promise<Client> {
  const host = String(config.host);
  const port = Number(config.port ?? 22);
  const options: ConnectConfig = {
    host,
    port,
    username: String(config.username),
    readyTimeout: Number(config.connectTimeout ?? loaded.config.connectTimeout ?? 10000),
    algorithms: config.algorithms ?? loaded.config.algorithms,
    tryKeyboard: Boolean(config.interactiveAuth ?? loaded.config.interactiveAuth),
    keepaliveInterval: 15000,
    sock: sock as ConnectConfig["sock"],
  };
  if (config.password ?? loaded.config.password) options.password = String(config.password ?? loaded.config.password);
  const passphrase = config.passphrase ?? loaded.config.passphrase;
  if (passphrase && passphrase !== true) options.passphrase = String(passphrase);
  if (passphrase === true) options.passphrase = await requestSshSecret(loaded, host, "Private key passphrase");
  const keyPath = config.privateKeyPath ?? loaded.config.privateKeyPath;
  if (keyPath) options.privateKey = Buffer.from(await readHostText(loaded, await expandHostHome(String(keyPath), loaded)));
  const agent = config.agent ?? loaded.config.agent;
  if (agent) {
    const primaryHostId = (await loaded.bb.sdk.system.config()).primaryHostId;
    if (primaryHostId !== loaded.hostId) throw new Error("The configured SSH agent socket is on the project machine, while SFTP runs on the BB server. Use privateKeyPath for remote environments.");
    options.agent = String(agent);
  }
  const knownHosts = await sshKnownHosts(loaded, config);
  options.hostVerifier = knownHostVerifier(host, port, knownHosts);
  const client = new Client();
  const interactiveAuth = config.interactiveAuth ?? loaded.config.interactiveAuth;
  if (interactiveAuth) {
    client.on("keyboard-interactive", (_name, _instructions, _language, prompts, finish) => {
      void (async () => {
        const answers: string[] = [];
        for (let index = 0; index < prompts.length; index++) {
          const predefined = Array.isArray(interactiveAuth) ? interactiveAuth[index] : undefined;
          const password = config.password ?? loaded.config.password;
          answers.push(predefined !== undefined ? String(predefined) : password ? String(password) : await requestSshSecret(loaded, host, prompts[index].prompt));
        }
        finish(answers);
      })().catch((error) => {
        client.end();
      });
    });
  }
  await new Promise<void>((resolve, reject) => {
    const onAbort = () => { client.end(); reject(loaded.signal?.reason ?? new Error("SSH connection cancelled")); };
    const onError = (error: Error) => { loaded.signal?.removeEventListener("abort", onAbort); reject(error); };
    const onClose = () => { loaded.signal?.removeEventListener("abort", onAbort); reject(new Error(`SSH connection to ${host} closed before authentication completed.`)); };
    client.once("error", onError);
    client.once("close", onClose);
    client.once("ready", () => { loaded.signal?.removeEventListener("abort", onAbort); resolve(); });
    loaded.signal?.addEventListener("abort", onAbort, { once: true });
    client.connect(options);
  });
  return client;
}

function openForward(client: Client, sourcePort: number, destination: Record<string, any>): Promise<NodeJS.ReadWriteStream> {
  return callback((done) => client.forwardOut("127.0.0.1", sourcePort, String(destination.host), Number(destination.port ?? 22), done));
}

function isMissing(error: unknown): boolean {
  const code = (error as NodeJS.ErrnoException)?.code;
  return code === "ENOENT" || code === "2" || /no such file|not found/i.test(String(error));
}

async function streamToBuffer(stream: NodeJS.ReadableStream, signal?: AbortSignal): Promise<Buffer> {
  const chunks: Buffer[] = [];
  let size = 0;
  return await new Promise((resolve, reject) => {
    const abort = () => {
      (stream as NodeJS.ReadableStream & { destroy?: () => void }).destroy?.();
      reject(signal?.reason ?? new Error("Operation cancelled"));
    };
    signal?.addEventListener("abort", abort, { once: true });
    stream.on("data", (chunk: Buffer | string) => {
      const value = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
      size += value.length;
      if (size > MAX_TRANSFER_BYTES) {
        (stream as NodeJS.ReadableStream & { destroy?: () => void }).destroy?.();
        reject(new Error(`File exceeds the ${MAX_TRANSFER_BYTES}-byte transfer limit.`));
        return;
      }
      chunks.push(value);
    });
    stream.once("error", reject);
    stream.once("end", () => resolve(Buffer.concat(chunks)));
    stream.once("close", () => signal?.removeEventListener("abort", abort));
  });
}

class SftpTransport implements RemoteTransport {
  private readonly prepareDirectory = createDirectoryEnsurer({ stat: path => this.stat(path),
    mkdir: (path, mode) => callback<void>(done => this.sftp.mkdir(path, { mode: mode ?? 0o755 }, done)) });
  private constructor(private readonly clients: SshClientType[], private readonly client: SshClientType, private readonly sftp: SFTPWrapper, private readonly loaded: LoadedConfig) {}

  static async connect(loaded: LoadedConfig): Promise<SftpTransport> {
    const target = await resolveSshConfig(loaded, loaded.config);
    const hopValue = target.hop;
    const hops = hopValue == null ? [] : Array.isArray(hopValue) ? hopValue : [hopValue];
    const chain = target.proxyJump
      ? [...String(target.proxyJump).split(",").map((jump) => parseJump(jump.trim(), target)), target]
      : [target, ...hops];
    const clients: Client[] = [];
    try {
      for (let index = 0; index < chain.length - 1; index++) {
        const previous = clients[index - 1];
        const sock = previous ? await openForward(previous, Number(chain[index - 1].port ?? 22), chain[index]) : undefined;
        clients.push(await connectSshClient(loaded, chain[index], sock));
      }
      const finalConfig = chain[chain.length - 1];
      const lastBastion = clients[clients.length - 1];
      const finalSock = lastBastion ? await openForward(lastBastion, Number(chain[chain.length - 2].port ?? 22), finalConfig) : undefined;
      const client = await connectSshClient(loaded, finalConfig, finalSock);
      clients.push(client);
      const sftp = await callback<SFTPWrapper>((done) => client.sftp(done));
      return new SftpTransport(clients, client, sftp, loaded);
    } catch (error) {
      clients.reverse().forEach((client) => client.end());
      throw error;
    }
  }

  close(): void { [...this.clients].reverse().forEach((client) => client.end()); }

  async stat(path: string): Promise<RemoteStat | null> {
    try {
      const attrs = await callback<any>((done) => this.sftp.stat(path, done));
      return { path, size: Number(attrs.size ?? 0), mtime: Number(attrs.mtime ?? 0), isDirectory: (Number(attrs.mode) & 0o170000) === 0o040000 };
    } catch (error) {
      if (isMissing(error)) return null;
      throw error;
    }
  }

  async list(path: string): Promise<RemoteStat[]> {
    const entries = await callback<FileEntry[]>((done) => this.sftp.readdir(path, done));
    return entries.filter((entry) => entry.filename !== "." && entry.filename !== "..").map((entry) => ({
      path: joinRemote(path, entry.filename),
      size: Number(entry.attrs.size ?? 0),
      mtime: Number(entry.attrs.mtime ?? 0),
      isDirectory: (Number(entry.attrs.mode) & 0o170000) === 0o040000,
    }));
  }

  async download(path: string): Promise<Buffer> {
    const stream = this.sftp.createReadStream(path);
    return streamToBuffer(stream, this.loaded.signal);
  }

  async upload(path: string, content: Buffer, options: { filePerm?: number; dirPerm?: number; useTempFile?: boolean; openSsh?: boolean } = {}): Promise<void> {
    const owner = configuredChown(this.loaded.config);
    await this.ensureDirectory(dirname(path), options.dirPerm);
    await uploadSftpBytes(this.sftp, path, content, options, this.loaded.signal);
    recordTransfer({ kind: "upload", path, size: content.length });
    if (owner) {
      try { await chownUploadedFile(this.client, owner, path, this.loaded.signal); recordTransfer({ kind: "chown", path, owner }); }
      catch (error) { recordTransfer({ kind: "chown", path, owner, error: String(error) }); throw error; }
    }
  }

  async mkdir(path: string, mode = 0o755): Promise<void> {
    try { await callback<void>((done) => this.sftp.mkdir(path, { mode }, done)); }
    catch (error) { if (!/exist/i.test(String(error))) throw error; }
  }

  async ensureDirectory(path: string, mode?: number): Promise<void> {
    await this.prepareDirectory(path, mode);
  }

  async remove(path: string): Promise<void> { await callback<void>((done) => this.sftp.unlink(path, done)); }
  async rmdir(path: string): Promise<void> { await callback<void>((done) => this.sftp.rmdir(path, done)); }
  async rename(source: string, target: string): Promise<void> { await callback<void>((done) => this.sftp.rename(source, target, done)); }
  async chmod(path: string, mode: number): Promise<void> { await callback<void>((done) => this.sftp.chmod(path, mode, done)); }
}

class FtpTransport implements RemoteTransport {
  private constructor(private readonly client: FtpClient, private readonly loaded: LoadedConfig) {}

  static async connect(loaded: LoadedConfig): Promise<FtpTransport> {
    const config = loaded.config;
    if (config.passive === false) throw new Error("passive:false (active FTP) is not supported by the current FTP transport.");
    const client = new FtpClient(Number(config.connectTimeout ?? 10000));
    const secure = config.secure;
    const tlsOptions = (config.secureOptions ?? {}) as Record<string, unknown>;
    const access = { host: String(config.host), port: Number(config.port ?? (secure === "implicit" ? 990 : 21)), user: String(config.username), password: String(config.password ?? "") };
    if (secure === "implicit") {
      await client.connectImplicitTLS(access.host, access.port, tlsOptions as any);
      await client.login(access.user, access.password);
      await client.useDefaultSettings();
    } else if (secure) {
      await client.connect(access.host, access.port);
      await client.useTLS(tlsOptions as any);
      await client.login(access.user, access.password);
      if (secure === true) await client.useDefaultSettings();
      else await client.send("TYPE I");
    } else {
      await client.access(access);
    }
    return new FtpTransport(client, loaded);
  }

  close(): void { this.client.close(); }
  async list(path: string): Promise<RemoteStat[]> {
    const entries = await this.client.list(path);
    return entries.map((item) => ({ path: joinRemote(path, item.name), size: item.size, mtime: Math.floor((item.modifiedAt?.getTime() ?? 0) / 1000), isDirectory: item.type === FileType.Directory }));
  }
  async stat(path: string): Promise<RemoteStat | null> {
    try {
      const parent = dirname(path);
      const name = path.split("/").pop();
      const item = (await this.client.list(parent)).find((row) => row.name === name);
      if (item) return { path, size: item.size, mtime: Math.floor((item.modifiedAt?.getTime() ?? 0) / 1000), isDirectory: item.type === FileType.Directory };
      return null;
    } catch { return null; }
  }
  async download(path: string): Promise<Buffer> {
    const output = new PassThrough();
    const collected = streamToBuffer(output, this.loaded.signal);
    await this.client.downloadTo(output, path);
    return collected;
  }
  async upload(path: string, content: Buffer, options: { filePerm?: number; dirPerm?: number; useTempFile?: boolean } = {}): Promise<void> {
    const directory = dirname(path);
    await this.client.ensureDir(directory);
    if (options.dirPerm && directory !== ".") await this.client.send(`SITE CHMOD ${options.dirPerm.toString(8)} ${directory}`);
    const target = options.useTempFile ? `${path}.new` : path;
    await this.client.uploadFrom(Readable.from(content), target);
    if (options.filePerm) {
      await this.client.send(`SITE CHMOD ${options.filePerm.toString(8)} ${target}`);
    }
    if (options.useTempFile) {
      try { await this.client.remove(path); } catch { /* target may not exist */ }
      await this.client.rename(target, path);
    }
    recordTransfer({ kind: "upload", path, size: content.length });
  }
  async mkdir(path: string): Promise<void> {
    const currentDirectory = await this.client.pwd();
    try { await this.client.ensureDir(path); }
    finally { if (!this.client.closed) await this.client.cd(currentDirectory); }
  }
  async remove(path: string): Promise<void> { await this.client.remove(path); }
  async rmdir(path: string): Promise<void> { await this.client.removeDir(path); }
  async rename(source: string, target: string): Promise<void> { await this.client.rename(source, target); }
  async chmod(path: string, mode: number): Promise<void> { await this.client.send(`SITE CHMOD ${mode.toString(8)} ${path}`); }
}

class LocalTransport implements RemoteTransport {
  constructor(private readonly loaded: LoadedConfig) {}
  close(): void {}
  private sdk() { return this.loaded.bb.sdk.files; }
  async list(path: string): Promise<RemoteStat[]> {
    const result = await this.sdk().listPaths({
      hostId: this.loaded.hostId,
      path,
      includeFiles: true,
      includeDirectories: true,
      includeHidden: true,
      limit: 5000,
    });
    return result.paths
      .filter((entry) => !entry.path.replace(/\\/g, "/").includes("/"))
      .map((entry) => ({ path: joinRemote(path, entry.name), size: 0, mtime: 0, isDirectory: entry.kind === "directory" }));
  }
  async stat(path: string): Promise<RemoteStat | null> {
    const { bb, hostId, signal } = this.loaded;
    try {
      const file = await this.sdk().read({ hostId, path, signal });
      return { path, size: file.sizeBytes, mtime: Math.floor((file.modifiedAtMs ?? 0) / 1000), isDirectory: false };
    } catch {
      try {
        // The BB path list is empty for both missing paths and empty directories.
        const { existence } = await bb.sdk.hosts.pathsExist({ hostId, paths: [path], signal });
        if (!existence[path]) return null;
        await this.sdk().listPaths({ hostId, path, includeFiles: false, includeDirectories: true, limit: 1, includeHidden: true, signal });
        return { path, size: 0, mtime: 0, isDirectory: true };
      } catch { return null; }
    }
  }
  async download(path: string): Promise<Buffer> {
    const file = await this.sdk().read({ hostId: this.loaded.hostId, path, signal: this.loaded.signal });
    return Buffer.from(file.content, file.contentEncoding);
  }
  async upload(path: string, content: Buffer): Promise<void> {
    const result = await this.sdk().write({ hostId: this.loaded.hostId, path, rootPath: String(this.loaded.config.remotePath), content: content.toString("base64"), contentEncoding: "base64", createParents: true });
    if (result.outcome !== "written") throw new Error(`Could not write ${path}: ${result.outcome}`);
    recordTransfer({ kind: "upload", path, size: content.length });
  }
  async mkdir(path: string): Promise<void> {
    await this.sdk().mkdir({ hostId: this.loaded.hostId, path, rootPath: String(this.loaded.config.remotePath), recursive: true });
  }
  async remove(path: string): Promise<void> { await this.sdk().remove({ hostId: this.loaded.hostId, path, rootPath: String(this.loaded.config.remotePath) }); }
  async rmdir(path: string): Promise<void> { await this.sdk().remove({ hostId: this.loaded.hostId, path, rootPath: String(this.loaded.config.remotePath), recursive: true }); }
  async rename(source: string, target: string): Promise<void> { await this.sdk().move({ hostId: this.loaded.hostId, sourcePath: source, destinationPath: target, rootPath: String(this.loaded.config.remotePath) }); }
  async chmod(_path: string, _mode: number): Promise<void> { /* file API preserves local permissions */ }
}

export async function openTransport(loaded: LoadedConfig): Promise<RemoteTransport> {
  if (loaded.config.protocol === "sftp") return SftpTransport.connect(loaded);
  if (loaded.config.protocol === "ftp") return FtpTransport.connect(loaded);
  return new LocalTransport(loaded);
}

