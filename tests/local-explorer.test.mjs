import assert from "node:assert/strict";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { resolveProjectHost, workspaceEntryPath, workspacePath } from "../src/context.ts";
import { emptyFolderLeaves } from "../src/sftp-directory.ts";
import { importTs } from "./ts-import.mjs";

const { listWorkspaceDirectory } = await importTs(new URL("../src/local-directory.ts", import.meta.url).href);
const { loadConfig, SftpConfigMissingError } = await importTs(new URL("../src/config.ts", import.meta.url).href);

function configSdk(files, directories = []) {
  return { sdk: {
    hosts: { pathsExist: async ({ paths }) => ({ existence: Object.fromEntries(paths.map((path) => [path, Object.hasOwn(files, path) || directories.includes(path)])) }) },
    files: {
      read: async ({ path }) => {
        if (!Object.hasOwn(files, path)) throw new Error("ENOENT");
        if (files[path] instanceof Error) throw files[path];
        return { content: files[path], contentEncoding: "utf8" };
      },
      listPaths: async () => ({ paths: directories.map((path) => ({ path })) }),
    },
  } };
}

test("the local tree lists immediate children including hidden entries", async (t) => {
  const root = await mkdtemp(join(tmpdir(), "sftp-local-tree-"));
  t.after(() => rm(root, { recursive: true, force: true }));
  await mkdir(join(root, "folder"));
  await writeFile(join(root, "folder", "nested.txt"), "file");
  await writeFile(join(root, ".hidden"), "hidden");
  const signal = new AbortController().signal;
  const entries = await listWorkspaceDirectory(root, "", signal);
  assert.deepEqual(entries.map(({ relativePath, type }) => [relativePath, type]).sort(), [[".hidden", "file"], ["folder", "directory"]]);
  assert.deepEqual((await listWorkspaceDirectory(root, "folder", signal)).map(({ relativePath }) => relativePath), ["folder/nested.txt"]);
});

test("local creation resolves the project's platform and rejects paths outside it", () => {
  assert.equal(workspaceEntryPath("/projects/site", "templates", ".example"), "/projects/site/templates/.example");
  assert.equal(workspaceEntryPath("F:\\site", "templates/theme", "new.php"), "F:\\site\\templates\\theme\\new.php");
  for (const path of ["../outside", "folder/../../outside", "/absolute", "C:drive.txt", "\\\\outside\\x"]) {
    assert.throws(() => workspacePath("F:\\site", path), /внутри локального проекта/);
  }
  for (const name of ["../name", "a/b", "a\\b", "..", "nul.txt", "file:stream", "folder."]) {
    assert.throws(() => workspaceEntryPath("F:\\site", "nested", name));
  }
});

test("the project selector uses the chosen project's environment and preserves a matching thread checkout", async () => {
  const bb = { sdk: {
    threads: { get: async () => ({ projectId: "thread-project", environmentId: "thread-env" }) },
    environments: {
      list: async ({ projectId }) => [{ id: `${projectId}-env`, path: "/other" }],
      get: async ({ environmentId }) => ({ path: `/root/${environmentId}`, hostId: "host" }),
    },
  } };
  assert.equal((await resolveProjectHost(bb, { threadId: "thread", projectId: "thread-project" })).environmentId, "thread-env");
  assert.equal((await resolveProjectHost(bb, { threadId: "thread", projectId: "chosen" })).rootPath, "/root/chosen-env");
});

test("folder transfers identify empty directories whose parents will not be created by files", () => {
  assert.deepEqual(emptyFolderLeaves([], []), ["."]);
  assert.deepEqual(emptyFolderLeaves(["src/index.php", "assets/logo.svg"], ["src", "src/empty", "src/empty/nested", "assets", "public"]), ["src/empty/nested", "public"]);
});

test("an absent SFTP config reports the expected project-relative location", async () => {
  const host = { hostId: "host", rootPath: "/site" };
  const valid = '{"protocol":"local","remotePath":"/remote"}';
  await assert.rejects(loadConfig(configSdk({}), host), (error) => error instanceof SftpConfigMissingError && error.relativePath === ".bb/sftp.json");
  await assert.rejects(loadConfig(configSdk({ "/site/.bb/sftp.json": valid }, ["/site/.vscode"]), host), (error) => error instanceof SftpConfigMissingError && error.relativePath === ".vscode/sftp.json");
  assert.equal((await loadConfig(configSdk({ "/site/.bb/sftp.json": valid }), host)).config.remotePath, "/remote");
});

test("invalid or unreadable SFTP config files keep their own errors", async () => {
  const host = { hostId: "host", rootPath: "/site" };
  await assert.rejects(loadConfig(configSdk({ "/site/.bb/sftp.json": "{" }), host), /Invalid \/site\/\.bb\/sftp\.json/);
  await assert.rejects(loadConfig(configSdk({ "/site/.vscode/sftp.json": new Error("Permission denied") }), host), /Permission denied/);
});
