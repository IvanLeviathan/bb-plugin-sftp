import { test } from "node:test";
import assert from "node:assert/strict";
import { importTs } from "./ts-import.mjs";
const { reportPath, reportDisplayPaths, reportDiagnostic } = await importTs(new URL("../src/report-paths.ts", import.meta.url).href);
const { transferSummary, mergeTransferSummaries } = await importTs(new URL("../src/transfer-report.ts", import.meta.url).href);

test("report paths use the portal boundary, including trailing slashes and a filesystem root",()=>{
  assert.equal(reportPath("/var/www/site/","/var/www/site/local/init.php"),"local/init.php");
  assert.equal(reportPath("/var/www/site","/var/www/site-backup/init.php"),"/var/www/site-backup/init.php");
  assert.equal(reportPath("/var/www/site","/var/www/site/../outside.php"),"/var/www/site/../outside.php");
  assert.equal(reportPath("/","/local/init.php"),"local/init.php");
});

test("display paths preserve absolute RPC paths and remain distinct across portal profiles",()=>{
  const first=reportDisplayPaths(transferSummary([{kind:"upload",path:"/one/index.php"}],{status:"conflict",path:"/one/local/a.php",reason:"remote_changed_since_last_sync"}),"/one");
  const second=reportDisplayPaths(transferSummary([{kind:"download",path:"/two/index.php"}],{}),"/two");
  assert.equal(first.files[0].path,"/one/index.php");
  assert.equal(first.files[0].displayPath,"index.php");
  assert.equal(first.conflicts[0].displayPath,"local/a.php");
  const merged=mergeTransferSummaries([first,second]);
  assert.equal(merged.files.length,2);
  assert.deepEqual(merged.files.map(file=>file.displayPath),["index.php","index.php"]);
  assert.equal(merged.remotePath,undefined);
});

test("error labels shorten known local/remote roots, while raw errors and outside paths stay intact",()=>{
  const error="F:\\projects\\site\\test_sftp\\second.txt: Error: Failure";
  assert.equal(reportDiagnostic(error,"/portal","f:/projects/site"),"test_sftp/second.txt: Error: Failure");
  assert.equal(reportDiagnostic("F:\\projects\\site-backup\\a.txt: Error: Failure","/portal","F:/projects/site"),"F:\\projects\\site-backup\\a.txt: Error: Failure");
  assert.equal(reportDiagnostic("Файл /portal/local/a.php загружен, но chown не выполнен","/portal"),"Файл local/a.php загружен, но chown не выполнен");
  const summary=reportDisplayPaths(transferSummary([{kind:"error",path:"F:\\projects\\site\\test_sftp\\second.txt",error:"Error: Failure"}],{}),"/portal","F:/projects/site");
  assert.equal(summary.errors[0],error);
  assert.equal(summary.displayErrors[0],"test_sftp/second.txt: Error: Failure");
  assert.equal(mergeTransferSummaries([summary]).displayErrors[0],"test_sftp/second.txt: Error: Failure");
});
