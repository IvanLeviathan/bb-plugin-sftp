import { test } from "node:test";
import assert from "node:assert/strict";
import { importTs } from "./ts-import.mjs";
const { transferSummary } = await importTs(new URL("../src/transfer-report.ts", import.meta.url).href);
const { selectAutomaticReport, automaticReportForMessage, clearAutomaticReportCache, invalidateAutomaticReports } = await importTs(new URL("../src/automatic-reports.ts", import.meta.url).href);

const message = (id,time,text="",turnId="turn") => ({kind:"conversation",role:"assistant",id,turnId,createdAt:time,text});
const turn = (children, completedAt=200) => ({kind:"turn",id:"turn-row",turnId:"turn",createdAt:10,completedAt,children});
const report = (id,createdAt,events=[],turnId="turn") => ({id,createdAt,turnId,summary:transferSummary(events,{})});

test("the card attaches automatically to the latest answer when the agent emits no directive",()=>{
  const timeline=[turn([message("progress",20),message("final",100)])];
  const result=selectAutomaticReport(timeline,"turn",[report("uploaded",50,[{kind:"upload",path:"/a"},{kind:"chown",path:"/a",owner:"bitrix:bitrix"}])]);
  assert.equal(result.messageId,"final");
  assert.equal(result.summary.uploaded,1);
  assert.equal(result.summary.ownershipChanged,1);
});

test("one turn summary merges upload/download/conflict facts without counting a file twice",()=>{
  const conflict=Object.assign(new Error("remote changed"),{remotePath:"/a",reason:"remote_changed_since_last_sync"});
  const reports=[report("first",30,[{kind:"upload",path:"/a"}]),report("again",40,[{kind:"upload",path:"/a"}]),report("download",50,[{kind:"download",path:"/b"}]),{...report("conflict",60),summary:transferSummary([],undefined,conflict)}];
  const result=selectAutomaticReport([turn(null),message("final",100)],"turn",reports);
  assert.equal(result.summary.uploaded,1);
  assert.equal(result.summary.downloaded,1);
  assert.equal(result.summary.conflicts.length,1);
  assert.equal(result.summary.errors.length,0);
});

test("reports from another turn and already-rendered explicit cards are excluded",()=>{
  const timeline=[turn([message("progress",20,'::sftp-report{id="aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa"}'),message("final",100)])];
  const reports=[report("aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa",30),report("other",30,[],"another-turn")];
  assert.equal(selectAutomaticReport(timeline,"turn",reports).summary,null);
  assert.equal(selectAutomaticReport([turn(null)],"turn",[report("a",30)]).summary,null);
});

test("a directive quoted as code does not suppress the automatic card",()=>{
  const id="aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa";
  for(const text of ['```text\n::sftp-report{id="'+id+'"}\n```','`::sftp-report{id="'+id+'"}`','    ::sftp-report{id="'+id+'"}']){
    assert.ok(selectAutomaticReport([turn(null),message("final",100,text)],"turn",[report(id,30)]).summary);
  }
});

test("timestamp fallback confines reports to their turn when provider scope was unavailable",()=>{
  const reports=[report("before",9,[],null),report("within",30,[{kind:"upload",path:"/a"}],null),report("after",201,[],null)];
  const result=selectAutomaticReport([turn(null),message("final",100)],"turn",reports);
  assert.equal(result.summary.uploaded,1);
  assert.equal(result.summary.files.length,1);
});

test("parallel metadata slots share a timeline request and refresh after report/idle notifications",async()=>{
  clearAutomaticReportCache();
  let calls=0;
  const bb={sdk:{threads:{timeline:async()=>{calls++;return {rows:[turn(null),message("final",100)]};}}}};
  const get=()=>[report("uploaded",50)];
  await Promise.all(Array.from({length:20},()=>automaticReportForMessage(bb,"thread","turn",get)));
  assert.equal(calls,1);
  invalidateAutomaticReports("thread");
  await automaticReportForMessage(bb,"thread","turn",get);
  assert.equal(calls,2);
  clearAutomaticReportCache();
  await automaticReportForMessage(bb,"thread","turn",()=>[]);
  assert.equal(calls,2);
});
