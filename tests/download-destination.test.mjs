import { test } from "node:test";
import assert from "node:assert/strict";
import { resolveDownloadDestination } from "../src/download-destination.ts";

function setup(){
  let calls=0;
  const context={hostId:"project-host",projectRoot:"F:\\projects\\site",threadId:"thread"};
  const bb={sdk:{threads:{storageLocation:async({threadId})=>{assert.equal(threadId,"thread");calls++;return {hostId:"storage-host",storageRootPath:"C:\\bb\\thread-storage\\thread"};}}}};
  return {context,bb,calls:()=>calls};
}

test("project downloads retain the project write root without consulting thread storage",async()=>{
  const s=setup();
  const destination=await resolveDownloadDestination(s.bb,s.context,"f:/projects/site/logs/../a.json");
  assert.equal(destination.inProject,true);
  assert.equal(destination.hostId,"project-host");
  assert.equal(destination.path,"f:\\projects\\site\\a.json");
  assert.equal(destination.rootPath,"F:\\projects\\site");
  assert.equal(s.calls(),0);
});

test("explicit artifact downloads use the current thread's SDK root and host",async()=>{
  const s=setup();
  const destination=await resolveDownloadDestination(s.bb,s.context,"C:/bb/thread-storage/thread/recheck-profile.json");
  assert.equal(destination.inProject,false);
  assert.equal(destination.hostId,"storage-host");
  assert.equal(destination.rootPath,"C:\\bb\\thread-storage\\thread");
  assert.equal(destination.path,"C:\\bb\\thread-storage\\thread\\recheck-profile.json");
});

test("sibling threads, traversal, other drives and arbitrary outside directories remain rejected",async()=>{
  const s=setup();
  for(const path of ["C:/bb/thread-storage/thread-other/file.json","C:/bb/thread-storage/thread/../other/file.json","F:/projects/site/../other/file.json","C:/Users/user/Desktop/file.json","Z:/file.json"]){
    await assert.rejects(resolveDownloadDestination(s.bb,s.context,path),/вне проекта/);
  }
});

test("one folder download resolves thread storage once for parallel files",async()=>{
  const s=setup();
  await Promise.all(Array.from({length:20},(_,i)=>resolveDownloadDestination(s.bb,s.context,`C:/bb/thread-storage/thread/logs/${i}.log`)));
  assert.equal(s.calls(),1);
});

test("a remote POSIX project can download artifacts to Windows storage on another host",async()=>{
  const s=setup();s.context.projectRoot="/srv/site";
  assert.equal((await resolveDownloadDestination(s.bb,s.context,"/srv/site/a.log")).hostId,"project-host");
  assert.equal((await resolveDownloadDestination(s.bb,s.context,"C:/bb/thread-storage/thread/a.log")).hostId,"storage-host");
});

test("project-only RPC cannot guess another thread's storage directory",async()=>{
  const s=setup();delete s.context.threadId;
  await assert.rejects(resolveDownloadDestination(s.bb,s.context,"C:/bb/thread-storage/thread/a.log"),/передайте threadId/);
  assert.equal(s.calls(),0);
  assert.equal((await resolveDownloadDestination(s.bb,s.context,"F:/projects/site/a.log")).inProject,true);
});

test("a failed storage lookup never relaxes the write root and can be retried",async()=>{
  const s=setup();
  const lookup=s.bb.sdk.threads.storageLocation;
  s.bb.sdk.threads.storageLocation=async()=>{throw new Error("Storage host unavailable");};
  await assert.rejects(resolveDownloadDestination(s.bb,s.context,"C:/bb/thread-storage/thread/a.log"),/Storage host unavailable/);
  s.bb.sdk.threads.storageLocation=lookup;
  assert.equal((await resolveDownloadDestination(s.bb,s.context,"C:/bb/thread-storage/thread/a.log")).hostId,"storage-host");
});
