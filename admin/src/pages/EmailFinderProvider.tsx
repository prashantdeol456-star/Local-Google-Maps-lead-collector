import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { useState, type FormEvent, type ReactNode } from "react";
import { ErrorBox } from "../components/ui";
import { api } from "../lib/api";
import { formatDate, formatNumber } from "../lib/format";

// Key card of a provider that needs one API key (Prospeo, GetProspect, Lusha, Skrapp).

export type ProviderName = "prospeo" | "skrapp" | "getprospect" | "lusha";
export interface ProviderStatus {
  configured: boolean;
  keyHint: string | null;
  status: "ok" | "disabled" | null;
  statusReason: string | null;
  credits: { left: number; held: number; margin: number } | null;
  renewsAt: string | null;
}

export function useProviderStatus(name: ProviderName) {
  return useQuery({ queryKey: ["provider", name], queryFn: () => api<ProviderStatus>(`/enrich/provider/${name}/status`) });
}

export function ProviderKeyCard({ name, label, children }: { name: ProviderName; label: string; children: ReactNode }) {
  const client = useQueryClient();
  const status = useProviderStatus(name);
  const [key, setKey] = useState("");
  const done = (s: ProviderStatus) => {
    setKey("");
    client.setQueryData(["provider", name], s);
  };
  const save = useMutation({ mutationFn: (value: string | null) => api<ProviderStatus>(`/enrich/provider/${name}/key`, { method: "PUT", body: { key: value } }), onSuccess: done });
  const refresh = useMutation({ mutationFn: () => api<ProviderStatus>(`/enrich/provider/${name}/refresh`, { method: "POST" }), onSuccess: done });
  const s = status.data;
  return (
    <div className="card space-y-3 p-4">
      <h2 className="font-semibold">{label} API key</h2>
      <p className="text-sm text-slate-600 dark:text-slate-300">{children} 10 % of your credits (at least 1) are kept back. The key stays on the server (encrypted).</p>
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
          {s.renewsAt && ` · renews ${formatDate(s.renewsAt)}`}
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
          placeholder={s?.configured ? "Paste a new key to replace it" : `Paste your ${label} API key`}
          value={key}
          onChange={(e) => setKey(e.target.value)}
          aria-label={`${label} API key`}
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
