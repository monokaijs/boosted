import { lazy, StrictMode, Suspense, useEffect, useMemo, useRef, useState } from "react";
import { createRoot } from "react-dom/client";
import { QueryClientProvider, useQuery, useQueryClient } from "@tanstack/react-query";
import { createWorkspaceQueryClient } from "@/lib/query-client";
import { LoaderCircle, RefreshCw, Server } from "lucide-react";
import "./index.css";
import "./app-shell.css";
import { TooltipProvider } from "@/components/ui/tooltip";
import { Button } from "@/components/ui/button";
import { AuthScreen } from "@/components/auth-screen";
import { ConnectionsDialog, EmptyMachineScreen, MachineSwitcher } from "@/components/machine-manager";
import { PwaLifecycle } from "@/components/pwa-lifecycle";
import { getMachineApiClient } from "@/lib/api";
import { ApiClientProvider, useBoostedApiClient } from "@/lib/api-context";
import { isMixedContentConnection, useMachineStore, type MachineProfile } from "@/lib/machines";
import { isTauriRuntime } from "@/lib/runtime";
import { trackVisibleViewport } from "@/lib/viewport";
import { setupRetryDelay, shouldRetrySetup } from "@/lib/startup";
import { initializeTheme } from "@/lib/theme";
import { createAppStore } from "@/lib/store";
import { createWorkspaceState } from "@/lib/workspace-state";
import { HostContext, useHostServices } from "@/lib/host-context";
import { machineScopedKey } from "@/lib/machines";
import { createAgentApi } from "@/features/agents/lib/api-client";
import { CatalogObserver } from "@/components/mesh-host";
import { reportStartupError, useMesh } from "@/lib/mesh";
import type { SetupState, User } from "@/lib/types";

const AppShell = lazy(() => import("@/components/app-shell").then((module) => ({ default: module.AppShell })));

function Unavailable({ profile, message, retry, retrying }: { profile: MachineProfile; message: string; retry: () => void; retrying: boolean }) {
  const [connectionsOpen, setConnectionsOpen] = useState(false);
  return (
    <main className="grid h-full place-items-center bg-background p-6 text-center">
      <section className="grid w-full max-w-md justify-items-center gap-4 rounded-2xl border border-border bg-card p-6 shadow-xl">
        <div className="grid size-11 place-items-center rounded-xl bg-destructive/10 text-destructive"><Server className="size-5" /></div>
        <div><p className="font-medium">{profile.name} is unavailable</p><p className="mt-1 break-words text-sm leading-6 text-muted-foreground">{message}</p><p className="mt-1 font-mono text-[10px] text-muted-foreground">{profile.baseUrl}</p></div>
        <div className="flex flex-wrap justify-center gap-2"><Button onClick={retry} disabled={retrying}>{retrying ? <LoaderCircle className="animate-spin" /> : <RefreshCw />}Retry</Button><MachineSwitcher onManage={() => setConnectionsOpen(true)} /></div>
      </section>
      <ConnectionsDialog open={connectionsOpen} onOpenChange={setConnectionsOpen} />
    </main>
  );
}

function SessionRoot({ profile, focused }: { profile: MachineProfile; focused: boolean }) {
  const { useAppStore } = useHostServices()!;
  const api = useBoostedApiClient();
  const token = useMachineStore((state) => state.tokens[profile.id]);
  const setUser = useAppStore((state) => state.setUser);
  const queryClient = useQueryClient();
  const setup = useQuery({
    queryKey: ["setup"],
    queryFn: api.setupState,
    enabled: focused || Boolean(token),
    refetchInterval: (query) => query.state.status === "error" ? 10000 : false,
    retry: (failureCount, error) => shouldRetrySetup(profile, failureCount, error),
    retryDelay: setupRetryDelay,
  });
  const me = useQuery({ queryKey: ["me"], queryFn: api.me, enabled: Boolean(token) && setup.data?.needsSetup === false, retry: false, refetchInterval: (query) => query.state.status === "error" ? 10000 : false });

  useEffect(() => {
    if (me.data) setUser(me.data);
  }, [me.data, setUser]);

  const startupError = token && !me.data ? setup.error?.message ?? me.error?.message ??
    (setup.data?.needsSetup ? "Server setup required" : undefined) : undefined;
  useEffect(() => {
    reportStartupError(profile.id, startupError);
    return () => reportStartupError(profile.id);
  }, [profile.id, startupError]);

  function authenticated(user: User) {
    setUser(user);
    queryClient.setQueryData(["me"], user);
    queryClient.setQueryData<SetupState>(["setup"], (current) => current ? { ...current, needsSetup: false } : current);
  }

  const healthyPeer = useMesh((s) => Object.keys(s.hosts).find((id) => id !== profile.id && !s.hosts[id].offline));
  useEffect(() => {
    if (focused && healthyPeer && (setup.isError || me.isError) && !me.data) void useMachineStore.getState().setActive(healthyPeer);
  }, [focused, healthyPeer, setup.isError, me.isError, me.data]);
  const authenticatedHost = Boolean(token && me.data && !setup.data?.needsSetup);
  if (authenticatedHost) return <><CatalogObserver />{focused && <Suspense fallback={<div className="empty-state">Loading Boosted…</div>}><AppShell /></Suspense>}</>;
  if (!focused) return null;
  if (setup.isPending || (token && me.isLoading)) return <div className="grid h-full place-items-center text-sm text-muted-foreground"><LoaderCircle className="mr-2 inline size-4 animate-spin" />Connecting to {profile.name}…</div>;

  if (setup.isError || !setup.data) {
    const message = isMixedContentConnection(profile.baseUrl)
      ? "This HTTPS page cannot reach a plain-HTTP server because the browser blocks mixed content. Use an HTTP frontend or expose the server through HTTPS."
      : setup.error?.message ?? "Check that Boosted is listening at this address and that the network permits access.";
    return <Unavailable profile={profile} message={message} retry={() => void setup.refetch()} retrying={setup.isFetching} />;
  }

  if (setup.data.needsSetup && !profile.isBootstrap) {
    return <Unavailable profile={profile} message="This server needs its first administrator. Configure it from its local web or desktop app before connecting remotely." retry={() => void setup.refetch()} retrying={setup.isFetching} />;
  }

  return <AuthScreen setup={setup.data} onAuthenticated={authenticated} />;
}

let runtimeId = 0;

function MachineBoundary({ profile, focused }: { profile: MachineProfile; focused: boolean }) {
  const token = useMachineStore((state) => state.tokens[profile.id]);
  const runtime = useMemo(() => {
    const api = getMachineApiClient(profile);
    const workspace = createWorkspaceState();
    const services = {
      api, workspace, apiClient: createAgentApi(api), useAppStore: createAppStore(profile.id, workspace.useWorkspaceStore),
      machinePreferenceKey: (key: string, id = profile.id) => machineScopedKey(id, key),
      dispatch: (event: Event) => {
        const state = useMachineStore.getState();
        return state.activeId === profile.id && state.tokens[profile.id] === token &&
          state.profiles.some((p) => p.id === profile.id && p.baseUrl === profile.baseUrl) && window.dispatchEvent(event);
      },
    };
    return { key: ++runtimeId, services, queries: createWorkspaceQueryClient() };
  }, [profile.id, profile.baseUrl, token]);
  const pending = useRef(new Map<typeof runtime, ReturnType<typeof setTimeout>>());
  useEffect(() => {
    clearTimeout(pending.current.get(runtime));
    pending.current.delete(runtime);
    return () => { pending.current.set(runtime, setTimeout(() => {
      runtime.queries.dispose();
      runtime.services.workspace.useWorkspaceStore.getState().reset();
      pending.current.delete(runtime);
    }, 0)); };
  }, [runtime]);
  return <HostContext.Provider key={runtime.key} value={runtime.services}><ApiClientProvider client={runtime.services.api}><QueryClientProvider client={runtime.queries.client}><TooltipProvider delayDuration={350}><SessionRoot profile={profile} focused={focused} /></TooltipProvider></QueryClientProvider></ApiClientProvider></HostContext.Provider>;
}

function Bootstrap() {
  const hydrated = useMachineStore((state) => state.hydrated);
  const profiles = useMachineStore((state) => state.profiles);
  const activeId = useMachineStore((state) => state.activeId);
  const hosts = useMesh((state) => state.hosts);
  const tokens = useMachineStore((state) => state.tokens);
  useEffect(() => {
    if (!activeId || tokens[activeId]) return;
    const other = profiles.find((p) => p.id !== activeId && tokens[p.id] && hosts[p.id] && !hosts[p.id].offline);
    if (other) void useMachineStore.getState().setActive(other.id);
  }, [activeId, hosts, profiles, tokens]);
  const initialize = useMachineStore((state) => state.initialize);

  useEffect(() => {
    void initialize();
  }, [initialize]);

  if (!hydrated) return <div className="grid h-full place-items-center text-sm text-muted-foreground"><LoaderCircle className="mr-2 inline size-4 animate-spin" />Loading Boosted…</div>;
  const profile = profiles.find((entry) => entry.id === activeId);
  if (!profile) return <TooltipProvider delayDuration={350}><EmptyMachineScreen /></TooltipProvider>;
  return <>{profiles.map((entry) => <MachineBoundary key={entry.id} profile={entry} focused={entry.id === activeId} />)}</>;
}

const stopViewportTracking = trackVisibleViewport();
import.meta.hot?.dispose(stopViewportTracking);
const stopThemeTracking = initializeTheme();
import.meta.hot?.dispose(stopThemeTracking);

createRoot(document.getElementById("root")!).render(<StrictMode><Bootstrap />{!isTauriRuntime() && <PwaLifecycle />}</StrictMode>);
