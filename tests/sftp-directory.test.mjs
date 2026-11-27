import { test } from "node:test";
import assert from "node:assert/strict";
import { setTimeout as delay } from "node:timers/promises";
import { createDirectoryEnsurer } from "../src/sftp-directory.ts";

function fake(){
  const entries=new Map(),calls=[];
  const operations={
    stat:async path=>{const result=entries.get(path)??null;await delay(1);return result;},
    mkdir:async(path,mode)=>{calls.push({path,mode});await delay(1);if(entries.has(path))throw new Error("Failure");entries.set(path,{isDirectory:true});}
  };
  return {entries,calls,operations};
}

test("parallel files share creation of their missing parent directories",async()=>{
  const s=fake(),ensure=createDirectoryEnsurer(s.operations);
  await Promise.all(Array.from({length:20},()=>ensure("/portal/new/sub",0o750)));
  assert.deepEqual(s.calls.map(row=>row.path),["/portal","/portal/new","/portal/new/sub"]);
  assert.ok(s.calls.every(row=>row.mode===0o750));
});

test("separate watcher/upload connections tolerate a generic mkdir Failure only if the directory now exists",async()=>{
  const s=fake();
  await Promise.all([createDirectoryEnsurer(s.operations)("/new"),createDirectoryEnsurer(s.operations)("/new")]);
  assert.equal(s.calls.length,2);
  assert.equal(s.entries.get("/new").isDirectory,true);
});

test("permission failures and file collisions still fail with the responsible path",async()=>{
  const s=fake();s.entries.set("/file",{isDirectory:false});
  await assert.rejects(createDirectoryEnsurer(s.operations)("/file"),/вместо каталога \/file/);
  s.operations.mkdir=async()=>{throw new Error("Permission denied");};
  await assert.rejects(createDirectoryEnsurer(s.operations)("/denied"),/каталог \/denied: Error: Permission denied/);
});

test("a failed preparation does not poison a later retry",async()=>{
  let fail=true;
  const s=fake(),mkdir=s.operations.mkdir;
  s.operations.mkdir=async(...args)=>{if(fail)throw new Error("Failure");await mkdir(...args);};
  const ensure=createDirectoryEnsurer(s.operations);
  await assert.rejects(ensure("/new"),/Failure/);
  fail=false;
  await ensure("/new");
  assert.equal(s.entries.get("/new").isDirectory,true);
});
