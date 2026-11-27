import { test } from "node:test";
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { EditorState } from "@codemirror/state";
import { saveLocalTextFile, saveTextFile } from "../src/file-edit.ts";
import { filePreview } from "../src/preview.ts";

const hash = bytes => createHash("sha256").update(bytes).digest("hex");
const options = bytes => ({ expectedSha256: hash(bytes), maxBytes: 256 * 1024 });
function fake(original, exists = true) {
  const state = { bytes: original, writes: 0 };
  return { state, transport: {
    stat: async () => exists ? { size: state.bytes.length, isDirectory: false, mtime: 100 } : null,
    download: async () => state.bytes,
    upload: async (_path, bytes) => { state.bytes = bytes; state.writes++; },
  } };
}

test("saving checks the original bytes and returns the new version hash", async () => {
  const original = Buffer.from("<?php echo 'old';");
  const { transport, state } = fake(original);
  const updated = "<?php echo 'Привет';";
  const result = await saveTextFile(transport, "/site/index.php", updated, options(original));
  assert.equal(state.bytes.toString(), updated);
  assert.equal(result.sha256, hash(state.bytes));
  assert.equal(result.size, Buffer.byteLength(updated));
  await saveTextFile(transport, "/site/index.php", updated + "\n", { ...options(state.bytes), expectedSha256: result.sha256 });
  assert.equal(state.writes, 2);
});

test("same size and timestamp still conflict when content changed", async () => {
  const baseline = Buffer.from("old");
  const { transport, state } = fake(Buffer.from("new"));
  await assert.rejects(saveTextFile(transport, "/site/a", "mine", options(baseline)), /editor_remote_changed/);
  assert.equal(state.writes, 0);
  assert.equal(state.bytes.toString(), "new");
});

test("conflict may only be bypassed with explicit overwrite", async () => {
  const { transport, state } = fake(Buffer.from("remote"));
  await saveTextFile(transport, "/site/a", "mine", { ...options(Buffer.from("old")), overwrite: true });
  assert.equal(state.bytes.toString(), "mine");
});

test("deleted files conflict and oversized saves never write", async () => {
  const original = Buffer.from("old");
  const { transport, state } = fake(original, false);
  await assert.rejects(saveTextFile(transport, "/site/a", "mine", options(original)), /editor_remote_changed/);
  await assert.rejects(saveTextFile(transport, "/site/a", "a".repeat(256 * 1024 + 1), { ...options(original), overwrite: true }), /Лимит/);
  assert.equal(state.writes, 0);
});

test("unavailable non-UTF8 content cannot silently become UTF8 text", () => {
  assert.equal(filePreview("index.php", Buffer.from([0xff, 0xfe, 0x41])).kind, "unsupported");
});

test("editor state preserves UTF8 BOM and CRLF on an unchanged round trip", () => {
  const original = "\ufeff<?php\r\necho 'Привет';\r\n";
  const state = EditorState.create({ doc: original, extensions: [EditorState.lineSeparator.of("\r\n")] });
  assert.equal(state.sliceDoc(), original);
});

test("local saves use the project host's scoped compare-and-swap and preserve UTF-8 bytes", async () => {
  const host = { hostId: "workspace-host", rootPath: "F:\\site" };
  const path = "F:\\site\\index.php";
  const original = Buffer.from("<?php\r\n");
  const updated = "\ufeff<?php\r\necho 'Привет';\r\n";
  const bytes = Buffer.from(updated);
  const calls = [];
  const bb = { sdk: { files: { write: async (input) => {
    calls.push(input);
    return { outcome: "written", sizeBytes: bytes.length, sha256: hash(bytes) };
  } } } };

  assert.deepEqual(await saveLocalTextFile(bb, host, path, updated, options(original)), { status: "saved", path, size: bytes.length, sha256: hash(bytes) });
  assert.deepEqual(calls[0], { ...host, path, expectedSha256: hash(original), content: bytes.toString("base64"), contentEncoding: "base64", createParents: false });
  await saveLocalTextFile(bb, host, path, updated, { ...options(original), overwrite: true });
  assert.equal(Object.hasOwn(calls[1], "expectedSha256"), false);
});

test("a local compare-and-swap conflict remains distinct and the size limit uses bytes", async () => {
  let calls = 0;
  const bb = { sdk: { files: { write: async () => { calls++; return { outcome: "conflict", currentSha256: null }; } } } };
  const host = { hostId: "workspace-host", rootPath: "/site" };
  const settings = options(Buffer.from("original"));
  await assert.rejects(saveLocalTextFile(bb, host, "/site/file.txt", "draft", settings), /editor_local_changed/);
  await assert.rejects(saveLocalTextFile(bb, host, "/site/file.txt", "я".repeat(settings.maxBytes), settings), /Лимит/);
  assert.equal(calls, 1);
});
