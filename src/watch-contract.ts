import { defineRpcContract } from "@get-bb/plugin-sdk";
import { z } from "zod";

export const watchContract = defineRpcContract({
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
