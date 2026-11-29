import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { Fragment, useState } from "react";
import { ErrorBox, Spinner } from "../components/ui";
import { api } from "../lib/api";
import { formatNumber, safeHref } from "../lib/format";
import { Link } from "../lib/router";
import { useProviderStatus } from "./EmailFinderProvider";
import { useSignalHireStatus } from "./EmailFinderSignalHire";

// LinkedIn Leads → "Get by profile link": paste LinkedIn profile links (or a sheet with them) and get
// name, job title, company, work email and work phone from Apollo.io, SignalHire, Prospeo, GetProspect and
// Lusha with your own keys. LinkedIn is not opened.

const PROVIDER = { apollo: "Apollo", signalhire: "SignalHire", prospeo: "Prospeo", getprospect: "GetProspect", lusha: "Lusha" };
const ORDER = Object.keys(PROVIDER) as Provider[];
type Provider = keyof typeof PROVIDER;

interface Outcome {
  input: string;
  profileUrl: string | null;
  status: "new" | "updated" | "not_found" | "mismatch" | "not_saved" | "blocked" | "invalid" | "failed";
  cached: boolean;
  leadId: string | null;
  person: { name: string; title: string | null; company: string | null; email: string | null; emailStatus: string | null; linkedinUrl: string | null; phones: string[] } | null;
  provider: Provider | null;
  error?: string;
}
interface ApolloStatus {
  configured: boolean;
  status: "ok" | "disabled" | null;
  statusReason: string | null;
  credits: { limit: number; left: number; held: number } | null;
}

type Source = "all" | Provider;

/** Prospeo answers about 20 profiles a minute and GetProspect can search a minute for one, so a request stays short. */
const batchOf = (asked: Provider[]) => (asked.includes("getprospect") ? 3 : asked.includes("prospeo") ? 10 : 25);
const MAX_LINKS = 500;
const LABEL: Record<Outcome["status"], string> = {
  new: "Saved",
  updated: "Updated",
  not_found: "Profile not found",
  mismatch: "Different profile: not saved",
  not_saved: "Found, but not saved",
  blocked: "Not enough credits",
  invalid: "Not a profile link",
  failed: "Failed",
};

const linksOf = (text: string) => [
  ...new Set(
    text
      .split(/[\s,;]+/)
      .map((s) => s.trim())
      .filter(Boolean),
  ),
];

function toBase64(file: File): Promise<string> {
  return new Promise((resolve, reject) => {
    const r = new FileReader();
    r.onload = () => resolve(String(r.result).replace(/^data:[^,]*,/, ""));
    r.onerror = () => reject(new Error("Cannot read the file"));
    r.readAsDataURL(file);
  });
}

export function ProfileLookupCard({ initialLinks, onDone }: { initialLinks: string[]; onDone: () => void }) {
  const client = useQueryClient();
  const [text, setText] = useState(initialLinks.join("\n"));
  const [tag, setTag] = useState("");
  const [items, setItems] = useState<Outcome[]>([]);
  const [asked, setAsked] = useState(0);
  const status = useQuery({ queryKey: ["apollo"], queryFn: () => api<ApolloStatus>("/enrich/apollo/status") });
  const signalhire = useSignalHireStatus();
  const prospeo = useProviderStatus("prospeo");
  const getprospect = useProviderStatus("getprospect");
  const lusha = useProviderStatus("lusha");
  const links = linksOf(text);

  const sheet = useMutation({
    mutationFn: async (file: File) => {
      if (file.size > 5 * 1024 * 1024) throw new Error("The file is larger than 5 MB");
      return api<{ links: string[]; total: number }>("/linkedin/profile-links", { method: "POST", body: { fileName: file.name, data: await toBase64(file) } });
    },
    onSuccess: (r) => setText((t) => [...new Set([...linksOf(t), ...r.links])].join("\n")),
  });
  const s = status.data;
  const sh = signalhire.data;
  const apolloReady = !!s?.configured && s.status !== "disabled";
  const signalhireReady = !!sh?.configured && sh.status !== "disabled";
  const others = { prospeo: prospeo.data, getprospect: getprospect.data, lusha: lusha.data };
  const OTHERS = ["prospeo", "getprospect", "lusha"] as const;
  const isReady = (p: (typeof OTHERS)[number]) => !!others[p]?.configured && others[p]?.status !== "disabled";
  const off = OTHERS.find((p) => others[p]?.configured && !isReady(p));
  // Only what has a working key, in the order they are asked.
  const usable = ORDER.filter((p) => (p === "apollo" ? apolloReady : p === "signalhire" ? signalhireReady : isReady(p)));
  const ready = usable.length > 0;
  const [choice, setChoice] = useState<Source>("all");
  const source: Source = usable.length > 1 ? (choice === "all" || usable.includes(choice) ? choice : "all") : (usable[0] ?? "apollo");
  const names = usable.map((p) => PROVIDER[p]);
  const cost = (p: Provider) => `${p === "lusha" ? 2 : 1} ${PROVIDER[p]}`;
  const perProfile = source === "all" ? `${usable.map(cost).join(", ")} credit(s), each next one only while there is no email,` : `${cost(source)} credit(s)`;
  const run = useMutation({
    mutationFn: async (all: string[]) => {
      setItems([]);
      setAsked(all.length);
      let done: Outcome[] = [];
      const size = batchOf(source === "all" ? usable : [source]);
      for (let i = 0; i < all.length; i += size) {
        const r = await api<{ items: Outcome[] }>("/linkedin/profile-lookup", { method: "POST", body: { links: all.slice(i, i + size), tag: tag.trim() || null, source } });
        done = [...done, ...r.items];
        setItems(done);
        // Credits or the key stopped the batch: the rest would fail the same way.
        if (r.items.some((x) => x.status === "blocked") || r.items.every((x) => x.status === "failed")) break;
      }
    },
    onSettled: () => {
      void client.invalidateQueries({ queryKey: ["linkedin"] });
      void client.invalidateQueries({ queryKey: ["apollo"] });
      void client.invalidateQueries({ queryKey: ["signalhire"] });
      void client.invalidateQueries({ queryKey: ["provider"] });
    },
  });

  const count = (st: Outcome["status"]) => items.filter((i) => i.status === st).length;
  return (
    <div className="card mb-6 space-y-4 p-5">
      <div>
        <h2 className="font-medium">Get details by LinkedIn profile link</h2>
        <p className="text-sm text-slate-500">
          Name, job title, company, location and work email (with SignalHire also the work phone) come from Apollo.io, SignalHire, Prospeo, GetProspect and Lusha with your own keys: at most 1 credit per profile and provider (Lusha 2), nothing when it does
          not have the person. LinkedIn is not opened.
          Profiles you already have keep what you read on LinkedIn; only empty fields are filled.
        </p>
      </div>
      {(status.isPending || signalhire.isPending || prospeo.isPending || getprospect.isPending || lusha.isPending) && <Spinner />}
      {status.error && <ErrorBox error={status.error} />}
      {s && sh && !prospeo.isPending && !getprospect.isPending && !lusha.isPending && !ready && (
        <p className="text-sm text-amber-700 dark:text-amber-300">
          {s.configured ? `Your Apollo key is switched off: ${s.statusReason ?? ""} ` : sh.configured ? `Your SignalHire key is switched off: ${sh.statusReason ?? ""} ` : off ? `Your ${PROVIDER[off]} key is switched off: ${others[off]?.statusReason ?? ""} ` : "Add your Apollo, SignalHire, Prospeo, GetProspect or Lusha API key first: "}
          <Link className="text-brand-600 underline" to="/email-finder?tab=apollo">
            Email finder → Apollo people search
          </Link>
        </p>
      )}
      {ready && (
        <>
          <p className="text-sm">
            {apolloReady && s?.credits && (
              <>
                Apollo credits left: <strong>{formatNumber(s.credits.left)}</strong> of {formatNumber(s.credits.limit)}.{" "}
              </>
            )}
            {signalhireReady && sh?.credits && (
              <>
                SignalHire credits left: <strong>{formatNumber(sh.credits.left)}</strong>.{" "}
              </>
            )}
            {OTHERS.filter((p) => isReady(p) && others[p]?.credits).map((p) => (
              <Fragment key={p}>
                {PROVIDER[p]} credits left: <strong>{formatNumber(others[p]!.credits!.left)}</strong>.{" "}
              </Fragment>
            ))}
            10 % is always kept back.
          </p>
          {usable.length > 1 && (
            <label className="block space-y-1">
              <span className="label">Ask</span>
              <select className="input w-auto" value={source} onChange={(e) => setChoice(e.target.value as Source)}>
                <option value="all">{names.join(", then ")} (the next one only when there is no email)</option>
                {usable.map((p) => (
                  <option key={p} value={p}>
                    Only {PROVIDER[p]}
                    {p === "signalhire" && " (work email and work phone)"}
                    {p !== "apollo" && p !== "signalhire" && " (work email)"}
                  </option>
                ))}
              </select>
            </label>
          )}
          <label className="block space-y-1">
            <span className="label">LinkedIn profile links (one per line)</span>
            <textarea className="input" rows={5} value={text} onChange={(e) => setText(e.target.value)} placeholder="https://www.linkedin.com/in/ravi-kumar" />
          </label>
          <div className="grid gap-4 sm:grid-cols-2">
            <label className="block space-y-1">
              <span className="label">Or a sheet with the links (Excel / CSV)</span>
              <input
                className="input"
                type="file"
                accept=".csv,.xlsx"
                disabled={sheet.isPending}
                onChange={(e) => {
                  const f = e.target.files?.[0];
                  if (f) sheet.mutate(f);
                  e.target.value = "";
                }}
              />
            </label>
            <label className="block space-y-1">
              <span className="label">Tag (optional)</span>
              <input className="input" maxLength={100} value={tag} onChange={(e) => setTag(e.target.value)} placeholder="e.g. Purchase heads Noida" />
            </label>
          </div>
          {sheet.error && <ErrorBox error={sheet.error} />}
          {sheet.data && sheet.data.total > sheet.data.links.length && <p className="text-sm text-amber-700">Only the first {sheet.data.links.length} of {sheet.data.total} links were taken.</p>}
          {links.length > MAX_LINKS && <p className="text-sm text-amber-700">At most {MAX_LINKS} links at a time.</p>}
        </>
      )}
      {ready && links.length > 0 && <p className="text-xs text-slate-500">At most {perProfile} per profile ({links.length} profiles).</p>}
      <div className="flex flex-wrap gap-2">
        {ready && (
          <button className="btn btn-primary" disabled={run.isPending || links.length === 0 || links.length > MAX_LINKS} onClick={() => run.mutate(links)}>
            {run.isPending ? `Getting details… ${items.length} of ${asked}` : `Get details of ${links.length}`}
          </button>
        )}
        <button type="button" className="btn" onClick={onDone}>
          Close
        </button>
      </div>
      {run.error && <ErrorBox error={run.error} />}
      {items.length > 0 && (
        <div className="space-y-2">
          <p className="text-sm" role="status">
            {count("new")} new, {count("updated")} updated, {count("not_found")} not found, {items.filter((i) => i.person?.email && i.leadId).length} with email.
            {!run.isPending && asked > items.length && ` ${asked - items.length} links were not asked.`}
          </p>
          <div className="max-h-96 overflow-auto">
            <table className="w-full text-left text-sm">
              <thead className="text-xs uppercase text-slate-500">
                <tr>
                  <th className="py-2 pr-4">Profile</th>
                  <th className="py-2 pr-4">Job</th>
                  <th className="py-2 pr-4">Email / work phone</th>
                  <th className="py-2">Result</th>
                </tr>
              </thead>
              <tbody className="divide-y divide-slate-100 dark:divide-slate-800">
                {items.map((i) => (
                  <tr key={i.input} className="align-top">
                    <td className="py-2 pr-4">
                      {i.leadId ? (
                        <Link className="font-medium hover:text-brand-600" to={`/linkedin/${i.leadId}`}>
                          {i.person?.name}
                        </Link>
                      ) : (
                        (i.person?.name ?? "—")
                      )}
                      <span className="block break-all text-xs text-slate-500">
                        {i.profileUrl ? (
                          <a href={safeHref(i.profileUrl) ?? undefined} target="_blank" rel="noreferrer">
                            {i.profileUrl.replace("https://www.", "")}
                          </a>
                        ) : (
                          i.input
                        )}
                      </span>
                    </td>
                    <td className="py-2 pr-4">
                      {i.person?.title ?? "—"}
                      {i.person?.company && <span className="block text-xs text-slate-500">{i.person.company}</span>}
                    </td>
                    <td className="py-2 pr-4">
                      {i.person?.email ?? "—"}
                      {i.person?.email && i.person.emailStatus && <span className="block text-xs text-slate-500">{i.person.emailStatus}</span>}
                      {i.person?.phones.map((ph) => (
                        <span key={ph} className="block text-xs">
                          ☎ {ph}
                        </span>
                      ))}
                    </td>
                    <td className="py-2">
                      {LABEL[i.status]}
                      {i.provider && i.leadId && <span className="block text-xs text-slate-500">by {PROVIDER[i.provider]}</span>}
                      {i.cached && i.person && <span className="block text-xs text-slate-500">asked before, no credit</span>}
                      {i.error && <span className="block text-xs text-amber-700 dark:text-amber-300">{i.error}</span>}
                    </td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        </div>
      )}
    </div>
  );
}
