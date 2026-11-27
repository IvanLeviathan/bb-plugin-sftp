import { useEffect, useState } from "react";
import { experimental_useAppPanel, experimental_usePanelTabs, experimental_usePluginId, useBbNavigate, useRpc, useSdk } from "@get-bb/plugin-sdk/app";
import type { ExperimentalTabRegistration, ExperimentalThreadActionTabProps, ExperimentalThreadTabActionContext, ExperimentalThreadTabProps } from "@get-bb/plugin-sdk/app";
import type { rpcContract } from "../server";

const tab = { id: "start-ssh", context: { kind: "thread" }, availability: "action" } as const;
const pendingStarts = new Map<string, string>();

function useSshAvailable({ threadId, environment }: ExperimentalThreadTabProps): boolean {
  const rpc = useRpc<typeof rpcContract>();
  const { open, selectedKey, tabs } = experimental_usePanelTabs();
  const showingNewTab = open && tabs.some((item) => item.key === selectedKey && item.detail.kind === "new-tab");
  const environmentId = environment?.id;
  const [checked, setChecked] = useState<{ threadId: string; environmentId: string; available: boolean }>();

  useEffect(() => {
    if (!environmentId || !showingNewTab) return;
    let active = true;
    setChecked(undefined);
    const update = (available: boolean) => {
      if (active) setChecked({ threadId, environmentId, available });
    };
    void rpc.call("ssh_available", { threadId }).then(update, () => update(false));
    return () => { active = false; };
  }, [rpc, threadId, environmentId, showingNewTab]);

  return checked?.threadId === threadId && checked.environmentId === environmentId && checked.available;
}

function SshLauncher({ threadId, params }: ExperimentalThreadActionTabProps) {
  const rpc = useRpc<typeof rpcContract>();
  const sdk = useSdk();
  const navigate = useBbNavigate();
  const panel = experimental_useAppPanel();
  const pluginId = experimental_usePluginId();
  const [message, setMessage] = useState("Откройте New tab → Start SSH, чтобы начать новое соединение.");
  const [failed, setFailed] = useState(false);

  useEffect(() => {
    if (typeof params !== "string" || pendingStarts.get(threadId) !== params) return;
    pendingStarts.delete(threadId);
    const findLauncher = () => panel.getTabs().tabs.find(({ detail }) => detail.kind === "plugin" && detail.pluginId === pluginId && detail.tab.id === tab.id && detail.params === params);

    setMessage("Открываю SSH-терминал…");
    void (async () => {
      try {
        const { terminalId } = await rpc.call("ssh_open_thread", { threadId });
        if (!findLauncher()) {
          await sdk.terminals.close({ terminalId, mode: "force" });
          return;
        }
        if (!await navigate.experimental_openTerminal({ terminalId })) {
          await sdk.terminals.close({ terminalId, mode: "force" });
          throw new Error("BB не смог открыть вкладку терминала.");
        }
        const launcher = findLauncher();
        if (launcher) panel.closeTab(launcher.key);
      } catch (error) {
        setFailed(true);
        setMessage(error instanceof Error ? error.message : String(error));
      }
    })();
  }, [navigate, panel, params, pluginId, rpc, sdk, threadId]);

  return <p role={failed ? "alert" : "status"}>{message}</p>;
}

export const startSshAction: ExperimentalTabRegistration = {
  ...tab,
  title: "Start SSH",
  icon: "Terminal",
  useVisible: useSshAvailable,
  component: SshLauncher,
  run({ threadId, experimental_panel }: ExperimentalThreadTabActionContext) {
    // An already persisted tab must never start a new SSH session on restore.
    const params = crypto.randomUUID();
    pendingStarts.set(threadId, params);
    if (!experimental_panel.openTab({ tab, params, title: "SSH" })) pendingStarts.delete(threadId);
  },
};
