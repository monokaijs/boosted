/// <reference types="node" />

import { act, cleanup, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { readFileSync } from "node:fs";
import { machinePreferenceKey, useAppStore } from "@/lib/store";
import { applyCodexEvent } from "@/lib/codex-chat-state";
import * as messageFormat from "@/lib/codex-message-format";
import * as modeSelect from "@/components/assistant-ui/codex-mode-select";
import { useWorkspaceStore } from "@/lib/workspace-state";
import type { Task, TaskEvent } from "@/lib/types";

const api = vi.hoisted(() => ({ profileId: "test", featureRequest: vi.fn(), toggleMarkdownCheckbox: vi.fn(), projects: vi.fn(), projectBranches: vi.fn(), projectBranch: vi.fn(), switchProjectBranch: vi.fn(), codexOptions: vi.fn(), threadCodexOptions: vi.fn(), codexChat: vi.fn(), codexToolDetail: vi.fn(), codexApprovals: vi.fn(), codexAttachment: vi.fn(), uploadCodexAttachment: vi.fn(), workspaceFile: vi.fn(), createCodexChat: vi.fn(), sendCodexMessage: vi.fn(), task: vi.fn(), taskEvents: vi.fn(), taskHistory: vi.fn(), taskEventDetail: vi.fn(), taskSourceActivity: vi.fn(), taskSourceAsset: vi.fn(), startTaskPlan: vi.fn(), approvePlan: vi.fn(), sendMessage: vi.fn(), answerTaskQuestions: vi.fn() }));
const openExternalUrl = vi.hoisted(() => vi.fn());
vi.mock("@/lib/api", () => ({ api }));
vi.mock("@/lib/api-context", () => ({ useBoostedApiClient: () => api }));
vi.mock("@/lib/runtime", () => ({ openExternalUrl }));
import { NewChatPanel, TaskPanel } from "./chat-panel";
import { CodexChatPanel } from "./codex-chat-panel";

const task: Task = {
  id: "task-a", projectId: "project-a", title: "Ship a feature", description: "Keep planning in chat.", status: "ready",
  branchName: "task-a", worktreePath: "/repo", baseBranch: "main", accessMode: "fullAccess", createdBy: "user", createdAt: "now", updatedAt: "now", additions: 0, deletions: 0, attachments: [],
  plan: { revision: 3, explanation: "Use the existing chat flow.", markdown: "## Design details\n\nKeep **all planning context**.", steps: [{ step: "Inspect the chat", status: "completed" }, { step: "Implement the change", status: "in_progress" }] },
};

function renderPanel(panel: React.ReactNode) {
  const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  return render(<QueryClientProvider client={client}>{panel}</QueryClientProvider>);
}

afterEach(() => { cleanup(); vi.unstubAllGlobals(); });
beforeEach(() => {
  vi.clearAllMocks();
  // jsdom has no layout scrolling or resize notifications for the chat viewport.
  if (!HTMLElement.prototype.scrollTo) HTMLElement.prototype.scrollTo = vi.fn();
  vi.stubGlobal("ResizeObserver", class { observe() {} unobserve() {} disconnect() {} });
  useWorkspaceStore.getState().reset();
  useAppStore.setState({ selectedProjectId: "project-a", selectedTaskId: "task-a", activeMachineId: undefined });
  api.projects.mockResolvedValue([{ id: "project-a", name: "Project", repoPath: "/repo" }]);
  api.projectBranches.mockResolvedValue(["main", "feature"]);
  api.projectBranch.mockResolvedValue({ branch: "main" });
  api.switchProjectBranch.mockResolvedValue({ branch: "feature" });
  api.codexOptions.mockResolvedValue({ models: [{ id: "model", model: "model", displayName: "Model", defaultReasoningEffort: "high", supportedReasoningEfforts: [{ id: "high" }], inputModalities: [] }], defaultModel: "model", defaultAccessMode: "fullAccess", accessModes: [{ id: "fullAccess", label: "Full access" }] });
  api.createCodexChat.mockResolvedValue({ id: "chat-a" });
  api.sendCodexMessage.mockResolvedValue({ threadId: "chat-a", turnId: "turn-a" });
  api.task.mockResolvedValue(task);
  api.taskEvents.mockResolvedValue([]);
  api.taskHistory.mockImplementation(async () => ({ messages: await api.taskEvents(), olderCursor:null }));
  api.taskSourceActivity.mockResolvedValue({ items: [], truncated: false });
  api.taskSourceAsset.mockResolvedValue({ blob: new Blob(["image"], { type: "image/png" }), name: "image.png" });
  api.startTaskPlan.mockResolvedValue(task);
  api.approvePlan.mockResolvedValue(task);
  api.sendMessage.mockResolvedValue(task);
  api.answerTaskQuestions.mockResolvedValue(task);
  api.featureRequest.mockImplementation(async (path: string) => {
    if (path === "/agents") return [{ id: "coral", profile: { name: "Coral" }, status: "idle", accountId: null, createdAt: "now", updatedAt: "now" }];
    if (path === "/groups") return [{ id: "builders", name: "Builders", memberIds: ["coral"], memberRoles: {}, projectId: "project-a", workingDirectory: "/repo", stopped: false, stopReason: null, version: 1, createdAt: "now", updatedAt: "now", createdBy: "user", initialGitState: null }];
    return {};
  });
  api.threadCodexOptions.mockImplementation(api.codexOptions);
  api.codexApprovals.mockResolvedValue([]);
  api.codexChat.mockResolvedValue({
    chat: { id: "chat-a", title: "Planning chat", status: "idle", cwd: "/repo", model: "model" },
    runtimeDefaults: { model: "model", reasoningEffort: "high", accessMode: "fullAccess", collaborationMode: "plan" },
    messages: [{ id: "plan-a", role: "assistant", kind: "plan", content: "## Proposed work\n\nKeep the plan in this chat." }],
  });
});

it("keeps the Codex composer outside transcript scroll ownership", async () => {
  const { container } = renderPanel(<CodexChatPanel threadId="chat-a" />);
  const input = await screen.findByPlaceholderText("Message Codex...");
  const transcript = container.querySelector(".codex-thread-viewport")!;
  expect(transcript).not.toContainElement(input);
  expect(container.querySelector(".codex-composer-footer")?.parentElement).toBe(transcript.closest(".codex-thread-root"));
  fireEvent.change(input, { target: { value: "Multiple\nlines\nremain editable" } });
  expect(input).toHaveValue("Multiple\nlines\nremain editable");
});

it("restores a conversation timeline with turn previews and smooth navigation", async () => {
  const scrollIntoView = vi.fn();
  HTMLElement.prototype.scrollIntoView = scrollIntoView;
  api.codexChat.mockResolvedValueOnce({
    chat: { id: "chat-a", title: "Planning chat", status: "idle", cwd: "/repo", model: "model" },
    runtimeDefaults: { model: "model", reasoningEffort: "high", accessMode: "fullAccess" },
    messages: [
      { id: "user-1", role: "user", kind: "message", content: "Create the project layout" },
      { id: "assistant-1", role: "assistant", kind: "message", content: "Implemented the initial layout." },
      { id: "user-2", role: "user", kind: "message", content: "Polish the navigation" },
      { id: "assistant-2", role: "assistant", kind: "message", content: "Updated spacing and interactions." },
    ],
  });
  renderPanel(<CodexChatPanel threadId="chat-a" />);
  const timeline = await screen.findByRole("navigation", { name: "Conversation timeline" });
  expect(within(timeline).getAllByRole("button")).toHaveLength(2);
  expect(within(timeline).getByText("Updated spacing and interactions.")).toBeInTheDocument();
  fireEvent.click(within(timeline).getByRole("button", { name: "Jump to: Polish the navigation" }));
  expect(scrollIntoView).toHaveBeenCalledWith({ behavior: "smooth", block: "center" });
});

it("compacts Codex commentary and tool calls into one clean activity group", async () => {
  api.codexChat.mockResolvedValueOnce({
    chat: { id: "chat-a", title: "Planning chat", status: "idle", cwd: "/repo", model: "model" },
    runtimeDefaults: { model: "model", reasoningEffort: "high", accessMode: "fullAccess" },
    messages: [
      { id: "user-1", role: "user", kind: "message", content: "Clean up this view", createdAt: "2026-10-09T08:00:00Z" },
      { id: "commentary-1", role: "assistant", kind: "message", phase: "commentary", content: "I’ll inspect the current chat layout.", createdAt: "2026-10-09T08:00:01Z" },
      { id: "tool-1", role: "assistant", kind: "tool", content: "**Command** · completed\n\n```sh\nnpm test\n```", createdAt: "2026-10-09T08:00:10Z" },
      { id: "final-1", role: "assistant", kind: "message", phase: "final_answer", content: "The chat UI is clean and compact now.", createdAt: "2026-10-09T08:00:21Z" },
    ],
  });

  renderPanel(<CodexChatPanel threadId="chat-a" />);

  const activity = await screen.findByRole("button", { name: "Worked for 20s" });
  expect(activity).toHaveAttribute("aria-expanded", "false");
  expect(screen.getByText("The chat UI is clean and compact now.")).toBeInTheDocument();
  expect(screen.queryByText("Codex")).not.toBeInTheDocument();
  fireEvent.click(activity);
  expect(activity).toHaveAttribute("aria-expanded", "true");
  expect(screen.getByText("I’ll inspect the current chat layout.")).toBeInTheDocument();
  expect(screen.getByText("Command · completed")).toBeInTheDocument();
});

it("keeps interleaved replies, questions and tool activity in provider order", async () => {
  api.codexChat.mockResolvedValueOnce({
    chat: { id: "chat-a", title: "Chart", status: "idle", cwd: "/repo" },
    messages: [
      { id: "call", role: "assistant", kind: "tool", content: "**Chart**" },
      { id: "reply", role: "assistant", kind: "message", phase: "final_answer", content: "First chart" },
      { id: "result", role: "assistant", kind: "tool", content: "**Tool error**" },
      { id: "question", role: "assistant", kind: "message", content: "", questions: [{ title: "Retry the chart?" }] },
    ],
  });
  const { container } = renderPanel(<CodexChatPanel threadId="chat-a" />);
  await screen.findByText("First chart");
  expect(Array.from(container.querySelectorAll('[id^="codex-message-"]'), (row) => row.id)).toEqual([
    "codex-message-activity-call", "codex-message-reply", "codex-message-activity-result", "codex-message-question",
  ]);
});

it("keeps the current Codex activity open while work is running", async () => {
  api.codexChat.mockResolvedValueOnce({
    chat: { id: "chat-a", title: "Planning chat", status: "active", cwd: "/repo", model: "model" },
    runtimeDefaults: { model: "model", reasoningEffort: "high", accessMode: "fullAccess" },
    messages: [
      { id: "user-1", role: "user", kind: "message", content: "Run the checks" },
      { id: "commentary-1", role: "assistant", kind: "message", phase: "commentary", content: "Checking the build now." },
      { id: "tool-1", role: "assistant", kind: "tool", content: "**Command** · running" },
    ],
  });

  renderPanel(<CodexChatPanel threadId="chat-a" />);

  expect(await screen.findByRole("button", { name: /Working for \d+s/ })).toHaveAttribute("aria-expanded", "true");
  expect(screen.getByText("Checking the build now.")).toBeInTheDocument();
});

it("shows a compact changes toast while a Codex run is active", async () => {
  api.codexChat.mockResolvedValueOnce({
    chat: { id: "chat-a", title: "Planning chat", status: "active", cwd: "/repo", model: "model" },
    runtimeDefaults: { model: "model", reasoningEffort: "high", accessMode: "fullAccess" },
    messages: [
      { id: "user-1", role: "user", kind: "message", content: "Update the app" },
      { id: "commentary-1", role: "assistant", kind: "message", phase: "commentary", content: "Making the changes." },
      { id: "change-1", role: "assistant", kind: "tool", content: "**Files changed**", changes: [
        { path: "web/src/app.tsx", additions: 12, deletions: 3 },
        { path: "web/src/app.css", additions: 4, deletions: 1 },
      ] },
    ],
  });
  const openPanel = vi.fn();
  window.addEventListener("boosted:open-panel", openPanel);

  renderPanel(<CodexChatPanel threadId="chat-a" />);

  const toast = await screen.findByRole("button", { name: "View 2 files changed" });
  expect(toast).toHaveTextContent("+16");
  expect(toast).toHaveTextContent("−4");
  expect(screen.queryByRole("region", { name: "Edited 2 files" })).not.toBeInTheDocument();
  fireEvent.click(toast);
  expect(openPanel).toHaveBeenCalledOnce();
  window.removeEventListener("boosted:open-panel", openPanel);
});

it("renders a persistent per-file changes block after a Codex run", async () => {
  api.codexChat.mockResolvedValueOnce({
    chat: { id: "chat-a", title: "Planning chat", status: "idle", cwd: "/repo", model: "model" },
    runtimeDefaults: { model: "model", reasoningEffort: "high", accessMode: "fullAccess" },
    messages: [
      { id: "user-1", role: "user", kind: "message", content: "Update the app", createdAt: "2026-10-09T08:00:00Z" },
      { id: "change-1", role: "assistant", kind: "tool", content: "**Files changed**", createdAt: "2026-10-09T08:00:01Z", changes: [
        { path: "web/src/app.tsx", additions: 12, deletions: 3 },
        { path: "web/src/oldest.ts", additions: 1, deletions: 0 },
        { path: "web/src/middle.ts", additions: 2, deletions: 0 },
        { path: "web/src/app.css", additions: 4, deletions: 1 },
      ] },
      { id: "change-2", role: "assistant", kind: "tool", content: "**Files changed**", createdAt: "2026-10-09T08:00:03Z", changes: [
        { path: "web/src/app.tsx", additions: 2, deletions: 0 },
        { path: "web/src/latest.ts", additions: 5, deletions: 0, diff: "@@ -1 +1 @@\n-old\n+latest" },
      ] },
      { id: "final-1", role: "assistant", kind: "message", phase: "final_answer", content: "The app is updated.", createdAt: "2026-10-09T08:00:05Z" },
    ],
  });

  renderPanel(<CodexChatPanel threadId="chat-a" />);

  const block = await screen.findByRole("region", { name: "Edited 5 files" });
  expect(within(block).getByText("web/src/latest.ts")).toBeInTheDocument();
  expect(within(block).getByText("web/src/app.tsx")).toBeInTheDocument();
  expect(within(block).getByText("web/src/app.css")).toBeInTheDocument();
  expect(within(block).queryByText("web/src/middle.ts")).not.toBeInTheDocument();
  expect(within(block).queryByText("web/src/oldest.ts")).not.toBeInTheDocument();
  expect(block).toHaveTextContent("+26");
  expect(block).toHaveTextContent("−4");
  fireEvent.click(within(block).getByRole("button", { name: "Show 2 more files" }));
  expect(within(block).getByText("web/src/middle.ts")).toBeInTheDocument();
  expect(within(block).getByText("web/src/oldest.ts")).toBeInTheDocument();
  expect(within(block).getByRole("button", { name: "Show fewer files" })).toHaveAttribute("aria-expanded", "true");
  expect(screen.queryByRole("button", { name: "View 5 files changed" })).not.toBeInTheDocument();
  expect(within(block).getByRole("button", { name: "View changes" })).toBeInTheDocument();
  const openPanel = vi.fn();
  window.addEventListener("boosted:open-panel", openPanel);
  fireEvent.click(within(block).getByRole("button", { name: /web\/src\/latest\.ts/ }));
  expect(useAppStore.getState().gitDiffTarget).toEqual({ path: "web/src/latest.ts", staged: false, diff: "@@ -1 +1 @@\n-old\n+latest" });
  expect(openPanel).toHaveBeenCalledOnce();
  window.removeEventListener("boosted:open-panel", openPanel);
});

it("compacts legacy Codex turns by keeping only the answer after the last tool visible", async () => {
  api.codexChat.mockResolvedValueOnce({
    chat: { id: "chat-a", title: "Legacy chat", status: "idle", cwd: "/repo", model: "model" },
    messages: [
      { id: "user-1", role: "user", kind: "message", content: "Fix the layout" },
      { id: "preamble-1", role: "assistant", kind: "message", content: "I’ll inspect the panel first." },
      { id: "tool-1", role: "assistant", kind: "tool", content: "**Files changed**" },
      { id: "answer-1", role: "assistant", kind: "message", content: "The layout is fixed." },
    ],
  });

  renderPanel(<CodexChatPanel threadId="chat-a" />);

  expect(await screen.findByText("The layout is fixed.")).toBeInTheDocument();
  const activity = screen.getByRole("button", { name: /Worked for \d+s/ });
  fireEvent.click(activity);
  expect(screen.getByText("I’ll inspect the panel first.")).toBeInTheDocument();
  expect(screen.getByText("Files changed", { selector: "span" })).toBeInTheDocument();
});

it("opens an imported task in the system browser", async () => {
  api.task.mockResolvedValue({ ...task, source: { provider: "gitlab", externalId: "issue:42", externalUrl: "https://gitlab.example/group/project/-/work_items/42" } });
  renderPanel(<TaskPanel />);
  const link = await screen.findByRole("link", { name: "Open in GitLab" });
  expect(link).toHaveAttribute("href", "https://gitlab.example/group/project/-/work_items/42");
  fireEvent.click(link);
  expect(openExternalUrl).toHaveBeenCalledWith("https://gitlab.example/group/project/-/work_items/42");
});

it("shows GitLab discussions and uploaded images inline in task details", async () => {
  api.task.mockResolvedValue({ ...task, description: "Screenshot: [image.png](/uploads/secret/image.png){width=829 height=470}", source: { provider: "gitlab", externalId: "issue:42", externalUrl: "https://gitlab.example/group/project/-/issues/42" } });
  api.taskSourceActivity.mockResolvedValue({ items: [
    { id: "note-1", discussionId: "discussion-1", reply: false, body: "Added **regression coverage**", system: false, createdAt: "2026-10-06T08:00:00Z", author: { name: "Alex", username: "alex" } },
    { id: "note-2", discussionId: "discussion-1", reply: true, body: "Confirmed with ![result](/uploads/secret/result.png)", system: false, createdAt: "2026-10-06T09:00:00Z", author: { name: "Sam", username: "sam" } },
  ], truncated: false });
  renderPanel(<TaskPanel />);
  const discussion = await screen.findByRole("region", { name: "GitLab discussion" });
  expect((await within(discussion).findByText("regression coverage")).tagName).toBe("STRONG");
  expect(within(discussion).getByText("@alex")).toBeInTheDocument();
  expect(within(discussion).getByText("Confirmed with").closest("article")).toHaveClass("is-reply");
  expect(await screen.findByRole("button", { name: "View image.png" })).toBeInTheDocument();
  expect(screen.queryByText("{width=829 height=470}")).not.toBeInTheDocument();
  expect(api.taskSourceActivity).toHaveBeenCalledWith("task-a");
  await waitFor(() => expect(api.taskSourceAsset).toHaveBeenCalledWith("task-a", "/uploads/secret/image.png"));
});

it("refreshes legacy planning tasks and keeps the existing plan readable", async () => {
  const scrollIntoView = vi.fn();
  HTMLElement.prototype.scrollIntoView = scrollIntoView;
  api.task
    .mockResolvedValueOnce({ ...task, status: "planning", plan: undefined })
    .mockResolvedValue(task);
  renderPanel(<TaskPanel />);
  expect(await screen.findByText("Planning")).toBeInTheDocument();
  expect(await screen.findByRole("region", { name: "Task plan" }, { timeout: 2_500 })).toBeInTheDocument();
  expect(api.task).toHaveBeenCalledTimes(2);
  expect(scrollIntoView).not.toHaveBeenCalled();
});

it("keeps a replacement coding thread in its embedded view", async () => {
  useAppStore.setState({ selectedGroupId: "group-a", selectedCodexChatId: "chat-a" });
  api.sendCodexMessage.mockResolvedValueOnce({ threadId: "replacement-chat", turnId: "turn-b" });
  const onThreadChange = vi.fn();
  const navigate = vi.fn();
  window.addEventListener("boosted:open-codex-chat", navigate);
  try {
    renderPanel(<CodexChatPanel threadId="chat-a" onThreadChange={onThreadChange} />);
    const input = await screen.findByPlaceholderText("Message Codex...");
    fireEvent.change(input, { target: { value: "Continue coding" } });
    fireEvent.click(screen.getByTitle("Send message"));
    await waitFor(() => expect(onThreadChange).toHaveBeenCalledWith("replacement-chat"));
    expect(useAppStore.getState()).toMatchObject({ selectedGroupId: "group-a", selectedCodexChatId: "chat-a" });
    expect(navigate).not.toHaveBeenCalled();
  } finally { window.removeEventListener("boosted:open-codex-chat", navigate); }
});

describe("sending in place", () => {
  for (const newChat of [true, false]) {
    describe(newChat ? "new chat" : "task chat", () => {
      it.each(["click", "keyboard", "submit"])("sends via %s without native navigation and rejects repeated sends while pending", async (method) => {
        let finish!: (result: Task | { id: string }) => void;
        const mutation = newChat ? api.createCodexChat : api.sendMessage;
        mutation.mockImplementationOnce(() => new Promise((resolve) => { finish = resolve; }));
        renderPanel(newChat ? <NewChatPanel /> : <TaskPanel />);
        const input = await screen.findByPlaceholderText(newChat ? "Ask anything…" : "Add a comment, or @mention an agent…");
        const form = input.closest("form")!;
        const nativeSubmit = vi.fn();
        form.addEventListener("submit", nativeSubmit);
        const href = window.location.href;
        fireEvent.change(input, { target: { value: "  Stay in this page  " } });
        const button = screen.getByRole("button", { name: newChat ? "Create chat" : "Send comment" });
        expect(button).toHaveAttribute("type", "button");
        if (method === "click") fireEvent.click(button);
        else if (method === "keyboard") {
          expect(fireEvent.keyDown(input, { key: "Enter", ctrlKey: newChat })).toBe(false);
        } else {
          expect(fireEvent.submit(form)).toBe(false);
        }
        if (method !== "submit") expect(nativeSubmit).not.toHaveBeenCalled();
        await waitFor(() => expect(mutation).toHaveBeenCalledTimes(1));
        expect(button).toBeDisabled();
        // Programmatic submit and shortcuts must obey the pending guard too.
        expect(fireEvent.submit(form)).toBe(false);
        expect(fireEvent.keyDown(input, { key: "Enter", ctrlKey: newChat })).toBe(false);
        expect(mutation).toHaveBeenCalledTimes(1);
        await act(async () => finish(newChat ? { id: "chat-a" } : task));
        await waitFor(() => expect(input).toHaveValue(""));
        expect(input).toBeInTheDocument();
        expect(input.closest("form")).toBe(form);
        expect(window.location.href).toBe(href);
        if (newChat) {
          expect(api.sendCodexMessage).toHaveBeenCalledWith("chat-a", "Stay in this page", expect.any(String), expect.any(Object));
          expect(useAppStore.getState().selectedCodexChatId).toBe("chat-a");
        } else expect(api.sendMessage).toHaveBeenCalledWith("task-a", "Stay in this page");
      });

      it("preserves multiline editing and composition, and cancels empty submissions", async () => {
        renderPanel(newChat ? <NewChatPanel /> : <TaskPanel />);
        const input = await screen.findByPlaceholderText(newChat ? "Ask anything…" : "Add a comment, or @mention an agent…");
        expect(fireEvent.submit(input.closest("form")!)).toBe(false);
        fireEvent.change(input, { target: { value: "Draft" } });
        expect(fireEvent.keyDown(input, { key: "Enter", shiftKey: true, ctrlKey: newChat })).toBe(true);
        expect(fireEvent.keyDown(input, { key: "Enter", isComposing: true, ctrlKey: newChat })).toBe(true);
        if (newChat) expect(fireEvent.keyDown(input, { key: "Enter" })).toBe(true);
        expect(api.createCodexChat).not.toHaveBeenCalled();
        expect(api.sendMessage).not.toHaveBeenCalled();
        expect(input).toHaveValue("Draft");
      });

      it("keeps a failed send and its draft in place", async () => {
        const mutation = newChat ? api.createCodexChat : api.sendMessage;
        mutation.mockRejectedValueOnce(new Error("Unable to send"));
        renderPanel(newChat ? <NewChatPanel /> : <TaskPanel />);
        const input = await screen.findByPlaceholderText(newChat ? "Ask anything…" : "Add a comment, or @mention an agent…");
        fireEvent.change(input, { target: { value: "Retry this draft" } });
        fireEvent.click(screen.getByRole("button", { name: newChat ? "Create chat" : "Send comment" }));
        expect(await screen.findByText("Unable to send")).toBeInTheDocument();
        expect(input).toHaveValue("Retry this draft");
        expect(input).toBeInTheDocument();
      });
    });
  }
});

describe("message entrance", () => {
  it("updates a streamed answer without reparsing or measuring completed turns", async () => {
    const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
    const past = Array.from({ length: 12 }, (_, i) => [
      { id: `user-${i}`, role: "user", kind: "message", content: `History prompt ${i}` },
      { id: `work-${i}`, role: "assistant", kind: "message", phase: "commentary", content: `History work ${i}` },
      { id: `tool-${i}`, role: "assistant", kind: "tool", content: "**Command**" },
      { id: `answer-${i}`, role: "assistant", kind: "message", phase: "final_answer", content: `History answer ${i}` },
    ]).flat();
    api.codexChat.mockResolvedValueOnce({ chat: { id: "chat-a", status: "active", cwd: "/repo" }, messages: [
      ...past, { id: "prompt", role: "user", kind: "message", content: "Next" },
      { id: "answer", role: "assistant", kind: "message", phase: "final_answer", content: "Live" },
    ] });
    const view = render(<QueryClientProvider client={client}><CodexChatPanel threadId="chat-a" /></QueryClientProvider>);
    await waitFor(() => expect(document.getElementById("codex-message-answer")).toHaveTextContent("Live"));
    // Include an expanded historical activity and let initial navigation layout finish.
    fireEvent.click(screen.getAllByRole("button", { name: /Worked for/ })[0]);
    await screen.findByText("History work 0");
    const composer = screen.getByPlaceholderText("Message Codex...");
    fireEvent.change(composer, { target: { value: "An unfinished draft" } });
    await act(() => new Promise<void>((resolve) => requestAnimationFrame(() => resolve())));
    const parse = vi.spyOn(messageFormat, "parseCodexMessage");
    const measure = vi.spyOn(HTMLElement.prototype, "getBoundingClientRect");
    const controls = vi.spyOn(modeSelect, "CodexModeSelect");
    try {
      for (let i = 1; i <= 6; i++) {
        act(() => applyCodexEvent(client, { threadId: "chat-a", turnId: "live-turn", method: "item/agentMessage/delta", itemId: "answer", delta: String(i) }));
        await waitFor(() => expect(document.getElementById("codex-message-answer")).toHaveTextContent("Live" + "123456".slice(0, i)));
      }
      expect({
        historicalParses: parse.mock.calls.filter(([text]) => text.startsWith("History ")).length,
        historicalMeasurements: measure.mock.contexts.filter((element) => element instanceof HTMLElement && element.id.startsWith("codex-message-user-")).length,
      }).toEqual({ historicalParses: 0, historicalMeasurements: 0 });
      expect(controls).not.toHaveBeenCalled();
      expect(composer).toHaveValue("An unfinished draft");

      const row = document.getElementById("codex-message-activity-work-0")!;
      act(() => applyCodexEvent(client, {
        threadId: "chat-a", turnId: "past-turn", method: "item/completed",
        message: { id: "tool-0", role: "assistant", kind: "tool", content: "**Command finished**" },
      }));
      expect(await within(row).findByText("Command finished")).toBeVisible();
      expect(document.getElementById("codex-message-activity-work-0")).toBe(row);
      expect(document.getElementById("codex-message-answer")).toHaveTextContent("Live123456");
    } finally {
      parse.mockRestore(); measure.mockRestore(); controls.mockRestore();
      view.unmount(); client.clear();
    }
  });

  it("animates task messages on entrance and preserves their nodes on updates", async () => {
    const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
    const messages: TaskEvent[] = [
      { id: 1, taskId: task.id, kind: "user_message", payload: { text: "User message" }, createdAt: "now" },
      { id: 2, taskId: task.id, kind: "agent_message", payload: { text: "Assistant message" }, createdAt: "now" },
    ];
    api.taskEvents.mockResolvedValue(messages);
    const view = render(<QueryClientProvider client={client}><TaskPanel /></QueryClientProvider>);
    const user = (await screen.findByText("User message")).closest("article");
    const assistant = screen.getByText("Assistant message").closest("article");
    expect(user).toHaveClass("chat-message-enter");
    expect(assistant).toHaveClass("chat-message-enter");
    act(() => client.setQueryData(["events", task.id], { messages:[...messages.slice(0, 1), { ...messages[1], payload: { text: "Updated assistant message" } }, { ...messages[0], id: 3, payload: { text: "Next message" } }] }));
    expect((await screen.findByText("Updated assistant message")).closest("article")).toBe(assistant);
    expect(screen.getByText("User message").closest("article")).toBe(user);
    expect(screen.getByText("Next message").closest("article")).toHaveClass("chat-message-enter");
    view.unmount(); client.clear();
  });

  it("animates Codex user and assistant messages without remounting streamed text", async () => {
    const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
    const view = render(<QueryClientProvider client={client}><CodexChatPanel threadId="chat-a" /></QueryClientProvider>);
    const assistant = (await screen.findByRole("heading", { name: "Proposed work" })).closest(".chat-message-enter");
    expect(assistant).toBeInTheDocument();
    fireEvent.change(screen.getByPlaceholderText("Message Codex..."), { target: { value: "New user message" } });
    fireEvent.click(screen.getByTitle("Send message"));
    expect((await screen.findByText("New user message")).closest(".chat-message-enter")).toBeInTheDocument();
    act(() => applyCodexEvent(client, { threadId: "chat-a", turnId: "turn-a", method: "item/agentMessage/delta", itemId: "plan-a", delta: " More detail." }));
    expect(await screen.findByText("Keep the plan in this chat. More detail.")).toBeInTheDocument();
    expect(screen.getByRole("heading", { name: "Proposed work" }).closest(".chat-message-enter")).toBe(assistant);
    view.unmount(); client.clear();
  });

  it("gates the blur and fly-up animation on no-preference with no persistent fill", () => {
    // jsdom does not evaluate reduced-motion media queries or run animations;
    // inspect the parsed CSS rules to verify the motion preference contract.
    const style = document.createElement("style");
    style.textContent = readFileSync(`${import.meta.dirname}/chat-panel.css`, "utf8");
    document.head.append(style);
    try {
      const rules = Array.from(style.sheet!.cssRules);
      const keyframes = rules.find((rule) => rule.cssText.startsWith("@keyframes")) as CSSKeyframesRule;
      expect(keyframes.name).toBe("chat-message-enter");
      const frames = Array.from(keyframes.cssRules) as CSSKeyframeRule[];
      expect(frames[0].style.opacity).toBe("0");
      expect(frames[0].style.filter).toBe("blur(3px)");
      expect(frames[0].style.transform).toBe("translateY(6px)");
      expect(frames[1].style.opacity).toBe("1");
      expect(frames[1].style.filter).toBe("blur(0)");
      expect(frames[1].style.transform).toBe("translateY(0)");
      const media = rules.find((rule) => rule.type === CSSRule.MEDIA_RULE && Array.from((rule as CSSMediaRule).cssRules).some((entry) => (entry as CSSStyleRule).selectorText === ".chat-message-enter")) as CSSMediaRule;
      expect(media.conditionText).toBe("(prefers-reduced-motion: no-preference)");
      expect(rules.filter((rule) => rule.type === CSSRule.STYLE_RULE && (rule as CSSStyleRule).selectorText === ".chat-message-enter")).toHaveLength(0);
      const animation = media.cssRules[0] as CSSStyleRule;
      expect(animation.selectorText).toBe(".chat-message-enter");
      expect(animation.style.animation).toBe("chat-message-enter 240ms cubic-bezier(0.16, 1, 0.3, 1)");
      expect(animation.style.getPropertyValue("animation-fill-mode")).toBe("");
    } finally { style.remove(); }
  });
});

describe("planning in chats", () => {
  it("skips branch requests for an unavailable checkout", async () => {
    api.projects.mockResolvedValue([{ id: "project-a", name: "Project", repoPath: "/repo", repositoryAvailable: false }]);
    renderPanel(<NewChatPanel />);

    expect(await screen.findByText("This project’s repository folder is unavailable.")).toBeInTheDocument();
    expect(api.projectBranch).not.toHaveBeenCalled();
    expect(api.projectBranches).not.toHaveBeenCalled();
  });

  it("shows the checked-out branch, removes Local, and waits for branch switching before sending", async () => {
    api.projects.mockResolvedValue([{ id: "project-a", name: "Project", repoPath: "/repo", defaultBranch: "obsolete" }]);
    let finishSwitch!: (result: { branch: string }) => void;
    api.switchProjectBranch.mockImplementationOnce(() => new Promise((resolve) => { finishSwitch = resolve; }));
    renderPanel(<NewChatPanel />);
    const selector = await screen.findByRole("button", { name: "Select branch" });
    await waitFor(() => expect(selector).toHaveTextContent("main"));
    expect(screen.queryByText("Local")).not.toBeInTheDocument();
    fireEvent.change(screen.getByPlaceholderText("Ask anything…"), { target: { value: "Work on feature" } });
    fireEvent.pointerDown(selector, { button: 0, ctrlKey: false });
    fireEvent.click(await screen.findByRole("menuitemradio", { name: "feature" }));
    await waitFor(() => expect(api.switchProjectBranch).toHaveBeenCalledWith("project-a", "feature"));
    expect(screen.getByRole("button", { name: "Create chat" })).toBeDisabled();
    fireEvent.submit(screen.getByPlaceholderText("Ask anything…").closest("form")!);
    expect(api.createCodexChat).not.toHaveBeenCalled();
    await act(async () => finishSwitch({ branch: "feature" }));
    await waitFor(() => expect(selector).toHaveTextContent("feature"));
    expect(screen.getByRole("button", { name: "Create chat" })).toBeEnabled();
    fireEvent.click(screen.getByRole("button", { name: "Create chat" }));
    await waitFor(() => expect(api.createCodexChat).toHaveBeenCalledWith("/repo", expect.any(String)));
  });

  it("keeps the actual branch selected when checkout fails", async () => {
    api.switchProjectBranch.mockRejectedValueOnce(new Error("Your local changes would be overwritten"));
    renderPanel(<NewChatPanel />);
    const selector = await screen.findByRole("button", { name: "Select branch" });
    await waitFor(() => expect(selector).toHaveTextContent("main"));
    fireEvent.pointerDown(selector, { button: 0, ctrlKey: false });
    fireEvent.click(await screen.findByRole("menuitemradio", { name: "feature" }));
    expect(await screen.findByText("Your local changes would be overwritten")).toBeInTheDocument();
    expect(selector).toHaveTextContent("main");
    expect(selector).toBeEnabled();
  });

  it("loads the branch for the newly selected project", async () => {
    api.projects.mockResolvedValue([
      { id: "project-a", name: "Project", repoPath: "/repo", defaultBranch: "main" },
      { id: "project-b", name: "Other project", repoPath: "/other", defaultBranch: "main" },
    ]);
    api.projectBranch.mockImplementation(async (id: string) => ({ branch: id === "project-a" ? "feature" : "release" }));
    api.projectBranches.mockImplementation(async (id: string) => id === "project-a" ? ["main", "feature"] : ["main", "release"]);
    renderPanel(<NewChatPanel />);
    const selector = await screen.findByRole("button", { name: "Select branch" });
    await waitFor(() => expect(selector).toHaveTextContent("feature"));
    fireEvent.pointerDown(screen.getByRole("button", { name: "Project" }), { button: 0, ctrlKey: false });
    fireEvent.click(await screen.findByRole("menuitemradio", { name: "Other project" }));
    await waitFor(() => expect(selector).toHaveTextContent("release"));
    expect(api.projectBranch).toHaveBeenCalledWith("project-b");
    fireEvent.pointerDown(selector, { button: 0, ctrlKey: false });
    expect(await screen.findByRole("menuitemradio", { name: "release" })).toHaveAttribute("aria-checked", "true");
    expect(screen.queryByRole("menuitemradio", { name: "feature" })).not.toBeInTheDocument();
  });

  it("uses a configured preset instead of the remembered model and keeps a composer override", async () => {
    localStorage.setItem(machinePreferenceKey("boosted.codex.model"), "old-model");
    localStorage.setItem(machinePreferenceKey("boosted.codex.effort"), "high");
    api.codexOptions.mockResolvedValue({
      models: [
        { id: "old-model", model: "old-model", displayName: "Old Model", defaultReasoningEffort: "high", supportedReasoningEfforts: [{ id: "high" }] },
        { id: "preset-model", model: "preset-model", displayName: "Preset Model", defaultReasoningEffort: "low", supportedReasoningEfforts: [{ id: "low" }, { id: "high" }] },
      ],
      defaultModel: "preset-model", hasModelPreset: true, defaultAccessMode: "fullAccess", accessModes: [{ id: "fullAccess", label: "Full access" }],
    });
    renderPanel(<NewChatPanel />);
    fireEvent.change(await screen.findByPlaceholderText("Ask anything…"), { target: { value: "Use the preset" } });
    await waitFor(() => expect(screen.getByRole("button", { name: "Create chat" })).toBeEnabled());
    fireEvent.click(screen.getByRole("button", { name: "Create chat" }));
    await waitFor(() => expect(api.sendCodexMessage).toHaveBeenCalledWith("chat-a", "Use the preset", expect.any(String), expect.objectContaining({ model: "preset-model", reasoningEffort: "low" })));
    await waitFor(() => expect(screen.getByRole("button", { name: "Preset Model" })).toBeEnabled());
    fireEvent.pointerDown(screen.getByRole("button", { name: "Preset Model" }), { button: 0, ctrlKey: false });
    fireEvent.click(await screen.findByRole("menuitemradio", { name: "Old Model" }));
    fireEvent.change(screen.getByPlaceholderText("Ask anything…"), { target: { value: "Use my override" } });
    fireEvent.click(screen.getByRole("button", { name: "Create chat" }));
    await waitFor(() => expect(api.sendCodexMessage).toHaveBeenLastCalledWith("chat-a", "Use my override", expect.any(String), expect.objectContaining({ model: "old-model", reasoningEffort: "high" })));
  });

  it("restores a draft and receives streaming updates while the conversation is hidden", async () => {
    const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
    const view = (visible: boolean) => <QueryClientProvider client={client}>{visible ? <CodexChatPanel threadId="chat-a" /> : <div>Settings</div>}</QueryClientProvider>;
    const result = render(view(true));
    await screen.findByRole("heading", { name: "Proposed work" });
    fireEvent.change(screen.getByPlaceholderText("Message Codex..."), { target: { value: "Keep this draft" } });
    result.rerender(view(false));
    act(() => {
      applyCodexEvent(client, { threadId: "chat-a", turnId: "turn", method: "turn/started" });
      applyCodexEvent(client, { threadId: "chat-a", turnId: "turn", method: "item/agentMessage/delta", itemId: "answer", delta: "Arrived while hidden" });
    });
    result.rerender(view(true));
    expect(await screen.findByText("Arrived while hidden")).toBeInTheDocument();
    expect(screen.getByPlaceholderText("Message Codex...")).toHaveValue("Keep this draft");
    expect(screen.getByRole("button", { name: "Chat mode" })).toBeDisabled();
    expect(api.codexChat).toHaveBeenCalledTimes(1);
    result.unmount(); client.clear();
  });

  it("keeps new-chat and task drafts separate across view switches", async () => {
    const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
    const view = (taskView: boolean) => <QueryClientProvider client={client}>{taskView ? <TaskPanel /> : <NewChatPanel />}</QueryClientProvider>;
    const result = render(view(false));
    fireEvent.change(await screen.findByPlaceholderText("Ask anything…"), { target: { value: "New chat draft" } });
    result.rerender(view(true));
    fireEvent.change(await screen.findByPlaceholderText("Add a comment, or @mention an agent…"), { target: { value: "Task draft" } });
    result.rerender(view(false));
    expect(screen.getByPlaceholderText("Ask anything…")).toHaveValue("New chat draft");
    result.rerender(view(true));
    expect(screen.getByPlaceholderText("Add a comment, or @mention an agent…")).toHaveValue("Task draft");
    result.unmount(); client.clear();
  });

  it("restores Plan mode and the proposed plan in an existing conversation and sends planning followups", async () => {
    renderPanel(<CodexChatPanel threadId="chat-a" />);
    expect(within(await screen.findByRole("button", { name: "Chat mode" })).getByText("Plan")).toBeInTheDocument();
    expect(await screen.findByRole("heading", { name: "Proposed work" })).toBeInTheDocument();
    const input = screen.getByPlaceholderText("Message Codex...");
    fireEvent.change(input, { target: { value: "Refine the plan" } });
    fireEvent.click(screen.getByTitle("Send message"));
    await waitFor(() => expect(api.sendCodexMessage).toHaveBeenCalledWith("chat-a", "Refine the plan", expect.any(String), expect.objectContaining({ collaborationMode: "plan" })));
    expect(screen.getByRole("button", { name: "Chat mode" })).toBeDisabled();
  });

  it("starts a general chat in Plan mode and lets the next chat switch to execution", async () => {
    localStorage.setItem(machinePreferenceKey("boosted.codex.mode"), "plan");
    renderPanel(<NewChatPanel />);
    expect(within(await screen.findByRole("button", { name: "Chat mode" })).getByText("Plan")).toBeInTheDocument();
    fireEvent.change(await screen.findByPlaceholderText("Ask anything…"), { target: { value: "Plan the feature" } });
    await waitFor(() => expect(screen.getByRole("button", { name: "Create chat" })).toBeEnabled());
    fireEvent.click(screen.getByRole("button", { name: "Create chat" }));
    await waitFor(() => expect(api.sendCodexMessage).toHaveBeenCalledWith("chat-a", "Plan the feature", expect.any(String), expect.objectContaining({ collaborationMode: "plan" })));
    await waitFor(() => expect(screen.getByRole("button", { name: "Chat mode" })).toBeEnabled());
    fireEvent.pointerDown(screen.getByRole("button", { name: "Chat mode" }), { button: 0, ctrlKey: false });
    fireEvent.click(await screen.findByRole("menuitemradio", { name: /Work on requests/ }));
    expect(localStorage.getItem(machinePreferenceKey("boosted.codex.mode"))).toBe("default");
    fireEvent.change(screen.getByPlaceholderText("Ask anything…"), { target: { value: "Implement the plan" } });
    fireEvent.click(screen.getByRole("button", { name: "Create chat" }));
    await waitFor(() => expect(api.sendCodexMessage).toHaveBeenLastCalledWith("chat-a", "Implement the plan", expect.any(String), expect.objectContaining({ collaborationMode: "default" })));
  });

  it("keeps existing plans readable without an approval handover", async () => {
    api.taskEvents.mockResolvedValue([{ id: 9, taskId: "task-a", kind: "status_changed", createdAt: "now", payload: { message: "Plan is ready for approval" } }]);
    renderPanel(<TaskPanel />);
    const plan = await screen.findByRole("region", { name: "Task plan" });
    const ready = screen.getByText("Plan is ready for approval");
    expect(ready.compareDocumentPosition(plan) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();
    expect(within(plan).getByRole("heading", { name: "Design details" })).toBeInTheDocument();
    expect(within(plan).getByText("all planning context").tagName).toBe("STRONG");
    expect(within(plan).getByText("Inspect the chat")).toHaveClass("line-through");
    expect(within(plan).getByText("Implement the change").closest("li")).toHaveAttribute("aria-current", "step");
    expect(within(plan).queryByRole("button", { name: "Approve in new chat" })).not.toBeInTheDocument();
    expect(api.approvePlan).not.toHaveBeenCalled();
    const input = screen.getByPlaceholderText("Add a comment, or @mention an agent…");
    fireEvent.change(input, { target: { value: "Add a verification step" } });
    fireEvent.submit(input.closest("form")!);
    await waitFor(() => expect(api.sendMessage).toHaveBeenCalledWith("task-a", "Add a verification step"));
  });

  it("renders a legacy single-step Markdown plan as a document", async () => {
    api.task.mockResolvedValue({ ...task, plan: { revision: 4, steps: [{ step: "## Implementation\n\n- Update the consent flow\n- Add regression tests", status: "pending" }] } });
    renderPanel(<TaskPanel />);
    const plan = await screen.findByRole("region", { name: "Task plan" });
    expect(within(plan).getByRole("heading", { name: "Implementation" })).toBeInTheDocument();
    expect(within(plan).getByText("Update the consent flow").closest("li")).toBeInTheDocument();
    expect(within(plan).queryByText(/## Implementation/)).not.toBeInTheDocument();
  });

  it("mentions an agent from suggestions and sends the user's instructions as a task comment", async () => {
    api.task.mockResolvedValue({ ...task, status: "queued", plan: undefined });
    renderPanel(<TaskPanel />);
    const input = await screen.findByRole("textbox", { name: "Task comment" });
    expect(screen.queryByRole("button", { name: "Start planning" })).not.toBeInTheDocument();
    fireEvent.change(input, { target: { value: "@Co", selectionStart: 3 } });
    fireEvent.click(await screen.findByRole("option", { name: "Mention Coral" }));
    expect(input).toHaveValue("@Coral ");
    fireEvent.change(input, { target: { value: "@Coral please plan this task" } });
    fireEvent.click(screen.getByRole("button", { name: "Send comment" }));
    await waitFor(() => expect(api.sendMessage).toHaveBeenCalledWith("task-a", "@Coral please plan this task"));
    expect(api.startTaskPlan).not.toHaveBeenCalled();
  });

  it("threads an agent reply under its comment and opens the linked chat", async () => {
    api.taskEvents.mockResolvedValue([
      { id: 1, taskId: task.id, kind: "user_message", createdAt: "now", payload: { text: "@Coral do it", commentId: "comment-1" } },
      { id: 2, taskId: task.id, kind: "user_message", createdAt: "now", payload: { text: "Another comment", commentId: "comment-2" } },
      { id: 3, taskId: task.id, kind: "agent_message", createdAt: "now", payload: { text: "Started working in a chat", replyTo: "comment-1", agentName: "Coral", agentId: "coral", chatId: "work-chat" } },
    ]);
    const opened = vi.fn();
    window.addEventListener("boosted:open-codex-chat", opened);
    try {
      renderPanel(<TaskPanel />);
      const reply = await screen.findByRole("article", { name: "Reply from Coral" });
      expect(reply.closest(".task-comment-replies")?.parentElement).toHaveTextContent("@Coral do it");
      expect(reply.closest(".task-comment-replies")?.parentElement).not.toHaveTextContent("Another comment");
      fireEvent.click(within(reply).getByRole("button", { name: /Open chat/ }));
      expect(opened.mock.calls[0][0].detail).toEqual({ threadId: "work-chat" });
      fireEvent.click(within(reply).getByRole("button", { name: "Reply to Coral" }));
      expect(screen.getByRole("textbox", { name: "Task comment" })).toHaveValue("@Coral ");
    } finally { window.removeEventListener("boosted:open-codex-chat", opened); }
  });

  it("renders an ordinary agent answer without a chat handoff", async () => {
    api.taskEvents.mockResolvedValue([{ id: 3, taskId: task.id, kind: "agent_message", createdAt: "now", payload: { text: "A panel keeps the project context visible.", agentName: "Coral", agentId: "coral" } }]);
    renderPanel(<TaskPanel />);
    expect(await screen.findByText("A panel keeps the project context visible.")).toBeInTheDocument();
    expect(screen.queryByRole("button", { name: /Open chat/ })).not.toBeInTheDocument();
  });

  it("shows Codex choices with the normal question flow instead of a direct reply box", async () => {
    api.task.mockResolvedValue({ ...task, status: "needs_input" });
    api.taskEvents.mockResolvedValue([{ id: 7, taskId: "task-a", kind: "agent_message", createdAt: "now", payload: {
      text: "Should skipping the banner enable analytics cookies?",
      questions: [{ id: "analytics", header: "Analytics", question: "What should happen when no choice is saved?", options: [
        { label: "Keep disabled", description: "Wait for explicit opt-in." },
        { label: "Enable analytics", description: "Treat dismissal as consent." },
      ] }],
    } } satisfies TaskEvent]);
    renderPanel(<TaskPanel />);
    expect(await screen.findByText("Should skipping the banner enable analytics cookies?")).toBeInTheDocument();
    expect(screen.queryByPlaceholderText("Reply to Codex…")).not.toBeInTheDocument();
    fireEvent.click(screen.getByRole("button", { name: "Answer question" }));
    fireEvent.click(await screen.findByRole("radio", { name: "Keep disabled" }));
    fireEvent.click(screen.getByRole("button", { name: "Send answers" }));
    await waitFor(() => expect(api.answerTaskQuestions).toHaveBeenCalledWith("task-a", { analytics: { answers: ["Keep disabled"] } }));
  });
});


describe("Codex attachments", () => {
  beforeEach(() => {
    vi.stubGlobal("URL", Object.assign(URL, { createObjectURL: vi.fn(() => "blob:image"), revokeObjectURL: vi.fn() }));
    api.codexAttachment.mockResolvedValue({ blob: new Blob(["image"], { type: "image/png" }) });
    api.workspaceFile.mockResolvedValue({ blob: new Blob(["image"], { type: "image/png" }) });
  });

  it("renders image-only saved and live messages with a viewer", async () => {
    api.codexChat.mockResolvedValueOnce({
      chat: { id: "chat-a", title: "Images", status: "idle", cwd: "/repo", model: "model" },
      messages: [{ id: "saved", role: "user", kind: "message", content: "", attachments: [{ name: "saved.png", mimeType: "image/png", path: "/uploads/saved.png" }] }],
    });
    const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
    const result = render(<QueryClientProvider client={client}><CodexChatPanel threadId="chat-a" /></QueryClientProvider>);
    const preview = await screen.findByRole("button", { name: "View saved.png" });
    expect(await within(preview).findByRole("img", { name: "saved.png" })).toHaveAttribute("src", "blob:image");
    fireEvent.click(preview);
    expect(within(screen.getByRole("dialog")).getByRole("img", { name: "saved.png" })).toBeInTheDocument();
    fireEvent.click(screen.getByRole("button", { name: "Close" }));
    expect(api.workspaceFile).toHaveBeenCalledWith({ kind: "codex", id: "chat-a" }, "/uploads/saved.png");
    act(() => applyCodexEvent(client, { threadId: "chat-a", turnId: "turn", method: "item/completed", message: { id: "live", role: "assistant", kind: "tool", content: "**Screenshot**", attachments: [{ name: "live.png", mimeType: "image/png", path: "/uploads/live.png" }] } }));
    fireEvent.click(await screen.findByRole("button", { name: /Worked for \d+s/ }));
    fireEvent.click(await screen.findByText("Screenshot", { selector: "span" }));
    const livePreview = await screen.findByRole("button", { name: "View live.png" });
    expect(await within(livePreview).findByRole("img", { name: "live.png" })).toHaveAttribute("src", "blob:image");
    fireEvent.click(livePreview);
    expect(screen.getByRole("dialog", { name: "live.png" })).toBeInTheDocument();
    expect(screen.queryByText("[Image attachment]")).not.toBeInTheDocument();
    result.unmount(); client.clear();
  });

  it("renders a user attachment above and outside its compact message bubble", async () => {
    api.codexChat.mockResolvedValueOnce({
      chat: { id: "chat-a", title: "Images", status: "idle", cwd: "/repo", model: "model" },
      messages: [{ id: "saved", role: "user", kind: "message", content: "Review this image", attachments: [{ name: "saved.png", mimeType: "image/png", path: "/uploads/saved.png" }] }],
    });
    renderPanel(<CodexChatPanel threadId="chat-a" />);
    const image = await screen.findByRole("button", { name: "View saved.png" });
    expect(await within(image).findByRole("img", { name: "saved.png" })).toBeVisible();
    const bubble = screen.getByText("Review this image").closest(".selectable-text");
    expect(bubble).toBeInTheDocument();
    expect(bubble).not.toContainElement(image);
    expect(image.closest('[aria-label="Message attachments"]')).toBeInTheDocument();
  });

  it.each(["click", "keyboard", "submit"])("moves an uploaded image immediately from the draft into the outgoing message sent by %s", async (method) => {
    api.codexOptions.mockResolvedValueOnce({ models: [{ id: "model", model: "model", displayName: "Model", defaultReasoningEffort: "high", supportedReasoningEfforts: [{ id: "high" }], inputModalities: ["image"] }], defaultModel: "model", defaultAccessMode: "fullAccess", accessModes: [{ id: "fullAccess", label: "Full access" }] });
    api.uploadCodexAttachment.mockResolvedValueOnce({ id: "upload.png", name: "photo.png", mimeType: "image/png" });
    let finish!: (result: { threadId: string; turnId: string }) => void;
    api.sendCodexMessage.mockImplementationOnce(() => new Promise((resolve) => { finish = resolve; }));
    const { container } = renderPanel(<CodexChatPanel threadId="chat-a" />);
    await screen.findByPlaceholderText("Message Codex...");
    await waitFor(() => expect(screen.getByTitle("Attach images")).toBeEnabled());
    fireEvent.change(container.querySelector('input[type="file"]')!, { target: { files: [new File(["image"], "photo.png", { type: "image/png" })] } });
    expect(await screen.findByRole("img", { name: "photo.png" })).toBeInTheDocument();
    const input = screen.getByPlaceholderText("Message Codex...");
    if (method === "click") fireEvent.click(screen.getByTitle("Send message"));
    else if (method === "keyboard") fireEvent.keyDown(input, { key: "Enter" });
    else fireEvent.submit(input.closest("form")!);
    await waitFor(() => expect(api.sendCodexMessage).toHaveBeenCalledWith("chat-a", "", expect.any(String), expect.objectContaining({ attachmentIds: ["upload.png"] })));
    expect(screen.getAllByRole("img", { name: "photo.png" })).toHaveLength(1);
    expect(screen.getByText("Sending…")).toBeInTheDocument();
    expect(screen.queryByText("[Image attachment]")).not.toBeInTheDocument();
    await act(async () => finish({ threadId: "chat-a", turnId: "turn" }));
    await waitFor(() => expect(screen.getAllByRole("img", { name: "photo.png" })).toHaveLength(1));
    expect(await screen.findByText("Sent")).toBeInTheDocument();
  });
});

it("shows Codex messages immediately and keeps failed sends retryable with the same id", async () => {
  let fail!: (cause: Error) => void;
  api.sendCodexMessage.mockImplementationOnce(() => new Promise((_resolve, reject) => { fail = reject; }));
  renderPanel(<CodexChatPanel threadId="chat-a" />);
  const input = await screen.findByPlaceholderText("Message Codex...");
  fireEvent.change(input, { target: { value: "Show this immediately" } });
  await waitFor(() => expect(screen.getByTitle("Send message")).toBeEnabled());
  fireEvent.click(screen.getByTitle("Send message"));

  expect(await screen.findByText("Show this immediately")).toBeInTheDocument();
  expect(await screen.findByText("Sending…")).toBeInTheDocument();
  const clientMessageId = api.sendCodexMessage.mock.calls[0][2];

  await act(async () => fail(new Error("Connection lost")));
  expect(await screen.findByText("Not sent")).toBeInTheDocument();
  expect(screen.getByText("Show this immediately")).toBeInTheDocument();
  fireEvent.click(screen.getByRole("button", { name: "Retry" }));
  await waitFor(() => expect(api.sendCodexMessage).toHaveBeenCalledTimes(2));
  expect(api.sendCodexMessage.mock.calls[1][2]).toBe(clientMessageId);
  expect(await screen.findByText("Sent")).toBeInTheDocument();
});

it("persists task descriptions, plans and existing messages without sending or navigating", async () => {
  let persisted = { ...task, description: "- [ ] Description", plan: { ...task.plan!, markdown: "- [ ] Plan" } };
  let messages = [{ id: 101, taskId: task.id, kind: "user_message", payload: { text: "- [ ] Message" }, createdAt: "now" }];
  api.task.mockImplementation(async () => persisted);
  api.taskEvents.mockImplementation(async () => messages);
  api.toggleMarkdownCheckbox.mockImplementation(async (_path, target, _recordId, edit) => {
    const next = edit.expected.slice(0, edit.offset) + "x" + edit.expected.slice(edit.offset + 1);
    if (target === "description") persisted = { ...persisted, description: next };
    if (target === "plan") persisted = { ...persisted, plan: { ...persisted.plan, markdown: next } };
    if (target === "event") messages = [{ ...messages[0], payload: { text: next } }];
    return persisted;
  });
  const href = window.location.href;
  const view = renderPanel(<TaskPanel />);
  for (const name of ["Description", "Plan", "Message"]) {
    fireEvent.click(await screen.findByRole("checkbox", { name }));
    await waitFor(() => expect(screen.getByRole("checkbox", { name })).toBeChecked());
  }
  expect(api.toggleMarkdownCheckbox.mock.calls.map((args) => args.slice(0, 3))).toEqual([
    ["/tasks/task-a", "description", undefined], ["/tasks/task-a", "plan", "3"], ["/tasks/task-a", "event", "101"],
  ]);
  expect(api.sendMessage).not.toHaveBeenCalled();
  expect(api.sendCodexMessage).not.toHaveBeenCalled();
  expect(api.startTaskPlan).not.toHaveBeenCalled();
  expect(window.location.href).toBe(href);
  view.unmount();
  renderPanel(<TaskPanel />);
  for (const name of ["Description", "Plan", "Message"]) expect(await screen.findByRole("checkbox", { name })).toBeChecked();
});


it("loads historical file diffs on demand through the same tool cache", async () => {
  api.codexChat.mockResolvedValueOnce({ chat: { id: "chat-a", title: "Changes", status: "idle", cwd: "/repo" }, messages: [
    { id: "file-tool", role: "assistant", kind: "tool", content: "**Files changed**", detailRevision: "revision", changes: [{ path: "file.ts", additions: 1, deletions: 1 }] },
    { id: "answer", role: "assistant", kind: "message", content: "Done" },
  ] });
  api.codexToolDetail.mockResolvedValue({ content: "Full file details", changes: [{ path: "file.ts", diff: "-old\n+new" }] });
  renderPanel(<CodexChatPanel threadId="chat-a" />);
  const file = await screen.findByText("file.ts");
  expect(api.codexToolDetail).not.toHaveBeenCalled();
  fireEvent.click(file);
  await waitFor(() => expect(useAppStore.getState().gitDiffTarget).toEqual({ path: "file.ts", staged: false, diff: "-old\n+new" }));
  expect(api.codexToolDetail).toHaveBeenCalledTimes(1);
  fireEvent.click(file); await act(async () => { await Promise.resolve(); });
  expect(api.codexToolDetail).toHaveBeenCalledTimes(1);
});

it("opens provider blocks in the task timeline with their attachments and question options", async () => {
  api.taskEvents.mockResolvedValue([{ id: 98, taskId: task.id, kind: "provider_item", payload: { label: "Assistant message", detailRevision: "r1" }, createdAt: "now" }]);
  api.taskEventDetail.mockResolvedValueOnce({ payload: { message: {
    content: "Choose a chart", questions: [{ title: "Which format?", options: ["Daily", "Weekly"] }],
    attachments: [{ name: "chart.png", mimeType: "image/png", url: "https://example.org/chart.png" }],
  } } });
  renderPanel(<TaskPanel />);
  fireEvent.click(await screen.findByRole("button", { name: "Assistant message" }));
  expect(await screen.findByText("Choose a chart")).toBeInTheDocument();
  expect(screen.getByText("Weekly")).toBeInTheDocument();
  expect(screen.getByLabelText("Message attachments")).toBeInTheDocument();
});

it("lazy-loads legacy task command events only when expanded, with retry and caching", async () => {
  api.taskEvents.mockResolvedValue([{ id: 99, taskId: task.id, kind: "command", payload: { label: "Command", detailRevision: "tool-revision", exitCode: 0 }, createdAt: "now" }]);
  api.taskEventDetail.mockRejectedValueOnce(new Error("Offline")).mockResolvedValue({ id:99, taskId: task.id, kind:"command", payload:{ command:"full command", output:"Full legacy output" }, createdAt:"now" });
  renderPanel(<TaskPanel />);
  const command = await screen.findByRole("button", { name: /Command/ });
  expect(api.taskEventDetail).not.toHaveBeenCalled();
  fireEvent.click(command); await screen.findByText("Offline");
  fireEvent.click(screen.getByText("Retry tool details")); await screen.findByText("Full legacy output");
  expect(api.taskEventDetail).toHaveBeenCalledTimes(2);
  fireEvent.click(command); fireEvent.click(command); await act(async()=>{await Promise.resolve();});
  expect(api.taskEventDetail).toHaveBeenCalledTimes(2);
});
