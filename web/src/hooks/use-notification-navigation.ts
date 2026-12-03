import { openOnMachine } from "@/lib/mesh";
import { useHostServices } from "@/lib/host-context";
import { useMachineStore } from "@/lib/machines";
import { useEffect } from "react";
import { useBoostedApiClient } from "@/lib/api-context";
import { useAppStore } from "@/lib/store";
import { chatProject } from "@/lib/chat-project";

type NotificationClickData = {
  kind?: "group" | "agent" | "task" | "codex" | "integration";
  id?: string;
  machineId?: string;
};

export function useNotificationNavigation() {
  const host = useHostServices();
  const api = useBoostedApiClient();

  useEffect(() => {
    async function openNotification(data: NotificationClickData) {
      if (!data.id) return;
      if (host) {
        const profiles = useMachineStore.getState().profiles;
        const owner = data.machineId ?? (profiles.length === 1 ? profiles[0].id : undefined);
        if (owner && data.kind) openOnMachine(owner, data.kind === "integration" ? { kind: "integrations" } : { kind: data.kind, id: data.id });
        return;
      }
      if (data.kind === "group") {
        useAppStore.getState().selectGroup(data.id);
        useAppStore.getState().setTaskDrawerOpen(false);
        window.dispatchEvent(new CustomEvent("boosted:open-group", { detail: data.id }));
        return;
      }
      if (data.kind === "agent") {
        localStorage.setItem(`boosted.selected-agent.${api.profileId}`, data.id);
        window.dispatchEvent(new CustomEvent("boosted:select-agent", { detail: data.id }));
        useAppStore.getState().setTaskDrawerOpen(false);
        window.dispatchEvent(new CustomEvent("boosted:open-panel", { detail: "agents" }));
        return;
      }
      if (data.kind === "task") {
        const task = await api.task(data.id);
        const store = useAppStore.getState();
        store.selectTask(task);
        store.setTaskDrawerOpen(true);
        window.dispatchEvent(new CustomEvent("boosted:show-drawer", { detail: "tasks" }));
        return;
      }
      if (data.kind === "codex") {
        const [thread, projects] = await Promise.all([api.codexChat(data.id), api.projects()]);
        useAppStore.getState().selectCodexChat(data.id);
        useAppStore.getState().syncCodexChatProject(data.id, chatProject(projects, thread.chat.cwd, thread.chat.projectId));
        window.dispatchEvent(new CustomEvent("boosted:open-codex-chat", { detail: { threadId: data.id, title: thread.chat.title } }));
      }
    }

    const message = (event: MessageEvent<{ type?: string; data?: NotificationClickData }>) => {
      if (event.data?.type === "boosted:notification-click" && event.data.data) void openNotification(event.data.data).catch(() => undefined);
    };
    navigator.serviceWorker?.addEventListener("message", message);

    const params = new URLSearchParams(window.location.search);
    const kind = params.get("notification");
    const id = params.get("notificationId");
    if ((kind === "group" || kind === "agent" || kind === "task" || kind === "codex" || kind === "integration") && id) {
      void openNotification({ kind, id, machineId: params.get("machineId") ?? undefined }).catch(() => undefined);
      params.delete("machineId");
      params.delete("notification");
      params.delete("notificationId");
      const search = params.toString();
      window.history.replaceState(window.history.state, "", `${window.location.pathname}${search ? `?${search}` : ""}${window.location.hash}`);
    }

    return () => navigator.serviceWorker?.removeEventListener("message", message);
  }, [api, host]);
}
