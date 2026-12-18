import test from "node:test";
import assert from "node:assert/strict";
import { importTs } from "./ts-import.mjs";

const { buildComparisonMaps, compareFilePair, formatBytes, formatMtime, isIgnoredByConfig, mapLocalToRemote, mapRemoteToLocal, mergeHybridEntries, remoteMappingPrefix } = await importTs("../src/comparison.ts");
const { treeMatches, highlightedParts } = await importTs("../src/tree-search.ts");
const { parentRelativePath, rangeSelectPaths } = await importTs("../src/file-tree-keyboard.ts");
const { computeLineDiff } = await importTs("../src/line-diff.ts");
const { parseGitPorcelainZ } = await importTs("../src/local-directory.ts");
const { getDirtyDraft, setDirtyDraft, clearDirtyDraft, hasDirtyDraft, resetDraftStore } = await importTs("../src/draft-store.ts");

test("compareFilePair reports same, changed, local, server, and type mismatch", () => {
  assert.equal(compareFilePair({ relativePath: "a.ts", type: "file", size: 10 }, { relativePath: "a.ts", type: "file", size: 10 }), "same");
  assert.equal(compareFilePair({ relativePath: "a.ts", type: "file", size: 10 }, { relativePath: "a.ts", type: "file", size: 20 }), "changed");
  assert.equal(compareFilePair({ relativePath: "a.ts", type: "file", size: 10 }, undefined), "local");
  assert.equal(compareFilePair(undefined, { relativePath: "a.ts", type: "file", size: 10 }), "server");
  assert.equal(compareFilePair({ relativePath: "a", type: "file", size: 0 }, { relativePath: "a", type: "directory", size: 0 }), "changed");
  assert.equal(compareFilePair({ relativePath: "dir", type: "directory" }, { relativePath: "dir", type: "directory" }), "same");
});

test("buildComparisonMaps marks missing side as unknown when counterpart folder is not loaded", () => {
  const local = new Map([
    ["", [{ relativePath: "a.ts", type: "file", size: 10 }, { relativePath: "only-local.ts", type: "file", size: 5 }]],
    ["sub", [{ relativePath: "sub/x.ts", type: "file", size: 3 }]],
  ]);
  const remote = new Map([
    ["", [{ relativePath: "a.ts", type: "file", size: 12 }, { relativePath: "only-remote.ts", type: "file", size: 7 }]],
  ]);
  const maps = buildComparisonMaps(local, remote);
  assert.equal(maps.local.get("a.ts"), "changed");
  assert.equal(maps.remote.get("a.ts"), "changed");
  assert.equal(maps.local.get("only-local.ts"), "local");
  assert.equal(maps.remote.get("only-remote.ts"), "server");
  assert.equal(maps.local.get("sub/x.ts"), "unknown");
});

test("formatBytes formats byte sizes cleanly", () => {
  assert.equal(formatBytes(0), "0 B");
  assert.equal(formatBytes(512), "512 B");
  assert.equal(formatBytes(1536), "1.5 KB");
  assert.equal(formatBytes(12 * 1024), "12 KB");
  assert.equal(formatBytes(2.5 * 1024 * 1024), "2.5 MB");
  assert.equal(formatBytes(undefined), "");
});

test("treeMatches and highlightedParts match swapped EN/RU keyboard layouts", () => {
  const tree = {
    "": [
      { name: "app.tsx", relativePath: "app.tsx", type: "file" },
      { name: "config.ts", relativePath: "config.ts", type: "file" },
    ],
  };
  // "фзз" on Russian layout corresponds to "app" on English QWERTY
  const found = treeMatches(tree, "фзз");
  assert.deepEqual(found.map((entry) => entry.name), ["app.tsx"]);
  assert.deepEqual(highlightedParts("app.tsx", "фзз"), [
    { text: "app", match: true },
    { text: ".tsx", match: false },
  ]);
});

test("keyboard helpers resolve parent path and shift range selection", () => {
  assert.equal(parentRelativePath("src/components/tree.tsx"), "src/components");
  assert.equal(parentRelativePath("file.ts"), "");
  const rows = [{ path: "a" }, { path: "b" }, { path: "c" }, { path: "d" }];
  assert.deepEqual(rangeSelectPaths(rows, "c", "a"), ["a", "b", "c"]);
  assert.deepEqual(rangeSelectPaths(rows, null, "b"), ["b"]);
});

test("computeLineDiff reports added, removed, and unchanged lines", () => {
  const diff = computeLineDiff("a\nb\nc\n", "a\nB\nc\nd\n");
  assert.equal(diff.removed, 1);
  assert.equal(diff.added, 2);
  assert.equal(diff.truncated, false);
  assert.deepEqual(
    diff.lines.filter((line) => line.kind !== "same").map((line) => [line.kind, line.text]),
    [["removed", "b"], ["added", "B"], ["added", "d"]],
  );
});

test("parseGitPorcelainZ classifies modified, untracked, ignored, and renamed paths", () => {
  const sample = " M src/app.tsx\0?? new.ts\0!! dist/\0R  new-name.ts\0old-name.ts\0";
  assert.deepEqual(parseGitPorcelainZ(sample), {
    "src/app.tsx": "modified",
    "new.ts": "untracked",
    "dist": "ignored",
    "new-name.ts": "modified",
  });
});

test("mergeHybridEntries combines local and remote rows with side and comparison status", () => {
  const local = [
    { name: "same.ts", relativePath: "same.ts", type: "file", size: 5 },
    { name: "local.ts", relativePath: "local.ts", type: "file", size: 1 },
  ];
  const remote = [
    { name: "same.ts", relativePath: "same.ts", type: "file", size: 5 },
    { name: "remote.ts", relativePath: "remote.ts", type: "file", size: 2 },
  ];
  const merged = mergeHybridEntries(local, remote, "", true);
  assert.equal(merged.find((r) => r.name === "same.ts")?.side, "both");
  assert.equal(merged.find((r) => r.name === "same.ts")?.status, "same");
  assert.equal(merged.find((r) => r.name === "local.ts")?.side, "local");
  assert.equal(merged.find((r) => r.name === "local.ts")?.status, "local");
  assert.equal(merged.find((r) => r.name === "remote.ts")?.side, "server");
  assert.equal(merged.find((r) => r.name === "remote.ts")?.status, "server");
});

test("draft store isolates edits by scope, side, and path", () => {
  resetDraftStore();
  setDirtyDraft({ scope: "s1", side: "local", path: "app.ts", content: "local edit" });
  setDirtyDraft({ scope: "s1", side: "remote", path: "app.ts", content: "remote edit" });
  assert.equal(hasDirtyDraft("s1", "local", "app.ts"), true);
  assert.equal(getDirtyDraft("s1", "local", "app.ts")?.content, "local edit");
  assert.equal(getDirtyDraft("s1", "remote", "app.ts")?.content, "remote edit");
  assert.equal(getDirtyDraft("s2", "local", "app.ts"), undefined);
  clearDirtyDraft("s1", "local", "app.ts");
  assert.equal(hasDirtyDraft("s1", "local", "app.ts"), false);
  assert.equal(hasDirtyDraft("s1", "remote", "app.ts"), true);
});

test("comparison maps respect remotePath prefix when browsing server root '/'", () => {
  const prefix = remoteMappingPrefix("/", "/home/bitrix/www");
  assert.equal(prefix, "home/bitrix/www");
  assert.equal(mapLocalToRemote("robots.txt", prefix), "home/bitrix/www/robots.txt");
  assert.equal(mapRemoteToLocal("home/bitrix/www/robots.txt", prefix), "robots.txt");
  assert.equal(mapRemoteToLocal("etc", prefix), null);

  const local = new Map([
    ["", [
      { relativePath: "robots.txt", type: "file", size: 28 },
      { relativePath: "favicon.ico", type: "file", size: 1100 },
      { relativePath: "only-local.txt", type: "file", size: 5 },
    ]],
  ]);
  const remote = new Map([
    ["", [
      { relativePath: "etc", type: "directory" },
      { relativePath: "var", type: "directory" },
    ]],
    ["home/bitrix/www", [
      { relativePath: "home/bitrix/www/robots.txt", type: "file", size: 28 },
      { relativePath: "home/bitrix/www/favicon.ico", type: "file", size: 2048 },
    ]],
  ]);

  const maps = buildComparisonMaps(local, remote, prefix);
  assert.equal(maps.local.get("robots.txt"), "same");
  assert.equal(maps.remote.get("home/bitrix/www/robots.txt"), "same");
  assert.equal(maps.local.get("favicon.ico"), "changed");
  assert.equal(maps.local.get("only-local.txt"), "local");
  assert.equal(maps.remote.get("etc"), undefined);
  assert.equal(maps.remote.get("var"), undefined);
});

test("isIgnoredByConfig marks ignored files and folders as ignored instead of missing", () => {
  const ignore = [".vscode", ".git", ".agents", "AGENTS.md", ".bb", "*.log"];
  assert.equal(isIgnoredByConfig(".git", ignore), true);
  assert.equal(isIgnoredByConfig(".git/config", ignore), true);
  assert.equal(isIgnoredByConfig("AGENTS.md", ignore), true);
  assert.equal(isIgnoredByConfig("logs/app.log", ignore), true);
  assert.equal(isIgnoredByConfig("src/app.tsx", ignore), false);

  const local = new Map([["", [{ relativePath: "AGENTS.md", type: "file", size: 12000 }]]]);
  const remote = new Map([["", []]]);
  const maps = buildComparisonMaps(local, remote, "", ignore);
  assert.equal(maps.local.get("AGENTS.md"), "ignored");
});

test("formatMtime handles milliseconds and Unix seconds compactly", () => {
  const now = new Date(2026, 11, 18, 23, 45).getTime();
  const sameYearMs = new Date(2026, 11, 18, 9, 5).getTime();
  const prevYearSec = Math.floor(new Date(2025, 0, 7, 14, 30).getTime() / 1000);
  assert.equal(formatMtime(sameYearMs, now), "18.12 09:05");
  assert.equal(formatMtime(prevYearSec, now), "07.01.25 14:30");
  assert.equal(formatMtime(0, now), "");
  assert.equal(formatMtime(undefined, now), "");
});
