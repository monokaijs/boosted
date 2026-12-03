import { useMemo } from "react";
import { create } from "zustand";
import type { QueryClient } from "@tanstack/react-query";
import type { Project, CodexChat } from "./types";
import type { AssistantSummary } from "@/features/agents/types/assistant";
import type { GroupSummary } from "@/features/groups/types";
import { useMachineStore } from "./machines";
import { useHostServices, type HostServices } from "./host-context";

export interface Catalog {
  projects: readonly Project[];
  chats: readonly CodexChat[];
  agents: readonly AssistantSummary[];
  groups: readonly GroupSummary[];
}

export interface MeshHost extends Catalog {
  services: HostServices;
  queries: QueryClient;
  offline: boolean;
}

export type MeshTarget =
  | { kind: "codex" | "agent" | "group" | "task"; id: string }
  | { kind: "project" | "new-chat"; project: Project }
  | { kind: "open-project" | "create-agent" | "create-group" | "integrations" };

interface MeshState {
  hosts: Record<string, MeshHost>;
  startupErrors: Record<string, string>;
  filter?: string;
  target?: { machineId: string; action: MeshTarget };
}

export const useMesh = create<MeshState>(() => ({ hosts: {}, startupErrors: {} }));

export function reportStartupError(id: string, message?: string) {
  useMesh.setState((state) => {
    if (state.startupErrors[id] === message) return state;
    const startupErrors = { ...state.startupErrors };
    if (message) startupErrors[id] = message;
    else delete startupErrors[id];
    return { startupErrors };
  });
}

export function openOnMachine(machineId: string, action: MeshTarget) {
  const state = useMachineStore.getState();
  if (!state.profiles.some((profile) => profile.id === machineId)) return;
  useMesh.setState(({ filter }) => ({ target: { machineId, action }, filter: filter && filter !== machineId ? undefined : filter }));
  if (state.activeId !== machineId) void state.setActive(machineId);
}

export function removeMeshHost(id: string, services: HostServices) {
  useMesh.setState((state) => {
    if (state.hosts[id]?.services !== services) return state;
    const hosts = { ...state.hosts };
    delete hosts[id];
    const filter = useMachineStore.getState().profiles.some((profile) => profile.id === state.filter) ? state.filter : undefined;
    return { hosts, filter, target: state.target?.machineId === id ? undefined : state.target };
  });
}

export type MeshRow<T> = T & { machineId: string; origin: string; meshKey: string; offline: boolean };

export function useMeshRows<K extends keyof Catalog>(kind: K, local?: Catalog[K]) {
  const hosts = useMesh((state) => state.hosts);
  const filter = useMesh((state) => state.filter);
  const profiles = useMachineStore((state) => state.profiles);
  const host = useHostServices();
  return useMemo(() => {
    type Item = Catalog[K][number];
    function rows(items: readonly Item[], machineId: string, origin: string, offline: boolean): MeshRow<Item>[] {
      return items.map((item) => ({ ...item, machineId, origin, meshKey: JSON.stringify([machineId, item.id]), offline }));
    }
    if (!host) return rows(local ?? [], "", "", false);
    return profiles.flatMap((profile) => {
      if (filter && filter !== profile.id) return [];
      const entry = hosts[profile.id];
      if (entry) return rows(entry[kind], profile.id, profile.name, entry.offline);
      if (profile.id === host.api.profileId && local) return rows(local, profile.id, profile.name, false);
      return [];
    });
  }, [kind, local, profiles, hosts, host, filter]);
}
