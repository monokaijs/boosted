import { useHostServices } from "@/lib/host-context";
import { useCallback, useMemo, useState } from "react";
import { useQuery, useQueryClient } from "@tanstack/react-query";
import { ChevronRight, LogIn, Plus, RefreshCw, Search } from "lucide-react";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { SettingsSection } from "@/components/settings-primitives";
import { useAppStore as defaultUseAppStore } from "@/lib/store";
import { apiClient as defaultApiClient, type ProviderAccountResponse, type ProviderDefinitionResponse } from "./lib/api-client";
import { readRecordString } from "./lib/session";
import { ProviderGlyph, ProviderStatusBadge } from "./components/session/provider-icons";
import { ProviderQuotaProvider, useProviderQuotas } from "./components/session/provider-quota-context";
import { ModelPresetsSettings } from "./model-presets-settings";
import { AccountDetail } from "./providers/account-detail";
import { ConnectAccountDialog, planLabel } from "./providers/connect-account-dialog";
import { QuotaMeters, usageWindows } from "./providers/quota";

const accountsKey = ["provider-accounts"];
const statusOrder: Record<ProviderAccountResponse["status"], number> = { ERROR: 0, INVALIDATED: 1, AUTHENTICATING: 2, DISCONNECTED: 3, CONNECTED: 4 };

export function ProvidersSettings() {
  return <ProviderQuotaProvider><ProvidersPage /></ProviderQuotaProvider>;
}

type ConnectState = { open: boolean; accountId?: string | null; providerId?: string | null };

function ProvidersPage() {
  const host = useHostServices();
  const apiClient = host?.apiClient ?? defaultApiClient;
  const useAppStore = host?.useAppStore ?? defaultUseAppStore;
  const queryClient = useQueryClient();
  const readOnly = useAppStore((state) => state.user?.role !== "admin");
  const providers = useQuery({ queryKey: ["providers"], queryFn: apiClient.providers.list });
  const accounts = useQuery({ queryKey: accountsKey, queryFn: apiClient.providerAccounts.list });
  const { refreshQuotas, isLoading: quotasLoading } = useProviderQuotas();
  const [selectedId, setSelectedId] = useState<string>();
  const [connect, setConnect] = useState<ConnectState>({ open: false });

  const upsertAccount = useCallback((account: ProviderAccountResponse) => {
    queryClient.setQueryData<ProviderAccountResponse[]>(accountsKey, (old = []) => old.some((item) => item.id === account.id) ? old.map((item) => item.id === account.id ? account : item) : [...old, account]);
  }, [queryClient]);
  const removeAccount = useCallback((id: string) => {
    queryClient.setQueryData<ProviderAccountResponse[]>(accountsKey, (old) => old?.filter((item) => item.id !== id));
    setSelectedId((current) => current === id ? undefined : current);
  }, [queryClient]);
  const reload = useCallback(async () => {
    await Promise.all([queryClient.invalidateQueries({ queryKey: accountsKey }), refreshQuotas()]);
  }, [queryClient, refreshQuotas]);

  const providerList = providers.data ?? [];
  const accountList = accounts.data ?? [];
  const selected = accountList.find((account) => account.id === selectedId);
  const selectedProvider = providerList.find((item) => item.id === selected?.providerId);
  const openConnect = (accountId?: string) => setConnect({ open: true, accountId: accountId ?? null });
  const connectProvider = (providerId?: string) => setConnect({ open: true, providerId: providerId ?? null });

  return <div className="settings-content">
    {selected && selectedProvider
      ? <AccountDetail key={selected.id} account={selected} provider={selectedProvider} readOnly={readOnly} onBack={() => setSelectedId(undefined)} onSignIn={() => openConnect(selected.id)} onAccountChange={upsertAccount} onAccountDelete={removeAccount} />
      : <>
        <SettingsSection
          title="Accounts"
          description={accountsSummary(accountList)}
          actions={<>
            <Button variant="ghost" size="icon-sm" aria-label="Refresh accounts" disabled={accounts.isFetching || quotasLoading} onClick={() => void reload()}><RefreshCw className={accounts.isFetching || quotasLoading ? "animate-spin" : ""} /></Button>
            {!readOnly && <Button size="sm" disabled={!providerList.length} onClick={() => connectProvider()}><Plus />Connect account</Button>}
          </>}
        >
          <AccountList
            accounts={accountList}
            providers={providerList}
            loading={accounts.isLoading || providers.isLoading}
            readOnly={readOnly}
            onOpen={setSelectedId}
            onSignIn={openConnect}
            onConnectNew={connectProvider}
          />
          {(accounts.error || providers.error) && <p role="alert" className="settings-error">{(accounts.error ?? providers.error)?.message}</p>}
          {readOnly && <p className="settings-note">An administrator manages provider accounts. You can use any connected account in your chats.</p>}
        </SettingsSection>
        <ModelPresetsSettings providers={providerList} accounts={accountList} readOnly={readOnly} />
      </>}
    <ConnectAccountDialog
      open={connect.open}
      reconnectAccountId={connect.accountId}
      startProviderId={connect.providerId}
      providers={providerList}
      accounts={accountList}
      onOpenChange={(open) => setConnect((current) => open ? { ...current, open } : { open: false })}
      onAccountCreated={upsertAccount}
      onAccountChange={upsertAccount}
      onAccountDelete={removeAccount}
      onConnected={reload}
      onConfigure={setSelectedId}
    />
  </div>;
}

function accountsSummary(accounts: ProviderAccountResponse[]) {
  if (!accounts.length) return "Connect the AI services Boosted uses for coding chats.";
  const connected = accounts.filter((account) => account.status === "CONNECTED").length;
  const attention = accounts.filter((account) => account.status === "ERROR" || account.status === "INVALIDATED").length;
  const parts = [`${connected} of ${accounts.length} connected`];
  if (attention) parts.push(`${attention} ${attention === 1 ? "needs" : "need"} attention`);
  return parts.join(" · ");
}

function AccountList({ accounts, providers, loading, readOnly, onOpen, onSignIn, onConnectNew }: {
  accounts: ProviderAccountResponse[];
  providers: ProviderDefinitionResponse[];
  loading: boolean;
  readOnly: boolean;
  onOpen(id: string): void;
  onSignIn(id: string): void;
  onConnectNew(providerId?: string): void;
}) {
  const { accountLimits } = useProviderQuotas();
  const [search, setSearch] = useState("");
  const sorted = useMemo(() => {
    const providerIndex = (id: string) => { const index = providers.findIndex((item) => item.id === id); return index < 0 ? providers.length : index; };
    return [...accounts].sort((a, b) => providerIndex(a.providerId) - providerIndex(b.providerId) || statusOrder[a.status] - statusOrder[b.status] || a.displayName.localeCompare(b.displayName));
  }, [accounts, providers]);
  if (loading) return <p className="settings-note">Loading accounts…</p>;
  if (!accounts.length) {
    return <div className="provider-empty">
      <p>No accounts yet</p>
      <small>{readOnly ? "Ask an administrator to connect one." : "Connect one to start coding chats. You can add several and switch between them."}</small>
      {!readOnly && <div className="provider-empty-options">
        {providers.map((provider) => <button key={provider.id} type="button" className="provider-empty-option" onClick={() => onConnectNew(provider.id)}><ProviderGlyph icon={provider.icon} /><span>{provider.label}</span><Plus className="size-4" /></button>)}
      </div>}
    </div>;
  }
  const query = search.trim().toLocaleLowerCase();
  const visible = query ? sorted.filter((account) => `${account.displayName} ${readRecordString(account.authState, "email")} ${account.providerId}`.toLocaleLowerCase().includes(query)) : sorted;
  return <>
    {accounts.length > 6 && <label className="settings-list-search provider-search"><Search /><Input aria-label="Search accounts" placeholder="Search accounts" value={search} onChange={(event) => setSearch(event.target.value)} /></label>}
    <ul className="provider-account-list">
      {visible.map((account) => {
        const provider = providers.find((item) => item.id === account.providerId);
        return <AccountCard key={account.id} account={account} provider={provider} windows={usageWindows(accountLimits[account.id]?.rateLimits)} readOnly={readOnly} onOpen={() => onOpen(account.id)} onSignIn={() => onSignIn(account.id)} />;
      })}
    </ul>
    {!visible.length && <div className="settings-empty"><p>No accounts match “{search}”.</p><Button variant="ghost" size="sm" onClick={() => setSearch("")}>Clear search</Button></div>}
  </>;
}

function AccountCard({ account, provider, windows, readOnly, onOpen, onSignIn }: {
  account: ProviderAccountResponse;
  provider?: ProviderDefinitionResponse;
  windows: ReturnType<typeof usageWindows>;
  readOnly: boolean;
  onOpen(): void;
  onSignIn(): void;
}) {
  const email = readRecordString(account.authState, "email");
  const details = [provider?.label ?? account.providerId, email && email !== account.displayName ? email : "", planLabel(account)].filter(Boolean).join(" · ");
  const needsSignIn = account.status !== "CONNECTED";
  return <li className="provider-account-card" data-status={account.status}>
    <button type="button" className="provider-account-open" onClick={onOpen}>
      <ProviderGlyph icon={provider?.icon ?? "bot"} />
      <span className="provider-account-copy">
        <strong>{account.displayName}</strong>
        <small>{details}</small>
      </span>
    </button>
    <div className="provider-account-side">
      <ProviderStatusBadge status={account.status} />
      {needsSignIn && !readOnly && <Button size="sm" variant="outline" onClick={onSignIn}><LogIn />{account.status === "AUTHENTICATING" ? "Continue" : "Sign in"}</Button>}
      <ChevronRight aria-hidden="true" className="size-4 text-muted-foreground" />
    </div>
    {(account.status === "ERROR" || account.status === "INVALIDATED") && <p className="provider-account-problem">{account.status === "INVALIDATED" ? "Signed out. Sign in again to keep using this account." : account.lastError || "Sign-in failed."}</p>}
    {windows.length > 0 && <QuotaMeters account={account} windows={windows} compact />}
  </li>;
}
