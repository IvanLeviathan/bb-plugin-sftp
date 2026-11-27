import { test } from "node:test";
import assert from "node:assert/strict";
import { buildSshTerminalArgv } from "../src/ssh-terminal.ts";

const base = { protocol: "sftp", host: "example.org", username: "deploy", port: 22, remotePath: "/home/bitrix/ext_www/dev2.example.org" };

test("without rootPath SSH keeps the existing default working directory", () => {
  assert.deepEqual(buildSshTerminalArgv(base), ["ssh", "-t", "-p", "22", "deploy@example.org"]);
});

test("rootPath sets SSH cwd without changing the project transfer root", () => {
  const config = { ...base, rootPath: "/home/bitrix" };
  const argv = buildSshTerminalArgv(config);
  assert.equal(argv.at(-1), 'cd -- \'/home/bitrix\' && exec "${SHELL:-/bin/sh}" -l');
  assert.equal(config.remotePath, base.remotePath);
});

test("directory paths are quoted literally, including apostrophes and shell characters", () => {
  const path = "/srv/my site's/$(command);folder";
  const command = buildSshTerminalArgv({ ...base, rootPath: path }).at(-1);
  assert.equal(command, 'cd -- \'/srv/my site\'"\'"\'s/$(command);folder\' && exec "${SHELL:-/bin/sh}" -l');
});

test("home-relative SSH roots use remote HOME", () => {
  assert.ok(buildSshTerminalArgv({ ...base, rootPath: "~/project" }).at(-1).startsWith('cd -- "$HOME"/\'project\' && '));
});

test("SSH options precede the destination and existing custom commands survive", () => {
  const argv = buildSshTerminalArgv({ ...base, privateKeyPath: "C:/Keys/my key", sshCustomParams: '-o StrictHostKeyChecking=yes -t "cd {remotePath} && bash -l"' });
  assert.deepEqual(argv, ["ssh", "-t", "-i", "C:/Keys/my key", "-p", "22", "-o", "StrictHostKeyChecking=yes", "-t", "deploy@example.org", `cd ${base.remotePath} && bash -l`]);
  const rooted = buildSshTerminalArgv({ ...base, rootPath: "/srv", sshCustomParams: '-o ServerAliveInterval=30 "pwd; exec bash"' });
  assert.equal(rooted.at(-1), "cd -- '/srv' && {\npwd; exec bash\n}");
});

test("rootPath and remotePath placeholders remain independent", () => {
  const argv = buildSshTerminalArgv({ ...base, rootPath: "/srv", sshCustomParams: '"echo {rootPath} ${remotePath}"' });
  assert.equal(argv.at(-1), `cd -- '/srv' && {\necho /srv ${base.remotePath}\n}`);
});

test("invalid SSH roots and incomplete custom options fail clearly", () => {
  for (const rootPath of ["", " ", 1, "/srv\nother", "/srv\0other"]) assert.throws(() => buildSshTerminalArgv({ ...base, rootPath }), /rootPath/);
  assert.throws(() => buildSshTerminalArgv({ ...base, sshCustomParams: "-o" }), /Missing value/);
});
