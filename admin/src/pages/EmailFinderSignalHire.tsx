import { useQuery } from "@tanstack/react-query";
import { ErrorBox } from "../components/ui";
import { api } from "../lib/api";
import { KeySlots, type SlotKey } from "./KeySlots";

// SignalHire: work email and work phone behind a LinkedIn profile link (LinkedIn Leads → Get by
// profile link), with the user's own SignalHire API key.

export interface SignalHireStatus {
  configured: boolean;
  keyHint: string | null;
  status: "ok" | "disabled" | null;
  statusReason: string | null;
  credits: { left: number; held: number; margin: number } | null;
  keys: SlotKey[];
}

export function useSignalHireStatus() {
  return useQuery({ queryKey: ["signalhire"], queryFn: () => api<SignalHireStatus>("/enrich/signalhire/status") });
}

export function SignalHireCard() {
  const status = useSignalHireStatus();
  const s = status.data;
  return (
    <div className="card space-y-3 p-4">
      <h2 className="font-semibold">SignalHire API key</h2>
      <p className="text-sm text-slate-600 dark:text-slate-300">
        Finds the work email and work phone behind a LinkedIn profile link (LinkedIn Leads → Get by profile link). In SignalHire open Integrations &amp; API, copy the API key and paste it here. Each person
        found costs 1 SignalHire credit; 10 % (at least 1) of your credits are kept back. Personal emails and mobiles are not kept. Keys stay on the server (encrypted). Up to 5 keys, one per account.
      </p>
      {status.error && <ErrorBox error={status.error} />}
      <KeySlots path="/enrich/signalhire" queryKey={["signalhire"]} fields={[{ name: "key", label: "SignalHire API key", secret: true }]} status={s} />
    </div>
  );
}
