import { test } from "node:test";
import assert from "node:assert/strict";
import { treeMatches, ancestorFolders, highlightedParts } from "../src/tree-search.ts";

const entry = (name, relativePath = name, type = "directory") => ({ name, relativePath, type });

test("exact folder names come before prefix and substring matches", () => {
  const tree = { "": [entry("my-local"), entry("localization"), entry("LOCAL")] };
  assert.deepEqual(treeMatches(tree, " local ").map(item => item.name), ["LOCAL", "localization", "my-local"]);
});

test("cached collapsed branches are searchable, stale disconnected cache is ignored", () => {
  const tree = { "": [entry("bitrix")], bitrix: [entry("local.php", "bitrix/local.php", "file")], removed: [entry("local", "removed/local")] };
  assert.deepEqual(treeMatches(tree, "local").map(item => item.relativePath), ["bitrix/local.php"]);
  assert.deepEqual(ancestorFolders("./bitrix/modules/local.php"), ["bitrix", "bitrix/modules"]);
  assert.deepEqual(ancestorFolders("local"), []);
});

test("blank or absent matches produce no results", () => {
  assert.deepEqual(treeMatches({ "": [entry("local")] }, " "), []);
  assert.deepEqual(treeMatches({ "": [entry("local")] }, "unknown"), []);
});

test("highlighting preserves case and treats punctuation as literal text", () => {
  assert.deepEqual(highlightedParts("Local.local.php", "local"), [{ text: "Local", match: true }, { text: ".", match: false }, { text: "local", match: true }, { text: ".php", match: false }]);
  assert.deepEqual(highlightedParts("file[1].json", "[1]"), [{ text: "file", match: false }, { text: "[1]", match: true }, { text: ".json", match: false }]);
  assert.deepEqual(highlightedParts("Папка", "пап"), [{ text: "Пап", match: true }, { text: "ка", match: false }]);
});
