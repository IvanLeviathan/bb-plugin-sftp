import { test } from "node:test";
import assert from "node:assert/strict";
import { creationPaths, createRemoteEntry } from "../src/remote-move.ts";

test("new entries use the selected folder or project root", () => {
  assert.deepEqual(creationPaths("/site", "assets", "test.php"), { parent: "/site/assets", target: "/site/assets/test.php" });
  assert.deepEqual(creationPaths("/site/", "", "images"), { parent: "/site", target: "/site/images" });
  assert.deepEqual(creationPaths("/site", "/site/assets", "new.json"), { parent: "/site/assets", target: "/site/assets/new.json" });
  assert.deepEqual(creationPaths(".", "", "new"), { parent: ".", target: "new" });
});

test("creation rejects path traversal and invalid names", () => {
  for (const name of ["", ".", "..", "../outside", "sub/file", "a\\b", "a\n"]) assert.throws(() => creationPaths("/site", "assets", name));
  assert.throws(() => creationPaths("/site", "../outside", "file"));
});

test("file creation writes empty content and folder creation uses mkdir", async () => {
  const calls = [];
  const transport = {
    stat: async path => path === "/site/assets" ? { isDirectory: true } : null,
    upload: async (path, bytes, options) => calls.push(["upload", path, bytes.length, options]),
    mkdir: async (path, mode) => calls.push(["mkdir", path, mode]),
  };
  await createRemoteEntry(transport, "/site/assets", "/site/assets/test.php", "file", { filePerm: 0o644 });
  await createRemoteEntry(transport, "/site/assets", "/site/assets/images", "directory", { dirPerm: 0o755 });
  assert.deepEqual(calls, [["upload", "/site/assets/test.php", 0, { filePerm: 0o644 }], ["mkdir", "/site/assets/images", 0o755]]);
});

test("existing objects and missing parents reject creation without writing", async () => {
  for (const parentExists of [true, false]) {
    let writes = 0;
    const transport = { stat: async path => path === "/site" ? (parentExists ? { isDirectory: true } : null) : {}, upload: async () => writes++, mkdir: async () => writes++ };
    await assert.rejects(createRemoteEntry(transport, "/site", "/site/existing", "file"));
    await assert.rejects(createRemoteEntry(transport, "/site", "/site/existing", "directory"));
    assert.equal(writes, 0);
  }
});
