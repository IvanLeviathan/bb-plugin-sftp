import { test } from "node:test";
import assert from "node:assert/strict";
import { importTs } from "./ts-import.mjs";
const { resolveRemotePath } = await importTs(new URL("../src/remote-paths.ts", import.meta.url).href);
import { explorerRemotePath, isMappedRemotePath } from "../src/explorer-paths.ts";

const config={remotePath:"/home/bitrix/site",rootPath:"/"};

test("all project operations resolve relative paths under remotePath when Explorer browses slash",()=>{
  assert.equal(resolveRemotePath(config,"test_sftp/first.txt"),"/home/bitrix/site/test_sftp/first.txt");
  assert.equal(resolveRemotePath(config,"test_sftp"),"/home/bitrix/site/test_sftp");
  assert.equal(resolveRemotePath(config,""),"/home/bitrix/site");
  assert.equal(resolveRemotePath(config,"./"),"/home/bitrix/site");
  assert.equal(resolveRemotePath(config,"/etc/hosts",false),"/etc/hosts");
});

test("relative traversal cannot escape the portal even with rootPath slash",()=>{
  for(const path of ["../other", "local/../../other", "a\nb", "a\\b"]){assert.throws(()=>resolveRemotePath(config,path));}
  for(const path of ["", ".", "/", config.remotePath])assert.throws(()=>resolveRemotePath(config,path,false),/корень проекта/);
});

test("relative SFTP roots and explicit paths retain their existing mapping",()=>{
  assert.equal(resolveRemotePath({remotePath:"www/site"},"local/a.php"),"www/site/local/a.php");
  assert.equal(resolveRemotePath({remotePath:"www/site"},"www/site/local/a.php"),"www/site/local/a.php");
  assert.equal(resolveRemotePath({remotePath:"."},"a.php"),"a.php");
  assert.equal(resolveRemotePath({remotePath:"/site",rootPath:"/home/user"},"/site/index.php"),"/site/index.php");
  assert.throws(()=>resolveRemotePath({remotePath:"/site"},"/site-backup/file"),/выходит/);
});

test("Explorer explicitly preserves its browser root for blank-space creation and moves",()=>{
  assert.equal(explorerRemotePath("/",""),"/");
  assert.equal(explorerRemotePath("/","test_sftp"),"/test_sftp");
  assert.equal(explorerRemotePath("/var/www/site/","local"),"/var/www/site/local");
  assert.equal(explorerRemotePath("/var/www/site","/etc/hosts"),"/etc/hosts");
  assert.equal(explorerRemotePath("www/site","www/site/a.txt"),"www/site/a.txt");
});

test("the local transport keeps Windows drive mappings without treating another drive as relative",()=>{
  const local={protocol:"local",remotePath:"C:\\site"};
  assert.equal(resolveRemotePath(local,"local\\init.php"),"C:/site/local/init.php");
  assert.equal(resolveRemotePath(local,"C:\\site\\local\\init.php"),"C:/site/local/init.php");
  assert.throws(()=>resolveRemotePath(local,"D:\\outside.txt"),/выходит/);
});

test("Explorer requests a destination only for items outside the project mapping", () => {
  assert.equal(isMappedRemotePath("./", "./assets/logo.svg"), true);
  assert.equal(isMappedRemotePath("/", "/etc/hosts"), true);
  assert.equal(isMappedRemotePath("/www/site", "/www/site/assets"), true);
  assert.equal(isMappedRemotePath("/www/site", "/www/site-backup/assets"), false);
  assert.equal(isMappedRemotePath("./", "/etc/hosts"), false);
});
