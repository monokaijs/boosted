import { useHostServices } from "@/lib/host-context";
import { useMachineStore } from "@/lib/machines";

export function MachineOrigin({ name, offline }: { name?: string; offline?: boolean }) {
  const host = useHostServices();
  const alias = useMachineStore((state) => state.profiles.find((p) => p.id === host?.api.profileId)?.name);
  const label = name ?? alias;
  return label ? <small className="machine-origin" title={label}>{label}{offline && " · Offline"}</small> : null;
}
