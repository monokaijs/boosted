import { act, cleanup, fireEvent, render as renderReact, screen } from "@testing-library/react"
import { QueryClient, QueryClientProvider } from "@tanstack/react-query"
import type { ReactNode } from "react"
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest"
import type { AssistantState } from "@/features/agents/types/assistant"
import type { SessionShellState } from "./session-shell"

const apiMock = vi.hoisted(() => ({ read: vi.fn(), send: vi.fn(), stop: vi.fn(), accounts: vi.fn() }))
const renderWork = vi.hoisted(() => ({ markdown: vi.fn(), profile: vi.fn() }))
vi.mock("@/features/agents/lib/api-client", () => ({ apiClient: { assistant: { read: apiMock.read, send: apiMock.send, stop: apiMock.stop }, providerAccounts: { list: apiMock.accounts } } }))
vi.mock("./assistant-profile-panel", () => ({ AssistantProfilePanel: () => { renderWork.profile(); return null } }))
vi.mock("./chat-markdown", () => ({ MarkdownContent: ({ content }: { content: string }) => { renderWork.markdown(content); return <p>{content}</p> } }))

import { AssistantPage } from "./assistant-page"

const initial: AssistantState = {
  id: "pock", createdAt: "2026-10-02T00:00:00.000Z", updatedAt: "2026-10-02T00:00:01.000Z",
  profile: { name: "Pock", personality: "Concise." }, status: "idle", accountId: "account", error: null,
  messages: [{ id: "first", role: "assistant", content: "Hello", createdAt: "2026-10-02T00:00:01.000Z" }],
}
const shell: SessionShellState = {
  agents: [initial], chatAccounts: [], chats: [], recentWorkspaces: [],
  updateAgent: vi.fn(), selectAgent: vi.fn(), openCreateAgent: vi.fn(), createAgent: vi.fn(),
  selectManagementView: vi.fn(), selectNavigationView: vi.fn(), openSidebarChat: vi.fn(),
}
let queryClient: QueryClient
function render(ui: ReactNode) {
  return renderReact(<QueryClientProvider client={queryClient}>{ui}</QueryClientProvider>)
}
let onResize: () => void
const disconnect = vi.fn()
beforeEach(() => {
  queryClient = new QueryClient({ defaultOptions: { queries: { retry: false } } })
  vi.clearAllMocks()
  window.sessionStorage.clear()
  apiMock.read.mockResolvedValue(initial)
  apiMock.accounts.mockResolvedValue([{ id: "account", providerId: "codex", status: "CONNECTED" }])
  apiMock.send.mockResolvedValue({ ...initial, updatedAt: "2026-10-02T00:00:03.000Z" })
  vi.stubGlobal("ResizeObserver", class {
    constructor(callback: () => void) { onResize = callback }
    observe() {}
    disconnect = disconnect
  })
})
afterEach(() => { cleanup(); queryClient.clear(); vi.unstubAllGlobals(); vi.restoreAllMocks() })

async function renderConversation() {
  const result = render(<AssistantPage shell={shell} agentId="pock" />)
  await screen.findByText("Hello")
  const scroller = result.container.querySelector(".assistant-conversation-scroll") as HTMLElement
  Object.defineProperty(scroller, "scrollHeight", { configurable: true, value: 1000 })
  Object.defineProperty(scroller, "clientHeight", { configurable: true, value: 400 })
  return { ...result, scroller }
}

it("enables the agent composer with only a connected Claude account", async () => {
  apiMock.accounts.mockResolvedValue([{ id: "claude-account", providerId: "claude", status: "CONNECTED" }])
  await renderConversation()
  fireEvent.change(screen.getByRole("textbox", { name: "Message Pock" }), { target: { value: "Hello Claude" } })
  expect(screen.getByRole("button", { name: "Send message" })).toBeEnabled()
})

it("reopens cached conversations with their draft and retryable outbox", async () => {
  apiMock.send.mockRejectedValueOnce(new Error("Offline"))
  const first = await renderConversation()
  const input = screen.getByRole("textbox", { name: "Message Pock" })
  fireEvent.change(input, { target: { value: "Send this" } })
  fireEvent.keyDown(input, { key: "Enter" })
  await screen.findByText("Not sent")
  fireEvent.change(input, { target: { value: "Next draft" } })
  first.unmount()
  await renderConversation()
  expect(screen.getByRole("textbox", { name: "Message Pock" })).toHaveValue("Next draft")
  expect(apiMock.read).toHaveBeenCalledTimes(1)
  expect(apiMock.accounts).toHaveBeenCalledTimes(1)
  fireEvent.click(screen.getByRole("button", { name: "Retry" }))
  await act(async () => { await Promise.resolve() })
  expect(apiMock.send).toHaveBeenCalledTimes(2)
  expect(apiMock.send.mock.calls[1][1]).toEqual(apiMock.send.mock.calls[0][1])
})

it("keeps typing independent of the conversation history and profile", async () => {
  apiMock.read.mockResolvedValue({ ...initial, messages: Array.from({ length: 150 }, (_, index) => ({
    id: `history-${index}`, role: "assistant", content: `Reply ${index}`, createdAt: initial.createdAt,
  })) })
  const { unmount } = render(<AssistantPage shell={shell} agentId="pock" />)
  await screen.findByText("Reply 149")
  const input = screen.getByRole("textbox", { name: "Message Pock" })
  const markdownRenders = renderWork.markdown.mock.calls.length
  const profileRenders = renderWork.profile.mock.calls.length
  for (let index = 1; index <= 10; index++) fireEvent.change(input, { target: { value: "x".repeat(index) } })
  expect(input).toHaveValue("xxxxxxxxxx")
  expect(screen.getByRole("button", { name: "Send message" })).toBeEnabled()
  expect(renderWork.markdown).toHaveBeenCalledTimes(markdownRenders)
  expect(renderWork.profile).toHaveBeenCalledTimes(profileRenders)
  expect(apiMock.send).not.toHaveBeenCalled()
  unmount()
})

it("preserves the next draft through streamed replies, send failures, and retries", async () => {
  apiMock.send.mockRejectedValueOnce(new Error("Offline"))
  await renderConversation()
  const input = screen.getByRole("textbox", { name: "Message Pock" })
  fireEvent.change(input, { target: { value: "First message" } })
  fireEvent.keyDown(input, { key: "Enter" })
  expect(input).toHaveValue("")
  fireEvent.change(input, { target: { value: "Next draft" } })
  await screen.findByText("Not sent")
  act(() => window.dispatchEvent(new CustomEvent("boosted:assistant-updated", { detail: {
    ...initial, updatedAt: "2026-10-02T00:00:02.000Z",
    messages: [...initial.messages, { id: "reply", role: "assistant", content: "Live reply", createdAt: "2026-10-02T00:00:02.000Z" }],
  } })))
  expect(input).toHaveValue("Next draft")
  await act(async () => fireEvent.click(screen.getByRole("button", { name: "Retry" })))
  expect(apiMock.send).toHaveBeenCalledTimes(2)
  expect(apiMock.send.mock.calls[1][1]).toEqual(apiMock.send.mock.calls[0][1])
  expect(input).toHaveValue("Next draft")
})

it("shows only dots for runtime activity and clears them after sending or stopping", async () => {
  apiMock.read.mockResolvedValue({ ...initial, status: "running", activity: "thinking" })
  const { scroller } = await renderConversation()
  expect(screen.getByRole("status", { name: "Pock is typing" })).toHaveTextContent(/^•••$/)

  let revision = 1
  const update = (activity: AssistantState["activity"], status: AssistantState["status"] = "running") => {
    act(() => window.dispatchEvent(new CustomEvent("boosted:assistant-updated", { detail: {
      ...initial, status, activity, updatedAt: `2026-10-02T00:00:0${++revision}.000Z`,
    } })))
  }
  update("working")
  expect(screen.getByRole("status", { name: "Pock is typing" })).toHaveTextContent(/^•••$/)
  expect(scroller.scrollTop).toBe(1000)
  update("responding")
  expect(screen.getByRole("status", { name: "Pock is typing" })).toHaveTextContent(/^•••$/)
  update(null)
  expect(screen.queryByRole("status")).not.toBeInTheDocument()
  update("thinking")
  update(null, "idle")
  expect(screen.queryByRole("status")).not.toBeInTheDocument()
})

describe("agent conversation scrolling", () => {
  it("follows replies and keyboard resizing inside the transcript without scrolling ancestors", async () => {
    const scrollIntoView = vi.spyOn(HTMLElement.prototype, "scrollIntoView")
    const { scroller, unmount } = await renderConversation()
    act(() => window.dispatchEvent(new CustomEvent("boosted:assistant-updated", { detail: {
      ...initial, updatedAt: "2026-10-02T00:00:02.000Z",
      messages: [...initial.messages, { id: "reply", role: "assistant", content: "New reply", createdAt: "2026-10-02T00:00:02.000Z" }],
    } })))
    expect(screen.getByText("New reply")).toBeInTheDocument()
    expect(scroller.scrollTop).toBe(1000)
    scroller.scrollTop = 600
    Object.defineProperty(scroller, "clientHeight", { configurable: true, value: 200 })
    act(() => onResize())
    expect(scroller.scrollTop).toBe(1000)
    expect(scrollIntoView).not.toHaveBeenCalled()
    unmount()
    expect(disconnect).toHaveBeenCalledOnce()
  })

  it("preserves the reader's position when the keyboard resizes older messages", async () => {
    const { scroller } = await renderConversation()
    scroller.scrollTop = 100
    fireEvent.scroll(scroller)
    act(() => onResize())
    expect(scroller.scrollTop).toBe(100)
    act(() => window.dispatchEvent(new CustomEvent("boosted:assistant-updated", { detail: { ...initial, updatedAt: "2026-10-02T00:00:02.000Z" } })))
    expect(scroller.scrollTop).toBe(100)
  })

  it("refocuses the composer after sending without asking the browser to pan the page", async () => {
    await renderConversation()
    const input = screen.getByRole("textbox", { name: "Message Pock" })
    const focus = vi.spyOn(input, "focus")
    fireEvent.change(input, { target: { value: "Keep going" } })
    await act(async () => fireEvent.submit(input.closest("form")!))
    expect(apiMock.send).toHaveBeenCalledWith("pock", expect.objectContaining({ content: "Keep going" }))
    expect(focus).toHaveBeenCalledWith({ preventScroll: true })
  })
})

it("hides tool-only history and live tool updates without changing the stored state", async () => {
  const messages: AssistantState["messages"] = [
    { id: "command", role: "assistant", content: "", createdAt: initial.createdAt, actions: [{ id: "command-action", tool: "commandExecution", arguments: { command: "secret command" }, result: "Hidden failure", status: "failed" }] },
    { id: "edit", role: "assistant", content: " \n ", createdAt: initial.createdAt, actions: [{ id: "edit-action", tool: "fileChange", arguments: {}, status: "completed" }] },
  ]
  const state = { ...initial, messages }
  apiMock.read.mockResolvedValue(state)
  const { container } = render(<AssistantPage shell={shell} agentId="pock" />)
  await screen.findByText("What should we work on?")
  expect(container.querySelector("article, time, details, pre, .assistant-tool-panel")).toBeNull()
  expect(screen.queryByRole("button", { name: /tools?|New chat/ })).not.toBeInTheDocument()
  expect(queryClient.getQueryData<AssistantState>(["assistant-state", "pock"])?.messages).toBe(state.messages)
  act(() => window.dispatchEvent(new CustomEvent("boosted:assistant-updated", { detail: {
    ...state, updatedAt: "2026-10-02T00:00:04.000Z", messages: [...messages,
      { id: "avatar", role: "assistant", content: "", createdAt: initial.createdAt, actions: [{ id: "avatar-action", tool: "generate_avatar", arguments: {}, status: "running" }] },
    ],
  } })))
  expect(container.querySelector("article, time, details, pre, .assistant-tool-panel")).toBeNull()
  expect(screen.queryByText("Hidden failure")).not.toBeInTheDocument()
})

it("preserves normal messages, attachments and delivery while hiding mixed tool receipts", async () => {
  const actions: NonNullable<AssistantState["messages"][number]["actions"]> = [
    { id: "read", tool: "read_chat", arguments: {}, status: "completed", chatId: "existing-chat" },
    { id: "send", tool: "send_message", arguments: {}, status: "completed", chatId: "existing-chat" },
    { id: "command", tool: "commandExecution", arguments: {}, status: "failed", result: "Hidden failure" },
  ]
  const messages: AssistantState["messages"] = [
    ...initial.messages,
    { id: "sent", role: "user", content: "Please continue", createdAt: initial.createdAt, delivery: "handled" },
    { id: "receipt", role: "assistant", content: "", createdAt: initial.createdAt, actions },
    { id: "reply", role: "assistant", content: "Work continues", createdAt: initial.createdAt, actions },
    { id: "attachment", role: "assistant", content: "", createdAt: initial.createdAt, actions, attachments: [{ id: "file", kind: "file", name: "report.txt", mimeType: "text/plain", size: 1, dataUrl: "data:text/plain;base64,QQ==" }] },
  ]
  apiMock.read.mockResolvedValue({ ...initial, messages })
  const { container } = await renderConversation()
  expect(screen.getByText("Please continue")).toBeInTheDocument()
  expect(screen.getByText("Work continues")).toBeInTheDocument()
  expect(screen.getByText("report.txt")).toBeInTheDocument()
  expect(screen.getByText("Read")).toBeInTheDocument()
  expect(container.querySelectorAll("article")).toHaveLength(4)
  expect(container.querySelector("details, pre, .assistant-tool-panel")).toBeNull()
  expect(screen.queryByRole("button", { name: /tools?|New chat/ })).not.toBeInTheDocument()
  expect(messages[3].actions).toBe(actions)
  expect(queryClient.getQueryData<AssistantState>(["assistant-state", "pock"])?.messages).toBe(messages)
})

it("shows direct child-chat navigation only after creation or fork completes", async () => {
  const action = { id: "create", tool: "create_chat", arguments: {}, status: "running" as const }
  const receipt: AssistantState["messages"][number] = { id: "receipt", role: "assistant", content: "", createdAt: initial.createdAt, actions: [action] }
  apiMock.read.mockResolvedValue({ ...initial, messages: [...initial.messages, receipt] })
  const { container } = await renderConversation()
  expect(screen.queryByRole("button", { name: "New chat" })).not.toBeInTheDocument()
  act(() => window.dispatchEvent(new CustomEvent("boosted:assistant-updated", { detail: {
    ...initial, updatedAt: "2026-10-02T00:00:04.000Z", messages: [...initial.messages, { ...receipt, actions: [
      { ...action, status: "completed", chatId: "child" },
      { ...action, id: "fork", tool: "fork_chat", status: "completed", chatId: "forked-child" },
      { ...action, id: "read", tool: "read_chat", status: "completed", chatId: "existing" },
    ] }],
  } })))
  const links = screen.getAllByRole("button", { name: "New chat" })
  expect(links).toHaveLength(2)
  fireEvent.click(links[0])
  expect(shell.openSidebarChat).toHaveBeenCalledWith({ id: "child", title: "New chat" })
  fireEvent.click(links[1])
  expect(shell.openSidebarChat).toHaveBeenCalledWith({ id: "forked-child", title: "New chat" })
  expect(container.querySelector("details, pre, .assistant-tool-panel")).toBeNull()
  expect(screen.queryByRole("button", { name: /\d+ tools?/ })).not.toBeInTheDocument()
})

it("updates the actual spawned chat title and navigation in the agent transcript", async () => {
  apiMock.read.mockResolvedValue({ ...initial, messages: [...initial.messages, {
    id: "spawn", role: "assistant", content: "", createdAt: initial.createdAt,
    actions: [{ id: "create", tool: "create_chat", arguments: { title: "Requested title" }, status: "completed", chatId: "child" }],
  }] })
  const currentShell = { ...shell, chats: [{ id: "child", title: "Build search", status: "RUNNING" }] }
  const { rerender, container } = render(<AssistantPage shell={currentShell} agentId="pock" />)
  fireEvent.click(await screen.findByRole("button", { name: "Build search" }))
  expect(shell.openSidebarChat).toHaveBeenLastCalledWith({ id: "child", title: "Build search" })
  rerender(<QueryClientProvider client={queryClient}><AssistantPage shell={{ ...currentShell, chats: [{ ...currentShell.chats[0], title: "Search complete" }] }} agentId="pock" /></QueryClientProvider>)
  expect(screen.queryByRole("button", { name: "Build search" })).not.toBeInTheDocument()
  fireEvent.click(screen.getByRole("button", { name: "Search complete" }))
  expect(shell.openSidebarChat).toHaveBeenLastCalledWith({ id: "child", title: "Search complete" })
  expect(container.querySelector("details, pre, .assistant-tool-panel")).toBeNull()
})

it.each(["running", "queued", "group", "external"])("allows follow-ups with no Stop during %s work and protects only the in-flight send", async (kind) => {
  const working: AssistantState = { ...initial, status: kind === "queued" ? "idle" : "running", activity: "thinking",
    ...(kind === "group" ? { activeGroupId: "g" } : {}),
    ...(kind === "external" ? { activeExternalSession: { provider: "slack", chatName: "Team", id: "external" } } : {}),
    messages: [...initial.messages, { id: "waiting", role: "user", content: "Keep working", delivery: "queued", createdAt: initial.createdAt }],
  }
  apiMock.read.mockResolvedValue(working)
  let finish!: (next: AssistantState) => void
  apiMock.send.mockImplementationOnce(() => new Promise<AssistantState>((resolve) => { finish = resolve }))
  await renderConversation()
  const input = screen.getByRole("textbox", { name: "Message Pock" })
  expect(screen.queryByRole("button", { name: /stop/i })).not.toBeInTheDocument()
  fireEvent.change(input, { target: { value: "Also check accessibility" } })
  expect(screen.getByRole("button", { name: "Send message" })).toBeEnabled()
  fireEvent.click(screen.getByRole("button", { name: "Send message" }))
  await screen.findByText("Sending…")
  fireEvent.change(input, { target: { value: "Keep this next draft" } })
  expect(screen.getByRole("button", { name: "Send message" })).toBeDisabled()
  fireEvent.keyDown(input, { key: "Enter" })
  expect(input).toHaveValue("Keep this next draft")
  expect(apiMock.send).toHaveBeenCalledTimes(1)
  expect(apiMock.send).toHaveBeenCalledWith("pock", expect.objectContaining({ content: "Also check accessibility" }))
  await act(async () => finish({ ...working, updatedAt: "2026-10-02T00:00:05.000Z" }))
  expect(screen.getByRole("button", { name: "Send message" })).toBeEnabled()
  expect(screen.queryByRole("button", { name: /stop/i })).not.toBeInTheDocument()
  fireEvent.keyDown(input, { key: "Enter" })
  await act(async () => { await Promise.resolve() })
  expect(apiMock.send).toHaveBeenCalledTimes(2)
  expect(apiMock.stop).not.toHaveBeenCalled()
})
