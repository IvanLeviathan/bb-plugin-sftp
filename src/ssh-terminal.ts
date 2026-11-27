import type { SftpConfig } from "./config";

function shellWords(value: string): string[] {
  const words: string[] = [];
  let word = "";
  let quote: "'" | '"' | null = null;
  let escaped = false;
  for (const char of value) {
    if (escaped) { word += char; escaped = false; continue; }
    if (char === "\\" && quote !== "'") { escaped = true; continue; }
    if (quote) { if (char === quote) quote = null; else word += char; continue; }
    if (char === "'" || char === '"') { quote = char; continue; }
    if (/[;&|<>$`()\n\r]/.test(char)) throw new Error("sshCustomParams accepts command-line arguments only; shell operators and substitutions are not allowed.");
    if (/\s/.test(char)) { if (word) { words.push(word); word = ""; } continue; }
    word += char;
  }
  if (escaped || quote) throw new Error("Unclosed escape or quote in sshCustomParams.");
  if (word) words.push(word);
  return words;
}

function quoteDirectory(path: string): string {
  const quote = (value: string) => "'" + value.replace(/'/g, "'\"'\"'") + "'";
  if (path === "~") return '"$HOME"';
  if (path.startsWith("~/")) return '"$HOME"/' + quote(path.slice(2));
  return quote(path === "-" ? "./-" : path);
}

export function buildSshTerminalArgv(config: SftpConfig): string[] {
  if (config.rootPath != null && (typeof config.rootPath !== "string" || !config.rootPath.trim() || /[\0\r\n]/.test(config.rootPath))) throw new Error("rootPath must be a non-empty SSH directory path.");
  const argv = ["ssh", "-t"];
  if (config.sshConfigPath) argv.push("-F", String(config.sshConfigPath));
  if (config.privateKeyPath) argv.push("-i", String(config.privateKeyPath));
  if (config.port) argv.push("-p", String(config.port));
  const custom = shellWords(String(config.sshCustomParams ?? ""));
  const options: string[] = [];
  const command: string[] = [];
  // SSH options with a separate value; remaining words form the remote command.
  const valuedOptions = new Set(["-B", "-b", "-c", "-D", "-E", "-e", "-F", "-I", "-i", "-J", "-L", "-l", "-m", "-O", "-o", "-P", "-p", "-R", "-S", "-W", "-w"]);
  const substitute = (value: string) => value.replace(/\$\{(remotePath|rootPath)\}|\{(remotePath|rootPath)\}/g, (_, a, b) => String((a ?? b) === "rootPath" ? config.rootPath ?? config.remotePath : config.remotePath));
  for (let index = 0; index < custom.length; index++) {
    const argument = custom[index];
    if (argument === "--") { command.push(...custom.slice(index + 1).map(substitute)); break; }
    if (!argument.startsWith("-")) { command.push(...custom.slice(index).map(substitute)); break; }
    options.push(substitute(argument));
    if (valuedOptions.has(argument)) {
      if (!custom[index + 1]) throw new Error(`Missing value for SSH option ${argument}.`);
      options.push(substitute(custom[++index]));
    }
  }
  argv.push(...options);
  if (!config.host) throw new Error("SFTP profile has no SSH host.");
  argv.push(`${config.username ? `${config.username}@` : ""}${config.host}`);
  if (config.rootPath != null) {
    argv.push(`cd -- ${quoteDirectory(config.rootPath)} && ${command.length ? `{\n${command.join(" ")}\n}` : 'exec "${SHELL:-/bin/sh}" -l'}`);
  } else argv.push(...command);
  return argv;
}
