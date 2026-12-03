import { useHostBindings } from "@/lib/use-host-bindings";
import { openOnMachine, useMeshRows } from "@/lib/mesh";
import { MachineOrigin } from "@/components/machine-origin";
import { WithMeshHost } from "@/components/mesh-host";
import { useHostServices } from "@/lib/host-context";
import { useState } from "react";
import { useQuery } from "@tanstack/react-query";
import { ArrowUpRight, CalendarClock, FolderOpen, FolderPlus, GitBranch, LoaderCircle, Search } from "lucide-react";
import { Button } from "@/components/ui/button";
import { ProjectAvatar } from "@/components/project-avatar";
import { ProjectIconEditor } from "@/components/project-icon-editor";
import { Dialog, DialogContent, DialogDescription, DialogHeader, DialogTitle } from "@/components/ui/dialog";
import { cn } from "@/lib/utils";

export function ProjectsPage({ onOpenProject, onSelect }: { onOpenProject(): void; onSelect(): void }) {
  const host = useHostServices();
  const { api, useAppStore } = useHostBindings();
  const [search, setSearch] = useState("");
  const [editingIconId, setEditingIconId] = useState<string>();
  const projects = useQuery({ queryKey: ["projects"], queryFn: api.projects });
  const rows = useMeshRows("projects", projects.data);
  const editingProject = rows.find((project) => project.meshKey === editingIconId);
  const selectedId = useAppStore((state) => state.selectedProjectId);
  const filtered = rows.filter((project) => `${project.name} ${project.repoPath} ${project.origin}`.toLowerCase().includes(search.toLowerCase()));
  return <div className="full-page-scroll projects-page"><div className="page-content">
    <header className="page-heading"><div><h1>Projects</h1><p>A home for your code and conversations.</p></div><Button variant="secondary" onClick={onOpenProject}><FolderPlus />Open project</Button></header>
    <label className="page-search"><Search /><input aria-label="Search projects" placeholder="Search projects" value={search} onChange={(event) => setSearch(event.target.value)} /></label>
    {projects.isPending && <div className="page-empty"><LoaderCircle className="animate-spin" /><p>Loading projects…</p></div>}
    {projects.error && <div className="page-empty"><p className="text-destructive">{projects.error.message}</p><Button variant="secondary" onClick={() => void projects.refetch()}>Try again</Button></div>}
    <div className="project-page-list">{filtered?.map((project) => <div key={project.meshKey} className={cn("project-page-row", (!project.machineId || project.machineId === host?.api.profileId) && selectedId === project.id && "is-current")}>
      <button type="button" className="shrink-0 rounded-xl outline-offset-4 focus-visible:outline-2 focus-visible:outline-ring" aria-label={`Customize icon for ${project.name}`} title="Customize project icon" disabled={project.offline} onClick={() => setEditingIconId(project.meshKey)}>
        <ProjectAvatar project={project} className="project-page-icon" />
      </button>
      <button type="button" className="flex min-w-0 flex-1 items-center gap-4 text-left" disabled={project.offline} onClick={() => { if (project.machineId) { openOnMachine(project.machineId, { kind: "project", project }); return; } useAppStore.getState().selectProject(project); onSelect(); }}>
        <span className="project-page-copy">
          <span className="mesh-item-title"><strong>{project.name}</strong><MachineOrigin name={project.origin} offline={project.offline} /></span><small title={project.repoPath}>{project.repoPath}</small>
          <span><span className="project-page-branch"><GitBranch /><span title={project.defaultBranch}>{project.defaultBranch}</span></span>{(!project.machineId || project.machineId === host?.api.profileId) && selectedId === project.id && <em>Current project</em>}</span>
        </span>
        <ArrowUpRight className="size-4 shrink-0 text-muted-foreground" />
      </button>
    </div>)}</div>
    {filtered?.length === 0 && <div className="page-empty"><FolderOpen /><h2>{search ? "No matching projects" : "Bring your project here"}</h2><p>{search ? "Try another name or folder path." : "Open a local repository to start a conversation."}</p>{!search && <Button variant="secondary" onClick={onOpenProject}><FolderPlus />Open project</Button>}</div>}
    <Dialog open={Boolean(editingProject)} onOpenChange={(open) => { if (!open) setEditingIconId(undefined); }}>
      <DialogContent>
        <DialogHeader><DialogTitle>Project icon</DialogTitle><DialogDescription>{editingProject?.name}</DialogDescription></DialogHeader>
        {editingProject && <WithMeshHost id={editingProject.machineId}><ProjectIconEditor key={editingProject.meshKey} project={editingProject} /></WithMeshHost>}
      </DialogContent>
    </Dialog>
  </div></div>;
}

export function ScheduledPage() {
  const agents = useMeshRows("agents");
  const schedules = agents.flatMap((agent) => (agent.schedules ?? []).map((schedule) => ({ agent, schedule })))
    .sort((a, b) => (a.schedule.dueAt ?? "").localeCompare(b.schedule.dueAt ?? ""));
  return <div className="full-page-scroll"><div className="page-content"><header className="page-heading"><h1>Scheduled</h1></header>
    {schedules.length ? <ul className="boards-list">{schedules.map(({ agent, schedule }) => <li key={JSON.stringify([agent.meshKey, schedule.id])}>
      <button className="boards-list-row" disabled={agent.offline} onClick={() => openOnMachine(agent.machineId, { kind: "agent", id: agent.id })}>
        <CalendarClock /><span><strong>{schedule.instructions}</strong><small>{agent.profile.name} · {schedule.status}</small></span>
        <MachineOrigin name={agent.origin} offline={agent.offline} />
        {schedule.dueAt && <time dateTime={schedule.dueAt}>{new Date(schedule.dueAt).toLocaleString()}</time>}
      </button></li>)}</ul> : <div className="page-empty scheduled-empty"><CalendarClock /><h2>No scheduled follow-ups</h2><p>Ask an agent to schedule a follow-up.</p></div>}
  </div></div>;
}
