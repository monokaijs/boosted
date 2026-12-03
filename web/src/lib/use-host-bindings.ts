import { useHostServices, dispatchWindowEvent, type HostServices } from "./host-context";
import { api } from "./api";
import { apiClient } from "@/features/agents/lib/api-client";
import { useAppStore, machinePreferenceKey } from "./store";
import { defaultWorkspace } from "./workspace-state";

// Standalone panels can still be mounted with the single-workspace entry points.
const standalone: HostServices = {
  get api() { return api; },
  get apiClient() { return apiClient; },
  get useAppStore() { return useAppStore; },
  get workspace() { return defaultWorkspace; },
  get machinePreferenceKey() { return machinePreferenceKey; },
  dispatch: dispatchWindowEvent,
};

export function useHostBindings() {
  return useHostServices() ?? standalone;
}
