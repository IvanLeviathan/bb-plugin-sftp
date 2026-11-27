import { test } from "node:test";
import assert from "node:assert/strict";
import { uploadSftpBytes } from "../src/sftp-upload.ts";

function fake({ initial, writeError = false, closeError = false, publishError = false } = {}) {
  const files = new Map(initial ? [["/site/a.txt", Buffer.from(initial)]] : []);
  const events = [], closed = new Set();
  const missing = () => Object.assign(new Error("No such file"), { code: 2 });
  return { files, events,
    open(path, _flags, mode, done) { events.push(["open", path, mode]); files.set(path, Buffer.alloc(0)); done(null, Buffer.from(path)); },
    write(handle, bytes, offset, length, position, done) {
      const path = handle.toString(); events.push(["write", path, length]);
      if (writeError) return done(new Error("write failed"));
      const old = files.get(path), next = Buffer.alloc(Math.max(old.length, position + length));
      old.copy(next); bytes.copy(next, position, offset, offset + length); files.set(path, next); done();
    },
    close(handle, done) { events.push(["close", handle.toString()]); closed.add(handle.toString()); queueMicrotask(() => done(closeError ? new Error("close failed") : null)); },
    ext_openssh_rename(source, target, done) { events.push(["publish", source, target]); assert.ok(closed.has(source)); if (publishError) return done(new Error("rename failed")); files.set(target, files.get(source)); files.delete(source); done(); },
    rename(source, target, done) {
      events.push(["rename", source, target]);
      if (!files.has(source)) return done(missing());
      if (files.has(target)) return done(new Error("destination exists"));
      if (publishError && source.endsWith(".new")) return done(new Error("rename failed"));
      files.set(target, files.get(source)); files.delete(source); done();
    },
    stat(path, done) { files.has(path) ? done(null, { isDirectory: () => false }) : done(missing()); },
    unlink(path, done) { events.push(["unlink", path]); files.delete(path); done(); },
  };
}

test("upload acknowledges every chunk and CLOSE before renaming; no stream finish event is required", async () => {
  const sftp = fake();
  const content = Buffer.alloc(70_000, 65);
  await uploadSftpBytes(sftp, "/site/a.txt", content, { useTempFile: true, openSsh: true, filePerm: 0o644 });
  assert.deepEqual(sftp.events.map(row => row[0]), ["open", "write", "write", "write", "close", "publish"]);
  assert.deepEqual(sftp.files.get("/site/a.txt"), content);
  assert.deepEqual([...sftp.files.keys()], ["/site/a.txt"]);
  assert.equal(sftp.events[0][2].mode, 0o644);
});

test("empty files also close before publishing", async () => {
  const sftp = fake();
  await uploadSftpBytes(sftp, "/site/a.txt", Buffer.alloc(0), { useTempFile: true, openSsh: true });
  assert.deepEqual(sftp.events.map(row => row[0]), ["open", "close", "publish"]);
});

test("write, close and publication failures clean up the staging file and keep the original", async () => {
  for (const failure of [{ writeError: true }, { closeError: true }, { publishError: true }]) {
    const sftp = fake({ initial: "original", ...failure });
    await assert.rejects(uploadSftpBytes(sftp, "/site/a.txt", Buffer.from("updated"), { useTempFile: true, openSsh: true }));
    assert.equal(sftp.files.get("/site/a.txt").toString(), "original");
    assert.equal(sftp.files.size, 1);
  }
});

test("ordinary rename preserves and restores the original if publication fails", async () => {
  const sftp = fake({ initial: "original", publishError: true });
  await assert.rejects(uploadSftpBytes(sftp, "/site/a.txt", Buffer.from("updated"), { useTempFile: true }));
  assert.equal(sftp.files.get("/site/a.txt").toString(), "original");
  assert.equal(sftp.files.size, 1);
  assert.ok(!sftp.events.some(row => row[0] === "unlink" && row[1] === "/site/a.txt"));
});

test("ordinary rename can replace an existing file and removes its backup", async () => {
  const sftp = fake({ initial: "original" });
  await uploadSftpBytes(sftp, "/site/a.txt", Buffer.from("updated"), { useTempFile: true });
  assert.equal(sftp.files.get("/site/a.txt").toString(), "updated");
  assert.equal(sftp.files.size, 1);
});

test("parallel uploads use distinct temporary names", async () => {
  const sftp = fake();
  await Promise.all(["first", "second"].map(value => uploadSftpBytes(sftp, "/site/a.txt", Buffer.from(value), { useTempFile: true, openSsh: true })));
  const names = sftp.events.filter(row => row[0] === "open").map(row => row[1]);
  assert.equal(new Set(names).size, 2);
  assert.equal(sftp.files.size, 1);
});
