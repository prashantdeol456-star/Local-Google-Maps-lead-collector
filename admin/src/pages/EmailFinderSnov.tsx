import { useQuery } from "@tanstack/react-query";
import { ErrorBox } from "../components/ui";
import { api } from "../lib/api";
import { KeySlots, type SlotKey } from "./KeySlots";

// Snov.io: the second email finder. Used by itself when Hunter has no key, is switched off or its
// credits are used up, for a person's name + company website.

export interface SnovStatus {
  configured: boolean;
  keyHint: string | null;
  status: "ok" | "disabled" | null;
  statusReason: string | null;
  credits: { left: number; held: number; margin: number } | null;
  resetDate: string | null;
  keys: SlotKey[];
}

export function useSnovStatus() {
  return useQuery({ queryKey: ["snov"], queryFn: () => api<SnovStatus>("/enrich/snov/status") });
}

export function SnovCard() {
  const status = useSnovStatus();
  const s = status.data;
  return (
    <div className="card space-y-3 p-4">
      <h2 className="font-semibold">Snov.io (second email finder)</h2>
      <p className="text-sm text-slate-600 dark:text-slate-300">
        Used automatically when Hunter has no key, is switched off or its credits are used up, for a person's name + company website (Contact Finder, Try it and Bulk). In Snov.io open
        Settings → API, copy the <b>User ID</b> and <b>Secret</b> and paste them here. Each email found costs 1 Snov.io credit; 10 % of your credits are kept back. Free Snov.io plans need API
        access asked from Snov first. Up to 5 keys, one per account.
      </p>
      {status.error && <ErrorBox error={status.error} />}
      <KeySlots path="/enrich/snov" queryKey={["snov"]} fields={[{ name: "clientId", label: "Snov.io User ID", secret: false }, { name: "clientSecret", label: "Snov.io Secret", secret: true }]} status={s} />
    </div>
  );
}
