import { useState, type ReactNode } from "react";
import { Check, ChevronDown, MonitorCog, Server } from "lucide-react";
import { Button } from "@/components/ui/button";
import { Dialog, DialogContent, DialogHeader, DialogTitle } from "@/components/ui/dialog";
import { DropdownMenu, DropdownMenuContent, DropdownMenuItem, DropdownMenuLabel, DropdownMenuSeparator, DropdownMenuTrigger } from "@/components/ui/dropdown-menu";
import { useMachineStore } from "@/lib/machines";
import { useHostServices } from "@/lib/host-context";
import { openOnMachine, useMesh, useMeshRows } from "@/lib/mesh";
import { MachineOrigin } from "./machine-origin";
import { WithMeshHost } from "./mesh-host";

export function MachineFilter({ onManage }: { onManage(): void }) {
  const profiles = useMachineStore((s) => s.profiles);
  const tokens = useMachineStore((s) => s.tokens);
  const { hosts, filter, startupErrors } = useMesh();
  const label = profiles.find((p) => p.id === filter)?.name ?? "All machines";
  return <DropdownMenu><DropdownMenuTrigger asChild><Button variant="ghost" size="sm" aria-label={label}><Server />{label}<ChevronDown /></Button></DropdownMenuTrigger>
    <DropdownMenuContent align="end"><DropdownMenuLabel>Filter workspace</DropdownMenuLabel>
      <DropdownMenuItem onSelect={() => useMesh.setState({ filter: undefined })}>All machines{!filter && <Check />}</DropdownMenuItem>
      {profiles.map((p) => <DropdownMenuItem key={p.id} onSelect={() => useMesh.setState({ filter: p.id })}>{p.name}<small>{!tokens[p.id] ? "Sign-in required" : (startupErrors[p.id] || hosts[p.id]?.offline) ? "Offline" : !hosts[p.id] ? "Connecting" : ""}</small>{filter === p.id && <Check />}</DropdownMenuItem>)}
      <DropdownMenuSeparator /><DropdownMenuItem onSelect={onManage}><MonitorCog />Manage machines</DropdownMenuItem>
    </DropdownMenuContent></DropdownMenu>;
}

export function UnavailableMachines({ onManage }: { onManage(): void }) {
  const errors = useMesh((state) => state.startupErrors);
  const profiles = useMachineStore((state) => state.profiles);
  const unavailable = profiles.filter((profile) => errors[profile.id]);
  if (!unavailable.length) return null;
  return <div className="chat-list-note" role="status">
    {unavailable.map((profile) => <span key={profile.id} title={errors[profile.id]}>{profile.name} is unavailable.</span>)}
    <button onClick={onManage}>Connections</button>
  </div>;
}

export type CreateKind = "new-chat" | "open-project" | "create-agent" | "create-group";
export function CreateTargetDialog({ kind, onClose }: { kind: CreateKind; onClose(): void }) {
  const profiles = useMachineStore((s) => s.profiles);
  const { hosts, filter } = useMesh();
  const projects = useMeshRows("projects");
  return <Dialog open onOpenChange={(open) => { if (!open) onClose(); }}><DialogContent><DialogHeader><DialogTitle>{kind === "new-chat" ? "Choose a checkout" : "Choose a machine"}</DialogTitle></DialogHeader>
    <div className="mesh-target-list">{profiles.filter((p) => !filter || p.id === filter).map((p) => <section key={p.id}>
      {kind === "new-chat" ? <><h3>{p.name}</h3>{projects.filter((entry) => entry.machineId === p.id).map((project) =>
        <Button key={project.id} variant="ghost" disabled={project.offline || project.repositoryAvailable === false} onClick={() => { onClose(); openOnMachine(p.id, { kind, project }); }}><span className="truncate">{project.name}</span><MachineOrigin name={p.name} /></Button>)}
        <Button disabled={!hosts[p.id] || hosts[p.id].offline} variant="ghost" onClick={() => { onClose(); openOnMachine(p.id, { kind: "open-project" }); }}>Open project on {p.name}</Button></> :
        <Button disabled={!hosts[p.id] || hosts[p.id].offline} variant="ghost" onClick={() => { onClose(); openOnMachine(p.id, { kind }); }}><Server />{p.name}</Button>}
    </section>)}</div>
  </DialogContent></Dialog>;
}

export function HostSettings({ children }: { children: ReactNode }) {
  const profiles = useMachineStore((s) => s.profiles);
  const hosts = useMesh((s) => s.hosts);
  const current = useHostServices();
  const [id, select] = useState(current?.api.profileId);
  const owner = profiles.find((p) => p.id === id) ?? profiles[0];
  if (!current || !owner) return children;
  return <><label className="mesh-settings-machine"><Server size={16} />Machine<select aria-label="Settings machine" value={owner.id} onChange={(e) => select(e.target.value)}>{profiles.map((p) => <option key={p.id} value={p.id}>{p.name}</option>)}</select></label>
    {hosts[owner.id] && !hosts[owner.id].offline ? <WithMeshHost key={owner.id} id={owner.id}>{children}</WithMeshHost> : <p className="settings-note">{owner.name} is unavailable.</p>}</>;
}
