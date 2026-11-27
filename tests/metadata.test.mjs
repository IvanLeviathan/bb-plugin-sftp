import { test } from "node:test";
import assert from "node:assert/strict";
import { createHash, randomUUID } from "node:crypto";
import { registerHooks } from "node:module";
import { existsSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { setTimeout as delay } from "node:timers/promises";

// Node's TS runner needs explicit extensions; production resolves these via the BB bundler.
const hook = registerHooks({ resolve(specifier, context, next) {
  if (specifier.startsWith(".") && !/\.[a-z]+$/.test(specifier)) {
    for (const extension of [".ts", ".js"]) {
      const candidate = new URL(specifier + extension, context.parentURL);
      if (existsSync(fileURLToPath(candidate))) return next(candidate.href, context);
    }
  }
  return next(specifier, context);
} });
const { saveSnapshot, removeSnapshot, getSnapshot } = await import("../src/metadata.ts");
hook.deregister();

function setup(initial={}) {
  let content=JSON.stringify(initial), writes=0, failRead, conflicts=0;
  const hash=()=>createHash("sha256").update(content).digest("hex");
  const loaded={hostId:"host",projectRoot:"/project",stateDir:"/project/"+randomUUID(),profile:"main"};
  const bb={sdk:{files:{
    read:async()=> { await delay(1); if(failRead)throw new Error(failRead); return {content,contentEncoding:"utf8",sha256:hash()}; },
    write:async input=> { await delay(1); writes++; if(conflicts-- > 0 || input.expectedSha256!==hash())return {outcome:"conflict"}; content=input.content;return {outcome:"written"}; }
  }}};
  return {bb,loaded,data:()=>JSON.parse(content),writes:()=>writes,fail:value=>{failRead=value;},setContent:value=>{content=value;},conflict:value=>{conflicts=value;}};
}

test("parallel metadata updates serialize and preserve all baselines",async()=>{
  const s=setup();
  await Promise.all(Array.from({length:40},(_,index)=>saveSnapshot(s.bb,s.loaded,`/site/${index}`,{mtime:index,size:10})));
  assert.equal(Object.keys(s.data()).length,40);
  assert.equal(s.writes(),40);
  await Promise.all(Array.from({length:40},(_,index)=>removeSnapshot(s.bb,s.loaded,`/site/${index}`)));
  assert.deepEqual(s.data(),{});
});

test("no-op removal does not create or rewrite metadata; external conflicts are retried",async()=>{
  const s=setup();
  await removeSnapshot(s.bb,s.loaded,"/absent",true);
  assert.equal(s.writes(),0);
  s.conflict(1);
  await saveSnapshot(s.bb,s.loaded,"/site/a",{mtime:1,size:2});
  assert.equal(s.writes(),2);
  await saveSnapshot(s.bb,s.loaded,"/site/a",{mtime:1,size:2});
  assert.equal(s.writes(),2);
});

test("metadata read/JSON failures are never treated as a missing empty store",async()=>{
  const s=setup();
  s.fail("Permission denied");
  await assert.rejects(removeSnapshot(s.bb,s.loaded,"/site/a"),/Permission denied/);
  assert.equal(s.writes(),0);
  s.fail(undefined);s.setContent("invalid json");
  await assert.rejects(saveSnapshot(s.bb,s.loaded,"/site/a",{mtime:1,size:2}),/Cannot read SFTP metadata/);
  assert.equal(s.writes(),0);
  s.setContent('\uFEFF{"main:/site/a":{"mtime":1,"size":2}}');
  assert.deepEqual(await getSnapshot(s.bb,s.loaded,"/site/a"),{mtime:1,size:2});
});
