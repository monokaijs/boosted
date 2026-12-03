import { useHostServices, dispatchWindowEvent } from "@/lib/host-context";
import { createContext, memo, useCallback, useContext, useEffect, useEffectEvent, useMemo, useRef, useState, type ChangeEvent, type ClipboardEvent, type CSSProperties, type ReactNode } from "react";
import { useQuery, useQueryClient } from "@tanstack/react-query";
import {
  AssistantRuntimeProvider,
  AuiIf,
  ComposerPrimitive,
  MessagePrimitive,
  ThreadPrimitive,
  type AppendMessage,
  type AssistantRuntime,
  type ThreadMessageLike,
  useAuiState,
  useAui,
  unstable_useThreadMessageIds,
  useExternalStoreRuntime,
} from "@assistant-ui/react";
import { ArrowDown, ArrowUp, Bot, Brain, Check, ChevronDown, ChevronRight, FileDiff, FilePenLine, FileText, LoaderCircle, MessageSquareText, Plus, Search, Square, Terminal, TriangleAlert, Wrench, X, type LucideIcon } from "lucide-react";
import { CodexToolDisclosure, CodexDetailScope, codexToolDetailQuery } from "@/components/assistant-ui/codex-tool-detail";
import { codexThreadQuery } from "@/lib/codex-chat-state";
import { useOlderHistory } from "@/hooks/use-older-history";
import { HistoryLoadingSkeleton } from "@/components/history-loading-skeleton";
import { CodexThreadLayout } from "./codex-thread-layout";
import { CodexMessageContent, CodexMessageText } from "@/components/assistant-ui/codex-message-content";
import { CodexQuestionForm } from "@/components/assistant-ui/codex-question-form";
import { CodexModeSelect } from "@/components/assistant-ui/codex-mode-select";
import { CodexAsyncQuestionProvider, CodexAsyncQuestions } from "@/components/assistant-ui/codex-async-questions";
import { codexQuestionReply, parseCodexMessage } from "@/lib/codex-message-format";
import { WorkspaceAttachment, WorkspaceFileProvider } from "@/components/assistant-ui/workspace-file-markdown";
import { Button } from "@/components/ui/button";
import { DropdownMenu, DropdownMenuContent, DropdownMenuLabel, DropdownMenuRadioGroup, DropdownMenuRadioItem, DropdownMenuSeparator, DropdownMenuTrigger } from "@/components/ui/dropdown-menu";
import { useBoostedApiClient } from "@/lib/api-context";
import { pinWorkspaceValue as defaultPinWorkspaceValue, useWorkspaceState, useWorkspaceStore as defaultUseWorkspaceStore } from "@/lib/workspace-state";
import { chatActivity, setCachedChatStatus } from "@/lib/codex-chat-status";
import { machinePreferenceKey as defaultMachinePreferenceKey, useAppStore as defaultUseAppStore } from "@/lib/store";
import type { CodexAccessOption, CodexAttachment, CodexChatMessage, CodexChatThread, CodexCollaborationMode, CodexFileChange, MessageAttachment } from "@/lib/types";
import "./chat-panel.css";
import "./codex-chat-panel.css";

function CodexSendButton({ disabled, hasAttachments }: { disabled: boolean; hasAttachments: boolean }) {
  const aui = useAui();
  const empty = useAuiState((state) => state.composer.isEmpty);
  return empty && hasAttachments
    ? <Button type="button" className="codex-send-button" size="icon-sm" title="Send message" disabled={disabled} onClick={() => aui.thread.append({ role: "user", content: [] })}><ArrowUp /></Button>
    : <Button asChild className="codex-send-button" size="icon-sm" disabled={disabled} title="Send message"><ComposerPrimitive.Send><ArrowUp /></ComposerPrimitive.Send></Button>;
}

type CodexSendRequest = {
  text: string;
  model: string;
  reasoningEffort: string;
  accessMode: CodexAccessOption["id"];
  collaborationMode: CodexCollaborationMode;
  approvalPolicy?: string;
  attachmentIds: string[];
};

type CodexOutboxMessage = CodexChatMessage & {
  localDelivery: "sending" | "sent" | "failed";
  sendError?: string;
  request: CodexSendRequest;
};

type CodexDisplayMessage = CodexChatMessage & {
  localDelivery?: CodexOutboxMessage["localDelivery"];
  sendError?: string;
  activity?: CodexActivity;
  changesSummary?: CodexChangesSummary;
};

type CodexActivityItem = Pick<CodexChatMessage, "id" | "content" | "kind" | "attachments" | "detailRevision"> & {
  type: "commentary" | "tool" | "reasoning" | "system";
  label: string;
};

type CodexActivity = {
  items: CodexActivityItem[];
  running: boolean;
  startedAt?: string;
  durationSeconds?: number;
};

type DisplayFileChange = CodexFileChange & { sources?: { id: string; revision: string }[] };

type CodexChangesSummary = {
  files: DisplayFileChange[];
  additions: number;
  deletions: number;
};

function messagesWithOutbox(messages: CodexChatMessage[], outbox: CodexOutboxMessage[]): CodexDisplayMessage[] {
  if (!outbox.length) return messages;
  const result: CodexDisplayMessage[] = [...messages];
  for (const pending of outbox) {
    const confirmedIndex = result.findIndex((message) => message.id === pending.id);
    if (confirmedIndex >= 0) {
      result[confirmedIndex] = { ...result[confirmedIndex], localDelivery: "sent" };
      continue;
    }
    const nextIndex = result.findIndex((message) => Date.parse(message.createdAt ?? "") > Date.parse(pending.createdAt ?? ""));
    result.splice(nextIndex < 0 ? result.length : nextIndex, 0, pending);
  }
  return result;
}

const replyIdsCache = new WeakMap<CodexChatMessage, string[]>();
const CodexRetryContext = createContext<(id: string) => void>(() => undefined);

function UserMessage() {
  const id = useAuiState((state) => state.message.id);
  const content = useAuiState((state) => state.message.content.filter((part) => part.type === "text").map((part) => part.text).join("\n\n"));
  const attachments = useAuiState((state) => state.message.metadata.custom.attachments as MessageAttachment[] | undefined) ?? [];
  const delivery = useAuiState((state) => state.message.metadata.custom.localDelivery as CodexOutboxMessage["localDelivery"] | undefined);
  const sendError = useAuiState((state) => state.message.metadata.custom.sendError as string | undefined);
  const retry = useContext(CodexRetryContext);
  return (
    <MessagePrimitive.Root id={`codex-message-${id}`} className="chat-message-enter codex-message-column flex justify-end py-3">
      <div className="min-w-0 max-w-[88%]">
        {attachments.length > 0 && <div aria-label="Message attachments" className="mb-2 flex flex-wrap justify-end gap-2">{attachments.map((attachment, index) => <WorkspaceAttachment key={index} attachment={attachment} compact deferImages={!delivery} />)}</div>}
        {content && <div className="selectable-text rounded-[22px] bg-secondary px-4 py-2.5 text-left"><CodexMessageContent content={content} user /></div>}
        {delivery && <div className="codex-message-delivery" role="status" aria-live="polite">
          {delivery === "sending" && <><LoaderCircle aria-hidden="true" className="size-3 animate-spin" />Sending…</>}
          {delivery === "sent" && <><Check aria-hidden="true" className="size-3" />Sent</>}
          {delivery === "failed" && <><TriangleAlert aria-hidden="true" className="size-3 text-destructive" /><span title={sendError}>Not sent</span><button type="button" onClick={() => retry(id)}>Retry</button></>}
        </div>}
      </div>
    </MessagePrimitive.Root>
  );
}

function activityIcon(item: CodexActivityItem): LucideIcon {
  if (item.type === "reasoning") return Brain;
  if (item.type === "system") return FileText;
  if (/command|ran |npm|pnpm|cargo|git\b|shell/i.test(item.label)) return Terminal;
  if (/file|edit|patch|chang/i.test(item.label)) return FilePenLine;
  if (/search|find|read|view/i.test(item.label)) return Search;
  return Wrench;
}

function formatActivityDuration(seconds: number) {
  if (seconds < 60) return `${seconds}s`;
  const minutes = Math.floor(seconds / 60);
  const remainder = seconds % 60;
  return `${minutes}m${remainder ? ` ${remainder}s` : ""}`;
}

function runningActivityDuration(startedAt: string | undefined, fallback: number) {
  const started = Date.parse(startedAt ?? "");
  return Math.max(0, Math.floor((Date.now() - (Number.isFinite(started) ? started : fallback)) / 1000));
}

function ActivityDuration({ activity }: { activity: CodexActivity }) {
  const fallbackStart = useRef(Date.now());
  const [elapsedSeconds, setElapsedSeconds] = useState(() => activity.durationSeconds ?? runningActivityDuration(activity.startedAt, fallbackStart.current));

  useEffect(() => {
    if (!activity.running) {
      if (activity.durationSeconds !== undefined) setElapsedSeconds(activity.durationSeconds);
      return;
    }
    const update = () => setElapsedSeconds(runningActivityDuration(activity.startedAt, fallbackStart.current));
    update();
    const timer = window.setInterval(update, 1000);
    return () => window.clearInterval(timer);
  }, [activity.durationSeconds, activity.running, activity.startedAt]);

  return <span>{activity.running ? "Working" : "Worked"} for {formatActivityDuration(elapsedSeconds)}</span>;
}

const ActivityItemRow = memo(function ActivityItemRow({ item }: { item: CodexActivityItem }) {
  if (item.type === "commentary") {
    return <div className="codex-activity-commentary"><CodexMessageContent content={item.content} attachments={item.attachments} /></div>;
  }
  const Icon = activityIcon(item);
  return <CodexToolDisclosure id={item.id} revision={item.detailRevision} content={item.content} attachments={item.attachments} className="codex-activity-item" bodyClassName="codex-activity-item-body">
    <summary>
      <Icon aria-hidden="true" />
      <span>{item.label}</span>
      <ChevronDown aria-hidden="true" className="codex-activity-item-chevron" />
    </summary>
  </CodexToolDisclosure>;
});

function ActivityMessage() {
  const id = useAuiState((state) => state.message.id);
  const activity = useAuiState((state) => state.message.metadata.custom.activity as CodexActivity);
  const [open, setOpen] = useState(activity.running);
  const [opened, setOpened] = useState(activity.running);
  useEffect(() => {
    setOpen(activity.running);
    if (activity.running) setOpened(true);
  }, [activity.running]);
  return (
    <MessagePrimitive.Root id={`codex-message-${id}`} className="chat-message-enter codex-message-column codex-activity-message">
      <button type="button" className="codex-activity-toggle" aria-expanded={open} onClick={() => { setOpened(true); setOpen((value) => !value); }}>
        <ActivityDuration activity={activity} />
        <ChevronDown aria-hidden="true" />
        <span className="codex-activity-rule" aria-hidden="true" />
      </button>
      <div className="codex-activity-disclosure" data-open={open ? "true" : "false"}>
        <div className="codex-activity-disclosure-inner" aria-hidden={!open} inert={!open}>
          {(open || opened) && activity.items.map((item) => <ActivityItemRow key={item.id} item={item} />)}
        </div>
      </div>
    </MessagePrimitive.Root>
  );
}

function changeCountLabel(count: number) {
  return `${count} ${count === 1 ? "file" : "files"}`;
}

function ChangeStats({ additions, deletions }: { additions: number; deletions: number }) {
  return <span className="codex-change-stats"><b>+{additions}</b><i>−{deletions}</i></span>;
}

function useOpenChangesPanel() {
  const host = useHostServices();
  const useAppStore = host?.useAppStore ?? defaultUseAppStore;
  const dispatch = host?.dispatch ?? dispatchWindowEvent;
  return (path?: string, diff?: string) => {
  useAppStore.getState().openGitDiff(path ? { path, staged: false, ...(diff ? { diff } : {}) } : undefined);
  dispatch(new CustomEvent("boosted:open-panel", { detail: "git" }));
  };
}

function RunChangesToast({ summary }: { summary: CodexChangesSummary }) {
  const openChangesPanel = useOpenChangesPanel();
  return <button type="button" className="codex-run-changes-toast" aria-label={`View ${changeCountLabel(summary.files.length)} changed`} aria-live="polite" onClick={() => openChangesPanel()}>
    <span>{changeCountLabel(summary.files.length)} changed</span>
    <ChangeStats additions={summary.additions} deletions={summary.deletions} />
  </button>;
}

function ChangeFileButton({ change }: { change: DisplayFileChange }) {
  const openChangesPanel = useOpenChangesPanel();
  const api = useBoostedApiClient();
  const thread = useContext(CodexDetailScope);
  const client = useQueryClient();
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState<string>();
  const open = async () => {
    if (!change.sources?.length) { openChangesPanel(change.path, change.diff); return; }
    setLoading(true); setError(undefined);
    try {
      const details = await Promise.all(change.sources.map((source) => client.fetchQuery(codexToolDetailQuery(api, thread, source.id, source.revision))));
      const diff = details.flatMap((detail) => detail.changes?.filter((file) => file.path === change.path).map((file) => file.diff) ?? []).filter(Boolean).join("\n");
      openChangesPanel(change.path, [change.diff, diff].filter(Boolean).join("\n"));
    } catch (cause) { setError(cause instanceof Error ? cause.message : "Unable to load file changes."); }
    finally { setLoading(false); }
  };
  return <div>
    <button type="button" className="codex-change-file" disabled={loading} onClick={() => void open()}>
      <span title={change.path}>{change.path}</span>
      {loading ? <LoaderCircle className="size-3 animate-spin" /> : <ChangeStats additions={change.additions} deletions={change.deletions} />}
    </button>
    {error && <p role="alert" className="text-xs text-destructive">{error} <button type="button" onClick={() => void open()}>Retry file changes</button></p>}
  </div>;
}

function ChangesMessage() {
  const openChangesPanel = useOpenChangesPanel();
  const id = useAuiState((state) => state.message.id);
  const summary = useAuiState((state) => state.message.metadata.custom.changesSummary as CodexChangesSummary);
  const [expanded, setExpanded] = useState(false);
  const hiddenCount = Math.max(0, summary.files.length - 3);
  const files = expanded ? summary.files : summary.files.slice(0, 3);
  return <MessagePrimitive.Root id={`codex-message-${id}`} className="chat-message-enter codex-message-column py-3">
    <section className="codex-changes-block" aria-label={`Edited ${changeCountLabel(summary.files.length)}`}>
      <header>
        <span className="codex-changes-icon" aria-hidden="true"><FileDiff /></span>
        <div><strong>Edited {changeCountLabel(summary.files.length)}</strong><ChangeStats additions={summary.additions} deletions={summary.deletions} /></div>
        <Button type="button" variant="outline" size="sm" onClick={() => openChangesPanel()}>View changes</Button>
      </header>
      <div className="codex-changes-files">{files.map((change) => <ChangeFileButton key={change.path} change={change} />)}
      {hiddenCount > 0 && <button type="button" className="codex-changes-expand" aria-expanded={expanded} onClick={() => setExpanded((value) => !value)}>
        <span>{expanded ? "Show fewer files" : `Show ${hiddenCount} more ${hiddenCount === 1 ? "file" : "files"}`}</span><ChevronDown aria-hidden="true" />
      </button>}</div>
    </section>
  </MessagePrimitive.Root>;
}

function AssistantMessage() {
  const id = useAuiState((state) => state.message.id);
  const kind = useAuiState((state) => String(state.message.metadata.custom.kind ?? "message"));
  const label = useAuiState((state) => String(state.message.metadata.custom.label ?? "Tool call"));
  const revision = useAuiState((state) => state.message.metadata.custom.detailRevision as string | undefined);
  const attachments = useAuiState((state) => state.message.metadata.custom.attachments as MessageAttachment[] | undefined);
  const content = useAuiState((state) => state.message.content.filter((part) => part.type === "text").map((part) => part.text).join("\n\n"));

  const hasQuestions = useAuiState((state) => Boolean((state.message.metadata.custom.questions as CodexChatMessage["questions"])?.length));
  if (kind === "activity") return <ActivityMessage />;
  if (kind === "changes") return <ChangesMessage />;

  if (kind === "system") {
    return <MessagePrimitive.Root id={`codex-message-${id}`} className="codex-message-column py-2 text-xs text-muted-foreground"><CodexMessageText /></MessagePrimitive.Root>;
  }
  if (kind === "tool" || kind === "reasoning") {
    return (
      <MessagePrimitive.Root id={`codex-message-${id}`} className="codex-message-column py-0.5">
        <CodexToolDisclosure id={id} revision={revision} content={content || (kind === "reasoning" ? "No reasoning summary provided." : "")} attachments={attachments} className="group rounded-xl bg-secondary/50 text-xs" bodyClassName="max-h-72 overflow-auto border-t border-border/50 px-3 py-2 text-xs">
          <summary className="flex cursor-pointer list-none items-center gap-2 px-3 py-2 text-muted-foreground marker:hidden hover:text-foreground [&::-webkit-details-marker]:hidden">
            <ChevronRight className="size-3 shrink-0 transition-transform group-open:rotate-90" />
            <Wrench className="size-3 shrink-0" />
            <span className="min-w-0 truncate font-mono text-[11px]">{kind === "reasoning" ? "Reasoning summary" : label}</span>
          </summary>
        </CodexToolDisclosure>
      </MessagePrimitive.Root>
    );
  }

  return (
    <MessagePrimitive.Root id={`codex-message-${id}`} className="chat-message-enter codex-message-column py-3">
      <div className="min-w-0">
        <CodexMessageText />
        {hasQuestions && <CodexAsyncQuestions />}
      </div>
    </MessagePrimitive.Root>
  );
}

const timelineTextCache = new WeakMap<CodexChatMessage, string>();
function timelineText(message: CodexChatMessage) {
  const cached = timelineTextCache.get(message);
  if (cached !== undefined) return cached;
  const text = message.content
    .replace(/```[\s\S]*?```/g, " Code snippet ")
    .replace(/!\[[^\]]*\]\([^)]*\)/g, " Attachment ")
    .replace(/\[([^\]]+)\]\([^)]*\)/g, "$1")
    .replace(/[*_`>#~-]/g, " ")
    .replace(/\s+/g, " ")
    .trim();
  timelineTextCache.set(message, text);
  return text;
}

type TimelineEntry = { id: string; title: string; preview: string; markerWidth: number };

function useStableIds(ids: string[]) {
  const previous = useRef(ids);
  if (previous.current.length !== ids.length || ids.some((id, index) => id !== previous.current[index])) previous.current = ids;
  return previous.current;
}

function ChatTimeline({ entries }: { entries: TimelineEntry[] }) {
  const navigationRef = useRef<HTMLElement>(null);
  const [activeId, setActiveId] = useState(entries.at(-1)?.id);
  // Streaming changes a marker's preview. Only changes in marker membership or
  // order require attaching listeners and measuring the rows again.
  const markerOrder = useStableIds(entries.map((entry) => entry.id));
  const update = useEffectEvent((viewport: HTMLElement) => {
    const bounds = viewport.getBoundingClientRect();
    const focusLine = bounds.top + Math.min(bounds.height * .34, 240);
    let low = 0;
    let high = entries.length - 1;
    let closest = entries[0];
    let distance = Infinity;
    while (low <= high) {
      const middle = Math.floor((low + high) / 2);
      const entry = entries[middle];
      const element = document.getElementById(`codex-message-${entry.id}`);
      if (!element) return;
      const offset = element.getBoundingClientRect().top - focusLine;
      if (Math.abs(offset) < distance || (Math.abs(offset) === distance && offset <= 0)) {
        closest = entry;
        distance = Math.abs(offset);
      }
      if (offset < 0) low = middle + 1;
      else high = middle - 1;
    }
    if (closest) setActiveId(closest.id);
  });

  useEffect(() => {
    const viewport = navigationRef.current?.closest(".codex-thread-root")?.querySelector<HTMLElement>(".codex-thread-viewport");
    if (!viewport) return;
    let frame = 0;
    const schedule = () => {
      if (!frame) frame = requestAnimationFrame(() => { frame = 0; update(viewport); });
    };
    schedule();
    viewport.addEventListener("scroll", schedule, { passive: true });
    const resize = new ResizeObserver(schedule);
    resize.observe(viewport);
    return () => {
      cancelAnimationFrame(frame);
      viewport.removeEventListener("scroll", schedule);
      resize.disconnect();
    };
  }, [markerOrder]);

  if (entries.length < 2) return null;
  return <nav ref={navigationRef} className="chat-timeline" aria-label="Conversation timeline">
    <div className="chat-timeline-track">{entries.map((entry) => <TimelineMarker key={entry.id} entry={entry} active={activeId === entry.id} />)}</div>
  </nav>;
}

const TimelineMarker = memo(function TimelineMarker({ entry, active }: { entry: TimelineEntry; active: boolean }) {
  return <button
      type="button"
      className="chat-timeline-marker"
      data-active={active ? "true" : undefined}
      style={{ "--timeline-marker-width": `${entry.markerWidth}px` } as CSSProperties}
      aria-label={`Jump to: ${entry.title}`}
      onClick={() => document.getElementById(`codex-message-${entry.id}`)?.scrollIntoView({ behavior: "smooth", block: "center" })}
    >
      <span aria-hidden="true" />
      <span className="chat-timeline-preview" role="tooltip">
        <strong>{entry.title}</strong>
        {entry.preview && <small>{entry.preview}</small>}
      </span>
    </button>;
});

function toolLabel(content: string) {
  const firstLine = content.split("\n").find((line) => line.trim()) ?? "Tool call";
  const label = firstLine.replace(/[*`>#]/g, "").replace(/^\$\s*/, "").trim();
  return label.length > 96 ? `${label.slice(0, 93)}...` : label;
}

const activityItemCache = new WeakMap<CodexDisplayMessage, CodexActivityItem>();
function activityItem(message: CodexDisplayMessage): CodexActivityItem {
  const cached = activityItemCache.get(message);
  if (cached) return cached;
  const type = message.phase === "commentary" || message.kind === "message"
    ? "commentary"
    : message.kind === "reasoning"
      ? "reasoning"
      : message.kind === "system"
        ? "system"
        : "tool";
  const label = type === "reasoning" ? "Thought through the approach" : toolLabel(message.content);
  const content = type === "reasoning" && !message.content ? "No reasoning summary provided." : message.content;
  const item: CodexActivityItem = { id: message.id, content, kind: message.kind, attachments: message.attachments, detailRevision: message.detailRevision, type, label };
  activityItemCache.set(message, item);
  return item;
}

const activityCache = new WeakMap<CodexDisplayMessage, {
  source: CodexDisplayMessage[]; running: boolean; endedAt?: string; row: CodexDisplayMessage;
}>();

function activityMessage(source: CodexDisplayMessage[], running: boolean, endedAt?: string): CodexDisplayMessage {
  const first = source[0];
  const cached = activityCache.get(first);
  if (cached && cached.running === running && cached.endedAt === endedAt && cached.source.length === source.length &&
      source.every((message, index) => message === cached.source[index])) return cached.row;

  let start = Infinity;
  let end = -Infinity;
  for (const message of source) {
    const time = Date.parse(message.createdAt ?? "");
    if (Number.isFinite(time)) {
      start = Math.min(start, time);
      end = Math.max(end, time);
    }
  }
  const finalTime = Date.parse(endedAt ?? "");
  if (Number.isFinite(finalTime)) end = Math.max(end, finalTime);
  const row: CodexDisplayMessage = {
    id: `activity-${first.id}`, role: "assistant", kind: "reasoning", content: "", createdAt: first.createdAt,
    activity: {
      items: source.map(activityItem), running,
      startedAt: Number.isFinite(start) ? new Date(start).toISOString() : undefined,
      durationSeconds: end > start ? Math.max(1, Math.round((end - start) / 1000)) : undefined,
    },
  };
  activityCache.set(first, { source, running, endedAt, row });
  return row;
}

function summarizeChanges(messages: CodexDisplayMessage[]): CodexChangesSummary | undefined {
  const files = new Map<string, DisplayFileChange>();
  for (const message of messages) {
    for (const change of message.changes ?? []) {
      const current = files.get(change.path);
      files.delete(change.path);
      files.set(change.path, {
        path: change.path,
        additions: (current?.additions ?? 0) + change.additions,
        deletions: (current?.deletions ?? 0) + change.deletions,
        diff: [current?.diff, change.diff].filter(Boolean).join("\n") || undefined,
        sources: [...(current?.sources ?? []), ...(message.detailRevision ? [{ id: message.id, revision: message.detailRevision }] : [])],
      });
    }
  }
  if (files.size === 0) return undefined;
  const entries = [...files.values()].reverse();
  return {
    files: entries,
    additions: entries.reduce((total, change) => total + change.additions, 0),
    deletions: entries.reduce((total, change) => total + change.deletions, 0),
  };
}

function compactAssistantSegment(segment: CodexDisplayMessage[], running: boolean): CodexDisplayMessage[] {
  if (segment.length === 0) return segment;
  const explicitFinal = new Set(segment
    .filter((message) => message.phase === "final_answer" || message.kind === "plan" || (message.questions?.length ?? 0) > 0)
    .map((message) => message.id));
  const hasActivity = segment.some((message) => message.phase === "commentary" || ["tool", "reasoning", "system"].includes(message.kind));
  if (explicitFinal.size === 0 && (!running || !hasActivity)) {
    const lastActivityIndex = segment.reduce((latest, message, index) => (
      message.phase === "commentary" || ["tool", "reasoning", "system"].includes(message.kind) ? index : latest
    ), -1);
    for (let index = segment.length - 1; index > lastActivityIndex; index -= 1) {
      const candidate = segment[index];
      if (candidate.kind === "message" && candidate.phase !== "commentary") {
        explicitFinal.add(candidate.id);
        break;
      }
    }
  }

  if (!hasActivity) return segment;
  const display: CodexDisplayMessage[] = [];
  let activity: CodexDisplayMessage[] = [];
  const flushActivity = (following?: CodexDisplayMessage) => {
    if (!activity.length) return;
    display.push(activityMessage(activity, running && !following, following?.createdAt));
    activity = [];
  };
  for (const message of segment) {
    if (explicitFinal.has(message.id)) {
      flushActivity(message);
      display.push(message);
    } else {
      activity.push(message);
    }
  }
  flushActivity();
  const changesSummary = !running && summarizeChanges(segment);
  if (changesSummary) display.push({
    id: `changes-${segment[0].id}`, role: "assistant", kind: "system", content: "", changesSummary,
  });
  return display;
}

type DisplayTurn = {
  source: CodexDisplayMessage[];
  running: boolean;
  messages: ThreadMessageLike[];
  marker?: TimelineEntry;
  changes?: CodexChangesSummary;
};

const turnCache = new WeakMap<CodexDisplayMessage, DisplayTurn>();

function projectTurn(messages: CodexDisplayMessage[], start: number, end: number, running: boolean): DisplayTurn {
  const first = messages[start];
  const cached = turnCache.get(first);
  if (cached && cached.running === running && cached.source.length === end - start &&
      cached.source.every((message, index) => message === messages[start + index])) return cached;

  const source = messages.slice(start, end);
  const user = first.role === "user" ? first : undefined;
  const replies = user ? source.slice(1) : source;
  const rows = compactAssistantSegment(replies, running).map(toAssistantMessage);
  let marker: TimelineEntry | undefined;
  if (user) {
    rows.unshift(toAssistantMessage(user));
    const title = timelineText(user);
    const preview = replies.filter((message) => message.phase !== "commentary" &&
      message.kind !== "tool" && message.kind !== "reasoning" && message.kind !== "system")
      .map(timelineText).filter(Boolean).join(" ");
    marker = { id: user.id, title: title || "Message", preview, markerWidth: 8 + Math.min(18, Math.round(title.length / 12)) };
  }
  const turn = { source, running, messages: rows, marker, changes: running ? summarizeChanges(replies) : undefined };
  turnCache.set(first, turn);
  return turn;
}

function projectConversation(messages: CodexDisplayMessage[], isRunning: boolean) {
  const rows: ThreadMessageLike[] = [];
  const markers: TimelineEntry[] = [];
  let changes: CodexChangesSummary | undefined;
  for (let start = 0; start < messages.length;) {
    let end = start + 1;
    while (end < messages.length && messages[end].role !== "user") end++;
    const turn = projectTurn(messages, start, end, isRunning && end === messages.length);
    for (const row of turn.messages) rows.push(row);
    if (turn.marker) markers.push(turn.marker);
    changes = turn.changes;
    start = end;
  }
  return { rows, markers, changes };
}

const assistantMessageCache = new WeakMap<CodexDisplayMessage, ThreadMessageLike>();
function toAssistantMessage(message: CodexDisplayMessage): ThreadMessageLike {
  const cached = assistantMessageCache.get(message);
  if (cached) return cached;
  const converted: ThreadMessageLike = {
    id: message.id,
    role: message.role,
    content: [{ type: "text", text: message.content }],
    createdAt: message.createdAt ? new Date(message.createdAt) : undefined,
    metadata: { custom: { detailRevision: message.detailRevision, kind: message.activity ? "activity" : message.changesSummary ? "changes" : message.kind, activity: message.activity, changesSummary: message.changesSummary, attachments: message.attachments, questions: message.questions, label: message.kind === "tool" ? toolLabel(message.content) : undefined, localDelivery: message.localDelivery, sendError: message.sendError } },
  };
  assistantMessageCache.set(message, converted);
  return converted;
}

function passthroughMessage(message: ThreadMessageLike): ThreadMessageLike {
  return message;
}

function createClientMessageId() {
  return globalThis.crypto?.randomUUID?.() ?? `web-${Date.now()}-${Math.random().toString(36).slice(2)}`;
}

function CodexDraftSync({ runtime, sessionKey }: { runtime: AssistantRuntime; sessionKey: string }) {
  const host = useHostServices();
  const pinWorkspaceValue = host?.workspace.pinWorkspaceValue ?? defaultPinWorkspaceValue;
  const useWorkspaceStore = host?.workspace.useWorkspaceStore ?? defaultUseWorkspaceStore;
  useEffect(() => {
    const composer = runtime.thread.composer;
    const key = `${sessionKey}:draft`;
    const { generation, values, write } = useWorkspaceStore.getState();
    const unpin = pinWorkspaceValue(key);
    composer.setText(typeof values[key] === "string" ? values[key] : "");
    const unsubscribe = composer.subscribe(() => write(key, composer.getState().text, "", generation));
    return () => { unsubscribe(); unpin(); };
  }, [runtime, sessionKey]);
  return null;
}

const TranscriptContext = createContext<CodexChatThread | undefined>(undefined);
const RunChangesContext = createContext<CodexChangesSummary | undefined>(undefined);

function CurrentRunChanges() {
  const summary = useContext(RunChangesContext);
  return summary ? <RunChangesToast summary={summary} /> : null;
}

function ChatComposer({ hasAttachments, canSend, onPaste, tray, children }: {
  hasAttachments: boolean;
  canSend: boolean;
  onPaste(event: ClipboardEvent<HTMLTextAreaElement>): void;
  tray: ReactNode;
  children: ReactNode;
}) {
  const aui = useAui();
  const sendAttachments = () => {
    if (canSend) aui.thread.append({ role: "user", content: [] });
  };
  return (
    <ComposerPrimitive.Root className="codex-message-composer rounded-[24px] border border-border/40 bg-secondary px-3 py-2 focus-within:border-ring" onSubmit={(event) => {
      if (hasAttachments && aui.composer.getState().isEmpty) { event.preventDefault(); sendAttachments(); }
    }}>
      {tray}
      <ComposerPrimitive.Input className="block max-h-40 min-h-14 w-full resize-none bg-transparent px-1 py-1.5 text-sm leading-5 outline-none placeholder:text-muted-foreground" placeholder="Message Codex..." aria-label="Message Codex" onPaste={onPaste} onKeyDown={(event) => {
        if (event.key === "Enter" && !event.shiftKey && !event.nativeEvent.isComposing && hasAttachments && aui.composer.getState().isEmpty) { event.preventDefault(); sendAttachments(); }
      }} autoFocus />
      {children}
    </ComposerPrimitive.Root>
  );
}

const messageComponents = { UserMessage, AssistantMessage };
function TranscriptMessages() {
  const ids = unstable_useThreadMessageIds();
  return useMemo(() => ids.map((id, index) => <ThreadPrimitive.MessageByIndex key={id} index={index} components={messageComponents} />), [ids]);
}

const CodexTranscript = memo(function CodexTranscript({ chat, runtimeDefaults, onThreadChange }: {
  chat: CodexChatThread["chat"];
  runtimeDefaults: CodexChatThread["runtimeDefaults"];
  onThreadChange?: (threadId: string) => void;
}) {
  const host = useHostServices();
  const machinePreferenceKey = host?.machinePreferenceKey ?? defaultMachinePreferenceKey;
  const useAppStore = host?.useAppStore ?? defaultUseAppStore;
  const useWorkspaceStore = host?.workspace.useWorkspaceStore ?? defaultUseWorkspaceStore;
  const dispatch = host?.dispatch ?? dispatchWindowEvent;
  const api = useBoostedApiClient();
  const queryClient = useQueryClient();
  const selectCodexChat = useAppStore((state) => state.selectCodexChat);
  const fileInputRef = useRef<HTMLInputElement>(null);
  const isRunning = ["running", "waiting"].includes(chatActivity(chat.status));
  const sessionKey = `codex:${chat.id}`;
  const setIsRunning = useCallback((running: boolean) => setCachedChatStatus(queryClient, chat.id, running ? "active" : "idle"), [queryClient, chat.id]);
  const [error, setError] = useWorkspaceState<string | undefined>(`${sessionKey}:error`, undefined);
  const [outbox, setOutbox] = useWorkspaceState<CodexOutboxMessage[]>(`${sessionKey}:outbox`, []);
  const [model, setModel] = useWorkspaceState(`${sessionKey}:model`, () => runtimeDefaults?.model ?? localStorage.getItem(machinePreferenceKey("boosted.codex.model")) ?? chat.model ?? "");
  const [reasoningEffort, setReasoningEffort] = useWorkspaceState(`${sessionKey}:reasoningEffort`, () => runtimeDefaults?.reasoningEffort ?? localStorage.getItem(machinePreferenceKey("boosted.codex.effort")) ?? "");
  const [collaborationMode, setCollaborationMode] = useWorkspaceState<CodexCollaborationMode>(`${sessionKey}:collaborationMode`, () => runtimeDefaults?.collaborationMode === "plan" ? "plan" : "default");
  const [accessMode, setAccessMode] = useWorkspaceState<CodexAccessOption["id"]>(`${sessionKey}:accessMode`, () => {
    const stored = runtimeDefaults?.accessMode ?? localStorage.getItem(machinePreferenceKey("boosted.codex.access"));
    return stored === "workspaceWrite" || stored === "readOnly" ? stored : "fullAccess";
  });
  const [attachments, setAttachments] = useWorkspaceState<CodexAttachment[]>(`${sessionKey}:attachments`, []);
  const [isUploading, setIsUploading] = useState(false);
  const sendingIdsRef = useRef(new Set<string>());
  const codexOptions = useQuery({ queryKey: ["codex-options", chat.id], queryFn: () => api.threadCodexOptions(chat.id), staleTime: 60_000 });
  const approvals = useQuery({ queryKey: ["codex-approvals", chat.id], queryFn: () => api.codexApprovals(chat.id), refetchInterval: isRunning ? 2000 : false });
  const selectedModel = codexOptions.data?.models.find((entry) => entry.model === model || entry.id === model);
  const selectedAccess = codexOptions.data?.accessModes.find((entry) => entry.id === accessMode);
  const supportsImages = selectedModel?.inputModalities.includes("image") ?? false;

  useEffect(() => {
    if (!codexOptions.data) return;
    const nextModel = codexOptions.data.models.find((entry) => entry.model === model || entry.id === model)
      ?? codexOptions.data.models.find((entry) => entry.model === chat.model)
      ?? codexOptions.data.models.find((entry) => entry.model === codexOptions.data?.defaultModel)
      ?? codexOptions.data.models[0];
    if (nextModel && nextModel.model !== model) {
      setModel(nextModel.model);
      setReasoningEffort(nextModel.defaultReasoningEffort);
      localStorage.setItem(machinePreferenceKey("boosted.codex.model"), nextModel.model);
      localStorage.setItem(machinePreferenceKey("boosted.codex.effort"), nextModel.defaultReasoningEffort);
    } else if (nextModel && !nextModel.supportedReasoningEfforts.some((effort) => effort.id === reasoningEffort)) {
      setReasoningEffort(nextModel.defaultReasoningEffort);
      localStorage.setItem(machinePreferenceKey("boosted.codex.effort"), nextModel.defaultReasoningEffort);
    }
    if (!codexOptions.data.accessModes.some((entry) => entry.id === accessMode)) {
      setAccessMode(codexOptions.data.defaultAccessMode);
      localStorage.setItem(machinePreferenceKey("boosted.codex.access"), codexOptions.data.defaultAccessMode);
    }
  }, [accessMode, codexOptions.data, model, reasoningEffort, chat.model]);

  const dispatchMessage = useCallback(async (pending: CodexOutboxMessage) => {
    if (sendingIdsRef.current.has(pending.id)) return;
    const generation = useWorkspaceStore.getState().generation;
    sendingIdsRef.current.add(pending.id);
    setOutbox((current) => current.map((message) => message.id === pending.id ? { ...message, localDelivery: "sending", sendError: undefined } : message));
    setIsRunning(true);
    setError(undefined);
    try {
      // The outbox already owns the visible message, so stale snapshots can be
      // cancelled without delaying or erasing the local send.
      await queryClient.cancelQueries({ queryKey: ["codex-chat", chat.id], exact: true });
      if (useWorkspaceStore.getState().generation !== generation) return;
      const request = pending.request;
      const started = await api.sendCodexMessage(chat.id, request.text, pending.id, {
        model: request.model,
        reasoningEffort: request.reasoningEffort,
        accessMode: request.accessMode,
        collaborationMode: request.collaborationMode,
        approvalPolicy: request.approvalPolicy,
        attachmentIds: request.attachmentIds,
      });
      if (useWorkspaceStore.getState().generation !== generation) return;
      setOutbox((current) => current.map((message) => message.id === pending.id ? { ...message, localDelivery: "sent", sendError: undefined } : message));
      if (started.threadId !== chat.id) {
        const workspace = useWorkspaceStore.getState();
        workspace.write<CodexOutboxMessage[]>(`codex:${started.threadId}:outbox`, (current) => current.some((message) => message.id === pending.id) ? current : [...current, { ...pending, localDelivery: "sent" }], [], generation);
        setIsRunning(false);
        void queryClient.invalidateQueries({ queryKey: ["codex-chats"] });
        if (onThreadChange) {
          onThreadChange(started.threadId);
        } else if (useAppStore.getState().selectedCodexChatId === chat.id) {
          selectCodexChat(started.threadId);
          dispatch(new CustomEvent("boosted:open-codex-chat", {
            detail: {
              threadId: started.threadId,
              title: chat.title,
              replaceThreadId: chat.id,
            },
          }));
        }
      }
    } catch (cause) {
      if (useWorkspaceStore.getState().generation !== generation) return;
      const sendError = cause instanceof Error ? cause.message : "Unable to send message.";
      setOutbox((current) => current.map((message) => message.id === pending.id ? { ...message, localDelivery: "failed", sendError } : message));
      setIsRunning(false);
    } finally { sendingIdsRef.current.delete(pending.id); }
  }, [api, onThreadChange, queryClient, selectCodexChat, setError, setIsRunning, setOutbox, chat.id, chat.title]);

  const retryMessage = useCallback((id: string) => {
    const pending = outbox.find((message) => message.id === id);
    if (pending) void dispatchMessage(pending);
  }, [dispatchMessage, outbox]);

  const sendMessage = useCallback(async (message: AppendMessage) => {
    const text = message.content.filter((part) => part.type === "text").map((part) => part.text).join("\n").trim();
    if ((!text && attachments.length === 0) || !model || !reasoningEffort) return;
    const id = createClientMessageId();
    const outgoingAttachments = attachments.map((attachment) => ({ name: attachment.name, mimeType: attachment.mimeType, uploadId: attachment.id }));
    const pending: CodexOutboxMessage = {
      id,
      role: "user",
      content: text,
      attachments: outgoingAttachments,
      kind: "message",
      createdAt: new Date().toISOString(),
      localDelivery: "sending",
      request: {
        text,
        model,
        reasoningEffort,
        accessMode,
        collaborationMode,
        approvalPolicy: accessMode === runtimeDefaults?.accessMode ? runtimeDefaults?.approvalPolicy : "never",
        attachmentIds: attachments.map((attachment) => attachment.id),
      },
    };
    // Insert synchronously before cancellation or network work. The composer and
    // attachment tray can clear immediately because the outbox now owns the send.
    setOutbox((current) => [...current, pending]);
    setAttachments([]);
    void dispatchMessage(pending);
  }, [accessMode, attachments, collaborationMode, dispatchMessage, model, reasoningEffort, setAttachments, setOutbox, runtimeDefaults?.accessMode, runtimeDefaults?.approvalPolicy]);

  const uploadFiles = useCallback(async (incoming: File[]) => {
    const availableSlots = Math.max(0, 4 - attachments.length);
    const files = incoming
      .filter((file) => ["image/png", "image/jpeg", "image/webp", "image/gif"].includes(file.type))
      .slice(0, availableSlots);
    if (files.length === 0) {
      if (incoming.length > 0 && availableSlots > 0) setError("Images must be PNG, JPEG, WebP, or GIF files.");
      return;
    }
    if (!supportsImages) {
      setError("The selected Codex model does not support image input.");
      return;
    }
    if (isRunning || isUploading) return;
    setIsUploading(true);
    setError(undefined);
    const uploaded: CodexAttachment[] = [];
    try {
      for (const file of files) uploaded.push(await api.uploadCodexAttachment(file));
    } catch (cause) {
      setError(cause instanceof Error ? cause.message : "Unable to upload image.");
    } finally {
      if (uploaded.length > 0) setAttachments((current) => [...current, ...uploaded].slice(0, 4));
      setIsUploading(false);
    }
  }, [attachments.length, isRunning, isUploading, supportsImages]);

  const uploadImages = useCallback((event: ChangeEvent<HTMLInputElement>) => {
    const files = Array.from(event.target.files ?? []);
    event.target.value = "";
    void uploadFiles(files);
  }, [uploadFiles]);

  const pasteImages = useCallback((event: ClipboardEvent<HTMLTextAreaElement>) => {
    const files = Array.from(event.clipboardData.items)
      .filter((item) => item.kind === "file" && item.type.startsWith("image/"))
      .map((item) => item.getAsFile())
      .filter((file): file is File => Boolean(file));
    if (files.length === 0) return;
    event.preventDefault();
    void uploadFiles(files);
  }, [uploadFiles]);

  const removeAttachment = useCallback((attachment: CodexAttachment) => {
    setAttachments((current) => current.filter((entry) => entry.id !== attachment.id));
    void api.removeCodexAttachment(attachment.id).catch((cause) => {
      setError(cause instanceof Error ? cause.message : "Unable to remove image.");
    });
  }, []);

  const selectModel = useCallback((value: string) => {
    const next = codexOptions.data?.models.find((entry) => entry.model === value);
    setModel(value);
    localStorage.setItem(machinePreferenceKey("boosted.codex.model"), value);
    if (next) {
      setReasoningEffort(next.defaultReasoningEffort);
      localStorage.setItem(machinePreferenceKey("boosted.codex.effort"), next.defaultReasoningEffort);
      if (!next.inputModalities.includes("image")) {
        const removed = attachments;
        setAttachments([]);
        void Promise.all(removed.map((attachment) => api.removeCodexAttachment(attachment.id))).catch(() => undefined);
      }
    }
  }, [attachments, codexOptions.data]);

  const selectEffort = useCallback((value: string) => {
    setReasoningEffort(value);
    localStorage.setItem(machinePreferenceKey("boosted.codex.effort"), value);
  }, []);

  const selectAccess = useCallback((value: string) => {
    const next = value as CodexAccessOption["id"];
    setAccessMode(next);
    localStorage.setItem(machinePreferenceKey("boosted.codex.access"), next);
  }, []);

  const cancelTurn = useCallback(async () => {
    try {
      await api.stopCodexTurn(chat.id);
    } catch (cause) {
      setError(cause instanceof Error ? cause.message : "Unable to stop Codex.");
      throw cause;
    }
  }, [chat.id]);

  const replyToQuestions = useCallback(async (messageId: string, questions: NonNullable<CodexChatMessage["questions"]>, answers: Record<string, { answers: string[] }>) => {
    const generation = useWorkspaceStore.getState().generation;
    const started = await api.sendCodexMessage(chat.id, codexQuestionReply(messageId, questions, answers), createClientMessageId(), { model, reasoningEffort, accessMode, collaborationMode, approvalPolicy: accessMode === runtimeDefaults?.accessMode ? runtimeDefaults?.approvalPolicy : "never" });
    if (useWorkspaceStore.getState().generation !== generation) return;
    setIsRunning(true);
    if (started.threadId !== chat.id) {
      setIsRunning(false);
      if (onThreadChange) {
        onThreadChange(started.threadId);
      } else if (useAppStore.getState().selectedCodexChatId === chat.id) {
        selectCodexChat(started.threadId);
        dispatch(new CustomEvent("boosted:open-codex-chat", { detail: { threadId: started.threadId, title: chat.title, replaceThreadId: chat.id } }));
      }
    }
    void queryClient.invalidateQueries({ queryKey: ["codex-chat", started.threadId] });
    void queryClient.invalidateQueries({ queryKey: ["codex-chats"] });
  }, [api, accessMode, collaborationMode, model, onThreadChange, queryClient, reasoningEffort, selectCodexChat, setIsRunning, chat.id, chat.title, runtimeDefaults?.accessMode, runtimeDefaults?.approvalPolicy]);
  return <CodexRetryContext.Provider value={retryMessage}>
    <LiveTranscript isRunning={isRunning} sessionKey={sessionKey} sendMessage={sendMessage} cancelTurn={cancelTurn} replyToQuestions={replyToQuestions}
      footer={<>
            <ThreadPrimitive.ScrollToBottom asChild behavior="smooth"><Button className="absolute -top-9 right-0 z-20 shrink-0 rounded-full shadow-lg disabled:hidden" variant="secondary" size="icon-sm" aria-label="Scroll to bottom" title="Scroll to bottom"><ArrowDown /></Button></ThreadPrimitive.ScrollToBottom>
            <div className="codex-message-column">
              <div className="codex-composer-requests">
              <CurrentRunChanges />
              {approvals.data?.map((approval) => approval.method === "item/tool/requestUserInput"
                ? <div key={approval.id} className="mb-2"><CodexQuestionForm requestId={`${api.profileId}:${chat.id}:approval:${approval.id}`} questions={approval.params.questions ?? []} onSubmit={async (answers) => { await api.answerCodexQuestions(chat.id, approval.id, answers); void approvals.refetch(); }} /></div>
                : <div className="mb-2 rounded-md border border-border bg-secondary px-3 py-2 text-xs" key={approval.id}>
                <p className="font-medium">{approval.method.includes("commandExecution") ? "Command approval requested" : "File change approval requested"}</p>
                <pre className="my-2 max-h-40 overflow-auto whitespace-pre-wrap break-words text-[11px]">{String(approval.params.command ?? approval.params.reason ?? "Codex needs permission to continue.")}</pre>
                <div className="flex justify-end gap-2">{(["decline", "accept"] as const).map((decision) => <Button key={decision} size="sm" variant={decision === "accept" ? "default" : "outline"} onClick={async () => { try { await api.answerCodexApproval(chat.id, approval.id, decision); await approvals.refetch(); } catch (cause) { setError(cause instanceof Error ? cause.message : "Could not answer approval."); } }}>{decision === "accept" ? "Approve" : "Decline"}</Button>)}</div>
              </div>)}
              {error && <div className="mb-2 rounded-md border border-destructive/40 bg-destructive/5 px-3 py-2 text-[11px] text-destructive">{error}</div>}
              </div>
              <ChatComposer hasAttachments={attachments.length > 0} canSend={Boolean(!isRunning && !isUploading && model && reasoningEffort)} onPaste={pasteImages}
                tray={attachments.length > 0 && <div className="mb-1.5 flex flex-wrap gap-1.5">{attachments.map((attachment) => <span key={attachment.id} className="relative inline-block"><WorkspaceAttachment attachment={{ name: attachment.name, mimeType: attachment.mimeType, uploadId: attachment.id }} compact deferImages={false} /><button type="button" className="absolute right-1 top-1 rounded-full bg-background p-0.5 text-muted-foreground hover:text-foreground" aria-label={`Remove ${attachment.name}`} onClick={() => removeAttachment(attachment)}><X className="size-3" /></button></span>)}</div>}>
                <div className="codex-composer-controls mt-1 text-xs text-muted-foreground">
                  <input ref={fileInputRef} className="hidden" type="file" accept="image/png,image/jpeg,image/webp,image/gif" multiple onChange={uploadImages} />
                  <Button type="button" variant="ghost" size="icon-sm" className="size-7 rounded-full" title={supportsImages ? "Attach images" : "Selected model does not support images"} disabled={!supportsImages || attachments.length >= 4 || isRunning || isUploading} onClick={() => fileInputRef.current?.click()}>{isUploading ? <LoaderCircle className="animate-spin" /> : <Plus />}</Button>
                  <CodexModeSelect value={collaborationMode} onChange={setCollaborationMode} disabled={isRunning} />
                  <DropdownMenu>
                    <DropdownMenuTrigger asChild><button type="button" className="new-task-option codex-model-option" aria-label="Codex model and reasoning"><Bot className="size-3.5" /><span className="max-w-40 truncate">{selectedModel?.displayName ?? (codexOptions.isLoading ? "Loading Codex…" : "Codex")}</span>{reasoningEffort && <span className="codex-effort-label capitalize text-muted-foreground">· {reasoningEffort}</span>}<ChevronDown /></button></DropdownMenuTrigger>
                    <DropdownMenuContent align="start" side="top" className="w-80 max-w-[calc(100vw-1rem)]">
                      <DropdownMenuLabel>Model</DropdownMenuLabel>
                      <DropdownMenuRadioGroup value={model} onValueChange={selectModel}>{codexOptions.data?.models.map((entry) => <DropdownMenuRadioItem key={entry.id} value={entry.model}><span className="min-w-0"><span className="block font-medium text-foreground">{entry.displayName}</span>{entry.description && <span className="mt-0.5 block text-[10px] leading-4 text-muted-foreground">{entry.description}</span>}</span></DropdownMenuRadioItem>)}</DropdownMenuRadioGroup>
                      {selectedModel && <><DropdownMenuSeparator /><DropdownMenuLabel>Reasoning effort</DropdownMenuLabel><DropdownMenuRadioGroup value={reasoningEffort} onValueChange={selectEffort}>{selectedModel.supportedReasoningEfforts.map((effort) => <DropdownMenuRadioItem key={effort.id} value={effort.id}><span><span className="block capitalize text-foreground">{effort.id}</span>{effort.description && <span className="mt-0.5 block text-[10px] leading-4 text-muted-foreground">{effort.description}</span>}</span></DropdownMenuRadioItem>)}</DropdownMenuRadioGroup></>}
                    </DropdownMenuContent>
                  </DropdownMenu>
                  <DropdownMenu>
                    <DropdownMenuTrigger asChild><button type="button" className="new-task-option codex-access-option ml-auto" aria-label="Codex access"><span>{selectedAccess?.label ?? "Full access"}</span><ChevronDown /></button></DropdownMenuTrigger>
                    <DropdownMenuContent align="end" side="top" className="w-72 max-w-[calc(100vw-1rem)]"><DropdownMenuLabel>Codex access</DropdownMenuLabel><DropdownMenuRadioGroup value={accessMode} onValueChange={selectAccess}>{codexOptions.data?.accessModes.map((entry) => <DropdownMenuRadioItem key={entry.id} value={entry.id}><span><span className="block font-medium text-foreground">{entry.label}</span><span className="mt-0.5 block text-[10px] leading-4 text-muted-foreground">{entry.description}</span></span></DropdownMenuRadioItem>)}</DropdownMenuRadioGroup></DropdownMenuContent>
                  </DropdownMenu>
                  <AuiIf condition={(state) => !state.thread.isRunning}><CodexSendButton disabled={!model || !reasoningEffort || isUploading} hasAttachments={attachments.length > 0} /></AuiIf>
                  <AuiIf condition={(state) => state.thread.isRunning}><Button asChild variant="ghost" className="size-8 rounded-full" size="icon-sm" title="Stop Codex"><ComposerPrimitive.Cancel><Square className="size-3 fill-current" /></ComposerPrimitive.Cancel></Button></AuiIf>
                </div>
              </ChatComposer>
            </div>
          </>}
    />
  </CodexRetryContext.Provider>;
});

function LiveTranscript({ isRunning, sessionKey, sendMessage, cancelTurn, replyToQuestions, footer }: {
  isRunning: boolean;
  sessionKey: string;
  sendMessage(message: AppendMessage): Promise<void>;
  cancelTurn(): Promise<void>;
  replyToQuestions(messageId: string, questions: NonNullable<CodexChatMessage["questions"]>, answers: Record<string, { answers: string[] }>): Promise<void>;
  footer: ReactNode;
}) {
  const thread = useContext(TranscriptContext)!;
  const api = useBoostedApiClient();
  const messages = thread.messages;
  const [outbox, setOutbox] = useWorkspaceState<CodexOutboxMessage[]>(`${sessionKey}:outbox`, []);
  const transcriptRoot = useRef<HTMLDivElement>(null);
  const history = useOlderHistory({ queryKey: ["codex-chat", thread.chat.id], page: thread,
    load: (cursor) => api.codexHistory(thread.chat.id, cursor),
    scroller: () => transcriptRoot.current?.querySelector<HTMLElement>(".codex-thread-viewport") ?? null,
  });

  const displayMessages = useMemo(() => messagesWithOutbox(messages, outbox), [messages, outbox]);
  const { rows: assistantMessages, markers, changes } = useMemo(() => projectConversation(displayMessages, isRunning), [displayMessages, isRunning]);
  const confirmedIds = useStableIds(useMemo(() => {
    if (!outbox.length) return [];
    const ids = new Set(messages.map((message) => message.id));
    return outbox.filter((message) => ids.has(message.id)).map((message) => message.id);
  }, [messages, outbox]));
  useEffect(() => {
    if (!confirmedIds.length) return;
    const confirmed = new Set(confirmedIds);
    const timer = window.setTimeout(() => setOutbox((current) => current.filter((message) => !confirmed.has(message.id))), 1200);
    return () => window.clearTimeout(timer);
  }, [confirmedIds, setOutbox]);

  const answerIds = useStableIds(useMemo(() => {
    const answered: string[] = [];
    for (const message of messages) {
      if (message.role !== "user") continue;
      let ids = replyIdsCache.get(message);
      if (!ids) {
        ids = message.content.includes("<send_user_message_question_reply") ? parseCodexMessage(message.content)
          .flatMap((part) => part.type === "question-reply" ? part.replies.flatMap((reply) => reply.questionItemId ? [reply.questionItemId] : []) : []) : [];
        replyIdsCache.set(message, ids);
      }
      for (const id of ids) answered.push(id);
    }
    return answered;
  }, [messages]));
  const answeredQuestions = useMemo(() => new Set(answerIds), [answerIds]);
  const questionContext = useMemo(() => ({ requestScope: `${api.profileId}:${thread.chat.id}`, answered: answeredQuestions, reply: replyToQuestions }), [api.profileId, thread.chat.id, answeredQuestions, replyToQuestions]);
  const runtime = useExternalStoreRuntime({
    messages: assistantMessages,
    convertMessage: passthroughMessage,
    isRunning,
    onNew: sendMessage,
    onCancel: cancelTurn,
  });

  return (
    <div ref={transcriptRoot} className="flex min-h-0 flex-1 flex-col">
    <CodexDetailScope.Provider value={thread.chat.id}>
    <WorkspaceFileProvider scope={{ kind: "codex", id: thread.chat.id }}>
      <AssistantRuntimeProvider runtime={runtime}>
        <CodexDraftSync runtime={runtime} sessionKey={sessionKey} />
        <CodexAsyncQuestionProvider value={questionContext}>
        <CodexThreadLayout timeline={<ChatTimeline entries={markers} />} footer={<RunChangesContext.Provider value={changes}>{footer}</RunChangesContext.Provider>}>
          {history.loading && <HistoryLoadingSkeleton />}
          {history.error && <p role="alert" className="codex-message-column text-xs text-destructive">{history.error} <button type="button" onClick={() => void history.loadOlder()}>Retry earlier messages</button></p>}
          <ThreadPrimitive.Empty><div className="empty-state min-h-48 flex-1"><MessageSquareText className="size-8" /><p>Send a message to continue this Codex chat.</p></div></ThreadPrimitive.Empty>
          <TranscriptMessages />
        </CodexThreadLayout>
        </CodexAsyncQuestionProvider>
      </AssistantRuntimeProvider>
    </WorkspaceFileProvider>
    </CodexDetailScope.Provider>
    </div>
  );
}

export function CodexChatPanel({ threadId, onThreadChange }: { threadId: string; onThreadChange?: (threadId: string) => void }) {
  const api = useBoostedApiClient();
  const queryClient = useQueryClient();
  const thread = useQuery(codexThreadQuery(api, queryClient, threadId));
  return (
    <div className="panel-root">
      {thread.isLoading && <div className="grid min-h-0 flex-1 place-items-center"><LoaderCircle className="size-5 animate-spin text-muted-foreground" /></div>}
      {thread.error && <div className="grid min-h-0 flex-1 place-items-center p-8 text-center text-xs text-destructive">{thread.error.message}<button type="button" onClick={() => void thread.refetch()}>Retry conversation</button></div>}
      {thread.data && <TranscriptContext.Provider value={thread.data}><CodexTranscript key={threadId} chat={thread.data.chat} runtimeDefaults={thread.data.runtimeDefaults} onThreadChange={onThreadChange} /></TranscriptContext.Provider>}
    </div>
  );
}
