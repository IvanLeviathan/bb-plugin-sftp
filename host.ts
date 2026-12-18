import { experimental_defineHostEntry } from "@get-bb/plugin-sdk/host";
import { hostContract, watchSignals } from "./src/host-contract";
import { listWorkspaceDirectory, readWorkspaceGitStatus } from "./src/local-directory";

const subscriptions = new Map<string, { dispose(): Promise<void> }>();

export default experimental_defineHostEntry({
  contract: hostContract,
  experimental_signals: watchSignals,
  handlers: {
    listDirectory: ({ rootPath, path }, context) => listWorkspaceDirectory(rootPath, path, context.signal),
    gitStatus: ({ rootPath }, context) => readWorkspaceGitStatus(rootPath, context.signal),
    async start({ watchId, rootPath, ignoredPaths }, context) {
      const previous = subscriptions.get(watchId);
      if (previous) await previous.dispose();
      const subscription = await context.experimental_watch(
        { rootPath, ignoredPaths, debounceMs: 100, maxWaitMs: 500 },
        async (event) => {
          if (event.kind !== "changed" || !event.changes.length) return;
          await context.experimental_emitSignal("changed", {
            watchId,
            changes: event.changes.map(({ path, type }) => ({ path, type })),
          });
        },
      );
      subscriptions.set(watchId, subscription);
      context.lifecycle.signal.addEventListener("abort", () => subscriptions.delete(watchId), { once: true });
      return { watchId, started: true };
    },
    async stop({ watchId }) {
      const subscription = subscriptions.get(watchId);
      if (subscription) await subscription.dispose();
      subscriptions.delete(watchId);
      return { watchId, stopped: Boolean(subscription) };
    },
  },
  async dispose() {
    await Promise.all([...subscriptions.values()].map((subscription) => subscription.dispose()));
    subscriptions.clear();
  },
});
