import { useCallback, useEffect, useMemo, useState, type ReactNode } from "react";
import { QueryClientProvider, useQuery, useQueryClient } from "@tanstack/react-query";
import { HostContext, useHostServices } from "@/lib/host-context";
import { ApiClientContext } from "@/lib/api-context";
import { removeMeshHost, useMesh, type MeshHost } from "@/lib/mesh";
import { useLiveEvents } from "@/hooks/use-live-events";
import { createGroupsApi } from "@/features/groups/api";

export function CatalogObserver() {
  const host = useHostServices()!;
  const queries = useQueryClient();
  const [offline, setOffline] = useState(false);
  const connectionChanged = useCallback((down: boolean) => {
    host.api.setOffline(down);
    setOffline(down);
  }, [host]);
  useLiveEvents(connectionChanged);
  const groupsApi = useMemo(() => createGroupsApi(host.api), [host]);
  const projects = useQuery({ queryKey: ["projects"], queryFn: host.api.projects });
  const chats = useQuery({ queryKey: ["codex-chats", "all"], queryFn: () => host.api.codexChats(""), refetchInterval: 15000 });
  const agents = useQuery({ queryKey: ["agents"], queryFn: host.apiClient.assistant.list, refetchInterval: 15000 });
  const groups = useQuery({ queryKey: ["groups"], queryFn: groupsApi.list, refetchInterval: 15000 });
  useEffect(() => {
    const entry: MeshHost = { services: host, queries, offline, projects: projects.data ?? [], chats: chats.data ?? [], agents: agents.data ?? [], groups: groups.data ?? [] };
    useMesh.setState((state) => ({ hosts: { ...state.hosts, [host.api.profileId]: entry } }));
  }, [host, queries, offline, projects.data, chats.data, agents.data, groups.data]);
  useEffect(() => () => removeMeshHost(host.api.profileId, host), [host]);
  return null;
}

// Borrowing a host for an editor must not dispose its shared connection on unmount.
export function WithMeshHost({ id, children }: { id?: string; children: ReactNode }) {
  const owner = useMesh((state) => id ? state.hosts[id] : undefined);
  if (!id) return children;
  if (!owner || owner.offline) return null;
  return <HostContext.Provider value={owner.services}><ApiClientContext.Provider value={owner.services.api}><QueryClientProvider client={owner.queries}>{children}</QueryClientProvider></ApiClientContext.Provider></HostContext.Provider>;
}
