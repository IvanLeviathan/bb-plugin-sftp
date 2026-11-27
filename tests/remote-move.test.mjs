import { test } from "node:test";
import assert from "node:assert/strict";
import { relocationPaths, renamedPath, relocateRemote } from "../src/remote-move.ts";

test("rename keeps the parent; moving accepts absolute and project-relative paths", () => {
  assert.equal(renamedPath("/site/assets/photo.jpg", "фото.jpg"), "/site/assets/фото.jpg");
  for (const destination of ["archive/photo.jpg", "/site/archive/photo.jpg"]) {
    assert.deepEqual(relocationPaths("/site/", "/site/assets/photo.jpg", destination), { source: "/site/assets/photo.jpg", target: "/site/archive/photo.jpg" });
  }
  assert.deepEqual(relocationPaths(".", "assets/a", "archive/a"), { source: "assets/a", target: "archive/a" });
  assert.deepEqual(relocationPaths("www", "www/assets/a", "archive/a"), { source: "www/assets/a", target: "www/archive/a" });
});

test("root, escape, self move and descendant targets are rejected", () => {
  for (const [source, target] of [["/site", "new"], ["a", ".."], ["a", "../other/a"], ["a", "/outside/a"], ["a", "a"], ["a", "a/sub/a"], ["../other", "a"]]) {
    assert.throws(() => relocationPaths("/site", source, target));
  }
  assert.throws(() => relocationPaths("www", "www", "new"));
});

test("rename rejects separators and protocol control characters", () => {
  for (const name of ["", " ", ".", "..", "a/b", "a\\b", "a\0b", "a\r\nb"]) assert.throws(() => renamedPath("/site/a", name));
});

test("file and folder moves use the transport rename operation", async () => {
  for (const isDirectory of [false, true]) {
    const calls = [];
    const transport = {
      stat: async path => path === "/site/a" ? { isDirectory } : path === "/site/archive" ? { isDirectory: true } : null,
      rename: async (...args) => calls.push(args),
    };
    await relocateRemote(transport, "/site/a", "/site/archive/a");
    assert.deepEqual(calls, [["/site/a", "/site/archive/a"]]);
  }
});

test("no rename happens for existing targets, missing parents or missing sources", async () => {
  for (const entries of [
    { "/site/a": {}, "/site/archive/a": {}, "/site/archive": { isDirectory: true } },
    { "/site/a": {} },
    { "/site/a": {}, "/site/archive": { isDirectory: false } },
    { "/site/archive": { isDirectory: true } },
  ]) {
    let renamed = false;
    await assert.rejects(relocateRemote({ stat: async path => entries[path] ?? null, rename: async () => { renamed = true; } }, "/site/a", "/site/archive/a"));
    assert.equal(renamed, false);
  }
});
