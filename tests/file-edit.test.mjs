import { test } from "node:test";
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { EditorState } from "@codemirror/state";
import { saveTextFile } from "../src/file-edit.ts";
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
