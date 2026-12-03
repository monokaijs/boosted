import { useHostServices } from "@/lib/host-context";
import { useState } from "react";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { LoaderCircle } from "lucide-react";
import { Button } from "@/components/ui/button";
import { SettingsGroup, SettingsSection, SettingsSelect } from "@/components/settings-primitives";
import { api as defaultApi } from "@/lib/api";
import { apiClient as defaultApiClient, type ModelPreset, type ProviderAccountResponse, type ProviderDefinitionResponse, type ProviderModelOption, type ProviderModelPresets } from "./lib/api-client";
import { useProviderModels } from "./components/session/use-provider-models";
import { ProviderGlyph } from "./components/session/provider-icons";

const automatic: ModelPreset = { model: "", reasoningEffort: "" };

function effortLabel(effort: string) {
  return effort === "xhigh" ? "Extra high" : effort.charAt(0).toUpperCase() + effort.slice(1);
}

/** What a provider uses today: its own preset, or the legacy shared default it falls back to on the server. */
function effectivePreset(presets: ProviderModelPresets, providerId: string): ModelPreset {
  return presets.providers[providerId] ?? presets.default ?? automatic;
}

function useCatalog(provider: ProviderDefinitionResponse, accounts: ProviderAccountResponse[]) {
  const host = useHostServices();
  const api = host?.api ?? defaultApi;
  const account = accounts.find((item) => item.providerId === provider.id && item.status === "CONNECTED") ?? null;
  const { modelOptions, modelsError, refreshModels } = useProviderModels(account, true);
  // Codex ships a local catalog, so its models are listed even before an account is connected.
  const shared = useQuery({ queryKey: ["codex-model-catalog"], queryFn: api.codexModelCatalog, enabled: !account && provider.id === "codex" });
  const models: ProviderModelOption[] = account
    ? modelOptions
    : (shared.data?.models?.map((model) => ({ ...model, supportedReasoningEfforts: model.supportedReasoningEfforts.map((effort) => ({ reasoningEffort: effort.id })) })) ?? []);
  const unavailable = !account && provider.id !== "codex";
  return { models, unavailable, error: account ? modelsError : shared.error?.message ?? null, refreshModels };
}

function ProviderModelRow({ provider, accounts, preset, disabled, onChange }: { provider: ProviderDefinitionResponse; accounts: ProviderAccountResponse[]; preset: ModelPreset; disabled: boolean; onChange(preset: ModelPreset): void }) {
  const { models, unavailable, error, refreshModels } = useCatalog(provider, accounts);
  const selected = models.find((model) => model.model === preset.model);
  const modelOptions = models.filter((model) => !model.hidden).map((model) => ({ value: model.model, label: model.displayName }));
  if (preset.model && !modelOptions.some((option) => option.value === preset.model)) modelOptions.unshift({ value: preset.model, label: preset.model });
  const efforts = selected?.supportedReasoningEfforts?.map((option) => option.reasoningEffort) ?? ["low", "medium", "high", "xhigh", "max"];
  if (preset.reasoningEffort && !efforts.includes(preset.reasoningEffort)) efforts.push(preset.reasoningEffort);
  const hint = error ?? (unavailable ? "Connect an account to choose a specific model." : preset.model ? null : "Automatic uses the provider's recommended model.");
  return <div className="provider-model-row">
    <ProviderGlyph icon={provider.icon} size="sm" />
    <div className="provider-model-row-copy">
      <span>{provider.label}</span>
      {hint && <small role={error ? "alert" : undefined} data-error={error ? "" : undefined}>{hint}</small>}
    </div>
    <div className="provider-model-row-controls">
      <SettingsSelect aria-label={`${provider.label} model`} className="provider-model-select" value={preset.model} disabled={disabled || (unavailable && !preset.model)} onFocus={refreshModels} options={[{ value: "", label: "Automatic" }, ...modelOptions]} onValueChange={(model) => onChange({ model, reasoningEffort: "" })} />
      <SettingsSelect aria-label={`${provider.label} reasoning`} className="provider-effort-select" value={preset.reasoningEffort} disabled={disabled} options={[{ value: "", label: "Auto effort" }, ...efforts.map((effort) => ({ value: effort, label: effortLabel(effort) }))]} onValueChange={(reasoningEffort) => onChange({ ...preset, reasoningEffort })} />
    </div>
  </div>;
}

export function ModelPresetsSettings({ providers, accounts, readOnly }: { providers: ProviderDefinitionResponse[]; accounts: ProviderAccountResponse[]; readOnly: boolean }) {
  const host = useHostServices();
  const apiClient = host?.apiClient ?? defaultApiClient;
  const queryClient = useQueryClient();
  const query = useQuery({ queryKey: ["provider-model-presets"], queryFn: apiClient.modelPresets.read });
  const [draft, setDraft] = useState<ProviderModelPresets>();
  const save = useMutation({
    mutationFn: apiClient.modelPresets.update,
    onSuccess: async (presets) => {
      queryClient.setQueryData(["provider-model-presets"], presets);
      setDraft(undefined);
      await queryClient.invalidateQueries({ queryKey: ["codex-options"] });
    },
  });
  const modelProviders = providers.filter((provider) => provider.capabilities.includes("models"));
  const title = "Default models";
  const description = "Applies to new chats and each agent turn. An account or a single chat can override these defaults.";
  const value = draft ?? query.data;
  if (!value) return <SettingsSection title={title} description={description}><p role={query.error ? "alert" : undefined} className={query.error ? "settings-error" : "settings-note"}>{query.error?.message ?? "Loading default models…"}</p></SettingsSection>;
  if (!modelProviders.length) return null;
  const disabled = readOnly || save.isPending;
  const update = (providerId: string, preset: ModelPreset) => {
    save.reset();
    // Pin every provider explicitly so one provider's model never falls through to another.
    const pinned = Object.fromEntries(modelProviders.map((provider) => [provider.id, effectivePreset(value, provider.id)]));
    setDraft({ ...value, providers: { ...value.providers, ...pinned, [providerId]: preset } });
  };
  return <SettingsSection title={title} description={description}>
    <SettingsGroup className="provider-model-group">
      {modelProviders.map((provider) => <ProviderModelRow key={provider.id} provider={provider} accounts={accounts} preset={effectivePreset(value, provider.id)} disabled={disabled} onChange={(preset) => update(provider.id, preset)} />)}
    </SettingsGroup>
    {!readOnly && (draft || save.error || save.isSuccess) && <div className="provider-save-bar" data-visible>
      <p role={save.error ? "alert" : "status"} className={save.error ? "settings-error" : undefined}>{save.error?.message ?? (draft ? "Unsaved changes to default models." : "Default models saved.")}</p>
      {draft && <Button variant="ghost" size="sm" disabled={save.isPending} onClick={() => { save.reset(); setDraft(undefined); }}>Discard</Button>}
      <Button size="sm" disabled={!draft || save.isPending} onClick={() => save.mutate(value)}>{save.isPending && <LoaderCircle className="animate-spin" />}Save</Button>
    </div>}
  </SettingsSection>;
}
