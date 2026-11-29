// Prospeo (https://prospeo.io/api-docs, checked 2026-11-29): a person's details and verified work
// email from their LinkedIn profile link, with the user's own key.
//
//   GET  /account-information  free; credits left
//   POST /enrich-person        {only_verified_email:true, data:{linkedin_url}}; 1 credit when a
//                              verified email is found, nothing otherwise, free again for 90 days
// "enrich_mobile" is never sent, so mobiles are neither revealed nor paid for. The free plan allows
// 1 request a second, 20 a minute and 50 a day.
// Prospeo's terms: the data is for the key owner's own use, not for resale.

import type { SecretBox } from "../../utils/secretBox.js";
import type { PrismaClient } from "../../generated/prisma/client.js";
import type { RevealedPerson } from "./apollo.js";
import type { RevealOutcome } from "./apolloService.js";
import { CreditProvider, ProviderError, type Answer, type ProviderCredits } from "./creditProvider.js";

const BASE = "https://api.prospeo.io";
const MAX = 25;
type Json = Record<string, unknown>;
const obj = (v: unknown) => (v && typeof v === "object" ? (v as Json) : {});
const str = (v: unknown) => (typeof v === "string" && v.trim() ? v.trim() : null);
const num = (v: unknown) => (typeof v === "number" && Number.isFinite(v) ? v : null);
const FREE_MAIL = /@(gmail|googlemail|yahoo|ymail|hotmail|outlook|live|msn|icloud|me|aol|rediffmail|proton|protonmail|zoho)\.[a-z.]+$/;
const MONTHS = ["Jan", "Feb", "Mar", "Apr", "May", "Jun", "Jul", "Aug", "Sep", "Oct", "Nov", "Dec"];

function dates(j: Json): string | null {
  const at = (y: unknown, m: unknown) => (num(y) ? [num(m) ? MONTHS[num(m)! - 1] : null, String(y)].filter(Boolean).join(" ") : null);
  const from = at(j.start_year, j.start_month);
  const to = j.current === true ? "Present" : at(j.end_year, j.end_month);
  return from && to ? `${from} – ${to}` : (from ?? to);
}

export function prospeoPerson(body: Json): RevealedPerson | null {
  const p = obj(body.person);
  const c = obj(body.company);
  const name = str(p.full_name) ?? [str(p.first_name), str(p.last_name)].filter(Boolean).join(" ");
  if (!name) return null;
  const email = obj(p.email);
  const found = email.revealed === true ? str(email.email)?.toLowerCase() : null;
  // Work emails only.
  const value = found && !FREE_MAIL.test(found) ? found : null;
  const loc = obj(p.location);
  const domain = (str(c.domain) ?? str(c.website))?.replace(/^https?:\/\/(www\.)?/i, "").replace(/\/.*$/, "") || null;
  const hq = obj(c.phone_hq);
  return {
    id: str(p.person_id) ?? name,
    name,
    title: str(p.current_job_title),
    company: str(c.name),
    domain,
    email: value && /^[^\s@*]+@[^\s@*]+\.[a-z]{2,}$/.test(value) ? value : null,
    emailStatus: value ? (str(email.status)?.toLowerCase() ?? null) : null,
    linkedinUrl: str(p.linkedin_url),
    city: str(loc.city),
    state: str(loc.state),
    country: str(loc.country),
    headline: str(p.headline),
    experience: (Array.isArray(p.job_history) ? (p.job_history as unknown[]).map(obj) : [])
      .map((j) => ({ title: str(j.title) ?? "", company: str(j.company_name), dates: dates(j) }))
      .filter((j) => j.title)
      .slice(0, 15),
    industry: str(c.industry),
    employees: num(c.employee_count),
    // The head office's number, never the person's.
    companyPhone: str(hq.phone_hq_international) ?? str(hq.phone_hq),
  };
}

export class ProspeoClient {
  constructor(private readonly fetchImpl: typeof fetch = fetch) {}

  private async call(key: string, path: string, body?: unknown): Promise<Json> {
    const doFetch = this.fetchImpl;
    let res: Response;
    try {
      res = await doFetch(`${BASE}/${path}`, { method: body ? "POST" : "GET", headers: { "X-KEY": key, "Content-Type": "application/json", Accept: "application/json" }, ...(body ? { body: JSON.stringify(body) } : {}), signal: AbortSignal.timeout(30_000) });
    } catch {
      throw new ProviderError("Prospeo did not answer in time", 0);
    }
    const data = obj(await res.json().catch(() => null));
    const code = str(data.error_code);
    if (res.ok && data.error !== true) return data;
    if (res.status === 429) throw new ProviderError("Prospeo: too many requests", 429);
    if (code === "INVALID_API_KEY" || res.status === 401) throw new ProviderError("Prospeo: invalid API key", 401);
    if (code === "INSUFFICIENT_CREDITS") throw new ProviderError("Prospeo: no credits left", 402);
    if (code === "NO_MATCH") return { no_match: true };
    throw new ProviderError(`Prospeo: ${code ?? `HTTP ${res.status}`}`, code === "INTERNAL_ERROR" ? 500 : res.status);
  }

  async credits(key: string): Promise<ProviderCredits> {
    const r = obj((await this.call(key, "account-information")).response);
    const left = num(r.remaining_credits);
    if (left === null) throw new ProviderError("Prospeo did not say how many credits are left", 200);
    const days = num(r.next_quota_renewal_days);
    return { left, renewsAt: days !== null ? new Date(Date.now() + days * 86_400_000) : null };
  }

  async byLinkedIn(key: string, url: string): Promise<Answer<RevealedPerson>> {
    const body = await this.call(key, "enrich-person", { only_verified_email: true, data: { linkedin_url: url } });
    if (body.no_match) return { result: null, used: 0 };
    const result = prospeoPerson(body);
    return { result, used: body.free_enrichment === true ? 0 : 1 };
  }
}

export class ProspeoService extends CreditProvider {
  constructor(
    db: PrismaClient,
    private readonly client: ProspeoClient,
    box: SecretBox,
    opts: { spacingMs?: number } = {},
  ) {
    super(db, box, {
      provider: "prospeo",
      label: "Prospeo",
      keyPattern: /^[A-Za-z0-9_-]{16,200}$/,
      keyHelp: "Prospeo → API → Create API key",
      credits: (key) => client.credits(key),
      // 20 a minute on the free plan
      spacingMs: opts.spacingMs ?? 3100,
    });
  }

  /** The people behind LinkedIn profile links; see ApolloService.lookUpProfiles for `deliver`. */
  async lookUpProfiles(urls: string[], deliver: (url: string, person: RevealedPerson) => Promise<string | null>) {
    if (!(await this.usable())) await this.account(); // says what is missing
    const items: RevealOutcome[] = [];
    let creditsLeft: number | null = null;
    let stop: { status: "blocked" | "failed"; error: string } | null = null;
    for (const url of [...new Set(urls)].slice(0, MAX)) {
      if (stop) {
        items.push({ id: url, person: null, ...stop });
        continue;
      }
      const r = await this.ask<RevealedPerson>(`prospeo:li:${url.slice(url.lastIndexOf("/") + 1)}`, "prospeo_profile", (key) => this.client.byLinkedIn(key, url));
      creditsLeft = r.creditsLeft ?? creditsLeft;
      if (r.status === "blocked" || r.status === "failed") {
        items.push({ id: url, status: r.status, person: null, error: r.error });
        if (r.stop) stop = { status: r.status, error: r.error };
        continue;
      }
      items.push({ id: url, status: r.status, person: r.result });
      const reason: string | null = r.result ? await deliver(url, r.result) : null;
      if (reason) stop = { status: "failed", error: reason };
    }
    return { items, creditsLeft };
  }
}
