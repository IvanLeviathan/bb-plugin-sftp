import { test } from "node:test";
import assert from "node:assert/strict";
import { setTimeout as delay } from "node:timers/promises";
import { importTs } from "./ts-import.mjs";
const { recordTransfer, reportAgentTransfer, transferPresentation, withTransferReport, setReportRemotePath } = await importTs(new URL("../src/transfer-report.ts", import.meta.url).href);

const details = result => JSON.parse(result.content[1].text);

test("upload and chown are grouped into one operation result with per-file owners", async () => {
  const result = await reportAgentTransfer(async () => {
    for (const path of ["/site/index.php", "/site/config.json"]) {
      recordTransfer({ kind: "upload", path });
      recordTransfer({ kind: "chown", path, owner: "bitrix:bitrix" });
    }
    return { results: [{ status: "uploaded", path: "/site/index.php" }, { status: "uploaded", path: "/site/config.json" }] };
  });
  const report = details(result).report;
  assert.equal(report.uploaded, 2);
  assert.equal(report.ownershipChanged, 2);
  assert.equal(report.errors.length, 0);
  assert.deepEqual(report.files.map(row => row.chown), ["bitrix:bitrix", "bitrix:bitrix"]);
  assert.match(result.content[0].text, /chown: bitrix:bitrix/);
  assert.equal(result.isError, undefined);
});

test("a failed chown reports transferred content but never claims ownership changed", async () => {
  const failure = new Error("Operation not permitted");
  const result = await reportAgentTransfer(async () => {
    recordTransfer({ kind: "upload", path: "/site/a.php" });
    recordTransfer({ kind: "chown", path: "/site/a.php", owner: "bitrix:bitrix", error: String(failure) });
    recordTransfer({ kind: "error", path: "C:/project/a.php", error: String(failure) });
    throw failure;
  });
  assert.equal(details(result).report.uploaded, 1);
  assert.equal(details(result).report.ownershipChanged, 0);
  assert.equal(details(result).report.errors.length, 1);
  assert.equal(details(result).report.files.length, 1);
  assert.equal(result.isError, true);
  assert.match(result.content[0].text, /chown не выполнен/);
});

test("parallel agent operations and manual actions do not mix reports", async () => {
  recordTransfer({ kind: "upload", path: "/manual-before" });
  const [first, second] = await Promise.all([
    reportAgentTransfer(async () => { await delay(5); recordTransfer({ kind: "download", path: "/first" }); return { status: "downloaded" }; }),
    reportAgentTransfer(async () => { recordTransfer({ kind: "upload", path: "/second" }); await delay(10); return { status: "uploaded" }; }),
  ]);
  recordTransfer({ kind: "upload", path: "/manual-after" });
  assert.deepEqual(details(first).report.files.map(row => row.path), ["/first"]);
  assert.deepEqual(details(second).report.files.map(row => row.path), ["/second"]);
});

test("conflicts and skipped files are not counted as successful transfers", async () => {
  const result = await reportAgentTransfer(async () => ({ results: [{ status: "conflict", path: "/changed" }, { status: "ignored", path: "/ignored" }] }));
  const report = details(result).report;
  assert.equal(report.uploaded, 0); assert.equal(report.conflicts.length, 1); assert.equal(report.skipped, 1);
  assert.equal(result.isError, true);
});

test("reports keep all files while limiting the human-readable preview", async () => {
  const result = await reportAgentTransfer(async () => {
    for (let index = 0; index < 60; index++) recordTransfer({ kind: "download", path: `/file-${index}` });
    return { status: "done" };
  });
  assert.equal(details(result).report.files.length, 60);
  assert.match(result.content[0].text, /ещё 10 файлов/);
});

test("native tool presentation uses declared plugin icons and leaves inspection tools alone", () => {
  assert.equal(transferPresentation("sftp_upload").icon.glyph, "sftp/upload");
  assert.equal(transferPresentation("sftp_download_folder").icon.glyph, "sftp/download");
  assert.equal(transferPresentation("sftp_list"), undefined);
});

test("RPC and CLI reports preserve result fields and include confirmed ownership", async () => {
  const result = await withTransferReport(async () => {
    recordTransfer({ kind: "upload", path: "/site/file.php" });
    recordTransfer({ kind: "chown", path: "/site/file.php", owner: "bitrix:bitrix" });
    recordTransfer({ kind: "download", path: "/site/config.json" });
    return { status: "uploaded", path: "/site/file.php", size: 10 };
  });
  assert.equal(result.status, "uploaded");
  assert.equal(result.size, 10);
  assert.equal(result.report.uploaded, 1);
  assert.equal(result.report.downloaded, 1);
  assert.equal(result.report.ownershipChanged, 1);
  assert.match(result.reportText, /chown: bitrix:bitrix/);
  assert.deepEqual(JSON.parse(JSON.stringify(result)), result);
});

test("RPC and CLI failures keep partial transfer facts and still reject", async () => {
  await assert.rejects(withTransferReport(async () => {
    recordTransfer({ kind: "upload", path: "/site/file.php" });
    recordTransfer({ kind: "chown", path: "/site/file.php", owner: "bitrix:bitrix", error: "Permission denied" });
    throw new Error("Permission denied");
  }), error => {
    assert.match(error.message, /Permission denied/);
    assert.match(error.message, /Загружено: 1/);
    assert.match(error.message, /Смена владельца\/группы: 0/);
    assert.match(error.message, /chown не выполнен/);
    return true;
  });
});

test("native and RPC results retain an optional persisted card directive", async () => {
  const directive='::sftp-report{id="00000000-0000-4000-8000-000000000000"}';
  const publish=async summary=>{assert.equal(summary.uploaded,1);return {previewDirective:directive};};
  const run=async()=>{recordTransfer({kind:"upload",path:"/site/a"});return {status:"uploaded"};};
  assert.equal((await withTransferReport(run,publish)).previewDirective,directive);
  const native=await reportAgentTransfer(run,publish);
  assert.match(native.content[0].text,/BB automatically attaches/);
  assert.equal(details(native).previewDirective,directive);
  await assert.rejects(withTransferReport(async()=>{await run();throw new Error("failed after upload");},publish),error=>error.message.includes(directive));
});

test("report storage failures do not turn a completed upload into a failed transfer",async()=>{
  const result=await withTransferReport(async()=>({status:"uploaded"}),async()=>{throw new Error("storage unavailable");});
  assert.equal(result.status,"uploaded");
  assert.ok(result.reportWarning);
  assert.equal(result.previewDirective,undefined);
});

test("a thrown stale-file conflict counts as a conflict, with no upload, chown or generic error",async()=>{
  const failure=Object.assign(new Error("Remote file conflict"),{remotePath:"/site/file.php",reason:"remote_changed_since_last_sync"});
  const result=await reportAgentTransfer(async()=>{throw failure;});
  const summary=details(result).report;
  assert.equal(result.isError,true);
  assert.equal(summary.conflicts.length,1);
  assert.equal(summary.errors.length,0);
  assert.equal(summary.uploaded,0);
  assert.equal(summary.ownershipChanged,0);
  assert.match(result.content[0].text,/Конфликтов: 1/);
  assert.equal(summary.conflicts[0].path,"/site/file.php");
});

test("native and RPC reports capture remotePath for file and conflict labels",async()=>{
  const native=await reportAgentTransfer(async()=>{
    setReportRemotePath("/portal");
    recordTransfer({kind:"upload",path:"/portal/local/a.php"});
    return {status:"uploaded"};
  });
  assert.equal(details(native).report.files[0].displayPath,"local/a.php");
  assert.match(native.content[0].text,/↑ local\/a.php/);
  const result=await withTransferReport(async()=>({status:"conflict",path:"/portal/config.json"}),undefined,"/portal");
  assert.equal(result.report.conflicts[0].displayPath,"config.json");
});
