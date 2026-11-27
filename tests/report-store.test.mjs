import { test } from "node:test";
import assert from "node:assert/strict";
import { DatabaseSync } from "node:sqlite";
import { importTs } from "./ts-import.mjs";
const { reportPublisher, rpcReportPublisher, readTransferReport, automaticTransferReport } = await importTs(new URL("../src/report-store.ts", import.meta.url).href);
const { transferSummary } = await importTs(new URL("../src/transfer-report.ts", import.meta.url).href);

function setup() {
  const db = new DatabaseSync(":memory:");
  const bb = { storage: { database: () => db }, sdk: { threads: { get: async ({threadId}) => ({ projectId: threadId === "other-project" ? "other" : "project" }) } } };
  return { db, bb };
}
const reportId = result => result.previewDirective.match(/id="([a-f0-9-]+)"/)[1];

test("a report directive loads persisted confirmed facts and respects thread boundaries", async () => {
  const { db, bb } = setup();
  try {
    const summary = transferSummary([{kind:"upload",path:"/site/a.php"}, {kind:"chown",path:"/site/a.php",owner:"bitrix:bitrix"}], {});
    const result = await reportPublisher(bb, {threadId:"thread"})(summary);
    assert.match(result.previewDirective, /^::sftp-report\{id="[a-f0-9-]{36}"\}$/);
    const id = reportId(result);
    assert.deepEqual((await readTransferReport(bb,id,"thread")).summary, summary);
    await assert.rejects(readTransferReport(bb,id,"different-thread"), /другому/);
    await assert.rejects(readTransferReport(bb,"missing","thread"), /не найден/);
  } finally { db.close(); }
});

test("project-scoped RPC reports can be read in that project but not another", async () => {
  const { db, bb } = setup();
  try {
    const id = reportId(await reportPublisher(bb, {projectId:"project"})(transferSummary([],{})));
    await readTransferReport(bb,id,"thread");
    await assert.rejects(readTransferReport(bb,id,"other-project"), /другому/);
  } finally { db.close(); }
});

test("large folder reports survive reload without the KV size limit", async () => {
  const { db, bb } = setup();
  try {
    const summary = transferSummary(Array.from({length:4000}, (_,index) => ({kind:"download",path:`/site/${"folder/".repeat(10)}${index}.php`})),{});
    assert.ok(Buffer.byteLength(JSON.stringify(summary)) > 256 * 1024);
    const id = reportId(await reportPublisher(bb, {projectId:"project"})(summary));
    const reloaded = {...bb,storage:{database:()=>db}};
    assert.equal((await readTransferReport(reloaded,id,"thread")).summary.files.length,4000);
  } finally { db.close(); }
});

test("agent reports attach to their BB turn without an emitted directive; manual Explorer reports do not",async()=>{
  const {db,bb}=setup();
  try{
    bb.sdk.threads.events={list:async()=>[{scope:{kind:"turn",turnId:"turn"}}]};
    bb.sdk.threads.timeline=async()=>({rows:[{kind:"turn",turnId:"turn",id:"turn",createdAt:0,completedAt:null,children:null},{kind:"conversation",role:"assistant",id:"final",createdAt:Date.now(),turnId:"turn",text:"Done without any directive"}]});
    assert.equal(rpcReportPublisher(bb,{threadId:"thread",manual:true}),undefined);
    const publish=rpcReportPublisher(bb,{threadId:"thread"});
    await publish(transferSummary([{kind:"upload",path:"/site/a"}],{}));
    const automatic=await automaticTransferReport(bb,"thread","turn");
    assert.equal(automatic.messageId,"final");
    assert.equal(automatic.summary.uploaded,1);
    assert.equal(db.prepare("SELECT automatic FROM sftp_transfer_reports").get().automatic,1);
  }finally{db.close();}
});

test("existing directive reports survive schema migration without retroactively showing manual history",async()=>{
  const {db,bb}=setup();
  try{
    db.exec("CREATE TABLE sftp_transfer_reports (id TEXT PRIMARY KEY, thread_id TEXT, project_id TEXT, created_at INTEGER NOT NULL, summary TEXT NOT NULL)");
    db.prepare("INSERT INTO sftp_transfer_reports VALUES (?, ?, ?, ?, ?)").run("legacy","thread","project",1,JSON.stringify(transferSummary([],{})));
    assert.ok((await readTransferReport(bb,"legacy","thread")).summary);
    assert.equal(db.prepare("SELECT automatic FROM sftp_transfer_reports WHERE id = 'legacy'").get().automatic,0);
  }finally{db.close();}
});
