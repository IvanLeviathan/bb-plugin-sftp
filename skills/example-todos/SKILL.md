---
name: sftp-sync
description: Transfer and synchronize files between a BB project and its configured SFTP, FTP, or FTPS server using the SFTP Sync plugin tools or `bb plugin run sftp` CLI.
---

# SFTP Sync

Use the plugin's native `sftp_*` agent tools for remote file operations. The same operations are available through `bb plugin run sftp` and the discoverable RPC methods.

`methods` separates `rpcMethod`, `agentTool`, `cliCommand`, `cli` and exact `usage`. Use the CLI/usage fields to run commands; `file_save` and content upload are RPC-only and provide their RPC invocation. Listing accepts `ls`, `list`, `remote_list` and `sftp_list` as aliases. `bb plugin run sftp remote_list --help` shows the canonical listing syntax without connecting. RPC calls still use `bb plugin rpc call sftp remote_list --input-file <json-path> --json`.

Use the explicit `bb plugin run sftp <command>` CLI route. On the tested Windows BB 0.49.0 / Node 25.8.0 installation, the short `bb sftp` alias prints a valid result but aborts during CLI shutdown with `UV_HANDLE_CLOSING`. The explicit route and plugin RPC complete normally. If a CLI process crashes after output, verify the remote state before retrying a write: it may already have succeeded. Do not suppress the nonzero exit code or assume an interrupted upload completed.

## Conflict handling

Before uploading a file, the plugin checks the remote modification time and size against `.sftp-metadata.json`, which records the last downloaded or synchronized version. If the remote file changed since that baseline, report the conflict and ask which version to keep. A remote file without a baseline also requires an explicit decision. Use `resolution: "overwrite"` only when the user has chosen the local copy; use `resolution: "download"` to keep the remote copy. Do not pass `force` unless the user explicitly requests overwriting remote changes.

## Configuration

Optional `chown` (for example `bitrix:bitrix`) applies ownership to every uploaded file via the SFTP SSH connection. It also applies to editor saves, folder uploads, sync and watcher operations. Ownership errors indicate that content may already have been uploaded; do not report the operation as fully successful. No implicit sudo is used. FTP/local reject this option.

`remotePath` is the base for every relative remote path in agent tools, CLI and RPC: list, create, preview/edit, upload targets, download, rename, move and delete. Empty parent/list paths mean the portal root. With `remotePath: "/var/www/site"` and `rootPath: "/"`, `test_sftp/first.txt` always means `/var/www/site/test_sftp/first.txt`. Relative traversal outside the portal is rejected. Absolute paths remain absolute, within the configured roots. To download outside `remotePath`, provide an explicit local destination.

`rootPath` is optional and sets Explorer browsing and the SSH starting directory. Explorer converts its current tree folder to an explicit remote path before invoking APIs. It does not change the meaning of relative agent/CLI/RPC paths. Both fields support profiles and either config location.

Read `bb plugin run sftp config` or call `sftp_profiles` to learn which profile is active. Existing `.vscode/sftp.json` takes priority and keeps metadata in `.vscode/`; when the project has no `.vscode/`, use `.bb/sftp.json` and `.bb/.sftp-metadata.json`. SSH private keys use the VS Code SFTP field `privateKeyPath`.

## Common operations

Native transfer tool results include a readable operation report and structured `report` data with transferred paths, ownership changes, conflicts and errors. Report confirmed `chown` as a change of owner/group, not permission bits. A file may have been uploaded even if its subsequent `chown` failed; `isError` and the report distinguish these outcomes. Folder transfers are grouped in one timeline row.

BB automatically renders a combined SFTP summary above the latest assistant answer in the operation's turn, even if the agent emits no directive. Native tools and CLI calls carry thread context automatically; include the current `threadId` in RPC transfers. The summary includes successes, confirmed chown, failures and conflicts. A thrown stale-file conflict counts as a conflict, not a generic error. Do not infer success from configuration.

`previewDirective` is now an optional way to explicitly place an individual card: emit it once on its own line outside code fences, without inventing an ID. Explicitly rendered cards are excluded from the automatic summary to avoid duplication. If report storage is unavailable, show `reportText`. Manual Explorer calls send `manual: true` and never post chat reports. Project-only RPC calls without thread context retain their directive fallback. Older saved reports remain available through their directives; they are not retroactively attached to messages because their origin may have been manual.

The card shows confirmed upload/download counts, owner/group changes, errors, conflicts, and expandable per-file details. It works with `bb plugin run sftp` and plugin RPC as well as native tools; native tools also receive BB operation rows. Group folder operations in one call. Do not infer chown success from configuration or a manual SSH command.

Use `displayPath` when naming report files or conflicts in chat: it is relative to the operation's `remotePath`, which defines the portal root. Files outside that root keep absolute labels. Keep using the structured absolute `path` in subsequent tool calls.

Fallback chat report when no directive is returned (replace counts and paths with the actual result):

> **SFTP · ↑ Загружено: 2 · ↓ Скачано: 1**
>
> ↑ `index.php`, `config.json` · ↓ `style.css`
>
> **chown → bitrix:bitrix:** `index.php`, `config.json`
>
> Ошибок: 0 · Конфликтов: 0

- `sftp_list` / `bb plugin run sftp ls`: inspect remote files.
- `sftp_create` / RPC `remote_create`: create an empty file or directory using `parentPath`, `name`, `kind: "file" | "directory"`. Existing names are rejected. CLI: `bb plugin run sftp touch <parent-path> <name>` or `bb plugin run sftp mkdir <parent-path> <name>`.
- `sftp_upload` / `bb plugin run sftp upload`: upload one project file with conflict checking.
- `sftp_download` / `bb plugin run sftp download`: download one remote file and establish its baseline.

For evidence/log copies, pass an absolute destination inside the current `BB_THREAD_STORAGE`; CLI uses its thread context, while RPC must include the current `threadId`. The plugin verifies the storage root and machine through the SDK and also supports folder downloads there. Artifact downloads do not advance the project's conflict baseline. Relative destinations remain project-relative. A failed attempt followed by a successful retry remains visible in report history; do not describe all attempts as successful.
- `sftp_upload_folder`, `sftp_download_folder`, and `sftp_project_download`: transfer directories or the configured remote root.
- `sftp_sync`: synchronize in a selected direction; review its `conflicts` before resolving them.
- `sftp_delete`: remove a remote file or directory only when requested.
- `sftp_rename` / `bb plugin run sftp rename <path> <name>`: rename a remote file or folder.
- `sftp_move` / `bb plugin run sftp move <path> <targetPath>`: move to a full new path (including filename), absolute or relative to the configured remote root. Parent must exist. Existing destinations are rejected. These operations change remote paths and invalidate affected sync baselines; local paths stay in place.
