import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { useState } from "react";
import { ErrorBox } from "../components/ui";
import { api } from "../lib/api";
import { formatNumber, formatRelative } from "../lib/format";
import type { SlotKey } from "./KeySlots";

// Apollo people search → "Fetch every day": the server works through a saved search by itself.

interface Auto {
  id: string;
  name: string;
  dailyLimit: number;
  enabled: boolean;
  saveToApollo: boolean;
  apolloSlot: number;
  fetchedToday: number;
  totalFetched: number;
  lastRunAt: string | null;
  lastNote: string | null;
  filters: { titles?: string[]; organizationLocations?: string[]; personLocations?: string[]; keywords?: string | null };
}

const KEY = ["apollo-auto"];

/** Which Apollo account contacts are saved in (only asked when there are several keys). */
export function ApolloAccountSelect({ keys, value, onChange }: { keys: SlotKey[]; value: number; onChange: (slot: number) => void }) {
  if (keys.length < 2) return null;
  return (
    <select className="input w-auto" value={value} onChange={(e) => onChange(Number(e.target.value))} aria-label="Apollo account to save in">
      {keys.map((k) => (
        <option key={k.slot} value={k.slot}>
          Account of key {k.slot} ({k.keyHint})
        </option>
      ))}
    </select>
  );
}

/** Under the search filters: save them as a search that runs every day. */
export function SaveAsAuto({ filters, keys }: { filters: () => object; keys: SlotKey[] }) {
  const client = useQueryClient();
  const [name, setName] = useState("");
  const [daily, setDaily] = useState(25);
  const [toApollo, setToApollo] = useState(false);
  const [slot, setSlot] = useState<number | null>(null);
  const apolloSlot = keys.some((k) => k.slot === slot) ? slot! : (keys[0]?.slot ?? 1);
  const create = useMutation({
    mutationFn: () => api("/enrich/apollo/auto", { method: "POST", body: { name: name.trim() || "Apollo auto", filters: filters(), dailyLimit: daily, saveToApollo: toApollo, apolloSlot } }),
    onSuccess: () => {
      setName("");
      void client.invalidateQueries({ queryKey: KEY });
    },
  });
  return (
    <fieldset className="space-y-2 rounded-lg border border-slate-200 p-3 text-sm dark:border-slate-800">
      <legend className="px-1 font-medium">Fetch these people every day, by itself</legend>
      <div className="flex flex-wrap items-center gap-2">
        <input className="input w-56" placeholder="Name, e.g. Buyers Noida" maxLength={100} value={name} onChange={(e) => setName(e.target.value)} aria-label="Saved search name" />
        <label className="flex items-center gap-1">
          <input className="input w-24" type="number" min={1} max={200} value={daily} onChange={(e) => setDaily(Math.min(200, Math.max(1, Number(e.target.value) || 1)))} aria-label="People a day" />
          people a day
        </label>
        <label className="flex items-center gap-1">
          <input type="checkbox" checked={toApollo} onChange={(e) => setToApollo(e.target.checked)} />
          Also save them in my Apollo account
        </label>
        {toApollo && <ApolloAccountSelect keys={keys} value={apolloSlot} onChange={setSlot} />}
        <button type="button" className="btn" disabled={create.isPending} onClick={() => create.mutate()}>
          {create.isPending ? "Saving…" : "Start daily fetch"}
        </button>
      </div>
      <p className="text-xs text-slate-500">Each person costs 1 Apollo credit (up to {daily} a day). Only people with an email whom you have not fetched before; they go to Contacts under this name.</p>
      {create.error && <ErrorBox error={create.error} />}
    </fieldset>
  );
}

export function ApolloAutoList() {
  const client = useQueryClient();
  const list = useQuery({ queryKey: KEY, queryFn: () => api<{ items: Auto[] }>("/enrich/apollo/auto"), refetchInterval: 60_000 });
  const refresh = () => {
    void client.invalidateQueries({ queryKey: KEY });
    void client.invalidateQueries({ queryKey: ["apollo"] });
  };
  const change = useMutation({ mutationFn: (v: { id: string; body: { enabled?: boolean; dailyLimit?: number } }) => api(`/enrich/apollo/auto/${v.id}`, { method: "PUT", body: v.body }), onSettled: refresh });
  const run = useMutation({ mutationFn: (id: string) => api(`/enrich/apollo/auto/${id}/run`, { method: "POST" }), onSettled: refresh });
  const remove = useMutation({ mutationFn: (id: string) => api(`/enrich/apollo/auto/${id}`, { method: "DELETE" }), onSettled: refresh });
  const items = list.data?.items ?? [];
  const error = list.error ?? change.error ?? run.error ?? remove.error;
  if (!items.length && !error) return null;
  return (
    <div className="card space-y-3 p-4">
      <h2 className="font-semibold">Daily auto-fetch</h2>
      <p className="text-sm text-slate-500">The server fetches these by itself, a few at a time. It works only while the website is awake: on a free hosting plan it sleeps when nobody uses it, and goes on at the next visit.</p>
      {error && <ErrorBox error={error} />}
      <ul className="divide-y divide-slate-100 dark:divide-slate-800">
        {items.map((a) => (
          <li key={a.id} className="flex flex-wrap items-center gap-2 py-2 text-sm">
            <div className="flex-1">
              <strong>{a.name}</strong> {!a.enabled && <span className="text-amber-700 dark:text-amber-300">(paused)</span>}
              <span className="block text-xs text-slate-500">
                {[...(a.filters.titles ?? []), ...(a.filters.organizationLocations ?? []), ...(a.filters.personLocations ?? []), a.filters.keywords].filter(Boolean).join(", ")}
                {a.saveToApollo && ` · also saved in Apollo (key ${a.apolloSlot})`}
              </span>
              <span className="block">
                Today {formatNumber(a.fetchedToday)} of {a.dailyLimit} · {formatNumber(a.totalFetched)} in all
                {a.lastRunAt && ` · last ${formatRelative(a.lastRunAt)}`}
              </span>
              {a.lastNote && <span className="block text-xs text-slate-600 dark:text-slate-300">{a.lastNote}</span>}
            </div>
            <button className="btn" disabled={run.isPending || !a.enabled} onClick={() => run.mutate(a.id)}>
              {run.isPending && run.variables === a.id ? "Fetching…" : "Fetch now"}
            </button>
            <button className="btn" disabled={change.isPending} onClick={() => change.mutate({ id: a.id, body: { enabled: !a.enabled } })}>
              {a.enabled ? "Pause" : "Start"}
            </button>
            <button className="btn btn-danger" disabled={remove.isPending} onClick={() => remove.mutate(a.id)}>
              Delete
            </button>
          </li>
        ))}
      </ul>
    </div>
  );
}
