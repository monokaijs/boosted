import { createContext, useContext } from "react";
import type { BoostedApiClient } from "./api";
import type { createAgentApi } from "@/features/agents/lib/api-client";
import type { createAppStore } from "./store";
import type { createWorkspaceState } from "./workspace-state";

export interface HostServices {
  api: BoostedApiClient;
  apiClient: ReturnType<typeof createAgentApi>;
  useAppStore: ReturnType<typeof createAppStore>;
  workspace: ReturnType<typeof createWorkspaceState>;
  machinePreferenceKey: (key: string, machineId?: string) => string;
  dispatch: (event: Event) => boolean;
}

export const HostContext = createContext<HostServices | undefined>(undefined);
export function useHostServices() {
  return useContext(HostContext);
}

export const dispatchWindowEvent = (event: Event) => window.dispatchEvent(event);
