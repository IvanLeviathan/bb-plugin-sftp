import { test } from "node:test";
import assert from "node:assert/strict";
import { filePreview, previewLimit, TEXT_PREVIEW_LIMIT, MEDIA_PREVIEW_LIMIT } from "../src/preview.ts";

test("PNG bytes survive the preview RPC payload without text decoding", () => {
  const png = Buffer.from("iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+aJ1sAAAAASUVORK5CYII=", "base64");
  const result = filePreview("/icons/chain_links.PNG", png);
  assert.equal(result.kind, "image");
  assert.ok(result.dataUrl.startsWith("data:image/png;base64,"));
  assert.deepEqual(Buffer.from(result.dataUrl.split(",")[1], "base64"), png);
});

test("audio and video use browser media types", () => {
  assert.equal(filePreview("sound.mp3", Buffer.from([0, 1])).kind, "audio");
  assert.equal(filePreview("clip.webm", Buffer.from([0, 1])).kind, "video");
});

test("SVG remains an image source, while PHP stays source code", () => {
  assert.equal(filePreview("icon.svg", Buffer.from('<svg xmlns="http://www.w3.org/2000/svg"/>')).kind, "image");
  const code = "<?php echo 'Привет';";
  assert.equal(filePreview("index.php", Buffer.from(code)).content, code);
});

test("binary and document previews provide a download fallback", () => {
  for (const [path, content] of [["unknown.bin", Buffer.from([1, 0, 2])], ["document.pdf", Buffer.from("%PDF-1.7")]]) {
    const result = filePreview(path, content);
    assert.equal(result.kind, "unsupported");
    assert.ok(result.message);
    assert.equal(result.dataUrl, undefined);
  }
});

test("local files can use the shared preview with a local opening hint", () => {
  const hint = "Откройте файл в подходящем приложении.";
  const path = "F:\\project\\document.pdf";
  const result = filePreview(path, Buffer.from("%PDF-1.7"), hint);
  assert.equal(result.kind, "unsupported");
  assert.ok(result.message.endsWith(hint));
  assert.equal(filePreview("F:\\project\\.gitignore", Buffer.from("node_modules/\n"), hint).kind, "text");
});

test("media and text have separate size limits", () => {
  assert.equal(previewLimit("icon.jpg"), MEDIA_PREVIEW_LIMIT);
  assert.equal(previewLimit("index.php"), TEXT_PREVIEW_LIMIT);
  assert.equal(filePreview("large.txt", Buffer.alloc(TEXT_PREVIEW_LIMIT + 1, 65)).kind, "unsupported");
  assert.equal(filePreview("large.png", Buffer.alloc(MEDIA_PREVIEW_LIMIT + 1)).kind, "unsupported");
});

test("unrecognized extension cannot resolve an inherited object property", () => {
  assert.equal(filePreview("file.constructor", Buffer.from("text")).kind, "text");
});
