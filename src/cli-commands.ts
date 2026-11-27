type CliCommand = { name: string; rpc?: string; agent?: string; args: string; aliases?: string[] };
export const CLI_COMMANDS: CliCommand[] = [
  { name: "methods", rpc: "methods_list", agent: "sftp_methods", args: "" },
  { name: "profiles", rpc: "profiles_list", agent: "sftp_profiles", args: "[--profile <name>]" },
  { name: "config", rpc: "config_get", args: "[--profile <name>]" },
  { name: "ls", rpc: "remote_list", agent: "sftp_list", args: "[remote-path] [--recursive]", aliases: ["list"] },
  { name: "upload", rpc: "file_upload", agent: "sftp_upload", args: "<local-path> [--remote <remote-path>] [--resolution overwrite|download|cancel] [--force]" },
  { name: "download", rpc: "file_download", agent: "sftp_download", args: "<remote-path> [local-path]" },
  { name: "preview", rpc: "file_preview", args: "<remote-path>" },
  { name: "upload-folder", rpc: "folder_upload", agent: "sftp_upload_folder", args: "<local-directory> [--force]" },
  { name: "download-folder", rpc: "folder_download", agent: "sftp_download_folder", args: "<remote-directory> [local-directory]" },
  { name: "download-project", rpc: "project_download", agent: "sftp_project_download", args: "" },
  { name: "sync", rpc: "project_sync", agent: "sftp_sync", args: "[local-directory] [--direction localToRemote|remoteToLocal|bothDirections] [--force]" },
  { name: "delete", rpc: "remote_delete", agent: "sftp_delete", args: "<remote-path>" },
  { name: "rename", rpc: "remote_rename", agent: "sftp_rename", args: "<remote-path> <new-name>" },
  { name: "move", rpc: "remote_move", agent: "sftp_move", args: "<remote-path> <new-remote-path>" },
  { name: "create", rpc: "remote_create", agent: "sftp_create", args: "<parent-path> <name> [--kind file|directory]" },
  { name: "touch", args: "<parent-path> <name>" },
  { name: "mkdir", args: "<parent-path> <name>" },
  { name: "watch", rpc: "watch_start", agent: "sftp_watch_start", args: "" },
  { name: "watch-stop", rpc: "watch_stop", agent: "sftp_watch_stop", args: "" },
  { name: "ssh-open", rpc: "ssh_open", agent: "sftp_ssh_open", args: "" },
];

export function resolveCliCommand(name: string): CliCommand | undefined {
  return CLI_COMMANDS.find(command => command.name === name || command.rpc === name || command.agent === name || command.aliases?.includes(name));
}
export function cliUsage(command: CliCommand): string { return `bb plugin run sftp ${command.name}${command.args ? " " + command.args : ""}`; }
export function cliHelp(command: CliCommand): string {
  return `${cliUsage(command)}\n\nRelative remote paths start at remotePath in sftp.json. Absolute paths stay absolute.\nRPC method: ${command.rpc ?? "—"}\nAgent tool: ${command.agent ?? "—"}\n`;
}
export function capabilityInvocation(method: string) {
  const rpcMethod = method.split(" ")[0];
  const command = CLI_COMMANDS.find(command => command.rpc === rpcMethod);
  return { rpcMethod, agentTool: command?.agent ?? null, cliCommand: command?.name ?? null,
    cli: command ? `bb plugin run sftp ${command.name}` : null,
    usage: command ? cliUsage(command) : `bb plugin rpc call sftp ${rpcMethod} --input-file <json-path> --json` };
}
