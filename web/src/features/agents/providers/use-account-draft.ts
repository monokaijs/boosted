import { useHostServices } from "@/lib/host-context";
import { useCallback, useEffect, useMemo, useRef, useState } from "react"
import {
  apiClient as defaultApiClient,
  type ProviderAccountResponse,
  type ProviderDefinitionResponse,
} from "@/features/agents/lib/api-client"
import {
  composerReasoningEffortValue,
  defaultRuntimeDefaultValue,
  formatJson,
  parseJsonRecord,
  providerHomeKey,
  readCodexHomeValue,
  readCodexPersonalityValue,
  readComposerAccessMode,
  readComposerReasoningEffort,
  readComposerServiceTier,
  readDefaultCodexHomeValue,
  readError,
  readRecordString,
  readSharedCodexHomeValue,
  withoutRecordKeys,
} from "@/features/agents/lib/session"
import type { ChatComposerAccessMode, ChatComposerReasoningEffort, ChatComposerServiceTier } from "@/features/agents/types/session"

export type AccountDraftValues = {
  displayName: string
  personality: "friendly" | "pragmatic"
  home: string
  model: string
  permissionMode: ChatComposerAccessMode
  reasoningEffort: ChatComposerReasoningEffort | ""
  serviceTier: ChatComposerServiceTier
  settingsJson: string
  runtimeDefaultsJson: string
}

export function accountFieldSupport(provider: ProviderDefinitionResponse) {
  const runtime = (key: string) => provider.runtimeFields.some((field) => field.key === key)
  return {
    model: provider.capabilities.includes("models") && runtime("model"),
    permissionMode: runtime("permissionMode"),
    reasoningEffort: runtime("reasoningEffort"),
    serviceTier: runtime("serviceTier"),
    personality: provider.accountFields.some((field) => field.key === "personality"),
    home: provider.accountFields.some((field) => field.key === "codexHome" || field.key === "claudeHome"),
  }
}

function readDraft(account: ProviderAccountResponse, provider: ProviderDefinitionResponse): AccountDraftValues {
  const support = accountFieldSupport(provider)
  const structuredRuntimeKeys = (["model", "permissionMode", "reasoningEffort", "serviceTier"] as const).filter((key) => support[key])
  const savedEffort = readRecordString(account.runtimeDefaults, "reasoningEffort")
  return {
    displayName: account.displayName,
    personality: readCodexPersonalityValue(account.settings),
    home: readCodexHomeValue(account, provider),
    model: readRecordString(account.runtimeDefaults, "model") || defaultRuntimeDefaultValue(provider.id, "model"),
    permissionMode: readComposerAccessMode(readRecordString(account.runtimeDefaults, "permissionMode") || defaultRuntimeDefaultValue(provider.id, "permissionMode")),
    reasoningEffort: savedEffort ? readComposerReasoningEffort(savedEffort) : "",
    serviceTier: readComposerServiceTier(readRecordString(account.runtimeDefaults, "serviceTier") || defaultRuntimeDefaultValue(provider.id, "serviceTier")),
    settingsJson: formatJson(withoutRecordKeys(account.settings, ["codexHome", "claudeHome", "personality"])),
    runtimeDefaultsJson: formatJson(withoutRecordKeys(account.runtimeDefaults, [...structuredRuntimeKeys])),
  }
}

/** Editable copy of an account's settings that tracks unsaved changes. */
export function useAccountDraft(
  account: ProviderAccountResponse,
  provider: ProviderDefinitionResponse,
  onAccountChange: (account: ProviderAccountResponse) => void,
  onAccountDelete: (accountId: string) => void,
) {
  const host = useHostServices();
  const apiClient = host?.apiClient ?? defaultApiClient;
  const support = useMemo(() => accountFieldSupport(provider), [provider])
  const [values, setValues] = useState(() => readDraft(account, provider))
  const [baseline, setBaseline] = useState(values)
  const [saving, setSaving] = useState(false)
  const [deleting, setDeleting] = useState(false)
  const [error, setError] = useState<string | null>(null)
  const [savedAt, setSavedAt] = useState<number | null>(null)
  const dirty = useMemo(() => (Object.keys(values) as (keyof AccountDraftValues)[]).some((key) => values[key] !== baseline[key]), [values, baseline])
  const dirtyRef = useRef(dirty)
  dirtyRef.current = dirty
  const loadedIdRef = useRef(account.id)

  // Follow server-side changes (sign-in renaming the account, for example) unless the user is mid-edit.
  useEffect(() => {
    if (loadedIdRef.current === account.id && dirtyRef.current) return
    loadedIdRef.current = account.id
    const next = readDraft(account, provider)
    setValues(next)
    setBaseline(next)
  }, [account, provider])

  const set = useCallback(<K extends keyof AccountDraftValues>(key: K, value: AccountDraftValues[K]) => {
    setValues((current) => ({ ...current, [key]: value }))
    setSavedAt(null)
  }, [])

  function buildPatch() {
    const settings = parseJsonRecord(values.settingsJson, "Additional settings") as ProviderAccountResponse["settings"]
    const runtimeDefaults = parseJsonRecord(values.runtimeDefaultsJson, "Additional runtime defaults") as ProviderAccountResponse["runtimeDefaults"]
    const home = values.home.trim()
    if (home && home === readSharedCodexHomeValue(provider)) {
      throw new Error("Choose a separate provider home for this account.")
    }
    const homeKey = providerHomeKey(provider.id)
    if (home && home !== readDefaultCodexHomeValue(account, provider)) settings[homeKey] = home
    else delete settings[homeKey]
    if (support.personality) settings.personality = values.personality
    if (support.model) {
      if (values.model) runtimeDefaults.model = values.model
      else delete runtimeDefaults.model
    }
    if (support.permissionMode) runtimeDefaults.permissionMode = values.permissionMode
    if (support.reasoningEffort) {
      if (values.reasoningEffort) runtimeDefaults.reasoningEffort = composerReasoningEffortValue(values.reasoningEffort)
      else delete runtimeDefaults.reasoningEffort
    }
    if (support.serviceTier) runtimeDefaults.serviceTier = values.serviceTier
    return { displayName: values.displayName.trim(), runtimeDefaults, settings }
  }

  async function save() {
    setSaving(true)
    setError(null)
    try {
      const updated = await apiClient.providerAccounts.update(account.id, buildPatch())
      const next = readDraft(updated, provider)
      setValues(next)
      setBaseline(next)
      dirtyRef.current = false
      onAccountChange(updated)
      setSavedAt(Date.now())
      return true
    } catch (cause) {
      setError(readError(cause))
      return false
    } finally {
      setSaving(false)
    }
  }

  function discard() {
    setValues(baseline)
    setError(null)
  }

  async function remove() {
    setDeleting(true)
    setError(null)
    try {
      await apiClient.providerAccounts.delete(account.id)
      onAccountDelete(account.id)
    } catch (cause) {
      setError(readError(cause))
      setDeleting(false)
    }
  }

  return { values, set, support, dirty, saving, deleting, error, savedAt, save, discard, remove, canSave: dirty && Boolean(values.displayName.trim()) && !saving && !deleting }
}

export type AccountDraft = ReturnType<typeof useAccountDraft>
