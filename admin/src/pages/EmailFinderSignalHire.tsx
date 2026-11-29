import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { useState, type FormEvent } from "react";
import { ErrorBox } from "../components/ui";
import { api } from "../lib/api";
import { formatNumber } from "../lib/format";

// SignalHire: work email and work phone behind a LinkedIn profile link (LinkedIn Leads → Get by
// profile link), with the user's own SignalHire API key.

export interface SignalHireStatus {
  configured: boolean;
  keyHint: string | null;
  status: "ok" | "disabled" | null;
  statusReason: string | null;
  credits: { left: number; held: number; margin: number } | null;
}

export function useSignalHireStatus() {
  return useQuery({ queryKey: ["signalhire"], queryFn: () => api<SignalHireStatus>("/enrich/signalhire/status") });
}

export function SignalHireCard() {
  const client = useQueryClient();
  const status = useSignalHireStatus();
  const [key, setKey] = useState("");
  const done = (s: SignalHireStatus) => {
    setKey("");
    client.setQueryData(["signalhire"], s);
  };
  const save = useMutation({ mutationFn: (value: string | null) => api<SignalHireStatus>("/enrich/signalhire/key", { method: "PUT", body: { key: value } }), onSuccess: done });
  const refresh = useMutation({ mutationFn: () => api<SignalHireStatus>("/enrich/signalhire/refresh", { method: "POST" }), onSuccess: done });
  const s = status.data;
  return (
    <div className="card space-y-3 p-4">
      <h2 className="font-semibold">SignalHire API key</h2>
      <p className="text-sm text-slate-600 dark:text-slate-300">
        Finds the work email and work phone behind a LinkedIn profile link (LinkedIn Leads → Get by profile link). In SignalHire open Integrations &amp; API, copy the API key and paste it here. Each person
        found costs 1 SignalHire credit; 10 % (at least 1) of your credits are kept back. Personal emails and mobiles are not kept. The key stays on the server (encrypted).
      </p>
      {status.error && <ErrorBox error={status.error} />}
      {s?.configured && (
        <p className="text-sm">
          Saved key: <code>{s.keyHint}</code>
          {s.credits && (
            <>
              {" "}
              · <strong>{formatNumber(s.credits.left)}</strong> credits left ({s.credits.margin} kept back{s.credits.held ? `, ${s.credits.held} held` : ""})
            </>
          )}
          {s.status === "disabled" && <span className="ml-2 text-red-600">Switched off: {s.statusReason}</span>}
        </p>
      )}
      <form
        className="flex flex-wrap gap-2"
        onSubmit={(e: FormEvent) => {
          e.preventDefault();
          if (key.trim()) save.mutate(key.trim());
        }}
      >
        <input
          className="input flex-1"
          type="password"
          autoComplete="new-password"
          placeholder={s?.configured ? "Paste a new key to replace it" : "Paste your SignalHire API key"}
          value={key}
          onChange={(e) => setKey(e.target.value)}
          aria-label="SignalHire API key"
        />
        <button className="btn btn-primary" disabled={save.isPending || !key.trim()}>
          {save.isPending ? "Checking…" : "Save and check"}
        </button>
        {s?.configured && (
          <>
            <button type="button" className="btn" disabled={refresh.isPending} onClick={() => refresh.mutate()}>
              {refresh.isPending ? "Checking…" : "⟳ Credits"}
            </button>
            <button type="button" className="btn btn-danger" disabled={save.isPending} onClick={() => save.mutate(null)}>
              Remove
            </button>
          </>
        )}
      </form>
      {(save.error || refresh.error) && <ErrorBox error={save.error ?? refresh.error} />}
    </div>
  );
}
