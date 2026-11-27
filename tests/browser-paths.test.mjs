import { test } from "node:test";
import assert from "node:assert/strict";
import { browserRoot, remoteRelative } from "../src/browser-paths.ts";
import { scopedRemotePath, creationPaths, relocationPaths } from "../src/remote-move.ts";

const project = "/srv/www/example.com";

test("rootPath selects the explorer root independently of the project transfer root", () => {
  const config = { rootPath: "/", remotePath: project };
  assert.equal(browserRoot(config), "/");
  assert.equal(config.remotePath, project);
  assert.equal(browserRoot({ remotePath: project + "/" }), project);
});

test("entries below the filesystem root retain the first letter of their names", () => {
  assert.equal(remoteRelative("/", "/home"), "home");
  assert.equal(remoteRelative("/", "/etc/config.json"), "etc/config.json");
  assert.equal(remoteRelative("/", "/"), "");
  assert.equal(scopedRemotePath("/", "srv/www", true), "/srv/www");
});

test("local project mapping remains relative to remotePath and rejects outside files", () => {
  assert.equal(remoteRelative(project, project + "/local/index.php"), "local/index.php");
  assert.equal(remoteRelative(project, "/etc/passwd"), null);
  assert.equal(remoteRelative(project, project + "-other/file.php"), null);
  assert.equal(remoteRelative(".", "./local/file.php"), "local/file.php");
});

test("remote editing, creation and relocation can use the configured browser root", () => {
  const root = browserRoot({ rootPath: "/", remotePath: project });
  assert.equal(scopedRemotePath(root, "/etc/config.json"), "/etc/config.json");
  assert.deepEqual(creationPaths(root, "tmp", "test.txt"), { parent: "/tmp", target: "/tmp/test.txt" });
  assert.deepEqual(relocationPaths(root, "/tmp/test.txt", "/var/tmp/test.txt"), { source: "/tmp/test.txt", target: "/var/tmp/test.txt" });
});
