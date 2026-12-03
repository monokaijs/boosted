import { useHostBindings } from "@/lib/use-host-bindings";
import { MachineOrigin } from "@/components/machine-origin";
import { useEffect, useRef, useState } from "react"
import { ArrowLeft, Check, ChevronRight, Copy, ExternalLink, KeyRound, LoaderCircle, LogIn, MonitorSmartphone, RotateCcw } from "lucide-react"
import { Button } from "@/components/ui/button"
import { Dialog, DialogContent, DialogDescription, DialogFooter, DialogHeader, DialogTitle } from "@/components/ui/dialog"
import { Input } from "@/components/ui/input"
import { ProviderGlyph } from "@/features/agents/components/session/provider-icons"
import { type AccountAuthMode, type ProviderAccountResponse, type ProviderDefinitionResponse } from "@/features/agents/lib/api-client";
import { readError, readRecordString } from "@/features/agents/lib/session"
import { cn } from "@/lib/utils"
import { useAccountSignIn } from "./use-account-sign-in"

type Step = "provider" | "method" | "signin" | "done"

type MethodOption = { mode: AccountAuthMode; title: string; description: string; icon: typeof LogIn }

const providerBlurbs: Record<string, string> = {
  codex: "Use a ChatGPT plan. You confirm with a one-time code.",
  claude: "Use a Claude Pro or Max plan, or an Anthropic API key.",
}

export function authMethods(provider: ProviderDefinitionResponse): MethodOption[] {
  const modes = provider.authModes?.map((entry) => entry.mode) ?? (provider.id === "claude" ? ["web", "apiKey"] : ["device"])
  return modes.map((mode) => {
    if (mode === "web") return { mode, title: "Claude subscription", description: "Sign in with your Claude account in the browser.", icon: LogIn }
    if (mode === "apiKey") return { mode, title: "Anthropic API key", description: "Pay as you go with a key from console.anthropic.com.", icon: KeyRound }
    return { mode, title: "ChatGPT sign-in", description: "Enter a one-time code on the OpenAI sign-in page.", icon: MonitorSmartphone }
  })
}

/**
 * Guided flow for adding an account or signing an existing one back in.
 * An account created here and never connected is removed again on cancel.
 */
export function ConnectAccountDialog({
  open,
  reconnectAccountId,
  startProviderId,
  providers,
  accounts,
  onOpenChange,
  onAccountCreated,
  onAccountChange,
  onAccountDelete,
  onConnected,
  onConfigure,
}: {
  open: boolean
  reconnectAccountId?: string | null
  startProviderId?: string | null
  providers: ProviderDefinitionResponse[]
  accounts: ProviderAccountResponse[]
  onOpenChange(open: boolean): void
  onAccountCreated(account: ProviderAccountResponse): void
  onAccountChange(account: ProviderAccountResponse): void
  onAccountDelete(id: string): void
  onConnected(account: ProviderAccountResponse): void | Promise<void>
  onConfigure(id: string): void
}) {
  const { apiClient } = useHostBindings();
  const [step, setStep] = useState<Step>("provider")
  const [providerId, setProviderId] = useState<string | null>(null)
  const [method, setMethod] = useState<AccountAuthMode | null>(null)
  const [apiKey, setApiKey] = useState("")
  const [accountId, setAccountId] = useState<string | null>(null)
  const [creating, setCreating] = useState(false)
  const [createError, setCreateError] = useState<string | null>(null)
  const [name, setName] = useState("")
  const [finishing, setFinishing] = useState(false)
  // Our own copy, so a list refetch that races account creation can't lose the account mid-flow.
  const [localAccount, setLocalAccount] = useState<ProviderAccountResponse | null>(null)
  const createdIdRef = useRef<string | null>(null)
  const sessionRef = useRef<string | null>(null)

  const provider = providers.find((entry) => entry.id === providerId) ?? null
  const account = accounts.find((entry) => entry.id === accountId) ?? (localAccount?.id === accountId ? localAccount : null)
  const trackAccount = (next: ProviderAccountResponse) => {
    setLocalAccount(next)
    onAccountChange(next)
  }
  const methods = provider ? authMethods(provider) : []
  const reconnecting = Boolean(reconnectAccountId)

  const signIn = useAccountSignIn(account, trackAccount, async (connected) => {
    setName(connected.displayName)
    setStep("done")
    await onConnected(connected)
  })

  // Keep the editable name in step with the server, which renames new accounts to their email once connected.
  useEffect(() => {
    if (step === "done" && account && !name) setName(account.displayName)
  }, [step, account, name])

  useEffect(() => {
    if (!open) {
      sessionRef.current = null
      return
    }
    const key = reconnectAccountId ?? `new:${startProviderId ?? ""}`
    if (sessionRef.current === key) return
    sessionRef.current = key
    createdIdRef.current = null
    signIn.reset()
    setApiKey("")
    setName("")
    setCreateError(null)
    const existing = reconnectAccountId ? accounts.find((entry) => entry.id === reconnectAccountId) : null
    const existingProvider = existing ? providers.find((entry) => entry.id === existing.providerId) : null
    if (existing && existingProvider) {
      const options = authMethods(existingProvider)
      setProviderId(existingProvider.id)
      setAccountId(existing.id)
      const preferred = options.find((option) => option.mode === existing.lastAuthMode)?.mode ?? options[0]?.mode ?? null
      setMethod(preferred)
      if (existing.status === "AUTHENTICATING") setStep("signin")
      else if (options.length > 1) setStep("method")
      else {
        setStep("signin")
        void signIn.start(existing, existingProvider.id === "claude" && preferred ? { mode: preferred } : undefined)
      }
      return
    }
    setAccountId(null)
    setMethod(null)
    const preset = providers.find((entry) => entry.id === startProviderId) ?? (providers.length === 1 ? providers[0] : null)
    if (preset) pickProvider(preset)
    else { setProviderId(null); setStep("provider") }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [open, reconnectAccountId, startProviderId])

  function choosePrep(next: ProviderDefinitionResponse) {
    const options = authMethods(next)
    setProviderId(next.id)
    setMethod(options[0]?.mode ?? null)
    setStep(options.length > 1 ? "method" : "provider")
    return options
  }

  async function begin(target: ProviderDefinitionResponse, mode: AccountAuthMode | null, existing: ProviderAccountResponse | null) {
    setCreateError(null)
    let current = existing
    if (current && current.providerId !== target.id && createdIdRef.current === current.id) {
      // The user went back and picked another provider: drop the account made for the first one.
      const stale = current.id
      createdIdRef.current = null
      current = null
      setAccountId(null)
      onAccountDelete(stale)
      void apiClient.providerAccounts.delete(stale).catch(() => undefined)
    }
    if (!current) {
      setCreating(true)
      try {
        current = await apiClient.providerAccounts.create({ providerId: target.id })
        createdIdRef.current = current.id
        setLocalAccount(current)
        setAccountId(current.id)
        onAccountCreated(current)
      } catch (cause) {
        setCreateError(readError(cause))
        return
      } finally {
        setCreating(false)
      }
    }
    setStep("signin")
    const request = target.id === "claude" && mode ? { mode, ...(mode === "apiKey" ? { apiKey: apiKey.trim() } : {}) } : undefined
    await signIn.start(current, request)
  }

  function pickProvider(next: ProviderDefinitionResponse) {
    const options = choosePrep(next)
    if (options.length <= 1) void begin(next, options[0]?.mode ?? null, null)
  }

  async function close() {
    const created = createdIdRef.current
    const current = created ? accounts.find((entry) => entry.id === created) : null
    createdIdRef.current = null
    setAccountId(null)
    onOpenChange(false)
    if (created && current?.status !== "CONNECTED") {
      onAccountDelete(created)
      try { await apiClient.providerAccounts.delete(created) } catch { /* Already gone or still in use; the list refresh will show it. */ }
    }
  }

  async function finish(configure: boolean) {
    if (account && name.trim() && name.trim() !== account.displayName) {
      setFinishing(true)
      try {
        trackAccount(await apiClient.providerAccounts.update(account.id, { displayName: name.trim() }))
      } catch {
        // The rename is a convenience; the account is connected either way.
      } finally {
        setFinishing(false)
      }
    }
    createdIdRef.current = null
    setAccountId(null)
    onOpenChange(false)
    if (configure && account) onConfigure(account.id)
  }

  const title = step === "done"
    ? "Account connected"
    : reconnecting && account ? `Sign in to ${account.displayName}` : step === "provider" ? "Connect an account" : `Connect ${provider?.label ?? "account"}`

  return (
    <Dialog open={open} onOpenChange={(next) => { if (!next) void close(); else onOpenChange(true) }}>
      <DialogContent className="provider-connect-dialog max-w-md" onInteractOutside={(event) => { if (step === "signin") event.preventDefault() }}>
        <DialogHeader>
          {step !== "provider" && provider && <div className="provider-connect-hero"><ProviderGlyph icon={provider.icon} size="lg" /></div>}
          <DialogTitle>{title}</DialogTitle>
          <DialogDescription>
            {step === "provider" && "Choose the service whose plan Boosted should use for coding chats."}
            {step === "method" && "How do you want to sign in?"}
            {step === "signin" && (signIn.error ? "Sign-in didn't finish." : "Finish signing in to continue.")}
            {step === "done" && "This account is ready for new chats."}
          </DialogDescription>
        </DialogHeader>

        {step === "provider" && (
          <div className="provider-choice-list">
            {providers.map((entry) => {
              const connected = accounts.filter((item) => item.providerId === entry.id && item.status === "CONNECTED").length
              return (
                <button key={entry.id} type="button" className="provider-choice" disabled={creating} onClick={() => pickProvider(entry)}>
                  <ProviderGlyph icon={entry.icon} />
                  <span className="provider-choice-copy">
                    <strong>{entry.label}</strong>
                    <small>{providerBlurbs[entry.id] ?? "Connect an account."}</small>
                    {connected > 0 && <small className="provider-choice-meta">{connected} connected</small>}
                  </span>
                  {creating && providerId === entry.id ? <LoaderCircle className="size-4 animate-spin" /> : <ChevronRight className="size-4 text-muted-foreground" />}
                </button>
              )
            })}
          </div>
        )}

        {step === "method" && provider && (
          <form className="grid gap-3" onSubmit={(event) => { event.preventDefault(); void begin(provider, method, account) }}>
            <div className="provider-method-list" role="radiogroup" aria-label="Sign-in method">
              {methods.map((option) => (
                <label key={option.mode} className={cn("provider-method", method === option.mode && "is-selected")}>
                  <input type="radio" name="provider-sign-in-method" value={option.mode} checked={method === option.mode} onChange={() => setMethod(option.mode)} />
                  <option.icon className="size-4" />
                  <span><strong>{option.title}</strong><small>{option.description}</small></span>
                </label>
              ))}
            </div>
            {method === "apiKey" && (
              <label className="provider-field">
                <span>API key</span>
                <Input aria-label="API key" autoFocus type="password" autoComplete="off" spellCheck={false} placeholder="sk-ant-…" value={apiKey} onChange={(event) => setApiKey(event.target.value)} />
                <small>Stored only in this account's private folder on the Boosted machine.</small>
              </label>
            )}
            {createError && <p role="alert" className="provider-inline-error">{createError}</p>}
            <DialogFooter>
              {!reconnecting && providers.length > 1 && <Button type="button" variant="ghost" className="mr-auto" onClick={() => setStep("provider")}><ArrowLeft />Back</Button>}
              <Button type="button" variant="ghost" onClick={() => void close()}>Cancel</Button>
              <Button type="submit" disabled={!method || creating || (method === "apiKey" && !apiKey.trim())}>
                {creating && <LoaderCircle className="animate-spin" />}
                {method === "apiKey" ? "Save key" : "Continue"}
              </Button>
            </DialogFooter>
          </form>
        )}

        {step === "provider" && createError && <p role="alert" className="provider-inline-error">{createError}</p>}

        {step === "signin" && (
          <>
            <SignInProgress providerId={provider?.id ?? ""} signIn={signIn} creating={creating} />
            <DialogFooter>
              {signIn.error && provider && (
                <>
                  {methods.length > 1 && <Button type="button" variant="ghost" className="mr-auto" onClick={() => { signIn.reset(); setStep("method") }}><ArrowLeft />Change method</Button>}
                  <Button type="button" variant="ghost" onClick={() => void close()}>Cancel</Button>
                  <Button type="button" onClick={() => void begin(provider, method, account)}><RotateCcw />Try again</Button>
                </>
              )}
              {!signIn.error && <Button type="button" variant="ghost" onClick={() => void close()}>Cancel</Button>}
            </DialogFooter>
          </>
        )}

        {step === "done" && account && (
          <form className="grid gap-4" onSubmit={(event) => { event.preventDefault(); void finish(false) }}>
            <div className="provider-connected-summary">
              <span className="provider-connected-check"><Check className="size-4" /></span>
              <span>
                <strong>{readRecordString(account.authState, "email") || account.displayName}</strong>
                <small>{[provider?.label, planLabel(account)].filter(Boolean).join(" · ")}</small>
              </span>
            </div>
            <label className="provider-field">
              <span>Account name</span>
              <Input aria-label="Account name" value={name} onChange={(event) => setName(event.target.value)} placeholder="Work, Personal…" />
              <small>Shown when you pick an account for a chat.</small>
            </label>
            <DialogFooter>
              <Button type="button" variant="ghost" disabled={finishing} onClick={() => void finish(true)}>Set chat defaults</Button>
              <Button type="submit" disabled={finishing}>{finishing && <LoaderCircle className="animate-spin" />}Done</Button>
            </DialogFooter>
          </form>
        )}
      </DialogContent>
    </Dialog>
  )
}

function SignInProgress({ providerId, signIn, creating }: { providerId: string; signIn: ReturnType<typeof useAccountSignIn>; creating: boolean }) {
  if (signIn.error) {
    return <div role="alert" className="provider-signin-error">{signIn.error}</div>
  }
  if (signIn.deviceLogin) {
    return <DeviceCode userCode={signIn.deviceLogin.userCode} verificationUrl={signIn.deviceLogin.verificationUrl} />
  }
  if (creating || signIn.starting) {
    return <div className="provider-signin-wait" role="status"><LoaderCircle className="size-4 animate-spin" />Starting sign-in…</div>
  }
  if (signIn.waiting && providerId === "claude") {
    return (
      <div className="provider-signin-wait" role="status">
        <LoaderCircle className="size-4 animate-spin" />
        <span>A Claude sign-in window opened in the browser on the computer running Boosted <MachineOrigin />. Finish signing in there; this updates on its own.</span>
      </div>
    )
  }
  return <div className="provider-signin-wait" role="status"><LoaderCircle className="size-4 animate-spin" />{signIn.message ?? "Waiting for sign-in…"}</div>
}

export function DeviceCode({ userCode, verificationUrl }: { userCode: string; verificationUrl: string }) {
  const [copied, setCopied] = useState(false)
  const copy = async () => {
    try {
      await navigator.clipboard.writeText(userCode)
      setCopied(true)
      window.setTimeout(() => setCopied(false), 1600)
    } catch {
      // Clipboard access can be denied; the code stays selectable.
    }
  }
  let host = verificationUrl
  try { host = new URL(verificationUrl).host } catch { /* show the raw value */ }
  return (
    <div className="provider-device-code">
      <ol>
        <li>
          <span>Copy your one-time code</span>
          <div className="provider-device-code-value">
            <code aria-label="One-time code">{userCode}</code>
            <Button type="button" variant="outline" size="sm" onClick={() => void copy()}>{copied ? <Check /> : <Copy />}{copied ? "Copied" : "Copy"}</Button>
          </div>
        </li>
        <li>
          <span>Paste it on the sign-in page</span>
          <Button asChild variant="default" size="sm" className="w-fit">
            <a href={verificationUrl} target="_blank" rel="noopener noreferrer" onClick={() => void copy()}>Open {host}<ExternalLink /></a>
          </Button>
        </li>
      </ol>
      <p className="provider-signin-wait" role="status"><LoaderCircle className="size-4 animate-spin" />Waiting for you to finish signing in…</p>
    </div>
  )
}

export function planLabel(account: ProviderAccountResponse) {
  const plan = readRecordString(account.authState, "planType")
  if (plan) return `${plan.charAt(0).toUpperCase()}${plan.slice(1)} plan`
  if (readRecordString(account.authState, "type") === "apiKey" || account.lastAuthMode === "apiKey") return "API key"
  return ""
}
