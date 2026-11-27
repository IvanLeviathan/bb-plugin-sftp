import { test } from "node:test";
import assert from "node:assert/strict";
import { EventEmitter } from "node:events";
import { setTimeout as delay } from "node:timers/promises";
import { configuredChown, chownCommand, chownUploadedFile } from "../src/ownership.ts";

function fakeClient({ code = 0, stderr = "", never = false, execError, channelError } = {}) {
  const stream = new EventEmitter();
  stream.stderr = new EventEmitter();
  stream.resume = () => {};
  stream.close = () => { stream.closed = true; stream.emit("close", null); };
  const commands = [];
  return { stream, commands, exec(command, callback) {
    commands.push(command);
    if (execError) { callback(new Error(execError)); return; }
    callback(null, stream);
    queueMicrotask(() => {
      if (stderr) stream.stderr.emit("data", Buffer.from(stderr));
      if (channelError) stream.emit("error", new Error(channelError));
      else if (!never) stream.emit("close", code);
    });
  } };
}

test("chown is opt-in and accepts named or numeric owner/group", () => {
  assert.equal(configuredChown({ protocol: "sftp" }), undefined);
  for (const chown of ["bitrix:bitrix", "1000:1000", "deploy", "www-data:www-data"]) assert.equal(configuredChown({ protocol: "sftp", chown }), chown);
});

test("invalid ownership and unsupported protocols fail before uploading", () => {
  for (const chown of ["", " ", 1, "root;id", "user:group:other", "-R", "user\n"]) assert.throws(() => configuredChown({ protocol: "sftp", chown }));
  for (const protocol of ["ftp", "local"]) assert.throws(() => configuredChown({ protocol, chown: "bitrix:bitrix" }), /SFTP/);
});

test("ownership commands quote paths literally and only affect the final file", () => {
  assert.equal(chownCommand("bitrix:bitrix", "/site/final.php"), "chown -- 'bitrix:bitrix' '/site/final.php'");
  assert.equal(chownCommand("1000:1000", "/site/it's $(command);test.php"), "chown -- '1000:1000' '/site/it'\"'\"'s $(command);test.php'");
});

test("successful ownership changes await the SSH exit status", async () => {
  const client = fakeClient();
  await chownUploadedFile(client, "bitrix:bitrix", "/site/a.php");
  assert.deepEqual(client.commands, ["chown -- 'bitrix:bitrix' '/site/a.php'"]);
});

test("permission failures report that content was uploaded but ownership was not changed", async () => {
  const client = fakeClient({ code: 1, stderr: "Operation not permitted" });
  await assert.rejects(chownUploadedFile(client, "bitrix:bitrix", "/site/a.php"), /загружен, но chown bitrix:bitrix не выполнен: Operation not permitted/);
});

test("disabled SSH exec or channel errors are surfaced", async () => {
  for (const failure of [{ execError: "exec disabled" }, { channelError: "connection lost" }]) {
    await assert.rejects(chownUploadedFile(fakeClient(failure), "bitrix:bitrix", "/site/a"), /не выполнен/);
  }
});

test("cancellation closes the active SSH channel", async () => {
  const controller = new AbortController();
  const client = fakeClient({ never: true });
  const operation = chownUploadedFile(client, "bitrix:bitrix", "/site/a", controller.signal);
  controller.abort();
  await assert.rejects(operation, /отменена/);
  assert.equal(client.stream.closed, true);
});

test("unconfirmed ownership changes time out instead of reporting success", async () => {
  const client = fakeClient({ never: true });
  await Promise.all([
    assert.rejects(chownUploadedFile(client, "bitrix:bitrix", "/site/a", undefined, 5), /не подтвердил/),
    delay(20),
  ]);
  assert.equal(client.stream.closed, true);
});
