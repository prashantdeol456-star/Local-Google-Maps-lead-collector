import { useQuery } from "@tanstack/react-query";
import type { ReactNode } from "react";
import { ErrorBox } from "../components/ui";
import { api } from "../lib/api";
import { KeySlots, type SlotKey } from "./KeySlots";

// Key card of a provider that needs one API key (Prospeo, GetProspect, Lusha, Skrapp).

export type ProviderName = "prospeo" | "skrapp" | "getprospect" | "lusha";
export interface ProviderStatus {
  configured: boolean;
  keyHint: string | null;
  status: "ok" | "disabled" | null;
  statusReason: string | null;
  credits: { left: number; held: number; margin: number } | null;
  renewsAt: string | null;
  keys: SlotKey[];
}

export function useProviderStatus(name: ProviderName) {
  return useQuery({ queryKey: ["provider", name], queryFn: () => api<ProviderStatus>(`/enrich/provider/${name}/status`) });
}

export function ProviderKeyCard({ name, label, children }: { name: ProviderName; label: string; children: ReactNode }) {
  const status = useProviderStatus(name);
  const s = status.data;
  return (
    <div className="card space-y-3 p-4">
      <h2 className="font-semibold">{label} API key</h2>
      <p className="text-sm text-slate-600 dark:text-slate-300">{children} 10 % of your credits (at least 1) are kept back. Keys stay on the server (encrypted). Up to 5 keys, one per account.</p>
      {status.error && <ErrorBox error={status.error} />}
      <KeySlots path={`/enrich/provider/${name}`} queryKey={["provider", name]} fields={[{ name: "key", label: `${label} API key`, secret: true }]} status={s} />
    </div>
  );
}
