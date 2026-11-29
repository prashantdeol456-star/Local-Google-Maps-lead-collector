// SignalHire REST API (https://docs.signalhire.com, checked 2026-11-29). Only builds requests and
// reads answers; the spending rules are in SignalHireService. The key goes in a header, never logged.
//
//   Credits  GET  /api/v1/credits            free
//   Person   POST /api/v1/candidate/search   {items:[LinkedIn link], withoutWaterfall:true} → the
//            answer comes at once; 1 credit for each person found.
//
// SignalHire labels every contact. Only the business ones are read: work emails and work phones.
// Personal emails, mobiles, messengers, date of birth and home addresses are dropped right here,
// so they are never stored or shown.

import type { RevealedPerson } from "./apollo.js";

export const SIGNALHIRE_BASE = "https://www.signalhire.com/api/v1";

export class SignalHireError extends Error {
  constructor(
    message: string,
    /** HTTP status, or 0 when SignalHire could not be reached / did not answer in time */
    readonly status: number,
  ) {
    super(message);
  }
}

export interface SignalHireAnswer {
  status: "found" | "not_found" | "no_credits";
  person: RevealedPerson | null;
  creditsLeft: number | null;
}

type Json = Record<string, unknown>;
const obj = (v: unknown) => (v && typeof v === "object" ? (v as Json) : {});
const list = (v: unknown) => (Array.isArray(v) ? (v as unknown[]).map(obj) : []);
/** SignalHire writes "n/a" for unknown company details. */
const str = (v: unknown) => (typeof v === "string" && v.trim() && v.trim().toLowerCase() !== "n/a" ? v.trim() : null);

const FREE_MAIL = /@(gmail|googlemail|yahoo|ymail|rocketmail|hotmail|outlook|live|msn|icloud|me|aol|proton|protonmail|zoho|rediffmail|gmx|mail)\./i;
const EMAIL = /^[^\s@]+@[^\s@]+\.[a-z]{2,}$/;

function month(v: unknown): string | null {
  const m = /^(\d{4})-(\d{2})/.exec(str(v) ?? "");
  return m ? `${["Jan", "Feb", "Mar", "Apr", "May", "Jun", "Jul", "Aug", "Sep", "Oct", "Nov", "Dec"][Number(m[2]) - 1] ?? ""} ${m[1]}`.trim() : null;
}

/** The business details of a candidate (see the note above). */
export function businessPerson(c: Json): RevealedPerson | null {
  const name = str(c.fullName);
  if (!name) return null;
  const jobs = list(c.experience);
  const job = jobs.find((e) => e.current === true) ?? jobs[0] ?? {};
  const rating = (x: Json) => (typeof x.rating === "number" ? x.rating : 0);
  const contacts = list(c.contacts).sort((a, b) => rating(b) - rating(a));
  const email = contacts.find((x) => {
    const v = str(x.value)?.toLowerCase();
    return x.type === "email" && !!v && EMAIL.test(v) && (x.subType === "work" || (!x.subType && !FREE_MAIL.test(v)));
  });
  const workPhones = [...new Set(contacts.filter((x) => x.type === "phone" && x.subType === "work_phone").map((x) => str(x.value)))].filter((x): x is string => !!x && x.length <= 40).slice(0, 3);
  const staff = typeof job.staffCount === "number" ? job.staffCount : null;
  return {
    id: str(c.uid) ?? name,
    name,
    title: str(job.position),
    company: str(job.company),
    domain: str(job.website)?.replace(/^https?:\/\/(www\.)?/i, "").replace(/\/.*$/, "") || null,
    email: email ? str(email.value)!.toLowerCase() : null,
    emailStatus: email ? (rating(email) >= 100 ? "high confidence" : "likely valid") : null,
    linkedinUrl: str(list(c.social).find((s) => s.type === "li")?.link),
    city: str(list(c.locations)[0]?.name),
    country: null,
    headline: str(c.headLine),
    experience: jobs
      .map((e) => {
        const from = month(e.started);
        const to = e.current === true ? "Present" : month(e.ended);
        return { title: str(e.position) ?? "", company: str(e.company), dates: from && to ? `${from} – ${to}` : (from ?? to) };
      })
      .filter((e) => e.title)
      .slice(0, 15),
    industry: str(job.industry),
    employees: staff,
    workPhones,
  };
}

export class SignalHireClient {
  constructor(private readonly fetchImpl: typeof fetch = fetch) {}

  private async call(key: string, path: string, body?: unknown): Promise<{ data: unknown; res: Response }> {
    const doFetch = this.fetchImpl;
    let res: Response;
    try {
      res = await doFetch(`${SIGNALHIRE_BASE}/${path}`, {
        method: body ? "POST" : "GET",
        headers: { apikey: key, Accept: "application/json", ...(body ? { "Content-Type": "application/json" } : {}) },
        ...(body ? { body: JSON.stringify(body) } : {}),
        signal: AbortSignal.timeout(30_000),
      });
    } catch {
      throw new SignalHireError("SignalHire did not answer in time", 0);
    }
    const data: unknown = await res.json().catch(() => null);
    if (!res.ok) throw new SignalHireError(`SignalHire: ${str(obj(data).error) ?? str(obj(data).message) ?? `HTTP ${res.status}`}`, res.status);
    return { data, res };
  }

  async credits(key: string): Promise<number> {
    const { data } = await this.call(key, "credits");
    const n = obj(data).credits;
    if (typeof n !== "number") throw new SignalHireError("SignalHire did not say how many credits are left", 200);
    return n;
  }

  /** The person behind a LinkedIn profile link. */
  async byLinkedIn(key: string, url: string): Promise<SignalHireAnswer> {
    const { data, res } = await this.call(key, "candidate/search", { items: [url], withoutWaterfall: true });
    const header = Number(res.headers.get("x-credits-left") ?? "");
    const creditsLeft = res.headers.get("x-credits-left") !== null && Number.isFinite(header) ? header : null;
    // 201/204: not answered at once (queued), so nothing is known yet.
    if (!Array.isArray(data)) throw new SignalHireError("SignalHire did not answer at once: try again later", 200);
    const item = list(data)[0];
    if (!item || item.status === "failed") return { status: "not_found", person: null, creditsLeft };
    if (item.status === "credits_are_over") return { status: "no_credits", person: null, creditsLeft };
    if (item.status !== "success") throw new SignalHireError(`SignalHire could not answer (${str(item.status) ?? "unknown"}): try again later`, 200);
    const person = businessPerson(obj(item.candidate));
    return { status: person ? "found" : "not_found", person, creditsLeft };
  }
}
