import { useHostServices } from "@/lib/host-context";
import { useCallback, useEffect, useRef, useState } from "react"
import {
  apiClient as defaultApiClient,
  type AuthenticateProviderAccountRequest,
  type AuthenticateProviderAccountResponse,
  type ProviderAccountResponse,
} from "@/features/agents/lib/api-client"
import { readError } from "@/features/agents/lib/session"

const pollIntervalMs = 2000

/**
 * Starts a provider sign-in and follows it until the account connects or fails.
 * Polling pauses while the page is hidden and resumes immediately on return, so
 * finishing sign-in in another tab is picked up as soon as the user comes back.
 */
export function useAccountSignIn(
  account: ProviderAccountResponse | null | undefined,
  onAccountChange: (account: ProviderAccountResponse) => void,
  onConnected?: (account: ProviderAccountResponse) => void | Promise<void>,
) {
  const host = useHostServices();
  const apiClient = host?.apiClient ?? defaultApiClient;
  const [starting, setStarting] = useState(false)
  const [error, setError] = useState<string | null>(null)
  const [message, setMessage] = useState<string | null>(null)
  const attemptRef = useRef(0)
  const callbacks = useRef({ onAccountChange, onConnected })
  callbacks.current = { onAccountChange, onConnected }

  const accountId = account?.id
  const status = account?.status

  // Ignore a pending response once we move on to a different account. Gaining an id (a freshly
  // created account picking up the sign-in that was started for it) must not cancel that sign-in.
  useEffect(() => () => { if (accountId) attemptRef.current += 1 }, [accountId])

  const start = useCallback(async (target: ProviderAccountResponse, request?: AuthenticateProviderAccountRequest) => {
    const attempt = ++attemptRef.current
    setStarting(true)
    setError(null)
    setMessage(null)
    try {
      const response = await apiClient.providerAccounts.authenticate(target.id, request)
      if (attemptRef.current !== attempt) return null
      const updated = accountFromAuthResponse(target, response)
      callbacks.current.onAccountChange(updated)
      if (response.status === "ERROR") {
        setError(response.message ?? "Sign-in failed.")
      } else if (response.status === "CONNECTED") {
        await callbacks.current.onConnected?.(updated)
      } else {
        setMessage(response.message ?? null)
      }
      return updated
    } catch (cause) {
      if (attemptRef.current === attempt) setError(readError(cause))
      return null
    } finally {
      if (attemptRef.current === attempt) setStarting(false)
    }
  }, [])

  useEffect(() => {
    if (!accountId || status !== "AUTHENTICATING") return
    let cancelled = false
    let loading = false
    const poll = async () => {
      if (cancelled || loading || document.visibilityState !== "visible") return
      loading = true
      try {
        const refreshed = await apiClient.providerAccounts.get(accountId)
        if (cancelled || refreshed.status === "AUTHENTICATING") return
        callbacks.current.onAccountChange(refreshed)
        if (refreshed.status === "CONNECTED") {
          setError(null)
          await callbacks.current.onConnected?.(refreshed)
        } else if (refreshed.status === "ERROR") {
          setError(refreshed.lastError || "Sign-in failed.")
        } else {
          setError("Sign-in expired or was cancelled before it finished.")
        }
      } catch (cause) {
        if (!cancelled) setError(readError(cause))
      } finally {
        loading = false
      }
    }
    const onVisible = () => { void poll() }
    const interval = window.setInterval(onVisible, pollIntervalMs)
    document.addEventListener("visibilitychange", onVisible)
    window.addEventListener("focus", onVisible)
    return () => {
      cancelled = true
      window.clearInterval(interval)
      document.removeEventListener("visibilitychange", onVisible)
      window.removeEventListener("focus", onVisible)
    }
  }, [accountId, status])

  const reset = useCallback(() => {
    attemptRef.current += 1
    setStarting(false)
    setError(null)
    setMessage(null)
  }, [])

  return {
    start,
    reset,
    starting,
    error: error ?? (status === "ERROR" ? account?.lastError ?? null : null),
    message,
    waiting: status === "AUTHENTICATING",
    deviceLogin: status === "AUTHENTICATING" && account?.lastAuthMode === "device" && account.lastAuthUserCode && account.lastAuthUrl
      ? { userCode: account.lastAuthUserCode, verificationUrl: account.lastAuthUrl }
      : null,
  }
}

export type AccountSignIn = ReturnType<typeof useAccountSignIn>

export function accountFromAuthResponse(
  account: ProviderAccountResponse,
  response: AuthenticateProviderAccountResponse,
): ProviderAccountResponse {
  return {
    ...account,
    authState: response.authState ?? account.authState,
    lastAuthLoginId: response.loginId ?? null,
    lastAuthMode: response.authMode ?? null,
    lastAuthUrl: response.verificationUrl ?? response.authUrl ?? null,
    lastAuthUserCode: response.userCode ?? null,
    lastError: response.status === "ERROR" ? response.message ?? "Sign-in failed." : null,
    status: response.status,
  }
}
