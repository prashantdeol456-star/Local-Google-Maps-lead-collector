import { useMutation, useQueryClient } from "@tanstack/react-query";
import { useState, type FormEvent } from "react";
import { ErrorBox } from "../components/ui";
import { api } from "../lib/api";
import { formatDate, formatNumber } from "../lib/format";

// Up to 5 keys of one provider (for several accounts): the list with each key's credits, and the
// field to add the next one.

export const MAX_KEYS = 5;

export interface SlotKey {
  slot: number;
  keyHint: string | null;
  status: string | null;
  statusReason: string | null;
  credits: { left: number; held: number; margin?: number } | null;
  renewsAt?: string | null;
  resetDate?: string | null;
  cycleEnd?: string | null;
}

interface Field {
  name: string;
  label: string;
  secret: boolean;
}

export function KeySlots<S extends { keys: SlotKey[] }>({
  path,
  queryKey,
  fields,
  status,
}: {
  /** e.g. /enrich/apollo */
  path: string;
  queryKey: string[];
  /** One field is sent as the key itself, several as an object */
  fields: Field[];
  status: S | undefined;
}) {
  const client = useQueryClient();
  const [values, setValues] = useState<Record<string, string>>({});
  const done = (s: S) => client.setQueryData(queryKey, s);
  const save = useMutation({
    mutationFn: (body: { key: unknown; slot: number }) => api<S>(`${path}/key`, { method: "PUT", body }),
    onSuccess: (s, sent) => {
      if (sent.key !== null) setValues({});
      done(s);
    },
  });
  const refresh = useMutation({ mutationFn: () => api<S>(`${path}/refresh`, { method: "POST" }), onSuccess: done });
  const keys = status?.keys ?? [];
  const free = Array.from({ length: MAX_KEYS }, (_, i) => i + 1).find((n) => !keys.some((k) => k.slot === n));
  const filled = fields.every((f) => values[f.name]?.trim());
  return (
    <div className="space-y-3">
      {keys.length > 0 && (
        <ul className="divide-y divide-slate-100 text-sm dark:divide-slate-800">
          {keys.map((k) => {
            const renews = k.renewsAt ?? k.resetDate ?? k.cycleEnd;
            return (
              <li key={k.slot} className="flex flex-wrap items-center gap-2 py-2">
                <span className="flex-1">
                  Key {k.slot}: <code>{k.keyHint}</code>
                  {k.credits && (
                    <>
                      {" "}
                      · <strong>{formatNumber(k.credits.left)}</strong> credits left
                      {k.credits.margin !== undefined && ` (${k.credits.margin} kept back${k.credits.held ? `, ${k.credits.held} held` : ""})`}
                    </>
                  )}
                  {renews && ` · renews ${formatDate(renews)}`}
                  {k.status === "disabled" && <span className="ml-2 text-red-600">Switched off: {k.statusReason}</span>}
                </span>
                <button type="button" className="btn btn-danger" disabled={save.isPending} onClick={() => save.mutate({ key: null, slot: k.slot })} aria-label={`Remove key ${k.slot}`}>
                  Remove
                </button>
              </li>
            );
          })}
        </ul>
      )}
      {free ? (
        <form
          className="flex flex-wrap gap-2"
          onSubmit={(e: FormEvent) => {
            e.preventDefault();
            if (!filled) return;
            const trimmed = Object.fromEntries(fields.map((f) => [f.name, values[f.name]!.trim()]));
            save.mutate({ key: fields.length === 1 ? trimmed[fields[0]!.name] : trimmed, slot: free });
          }}
        >
          {fields.map((f) => (
            <input
              key={f.name}
              className="input flex-1"
              type={f.secret ? "password" : "text"}
              autoComplete={f.secret ? "new-password" : "off"}
              placeholder={keys.length ? `Key ${free}: ${f.label} of another account` : `Paste your ${f.label}`}
              value={values[f.name] ?? ""}
              onChange={(e) => setValues({ ...values, [f.name]: e.target.value })}
              aria-label={f.label}
            />
          ))}
          <button className="btn btn-primary" disabled={save.isPending || !filled}>
            {save.isPending ? "Checking…" : "Save and check"}
          </button>
          {keys.length > 0 && (
            <button type="button" className="btn" disabled={refresh.isPending} onClick={() => refresh.mutate()}>
              {refresh.isPending ? "Checking…" : "⟳ Credits"}
            </button>
          )}
        </form>
      ) : (
        <div className="flex flex-wrap items-center gap-2">
          <p className="flex-1 text-sm text-slate-500">All {MAX_KEYS} keys are in use: remove one to add another.</p>
          <button type="button" className="btn" disabled={refresh.isPending} onClick={() => refresh.mutate()}>
            {refresh.isPending ? "Checking…" : "⟳ Credits"}
          </button>
        </div>
      )}
      {keys.length > 1 && <p className="text-xs text-slate-500">Key 1 is used first; when its credits end or it is refused, the next one is used.</p>}
      {(save.error || refresh.error) && <ErrorBox error={save.error ?? refresh.error} />}
    </div>
  );
}
