import { useHostBindings } from "@/lib/use-host-bindings";
import { useMeshRows, openOnMachine, type MeshRow } from "@/lib/mesh";
import { WithMeshHost } from "@/components/mesh-host";
import { MachineOrigin } from "@/components/machine-origin";
import { useMemo, useState, type ReactNode } from "react";
import { useQuery } from "@tanstack/react-query";
import { ChevronDown, ChevronRight, CircleAlert, FolderPlus, LoaderCircle, MessageSquarePlus, Pin, Plus, Search, Trash2, Ellipsis, X } from "lucide-react";
import { Button } from "@/components/ui/button";
import { ProjectAvatar } from "@/components/project-avatar";
import { useWorkspaceState } from "@/lib/workspace-state";
import { chatActivity } from "@/lib/codex-chat-status";
import { useBoostedApiClient } from "@/lib/api-context";
import { createGroupsApi } from "@/features/groups/api";
import { DeleteGroupDialog } from "@/features/groups/delete-group-dialog";
import { DropdownMenu, DropdownMenuContent, DropdownMenuItem, DropdownMenuTrigger } from "@/components/ui/dropdown-menu";
import { GroupDialog } from "@/features/groups/group-dialog";
import { GroupAvatar } from "@/features/groups/group-avatar";
import { AgentAvatar } from "@/features/agents/components/session/agent-avatar";
import type { AssistantSummary } from "@/features/agents/types/assistant";
import { Separator } from "@/components/ui/separator";
import "@/features/groups/groups.css";
import { cn } from "@/lib/utils";
import type { CodexChat, Project } from "@/lib/types";
import { chatProject } from "@/lib/chat-project";
import { conversationKey, useUnreadStore, type ConversationKind } from "@/lib/unread-conversations";

type ProjectChat = { chat: MeshRow<CodexChat>; project?: Project };
type SidebarSection = "agents" | "groups" | "projects" | "recent";

function SectionHeading({ id, label, expanded, onToggle, action }: { id: string; label: string; expanded: boolean; onToggle(): void; action?: ReactNode }) {
  return <div className="chat-section-heading">
    <h2 id={`${id}-heading`}><button type="button" className="chat-section-toggle" aria-expanded={expanded} aria-controls={`${id}-content`} title={`${expanded ? "Collapse" : "Expand"} ${label}`} onClick={onToggle}>
      {expanded ? <ChevronDown /> : <ChevronRight />}<span>{label}</span>
    </button></h2>
    {action}
  </div>;
}

export function ChatList({ agents, activeAgentId, activeGroupId, activeChatId, onSelectAgent, onCreateAgent, onNewChat, onOpenProject, onClose, createGroupOpen, onCreateGroup, onGroupOpenChange }: {
  createGroupOpen?: boolean;
  onCreateGroup?(): void;
  onGroupOpenChange?(open: boolean): void;
  agents: readonly AssistantSummary[];
  activeAgentId?: string;
  activeGroupId?: string;
  activeChatId?: string;
  onSelectAgent(id: string): void;
  onCreateAgent(): void;
  onNewChat(): void;
  onOpenProject(): void;
  onClose(): void;
}) {
  const { api, useAppStore, dispatch } = useHostBindings();
  const client = useBoostedApiClient();
  const receipts = useUnreadStore((state) => state.profiles);
  function unreadMarker(kind: ConversationKind, id: string, machineId: string) {
    return receipts[machineId || client.profileId]?.[conversationKey(kind, id)]?.unread
      ? <span className="chat-unread-marker" role="img" aria-label="Unread messages" title="Unread messages" /> : null;
  }
  const groupApi = useMemo(() => createGroupsApi(client), [client]);
  const rooms = useQuery({ queryKey: ["groups"], queryFn: groupApi.list, refetchInterval: 15000 });
  const meshAgents = useMeshRows("agents", agents);
  const meshGroups = useMeshRows("groups", rooms.data);
  const [deletingGroup, setDeletingGroup] = useState<{ id: string; name: string; machineId: string }>();
  const [creatingGroup, setCreatingGroup] = useState(false);
  const [search, setSearch] = useWorkspaceState("chat-list:search", "");
  const [expanded, setExpanded] = useWorkspaceState<Set<string>>("chat-list:expanded", () => new Set());
  const [collapsedSections, setCollapsedSections] = useWorkspaceState<Set<SidebarSection>>("chat-list:collapsedSections", () => new Set());
  const [visibleCounts, setVisibleCounts] = useWorkspaceState<Record<string, number>>("chat-list:visibleCounts", {});
  const [searchOpen, setSearchOpen] = useWorkspaceState("chat-list:searchOpen", false);
  const projectId = useAppStore((state) => state.selectedProjectId);
  const projects = useQuery({ queryKey: ["projects"], queryFn: api.projects });
  const chats = useQuery({ queryKey: ["codex-chats", "all"], queryFn: () => api.codexChats(""), refetchInterval: 15_000 });
  const meshProjects = useMeshRows("projects", projects.data);
  const meshChats = useMeshRows("chats", chats.data);
  const isOwner = (id: string) => !id || id === client.profileId;
  const needle = search.trim().toLowerCase();
  const entries = useMemo(() => {
    const unique = new Map<string, ProjectChat>();
    for (const chat of meshChats) {
      const project = chatProject(meshProjects.filter((p) => p.machineId === chat.machineId), chat.cwd, chat.projectId);
      if (!needle || `${chat.title} ${chat.preview} ${project?.name ?? ""}`.toLowerCase().includes(needle)) unique.set(chat.meshKey, { chat, project });
    }
    return [...unique.values()].sort((a, b) => Date.parse(b.chat.updatedAt) - Date.parse(a.chat.updatedAt));
  }, [meshChats, meshProjects, needle]);
  const groups = meshProjects.map((project) => ({ project, entries: entries.filter((entry) => entry.chat.machineId === project.machineId && entry.project?.id === project.id) }));
  const activeChatVisibleInProject = !collapsedSections.has("projects") && groups.some(({ project, entries }) => expanded.has(project.meshKey) && entries.slice(0, visibleCounts[project.meshKey] ?? 4).some(({ chat }) => isOwner(chat.machineId) && chat.id === activeChatId));

  function toggleSection(section: SidebarSection) {
    setCollapsedSections((current) => {
      const next = new Set(current);
      if (next.has(section)) next.delete(section); else next.add(section);
      return next;
    });
  }

  function toggleProject(id: string) {
    if (expanded.has(id)) setVisibleCounts((counts) => ({ ...counts, [id]: 4 }));
    setExpanded((current) => { const next = new Set(current); if (next.has(id)) next.delete(id); else next.add(id); return next; });
  }

  function openChat(entry: ProjectChat) {
    if (entry.chat.machineId) { openOnMachine(entry.chat.machineId, { kind: "codex", id: entry.chat.id }); onClose(); return; }
    useAppStore.getState().selectCodexChat(entry.chat.id);
    useAppStore.getState().syncCodexChatProject(entry.chat.id, entry.project);
    dispatch(new CustomEvent("boosted:open-codex-chat", { detail: { threadId: entry.chat.id, title: entry.chat.title } }));
    onClose();
  }

  function chatRow(entry: ProjectChat, nested = false) {
    const selected = isOwner(entry.chat.machineId) && activeChatId === entry.chat.id && (nested || !activeChatVisibleInProject);
    const activity = chatActivity(entry.chat.status);
    const statusLabel = activity === "idle" && !["idle", "completed", "interrupted"].includes(entry.chat.status)
      ? "Status unavailable"
      : { running: "Running", waiting: "Needs your input", failed: "Failed", idle: "Idle" }[activity];
    return <button key={entry.chat.meshKey} disabled={entry.chat.offline} className={cn("chat-list-row", nested && "chat-list-child", selected && "is-selected")} aria-current={selected ? "true" : undefined} title={`${entry.chat.title}\n${entry.project?.name ?? entry.chat.cwd}\n${statusLabel}`} onClick={() => openChat(entry)}>
      <span>{entry.chat.title}</span><MachineOrigin name={entry.chat.origin} offline={entry.chat.offline} />
      {unreadMarker("codex", entry.chat.id, entry.chat.machineId)}
      {entry.chat.isPinned && <Pin className="chat-pin" aria-label="Pinned" />}
      {activity === "running" && <LoaderCircle className="chat-status chat-status-running" role="img" aria-label="Running" />}
      {activity === "waiting" && <CircleAlert className="chat-status chat-status-waiting" role="img" aria-label="Needs your input" />}
      {activity === "failed" && <CircleAlert className="chat-status chat-status-failed" role="img" aria-label="Failed" />}
    </button>;
  }

  return <section className="chat-list immersive-panel" aria-label="Chats">
    <header className="chat-list-header"><button className="chat-list-row chat-new" aria-label="New chat" onClick={onNewChat}><MessageSquarePlus /><span>New chat</span><kbd>⌘ N</kbd></button><Button variant="ghost" size="icon-sm" aria-label="Search chats" aria-expanded={searchOpen} onClick={() => { if (searchOpen) setSearch(""); setSearchOpen(!searchOpen); }}><Search /></Button><Button variant="ghost" size="icon-sm" aria-label="Open project" onClick={onOpenProject}><FolderPlus /></Button></header>
    {searchOpen && <label className="chat-search"><Search /><input autoFocus aria-label="Search chats" placeholder="Search chats" value={search} onChange={(event) => setSearch(event.target.value)} onKeyDown={(event) => { if (event.key === "Escape") { setSearch(""); setSearchOpen(false); } }} /><button aria-label="Close search" onClick={() => { setSearch(""); setSearchOpen(false); }}><X /></button></label>}
    <div className="chat-list-scroll">
      <>
        <nav className="chat-list-agents" aria-label="Agents">
          <SectionHeading id="chat-list-agents" label="Agents" expanded={!collapsedSections.has("agents")} onToggle={() => toggleSection("agents")} action={<Button variant="ghost" size="icon-sm" aria-label="New agent" title="New agent" onClick={() => { onCreateAgent(); onClose(); }}><Plus /></Button>} />
          <div id="chat-list-agents-content" hidden={collapsedSections.has("agents")}>
            {meshAgents.filter((agent) => !needle || agent.profile.name.toLowerCase().includes(needle)).map((agent) => <button key={agent.meshKey} disabled={agent.offline} type="button" className={cn("chat-list-row chat-agent-row", isOwner(agent.machineId) && activeAgentId === agent.id && "is-selected")} aria-current={isOwner(agent.machineId) && activeAgentId === agent.id ? "page" : undefined} onClick={() => { if (agent.machineId) openOnMachine(agent.machineId, { kind: "agent", id: agent.id }); else onSelectAgent(agent.id); onClose(); }}>
              <AgentAvatar name={agent.profile.name} avatar={agent.profile.avatar} className="size-6 text-[10px]" /><span>{agent.profile.name}</span><MachineOrigin name={agent.origin} offline={agent.offline} />
              {unreadMarker("agent", agent.id, agent.machineId)}
            </button>)}
          </div>
        </nav>
        <Separator className="chat-agents-divider" decorative={false} />
      </>
      <section aria-labelledby="chat-list-groups-heading">
        <SectionHeading id="chat-list-groups" label="Groups" expanded={!collapsedSections.has("groups")} onToggle={() => toggleSection("groups")} />
        <div id="chat-list-groups-content" hidden={collapsedSections.has("groups")}>
          <button className="chat-list-row chat-new" onClick={onCreateGroup ?? (() => setCreatingGroup(true))}><MessageSquarePlus /><span>New group</span></button>
          {meshGroups.filter((room) => !needle || room.name.toLowerCase().includes(needle)).map((room) => {
            const members = room.memberIds.map((id) => meshAgents.find((agent) => agent.machineId === room.machineId && agent.id === id) ?? { id, profile: { name: id, avatar: undefined } });
            const memberNames = members.map((member) => member.profile.name).join(", ");
            return <div key={room.meshKey} className="chat-group-row"><button disabled={room.offline} aria-label={[room.name, room.origin].filter(Boolean).join(" · ")} className={cn("chat-list-row", isOwner(room.machineId) && activeGroupId === room.id && "is-selected")} aria-current={isOwner(room.machineId) && activeGroupId === room.id ? "true" : undefined} onClick={() => { if (room.machineId) { openOnMachine(room.machineId, { kind: "group", id: room.id }); onClose(); return; } useAppStore.getState().selectGroup(room.id); dispatch(new CustomEvent("boosted:open-group", { detail: room.id })); onClose(); }}>
              <WithMeshHost id={room.machineId}><GroupAvatar group={room} className="size-6 rounded-md" /></WithMeshHost><span>{room.name}</span><MachineOrigin name={room.origin} offline={room.offline} />
              {unreadMarker("group", room.id, room.machineId)}
              {room.stopped && <CircleAlert aria-label="Stopped" className="chat-status" />}
              {!!members.length && <span className="chat-group-avatars" role="img" aria-label={`Participants: ${memberNames}`} title={memberNames}>
                {members.slice(0, 4).map((member) => <AgentAvatar key={member.id} name={member.profile.name} avatar={member.profile.avatar} className="size-6 text-[10px]" />)}
                {members.length > 4 && <span className="chat-group-avatar-count">+{members.length - 4}</span>}
              </span>}
            </button><DropdownMenu><DropdownMenuTrigger asChild><Button variant="ghost" size="icon-sm" disabled={room.offline} className="chat-group-menu" aria-label={`Options for ${room.name}`}><Ellipsis /></Button></DropdownMenuTrigger><DropdownMenuContent align="end"><DropdownMenuItem className="text-destructive" onSelect={() => setDeletingGroup(room)}><Trash2 className="size-4" />Delete group</DropdownMenuItem></DropdownMenuContent></DropdownMenu></div>;
          })}
          {rooms.error && <p className="chat-list-note text-destructive">{rooms.error.message}<button onClick={() => void rooms.refetch()}>Retry</button></p>}
        </div>
      </section>
      <section aria-labelledby="chat-list-projects-heading">
        <SectionHeading id="chat-list-projects" label="Projects" expanded={!collapsedSections.has("projects")} onToggle={() => toggleSection("projects")} />
        <div id="chat-list-projects-content" hidden={collapsedSections.has("projects")}>
          {projects.isPending && <p className="chat-list-note"><LoaderCircle className="animate-spin" />Loading projects…</p>}
          {projects.error && <p className="chat-list-note text-destructive">{projects.error.message}<button onClick={() => void projects.refetch()}>Retry</button></p>}
          {groups.filter(({ project, entries }) => !needle || entries.length || project.name.toLowerCase().includes(needle)).map(({ project, entries }) => <div key={project.meshKey}>
            <div className="chat-project-heading">
              <button className={cn("chat-project-row", isOwner(project.machineId) && projectId === project.id && "is-current-project")} aria-label={`${expanded.has(project.meshKey) ? "Collapse" : "Expand"} ${project.name}${project.origin ? " · " + project.origin : ""}`} aria-expanded={expanded.has(project.meshKey)} onClick={() => toggleProject(project.meshKey)} title={project.repoPath}>
                {expanded.has(project.meshKey) ? <ChevronDown className="project-chevron" /> : <ChevronRight className="project-chevron" />}<ProjectAvatar project={project} /><span>{project.name}</span><MachineOrigin name={project.origin} offline={project.offline} />
              </button>
              <Button variant="ghost" size="icon-sm" disabled={project.offline} className="chat-project-add" aria-label={`New chat in ${project.name}`} title={`New chat in ${project.name}`} onClick={() => { if (project.machineId) { openOnMachine(project.machineId, { kind: "new-chat", project }); onClose(); return; } useAppStore.getState().selectProject(project); onNewChat(); onClose(); }}><Plus /></Button>
            </div>
            {expanded.has(project.meshKey) && <div>{entries.slice(0, visibleCounts[project.meshKey] ?? 4).map((entry) => chatRow(entry, true))}{entries.length > (visibleCounts[project.meshKey] ?? 4) && <button className="chat-list-row chat-list-child chat-show-all" onClick={() => setVisibleCounts((counts) => ({ ...counts, [project.meshKey]: (counts[project.meshKey] ?? 4) + 4 }))}><span>Load more</span></button>}</div>}
          </div>)}
          {!meshProjects.length && projects.isSuccess && <button className="chat-list-row" onClick={onOpenProject}><FolderPlus /><span>Add your first project</span></button>}
        </div>
      </section>
      <section aria-labelledby="chat-list-recent-heading">
        <SectionHeading id="chat-list-recent" label="Recent" expanded={!collapsedSections.has("recent")} onToggle={() => toggleSection("recent")} />
        <div id="chat-list-recent-content" hidden={collapsedSections.has("recent")}>
          {chats.isPending && <p className="chat-list-note"><LoaderCircle className="animate-spin" />Loading chats…</p>}
          {chats.error && <p className="chat-list-note">Unable to load chats. <button onClick={() => void chats.refetch()}>Retry</button></p>}
          {entries.slice(0, 30).map((entry) => chatRow(entry))}
          {!entries.length && !chats.isPending && !chats.error && <p className="chat-list-note">{needle ? "No matching chats." : "Your recent chats will appear here."}</p>}
        </div>
      </section>
    </div>
    {deletingGroup && <WithMeshHost id={deletingGroup.machineId}><DeleteGroupDialog group={deletingGroup} open onOpenChange={(open) => { if (!open) setDeletingGroup(undefined); }} /></WithMeshHost>}
    <GroupDialog open={createGroupOpen ?? creatingGroup} onOpenChange={onGroupOpenChange ?? setCreatingGroup} onCreated={(room) => { useAppStore.getState().selectGroup(room.id); dispatch(new CustomEvent("boosted:open-group", { detail: room.id })); onClose(); }} />
  </section>;
}
