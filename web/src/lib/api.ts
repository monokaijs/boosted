import type {
  FileContent,
  FileEntry,
  FolderBrowseResponse,
  GlobalSettings,
  CodexLogin,
  CodexChat,
  CodexChatThread, CodexChatMessage,
  CodexTurnStart,
  CodexAttachment,
  CodexOptions,
  CodexAccessOption,
  CodexCollaborationMode,
  CodexPendingRequest,
  GitStatus,
  GitCommit,
  Health,
  Project,
  Session,
  SetupState,
  Task,
  TaskEvent,
  TaskStatus,
  TaskAttachment,
  Integration,
  GitlabConnection,
  GitlabIssueActivity,
  IntegrationDiscoveryResult,
  IntegrationSyncResult,
  WorkspaceCodexSettings,
  User,
  ServerUpdateStatus,
} from "@/lib/types";
import { activeMachine, activeMachineToken, useMachineStore, type MachineProfile } from "@/lib/machines";

export class ApiError extends Error {
  constructor(public status: number, message: string) {
    super(message);
  }
}

export type WorkspaceFileScope =
  | { kind: "codex"; id: string }
  | { kind: "task"; id: string };

function responseFilename(header: string | null) {
  const match = header?.match(/filename="?([^";]+)"?/i);
  return match?.[1];
}

function saveBlob(blob: Blob, name: string) {
  const url = URL.createObjectURL(blob);
  const link = document.createElement("a");
  link.href = url;
  link.download = name;
  link.click();
  window.setTimeout(() => URL.revokeObjectURL(url), 1_000);
}

function json(method: string, body?: unknown): RequestInit {
  return { method, body: body === undefined ? undefined : JSON.stringify(body) };
}

type ApiClientOptions = {
  profile: Pick<MachineProfile, "id" | "baseUrl">;
  getToken: () => string | undefined;
  onUnauthorized?: (token?: string) => void | Promise<void>;
};

export function createBoostedApiClient(options: ApiClientOptions) {
  const baseUrl = options.profile.baseUrl.replace(/\/$/, "");
  const activeRequests = new Set<AbortController>();
  let offline = false;

  async function request<T>(path: string, init: RequestInit = {}): Promise<T> {
    if (offline && init.method && !["GET", "HEAD"].includes(init.method) && path !== "/auth/session") {
      throw new ApiError(0, "This machine is offline.");
    }
    const headers = new Headers(init.headers);
    headers.set("Accept", "application/json");
    if (init.body && !(init.body instanceof FormData) && !headers.has("Content-Type")) headers.set("Content-Type", "application/json");
    const token = options.getToken();
    if (token) headers.set("Authorization", `Bearer ${token}`);
    const controller = new AbortController();
    const relayAbort = () => controller.abort(init.signal?.reason);
    if (init.signal?.aborted) relayAbort();
    else init.signal?.addEventListener("abort", relayAbort, { once: true });
    activeRequests.add(controller);
    let response: Response;
    try {
      response = await fetch(`${baseUrl}/api/v1${path}`, { ...init, headers, signal: controller.signal });
    } catch (error) {
      if (error instanceof DOMException && (error.name === "AbortError" || error.name === "TimeoutError")) {
        throw new ApiError(408, "Connection timed out.");
      }
      throw new ApiError(0, error instanceof Error ? error.message : "Unable to reach the Boosted server.");
    } finally {
      activeRequests.delete(controller);
      init.signal?.removeEventListener("abort", relayAbort);
    }
    if (response.status === 204) return undefined as T;
    const body = await response.json().catch(() => ({}));
    if (!response.ok) {
      if (response.status === 401) await options.onUnauthorized?.(token);
      throw new ApiError(response.status, body.error ?? body.message ?? `Request failed (${response.status})`);
    }
    return body as T;
  }

  async function requestBlob(path: string): Promise<{ blob: Blob; name?: string }> {
    const headers = new Headers({ Accept: "*/*" });
    const token = options.getToken();
    if (token) headers.set("Authorization", `Bearer ${token}`);
    const controller = new AbortController();
    activeRequests.add(controller);
    let response: Response;
    try {
      response = await fetch(`${baseUrl}/api/v1${path}`, { headers, signal: controller.signal });
    } catch (error) {
      if (error instanceof DOMException && (error.name === "AbortError" || error.name === "TimeoutError")) {
        throw new ApiError(408, "Connection timed out.");
      }
      throw new ApiError(0, error instanceof Error ? error.message : "Unable to reach the Boosted server.");
    } finally {
      activeRequests.delete(controller);
    }
    if (!response.ok) {
      if (response.status === 401) await options.onUnauthorized?.(token);
      const body = await response.json().catch(() => ({}));
      throw new ApiError(response.status, body.error ?? body.message ?? `Request failed (${response.status})`);
    }
    return {
      blob: await response.blob(),
      name: responseFilename(response.headers.get("Content-Disposition")),
    };
  }

  function workspaceFilePath(scope: WorkspaceFileScope, path: string) {
    const resource = scope.kind === "codex" ? `/codex/chats/${encodeURIComponent(scope.id)}/file` : `/tasks/${encodeURIComponent(scope.id)}/artifact`;
    return `${resource}?path=${encodeURIComponent(path)}`;
  }

  const client = {
  featureRequest: request,
  cancelRequests: () => {
    for (const controller of activeRequests) controller.abort();
    activeRequests.clear();
  },
  health: (signal?: AbortSignal) => request<Health>("/health", { signal }),
  setupState: () => request<SetupState>("/setup"),
  createAdmin: (username: string, password: string) => request<Session>("/setup/admin", json("POST", { username, password })),
  login: (username: string, password: string) => request<Session>("/auth/login", json("POST", { username, password })),
  me: () => request<User>("/auth/me"),
  logout: () => request<void>("/auth/session", { method: "DELETE" }),
  changePassword: (currentPassword: string, nextPassword: string) => request<User>("/auth/password", json("PUT", { currentPassword, nextPassword })),
  globalSettings: () => request<GlobalSettings>("/settings/global"),
  updateGlobalSettings: (settings: Pick<GlobalSettings, "webPort" | "webUiEnabled" | "allowedIps">) => request<GlobalSettings>("/settings/global", json("PUT", settings)),
  updateStatus: () => request<ServerUpdateStatus>("/updates/status"),
  checkForUpdate: () => request<ServerUpdateStatus>("/updates/check", json("POST")),
  installUpdate: () => request<ServerUpdateStatus>("/updates/install", json("POST")),
  users: () => request<User[]>("/users"),
  createUser: (username: string, password: string) => request<User>("/users", json("POST", { username, password })),
  setUserDisabled: (id: string, disabled: boolean) => request<User>(`/users/${id}`, json("PATCH", { disabled })),
  startCodexLogin: () => request<CodexLogin>("/codex/login", json("POST")),
  codexOptions: () => request<CodexOptions>("/codex/options"),
  codexModelCatalog: () => request<CodexOptions>("/codex/options?catalog=true"),
  threadCodexOptions: (threadId: string) => request<CodexOptions>(`/codex/options?threadId=${encodeURIComponent(threadId)}`),
  uploadCodexAttachment: (file: File) => {
    const form = new FormData();
    form.append("file", file);
    return request<CodexAttachment>("/codex/attachments", { method: "POST", body: form });
  },
  codexAttachment: (id: string) => requestBlob(`/codex/attachments/${encodeURIComponent(id)}`),
  removeCodexAttachment: (id: string) => request<void>(`/codex/attachments/${encodeURIComponent(id)}`, { method: "DELETE" }),
  codexChats: (cwd: string) => request<CodexChat[]>(`/codex/chats${cwd ? `?cwd=${encodeURIComponent(cwd)}` : ""}`),
  createCodexChat: (cwd: string, model?: string) => request<CodexChat>("/codex/chats", json("POST", { cwd, model })),
  codexChat: (id: string, signal?: AbortSignal) => request<CodexChatThread>(`/codex/chats/${encodeURIComponent(id)}`, { signal }),
  codexHistory: (id: string, before: string, signal?: AbortSignal) => request<Pick<CodexChatThread, "messages" | "olderCursor">>(`/codex/chats/${encodeURIComponent(id)}/messages?before=${encodeURIComponent(before)}`, { signal }),
  codexToolDetail: (id: string, item: string, signal?: AbortSignal) => request<CodexChatMessage>(`/codex/chats/${encodeURIComponent(id)}/items/${encodeURIComponent(item)}`, { signal }),
  sendCodexMessage: (id: string, message: string, clientMessageId: string, options: { model: string; reasoningEffort: string; accessMode: CodexAccessOption["id"]; approvalPolicy?: string; attachmentIds?: string[]; collaborationMode?: CodexCollaborationMode }) => request<CodexTurnStart>(`/codex/chats/${encodeURIComponent(id)}/messages`, json("POST", { message, clientMessageId, ...options })),
  codexApprovals: (id: string) => request<CodexPendingRequest[]>(`/codex/chats/${encodeURIComponent(id)}/approvals`),
  answerCodexApproval: (id: string, requestId: string, decision: "accept" | "decline") => request<void>(`/codex/chats/${encodeURIComponent(id)}/approvals/${encodeURIComponent(requestId)}`, json("POST", { decision })),
  answerCodexQuestions: (id: string, requestId: string, answers: Record<string, { answers: string[] }>) => request<void>(`/codex/chats/${encodeURIComponent(id)}/approvals/${encodeURIComponent(requestId)}`, json("POST", { answers })),
  stopCodexTurn: (id: string) => request<void>(`/codex/chats/${encodeURIComponent(id)}/stop`, json("POST")),
  workspaceFile: (scope: WorkspaceFileScope, path: string) => requestBlob(workspaceFilePath(scope, path)),
  downloadWorkspaceFile: async (scope: WorkspaceFileScope, path: string, fallbackName: string) => {
    const file = await requestBlob(workspaceFilePath(scope, path));
    saveBlob(file.blob, file.name ?? fallbackName);
  },
  browseFolders: (path?: string) => request<FolderBrowseResponse>(`/folders${path ? `?path=${encodeURIComponent(path)}` : ""}`),
  projects: () => request<Project[]>("/projects"),
  updateProjectIcon: (projectId: string, icon: string | null) => request<Project>(`/projects/${encodeURIComponent(projectId)}/icon`, json("PUT", { icon })),
  openProject: (repoPath: string) => {
    const normalized = repoPath.trim().replace(/[\\/]+$/, "");
    const name = normalized.split(/[\\/]/).pop() || "Project";
    return request<Project>("/projects", json("POST", { name, repoPath: repoPath.trim() }));
  },
  projectFiles: (projectId: string, path = "") => request<FileEntry[]>(`/projects/${projectId}/files?path=${encodeURIComponent(path)}`),
  readProjectFile: (projectId: string, path: string) => request<FileContent>(`/projects/${projectId}/file?path=${encodeURIComponent(path)}`),
  projectBranches: (projectId: string) => request<string[]>(`/projects/${projectId}/git/branches`),
  projectBranch: (projectId: string) => request<{ branch: string }>(`/projects/${projectId}/git/branch`),
  switchProjectBranch: (projectId: string, branch: string) => request<{ branch: string }>(`/projects/${projectId}/git/branch`, json("POST", { branch })),
  uploadTaskAttachment: (file: File) => {
    const form = new FormData();
    form.append("file", file);
    return request<TaskAttachment>("/task-attachments", { method: "POST", body: form });
  },
  removePendingTaskAttachment: (id: string) => request<void>(`/task-attachments/${encodeURIComponent(id)}`, { method: "DELETE" }),
  tasks: (projectId: string) => request<Task[]>(`/tasks?projectId=${encodeURIComponent(projectId)}`),
  task: (id: string) => request<Task>(`/tasks/${id}`),
  taskSourceActivity: (id: string) => request<GitlabIssueActivity>(`/tasks/${encodeURIComponent(id)}/source/activity`),
  taskSourceAsset: (id: string, url: string) => requestBlob(`/tasks/${encodeURIComponent(id)}/source/asset?url=${encodeURIComponent(url)}`),
  createTask: (projectId: string, title: string, description: string, options: { baseBranch?: string; model?: string; reasoningEffort?: string; accessMode?: CodexAccessOption["id"]; attachmentIds?: string[] } = {}) => request<Task>("/tasks", json("POST", { projectId, title, description, ...options })),
  taskAttachment: (taskId: string, id: string) => requestBlob(`/tasks/${encodeURIComponent(taskId)}/attachments/${encodeURIComponent(id)}`),
  downloadTaskAttachment: async (taskId: string, attachment: TaskAttachment) => {
    const file = await requestBlob(`/tasks/${encodeURIComponent(taskId)}/attachments/${encodeURIComponent(attachment.id)}`);
    saveBlob(file.blob, file.name ?? attachment.name);
  },
  gitlabConnections: () => request<GitlabConnection[]>("/gitlab-connections"),
  createGitlabConnection: (input: Omit<GitlabConnection, "id">) => request<GitlabConnection>("/gitlab-connections", json("POST", input)),
  updateGitlabConnection: (id: string, input: Omit<GitlabConnection, "id">) => request<GitlabConnection>(`/gitlab-connections/${id}`, json("PUT", input)),
  deleteGitlabConnection: (id: string) => request<void>(`/gitlab-connections/${id}`, { method: "DELETE" }),
  integrations: (projectId: string) => request<Integration[]>(`/projects/${projectId}/integrations`),
  discoverIntegrationTargets: (projectId: string, input: { provider: Integration["provider"]; config: Record<string, unknown> }, signal?: AbortSignal) => request<IntegrationDiscoveryResult>(`/projects/${projectId}/integrations/discover`, { ...json("POST", input), signal }),
  createIntegration: (projectId: string, input: { provider: Integration["provider"]; name: string; config: Record<string, unknown>; enabled: boolean; syncIntervalMinutes?: number }) => request<Integration>(`/projects/${projectId}/integrations`, json("POST", input)),
  updateIntegration: (projectId: string, id: string, input: { name: string; config: Record<string, unknown>; enabled: boolean; syncIntervalMinutes?: number }) => request<Integration>(`/projects/${projectId}/integrations/${id}`, json("PUT", input)),
  deleteIntegration: (projectId: string, id: string) => request<void>(`/projects/${projectId}/integrations/${id}`, { method: "DELETE" }),
  syncIntegration: (projectId: string, id: string) => request<IntegrationSyncResult>(`/projects/${projectId}/integrations/${id}/sync`, json("POST")),
  workspaceCodexSettings: (projectId: string) => request<WorkspaceCodexSettings>(`/projects/${projectId}/codex-settings`),
  updateWorkspaceCodexSettings: (projectId: string, instructions: string) => request<{ instructions: string }>(`/projects/${projectId}/codex-settings`, json("PUT", { instructions })),
  upsertWorkspaceMcp: (projectId: string, name: string, config: Record<string, unknown>) => request<Record<string, unknown>>(`/projects/${projectId}/codex-settings/mcps`, json("POST", { name, config })),
  toggleMarkdownCheckbox: <T = unknown>(path: string, target: string, recordId: string | undefined, edit: { expected: string; offset: number; checked: boolean }) => request<T>(`${path}/checkboxes`, json("PATCH", { ...edit, target, recordId })),
  taskHistory: (id: string, before?: string, signal?: AbortSignal) => request<{ messages: TaskEvent[]; olderCursor?: string | null; historyAnchor?: string | number; pendingQuestion?: TaskEvent | null }>(`/tasks/${encodeURIComponent(id)}/history${before ? `?before=${encodeURIComponent(before)}` : ""}`, { signal }),
  taskEventDetail: (id: string, event: number, signal?: AbortSignal) => request<TaskEvent>(`/tasks/${encodeURIComponent(id)}/events/${event}`, { signal }),
  taskEvents: (id: string, after = 0) => request<TaskEvent[]>(`/tasks/${id}/events?after=${after}`),
  startTaskPlan: (id: string) => request<Task>(`/tasks/${id}/plan`, json("POST")),
  sendMessage: (id: string, message: string) => request<Task>(`/tasks/${id}/messages`, json("POST", { message })),
  answerTaskQuestions: (id: string, answers: Record<string, { answers: string[] }>) => request<Task>(`/tasks/${id}/answers`, json("POST", { answers })),
  approvePlan: (id: string, revision: number) => request<Task>(`/tasks/${id}/plan/approve`, json("POST", { revision })),
  stopTask: (id: string) => request<Task>(`/tasks/${id}/stop`, json("POST")),
  setTaskStatus: (id: string, status: TaskStatus) => request<Task>(`/tasks/${id}/status`, json("PUT", { status })),
  files: (taskId: string, path = "") => request<FileEntry[]>(`/tasks/${taskId}/files?path=${encodeURIComponent(path)}`),
  readFile: (taskId: string, path: string) => request<FileContent>(`/tasks/${taskId}/file?path=${encodeURIComponent(path)}`),
  writeFile: (taskId: string, path: string, content: string, revision: string) => request<FileContent>(`/tasks/${taskId}/file`, json("PUT", { path, content, revision })),
  gitStatus: (projectId: string) => request<GitStatus>(`/projects/${projectId}/git/status`),
  gitHistory: (projectId: string) => request<GitCommit[]>(`/projects/${projectId}/git/history`),
  gitDiff: (projectId: string, path?: string, staged = false) => request<{ diff: string }>(`/projects/${projectId}/git/diff?staged=${staged}${path ? `&path=${encodeURIComponent(path)}` : ""}`),
  gitStage: (projectId: string, paths: string[]) => request<GitStatus>(`/projects/${projectId}/git/stage`, json("POST", { paths })),
  gitUnstage: (projectId: string, paths: string[]) => request<GitStatus>(`/projects/${projectId}/git/unstage`, json("POST", { paths })),
  gitDiscard: (projectId: string, paths: string[]) => request<GitStatus>(`/projects/${projectId}/git/discard`, json("POST", { paths })),
  gitCommit: (projectId: string, message: string) => request<{ commit: string }>(`/projects/${projectId}/git/commit`, json("POST", { message })),
  };

  function webSocket(path: string) {
    const url = new URL(baseUrl);
    url.protocol = url.protocol === "https:" ? "wss:" : "ws:";
    url.pathname = `/api/v1${path}`;
    url.search = "";
    return url.toString();
  }

  return { ...client, webSocket, profileId: options.profile.id, baseUrl, setOffline: (value: boolean) => { offline = value; } };
}

export type BoostedApiClient = ReturnType<typeof createBoostedApiClient>;

const clients = new Map<string, { baseUrl: string; token?: string; api: BoostedApiClient }>();

export function getMachineApiClient(profile: MachineProfile) {
  const { id, baseUrl } = profile;
  const token = useMachineStore.getState().tokens[id];
  const existing = clients.get(id);
  if (existing && existing.baseUrl === baseUrl && existing.token === token) return existing.api;
  function currentSession() {
    const state = useMachineStore.getState();
    return state.profiles.some((entry) => entry.id === id && entry.baseUrl === baseUrl) && state.tokens[id] === token;
  }
  const api = createBoostedApiClient({
    profile,
    getToken: () => {
      if (!currentSession()) throw new ApiError(401, "This machine session has changed.");
      return token;
    },
    onUnauthorized: () => { if (token && currentSession()) return useMachineStore.getState().setToken(id); },
  });
  clients.set(id, { baseUrl, token, api });
  return api;
}

useMachineStore.subscribe((state) => {
  for (const [id, cached] of clients) {
    if (state.tokens[id] !== cached.token || !state.profiles.some((profile) => profile.id === id && profile.baseUrl === cached.baseUrl)) {
      cached.api.cancelRequests();
      clients.delete(id);
    }
  }
});

export function getActiveApiClient() {
  const profile = activeMachine();
  if (!profile) throw new ApiError(0, "Add a Boosted machine to continue.");
  return getMachineApiClient(profile);
}

export const api = new Proxy({} as BoostedApiClient, {
  get: (_target, property: keyof BoostedApiClient) => {
    return getActiveApiClient()[property];
  },
});

export function getToken() {
  return activeMachineToken();
}

export async function setToken(token?: string) {
  const state = useMachineStore.getState();
  if (state.activeId) await state.setToken(state.activeId, token);
}

export function apiWebSocket(path: string) {
  return getActiveApiClient().webSocket(path);
}
