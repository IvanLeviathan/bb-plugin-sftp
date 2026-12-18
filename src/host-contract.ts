import { defineRpcContract } from "@get-bb/plugin-sdk";
import { z } from "zod";

export const workspaceEntry = z.object({
  path: z.string(),
  relativePath: z.string(),
  name: z.string(),
  type: z.enum(["file", "directory"]),
  size: z.number().optional(),
  mtime: z.number().optional(),
});

export const gitStatusKind = z.enum(["modified", "untracked", "ignored"]);

export const hostContract = defineRpcContract({
  listDirectory: {
    input: z.object({ rootPath: z.string(), path: z.string() }),
    output: z.array(workspaceEntry),
  },
  gitStatus: {
    input: z.object({ rootPath: z.string() }),
    output: z.object({ statuses: z.record(z.string(), gitStatusKind) }),
  },
  start: {
    input: z.object({ watchId: z.string(), rootPath: z.string(), ignoredPaths: z.array(z.string()).optional() }),
    output: z.object({ watchId: z.string(), started: z.boolean() }),
  },
  stop: {
    input: z.object({ watchId: z.string() }),
    output: z.object({ watchId: z.string(), stopped: z.boolean() }),
  },
});

export const watchSignals = {
  changed: {
    payload: z.object({ watchId: z.string(), changes: z.array(z.object({ path: z.string(), type: z.enum(["create", "delete", "update"]) })) }),
  },
};
