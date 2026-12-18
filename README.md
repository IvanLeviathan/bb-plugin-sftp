# SFTP Sync for BB

A [BB](https://getbb.app/) plugin for browsing, editing, and syncing project files over SFTP, FTP, and FTPS. It also supports transfers to local directories and can reuse VS Code SFTP configuration.

- Browse local project files and remote files in two panes, preview and edit remote text, and open an SSH terminal.
- Upload, download, and sync files from the sidebar, CLI, or agent tools. BB threads show transfer reports with conflicts, skipped files, and errors.
- Use connection profiles, sync on save, and check for remote changes before overwriting files.

## Install

Requires BB 0.49 or later with Plugin SDK 0.6.132 or later.

```sh
bb plugin install https://github.com/IvanLeviathan/bb-plugin-sftp
```

## Connect a project

Open a thread with a ready BB project environment. If the project has a `.vscode/` directory, use `.vscode/sftp.json`. Otherwise, create `.bb/sftp.json` in the project root. Replace the connection details in this example with your own.

```json
{
  "name": "Example server",
  "protocol": "sftp",
  "host": "sftp.example.com",
  "port": 22,
  "username": "deploy",
  "privateKeyPath": "~/.ssh/id_ed25519",
  "remotePath": "/srv/www/example.com"
}
```

The SSH key and a `known_hosts` entry for the server must be available on the BB project host. Keep configs containing credentials out of Git. Open **SFTP Sync** in the BB sidebar or list the remote project directory from the CLI.

In a thread’s right panel, **New tab → Start SSH** opens a terminal with the default SFTP profile of that thread’s environment. The action appears when the environment has a valid SFTP configuration for that profile.

```sh
bb plugin run sftp ls
```

## Configuration compatibility

Optional `"chown": "bitrix:bitrix"` applies ownership after every file upload over SFTP, including directory transfers, sync, watcher uploads, new empty files, and saves from the editor. It runs `chown` for the final uploaded path over the same SSH connection. The SSH user needs permission to change ownership; the plugin does not add `sudo`. A failed ownership change is reported explicitly even when file content was already transferred. Named and numeric owners/groups are accepted; FTP and local configurations reject this setting. The option can be overridden in profiles.

Optional `rootPath` sets the root of the SFTP Explorer and the remote starting directory for the SSH terminal. `remotePath` defines the project directory for local file mapping and synchronization. With `rootPath: "/"`, the explorer browses the server filesystem, while project downloads/uploads and sync still map to `remotePath`. Files outside `remotePath` can be browsed and edited remotely; downloading them into the project requires an explicit local destination through RPC/CLI. Without `rootPath`, the explorer uses `remotePath` and the existing SSH behavior is preserved. Both `.vscode/sftp.json` and `.bb/sftp.json`, including profile overrides, accept it:

```json
{
  "remotePath": "/srv/www/example.com",
  "rootPath": "/srv/www"
}
```

`sshCustomParams` may use `{rootPath}` / `${rootPath}` (falls back to `remotePath` when absent). Existing `{remotePath}` / `${remotePath}` placeholders retain their meaning. If a custom remote command is set, it runs after changing to `rootPath`.

The plugin uses the VS Code SFTP field names and stores `.sftp-metadata.json` next to the config.

The config may be one object or an array of context entries. Profiles and `defaultProfile` are supported. The plugin tracks the remote size and modification time after downloads/syncs. Before upload it checks the current remote stat against that saved baseline and reports a conflict if the remote version changed or no baseline exists.

Relative remote paths in agent tools, CLI, and RPC resolve from `remotePath`. For listing and creation, an empty directory path selects the project root on the server. The Explorer browses from `rootPath` and sends explicit remote paths. Absolute paths must stay within the configured roots. The plugin rejects relative traversal outside `remotePath` and prevents mutation of the configured root directories.

## Agent tools

Native agent transfer tools use expandable BB timeline rows with upload/download/sync icons. Their output includes transfer counts, paths, confirmed `chown` changes (including the requested owner/group), skipped files, conflicts and errors. A folder transfer produces one report. If data was transferred but ownership failed, both outcomes are shown and the tool returns an error. The readable preview contains up to 50 files; the structured result retains all file records.

BB automatically displays one combined SFTP summary above the latest assistant message in the operation's turn via the message metadata slot. It does not depend on the agent emitting text. Native tools and CLI carry thread context; RPC transfers should include the current `threadId`. Uploaded/downloaded files are deduplicated by path, while ownership changes, failures, skipped files and conflicts remain visible. Thrown remote-version conflicts are counted as conflicts rather than generic errors. Updates and turn completion refresh mounted summaries through plugin realtime.

Cards and readable transfer reports display file/conflict paths relative to the operation's configured `remotePath`. Files outside that portal retain absolute paths. Structured `path` fields remain absolute for tool calls, while `displayPath` provides the short label. New reports retain their original portal root; older cards use the current project configuration when available. Full paths are available as tooltips.

Error labels also shorten known local project and remote portal roots; structured errors retain their original text. Parallel folder uploads share pending parent-directory creation, and verify the resulting directory when another connection wins a `mkdir` race. Real directory/permission failures still fail with the responsible path.

Native tools, transfer RPC methods and CLI commands also return a persisted `previewDirective` alongside `report` and `reportText`. It optionally places an individual card when emitted on a standalone line outside code fences. Explicitly rendered cards are excluded from automatic summaries. Reports use plugin SQLite storage, survive reloads, and are scoped to the originating thread (or project for project-only RPC, which needs explicit directive placement). Folder reports retain all file records and progressively reveal them. Failed operations still reject/exit nonzero and include a directive for partial results in the error text. Report storage failures preserve transfer success and fall back to readable output. Existing directive reports are preserved during migration, but excluded from automatic attachment because their original caller may have been manual.

CLI/RPC shell calls do not create native SFTP timeline rows, but their thread-scoped reports are shown automatically beside assistant answers. Explorer explicitly marks its RPC calls `manual: true`, and background watchers have no active report collector, so neither posts chat reports. Updated agent instructions/tools apply when the provider session is next constructed; automatic rendering works independently of those instructions.

Tools are registered with BB and can be enabled in an agent session: `sftp_methods`, `sftp_profiles`, `sftp_list`, `sftp_upload`, `sftp_download`, `sftp_upload_folder`, `sftp_download_folder`, `sftp_project_download`, `sftp_sync`, and `sftp_delete`.

## CLI

Use `bb plugin run sftp` on Windows. On the tested BB 0.49.0 and Node 25.8.0 installation, the short `bb sftp` alias prints output and then exits with `UV_HANDLE_CLOSING`. If a write command exits this way, check the remote state before retrying it.

The `methods` command shows the available RPC methods, native agent tools, and exact CLI invocations, including the `bb plugin rpc call` form. `ls`, `list`, `remote_list`, and `sftp_list` all list remote files. Each command and alias supports `--help` without a configured connection.

Explicit download destinations may be inside the project or inside the current thread's BB storage (`BB_THREAD_STORAGE`). The plugin resolves that storage root and host through `threads.storageLocation`; it does not infer them from a path string. RPC artifact downloads must include `threadId`. Folder downloads support the same destinations. Artifact copies do not advance the project's remote-version baseline. Other paths and sibling-thread storage stay outside the permitted write roots. Historical reports retain failed attempts even when a later retry succeeded.

Run commands in a project/thread with a ready environment:

```text
bb plugin run sftp methods
bb plugin run sftp profiles
bb plugin run sftp ls [remote-path] [--recursive]
bb plugin run sftp preview <remote-path>
bb plugin run sftp upload <local-path> [--force]
bb plugin run sftp download <remote-path> [local-path]
bb plugin run sftp upload-folder <local-directory> [--force]
bb plugin run sftp download-folder <remote-directory> [local-directory]
bb plugin run sftp download-project
bb plugin run sftp sync [local-directory] --direction localToRemote|remoteToLocal|bothDirections
bb plugin run sftp delete <remote-path>
bb plugin run sftp rename <remote-path> <new-name>
bb plugin run sftp move <remote-path> <new-remote-path>
bb plugin run sftp create <parent-path> <name> [--kind file|directory]
bb plugin run sftp touch <parent-path> <new-file-name>
bb plugin run sftp mkdir <parent-path> <new-directory-name>
```

## Compatibility status

Local and server text previews have an Edit action and a CodeMirror editor with syntax highlighting, line numbers, undo, search, and Ctrl+S to save the open file. Editing supports UTF-8 text up to 256 KiB and preserves BOM and CRLF. The plugin checks SHA-256 against the version opened in the editor. Conflicts keep the draft and offer explicit overwrite or reload. Closing a modified buffer asks before discarding changes.

Click a local or remote file to preview it in SFTP Explorer. Local previews and edits work without an SFTP config. The `local_preview` and `file_preview` RPCs return `sha256` for editable text. The corresponding `local_save` and `file_save` RPCs take `path`, `content`, `expectedSha256`, and optional `overwrite`.

Right-click a file or folder, or use its `⋮` button, to see available actions. In the local pane, upload and download map the selected path through the SFTP config's `context` and `remotePath`. Downloads from the server pane use the same mapping and ask for a local destination for items outside `remotePath`. Folder transfers include empty directories and follow the configured ignore rules.

Use `+` in the local pane to create an item at the project root, or use a folder's context menu to create inside it. Local creation works without an SFTP config. In the server pane, use a folder's context menu to create inside it or right-click empty space to create in the highlighted folder. New files are empty. Existing names are rejected. Remote creation is also available through `sftp_create` and `remote_create` with `parentPath`, `name`, and `kind: "file" | "directory"`.

The file/folder menu supports rename and move on the server. Move asks for an existing destination folder relative to the configured remote root (`.` for the root). Existing destinations and moves outside the configured root are rejected. Local files keep their paths. Agent tools `sftp_rename` / `sftp_move` and RPC methods `remote_rename` / `remote_move` expose the same operations; `targetPath` is the full new path including the filename. Sync baselines for affected paths are invalidated after relocation.

Implemented configuration includes contexts and profile selection, `protocol` (`sftp`, `ftp`, `local`), host/port/user/password, `remotePath`, `privateKeyPath`, passphrase strings, SSH agent where available, algorithms, connect timeout, strict `known_hosts` verification, FTP/FTPS security options, file permissions, temporary-file uploads, `watcher.files`/`autoUpload`/`autoDelete` through BB's host-native watcher (`uploadOnSave` is deprecated and ignored so files are never auto-uploaded unexpectedly), ignore rules/files, remote explorer exclusions, time offset, upload conflict checking, and the `syncOption` flags.

The BB sidebar includes profile selection, directory navigation, transfer actions, `downloadOnOpen` behavior, and an SSH terminal using `sshCustomParams`. SSH `hop` chains use nested SSH forwarding. `sshConfigPath` resolves `Host`, `HostName`, `User`, `Port`, `IdentityFile`, and `ProxyJump`; `Include` and `ProxyCommand` are not handled. `passphrase: true` and `interactiveAuth: true` use a private BB thread form; predefined `interactiveAuth` string arrays work without prompting. A prompt requires an active thread. FTP active mode (`passive: false`) is rejected explicitly. The remote explorer does not yet provide VS Code's multiple-select or ordering controls.

## Develop and test

From the repository root, with BB CLI and Node.js 22.18 or later installed, run the following commands.

```sh
npm ci
node --test "tests/*.test.mjs"
bb plugin build
```

Use `bb plugin install .` to register the local checkout in BB. See [third-party notices](THIRD_PARTY_NOTICES.md) for the file icon artwork attribution.
