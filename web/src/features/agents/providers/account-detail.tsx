import { useState } from "react"
import { AlertTriangle, ArrowLeft, LoaderCircle, LogIn, RefreshCw } from "lucide-react"
import { Button } from "@/components/ui/button"
import { Input } from "@/components/ui/input"
import { Textarea } from "@/components/ui/textarea"
import { SettingsGroup, SettingsRow, SettingsSection, SettingsSelect } from "@/components/settings-primitives"
import { ProviderGlyph, ProviderStatusBadge } from "@/features/agents/components/session/provider-icons"
import { useProviderQuotas } from "@/features/agents/components/session/provider-quota-context"
import { useProviderModels } from "@/features/agents/components/session/use-provider-models"
import type { ProviderAccountResponse, ProviderDefinitionResponse } from "@/features/agents/lib/api-client"
import {
  composerReasoningEffortOptions,
  composerServiceTierOptions,
  readComposerAccessMode,
  readComposerReasoningEffort,
  readComposerServiceTier,
  readRecordString,
} from "@/features/agents/lib/session"
import { planLabel } from "./connect-account-dialog"
import { QuotaMeters, QuotaTrend, usageWindows } from "./quota"
import { useAccountDraft } from "./use-account-draft"

export function AccountDetail({
  account,
  provider,
  readOnly,
  onBack,
  onSignIn,
  onAccountChange,
  onAccountDelete,
}: {
  account: ProviderAccountResponse
  provider: ProviderDefinitionResponse
  readOnly: boolean
  onBack(): void
  onSignIn(): void
  onAccountChange(account: ProviderAccountResponse): void
  onAccountDelete(id: string): void
}) {
  const draft = useAccountDraft(account, provider, onAccountChange, onAccountDelete)
  const { values, set, support } = draft
  const { accountLimits, accountErrors, history, isLoading: quotasLoading, refreshQuotas } = useProviderQuotas()
  const { modelOptions, refreshModels } = useProviderModels(account, support.model)
  const [confirmRemove, setConfirmRemove] = useState(false)
  const windows = usageWindows(accountLimits[account.id]?.rateLimits)
  const email = readRecordString(account.authState, "email")
  const subtitle = [provider.label, email && email !== account.displayName ? email : "", planLabel(account)].filter(Boolean).join(" · ")
  const visibleModels = modelOptions.filter((option) => !option.hidden)
  const models = values.model && !visibleModels.some((option) => option.model === values.model)
    ? [{ value: values.model, label: values.model }, ...visibleModels.map((option) => ({ value: option.model, label: option.displayName }))]
    : visibleModels.map((option) => ({ value: option.model, label: option.displayName }))
  const disabled = readOnly || draft.saving || draft.deleting

  return (
    <div className="provider-detail">
      <Button className="settings-back-link" variant="ghost" size="sm" onClick={onBack}><ArrowLeft />All accounts</Button>

      <header className="provider-detail-hero">
        <ProviderGlyph icon={provider.icon} size="lg" />
        <div className="provider-detail-identity">
          <h2>{account.displayName}</h2>
          <p>{subtitle}</p>
        </div>
        <div className="provider-detail-actions">
          <ProviderStatusBadge status={account.status} />
          {!readOnly && account.status === "CONNECTED" && <Button size="sm" variant="outline" onClick={onSignIn}><LogIn />Sign in again</Button>}
        </div>
      </header>

      <AttentionBanner account={account} readOnly={readOnly} onSignIn={onSignIn} />

      {(windows.length > 0 || accountErrors[account.id]) && (
        <SettingsSection
          title="Usage"
          actions={<Button variant="ghost" size="icon-sm" aria-label="Refresh usage" disabled={quotasLoading} onClick={() => void refreshQuotas()}><RefreshCw className={quotasLoading ? "animate-spin" : ""} /></Button>}
        >
          <div className="provider-usage-card">
            <QuotaMeters account={account} windows={windows} />
            {windows.length > 0 && <QuotaTrend account={account} windows={windows} history={history} />}
            {accountErrors[account.id] && <p className="settings-error">{accountErrors[account.id]}</p>}
          </div>
        </SettingsSection>
      )}

      <fieldset disabled={disabled} className="settings-fieldset provider-detail-stack">
        <SettingsSection title="General">
          <SettingsGroup>
            <SettingsRow label="Account name" description="How this account appears when you pick one for a chat.">
              <Input value={values.displayName} onChange={(event) => set("displayName", event.target.value)} />
            </SettingsRow>
            {support.personality && (
              <SettingsRow label="Personality" description="Default communication style for coding chats.">
                <SettingsSelect value={values.personality} onValueChange={(value) => set("personality", value as "pragmatic" | "friendly")} disabled={disabled} options={[{ value: "pragmatic", label: "Pragmatic" }, { value: "friendly", label: "Friendly" }]} />
              </SettingsRow>
            )}
          </SettingsGroup>
        </SettingsSection>

        {(support.model || support.reasoningEffort || support.permissionMode || support.serviceTier) && (
          <SettingsSection title="Chat defaults" description="Overrides the default models for new chats on this account. Each chat can still change them.">
            <SettingsGroup>
              {support.model && (
                <SettingsRow label="Model" description={account.status === "CONNECTED" ? undefined : "Sign in to load this account's models."}>
                  <SettingsSelect className="settings-model-select" value={values.model} onFocus={refreshModels} onValueChange={(value) => set("model", value)} disabled={disabled} options={[{ value: "", label: "Use default model" }, ...models]} />
                </SettingsRow>
              )}
              {support.reasoningEffort && (
                <SettingsRow label="Reasoning">
                  <SettingsSelect value={values.reasoningEffort} onValueChange={(value) => set("reasoningEffort", value ? readComposerReasoningEffort(value) : "")} disabled={disabled} options={[{ value: "", label: "Use default" }, ...composerReasoningEffortOptions]} />
                </SettingsRow>
              )}
              {support.permissionMode && (
                <SettingsRow label="Access" description={`Whether ${provider.label} asks before actions that need permission.`}>
                  <SettingsSelect value={values.permissionMode} onValueChange={(value) => set("permissionMode", readComposerAccessMode(value))} disabled={disabled} options={[{ value: "askForApproval", label: "Ask for approval" }, { value: "fullAccess", label: "Full access" }]} />
                </SettingsRow>
              )}
              {support.serviceTier && (
                <SettingsRow label="Speed">
                  <SettingsSelect value={values.serviceTier} onValueChange={(value) => set("serviceTier", readComposerServiceTier(value))} disabled={disabled} options={composerServiceTierOptions} />
                </SettingsRow>
              )}
            </SettingsGroup>
          </SettingsSection>
        )}

        <details className="settings-advanced">
          <summary>Advanced</summary>
          <SettingsGroup>
            {support.home && (
              <SettingsRow stacked label={provider.id === "claude" ? "Claude home" : "Codex home"} description="This account's private folder for credentials and chat history. Changing it signs the account out.">
                <Input className="font-mono" value={values.home} onChange={(event) => set("home", event.target.value)} />
              </SettingsRow>
            )}
            <SettingsRow stacked label="Additional settings" description="Provider settings as a JSON object.">
              <Textarea className="min-h-24 font-mono" spellCheck={false} value={values.settingsJson} onChange={(event) => set("settingsJson", event.target.value)} />
            </SettingsRow>
            <SettingsRow stacked label="Additional runtime defaults" description="Extra chat runtime options as a JSON object.">
              <Textarea className="min-h-24 font-mono" spellCheck={false} value={values.runtimeDefaultsJson} onChange={(event) => set("runtimeDefaultsJson", event.target.value)} />
            </SettingsRow>
          </SettingsGroup>
        </details>
      </fieldset>

      {readOnly ? <p className="settings-note">Only an administrator can change this account.</p> : (
        <>
          <SettingsSection title="Remove account">
            <SettingsGroup>
              <div className="settings-row">
                <div className="settings-row-copy">
                  <span>{confirmRemove ? `Remove ${account.displayName}?` : "Remove this account from Boosted"}</span>
                  <small>{confirmRemove ? "Its sign-in is deleted. Chats that use it must be moved to another account first." : "Its saved sign-in is deleted from this machine."}</small>
                </div>
                <div className="provider-remove-actions">
                  {confirmRemove && <Button variant="ghost" size="sm" disabled={draft.deleting} onClick={() => setConfirmRemove(false)}>Keep</Button>}
                  <Button variant={confirmRemove ? "destructive" : "outline"} size="sm" className={confirmRemove ? undefined : "text-destructive"} disabled={draft.deleting || draft.saving} onClick={() => confirmRemove ? void draft.remove() : setConfirmRemove(true)}>
                    {draft.deleting && <LoaderCircle className="animate-spin" />}
                    {draft.deleting ? "Removing…" : confirmRemove ? "Remove account" : "Remove…"}
                  </Button>
                </div>
              </div>
            </SettingsGroup>
          </SettingsSection>

          <div className="provider-save-bar" data-visible={draft.dirty || Boolean(draft.error) || Boolean(draft.savedAt) || undefined}>
            <p role={draft.error ? "alert" : "status"} className={draft.error ? "settings-error" : undefined}>
              {draft.error ?? (draft.dirty ? "You have unsaved changes." : draft.savedAt ? "Saved." : "")}
            </p>
            {draft.dirty && <Button variant="ghost" size="sm" disabled={draft.saving} onClick={draft.discard}>Discard</Button>}
            <Button size="sm" disabled={!draft.canSave} onClick={() => void draft.save()}>{draft.saving && <LoaderCircle className="animate-spin" />}Save changes</Button>
          </div>
        </>
      )}
    </div>
  )
}

function AttentionBanner({ account, readOnly, onSignIn }: { account: ProviderAccountResponse; readOnly: boolean; onSignIn(): void }) {
  const message = account.status === "INVALIDATED"
    ? "This account was signed out. Sign in again to keep using it in chats."
    : account.status === "ERROR"
      ? account.lastError || "Sign-in failed."
      : account.status === "DISCONNECTED"
        ? "This account isn't signed in yet, so chats can't use it."
        : account.status === "AUTHENTICATING"
          ? "Sign-in was started but hasn't finished."
          : null
  if (!message) return null
  const tone = account.status === "ERROR" ? "destructive" : account.status === "DISCONNECTED" ? "muted" : "warning"
  return (
    <div className="provider-attention" data-tone={tone} role={account.status === "ERROR" ? "alert" : undefined}>
      <AlertTriangle className="size-4" />
      <p>{message}</p>
      {!readOnly && <Button size="sm" onClick={onSignIn}><LogIn />{account.status === "AUTHENTICATING" ? "Continue sign-in" : "Sign in"}</Button>}
    </div>
  )
}
