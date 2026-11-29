// GetProspect (https://getprospect.com/api-docs, checked 2026-11-29), with the user's own key: a
// person's details and verified work email from their LinkedIn profile link, and (as the fourth
// email finder) a work email from a name and a company website.
//
//   GET  /v2/credits        free; data.email_search.available
//   POST /v2/people/enrich  1 credit for a newly revealed email, nothing otherwise
//   POST /v2/email/find     1 credit for a valid email, nothing otherwise
// A first search can take more than a minute; one that is still running costs nothing and is asked
// again later. "enrich_phone" is always off, so no mobile is revealed or paid for.

import type { PrismaClient } from "../../generated/prisma/client.js";
import type { SecretBox } from "../../utils/secretBox.js";
import { Errors } from "../../utils/errors.js";
import type { RevealedPerson } from "./apollo.js";
import { CreditProvider, ProviderError, workEmail, type Answer, type Deliver, type ProviderCredits } from "./creditProvider.js";
import type { LookupOutcome } from "./enrichmentService.js";
import type { FoundEmail } from "./hunter.js";

const BASE = "https://api.getprospect.com/v2";
type Json = Record<string, unknown>;
const obj = (v: unknown) => (v && typeof v === "object" ? (v as Json) : {});
const str = (v: unknown) => (typeof v === "string" && v.trim() ? v.trim() : null);
const num = (v: unknown) => (typeof v === "number" && Number.isFinite(v) ? v : null);

export function getprospectPerson(p: Json): RevealedPerson | null {
  const name = str(p.full_name) ?? [str(p.first_name), str(p.last_name)].filter(Boolean).join(" ");
  if (!name) return null;
  const slot = obj(p.email);
  const email = slot.status === "valid" && slot.revealed === true ? workEmail(slot.address) : null;
  const jobs = [p.primary_position, ...(Array.isArray(p.other_positions) ? p.other_positions : [])].map(obj);
  const company = obj(jobs[0]!.company);
  const loc = obj(p.location);
  return {
    id: str(p.id) ?? name,
    name,
    title: str(jobs[0]!.job_title),
    company: str(company.name),
    domain: str(company.website)?.replace(/^https?:\/\/(www\.)?/i, "").replace(/\/.*$/, "") || null,
    email,
    emailStatus: email ? "verified" : null,
    linkedinUrl: str(p.linkedin_url),
    city: str(loc.city),
    state: str(loc.state),
    country: str(loc.country),
    experience: jobs
      .map((j) => ({ title: str(j.job_title) ?? "", company: str(obj(j.company).name), dates: str(j.start_date) ? `${str(j.start_date)} – Present` : null }))
      .filter((j) => j.title)
      .slice(0, 15),
    industry: str(company.industry),
    employees: num(company.employee_count),
  };
}

export class GetProspectClient {
  constructor(private readonly fetchImpl: typeof fetch = fetch) {}

  /** `data`, or null when nobody / nothing was found. */
  private async call(key: string, path: string, body?: unknown): Promise<Json | null> {
    const doFetch = this.fetchImpl;
    let res: Response;
    try {
      res = await doFetch(`${BASE}${path}`, {
        method: body ? "POST" : "GET",
        headers: { "x-api-key": key, "Content-Type": "application/json", Accept: "application/json" },
        ...(body ? { body: JSON.stringify(body) } : {}),
        // GetProspect asks for at least 95 seconds on a search.
        signal: AbortSignal.timeout(body ? 96_000 : 20_000),
      });
    } catch {
      throw new ProviderError("GetProspect did not answer in time", 0);
    }
    const data = obj(await res.json().catch(() => null));
    const error = obj(Array.isArray(data.errors) ? data.errors[0] : null);
    const code = str(error.name);
    if (res.status === 401) throw new ProviderError("GetProspect: invalid API key", 401);
    if (res.status === 402) throw new ProviderError("GetProspect: no credits left", 402);
    if (res.status === 429) throw new ProviderError("GetProspect: limit reached", 429);
    if (res.status === 408) throw new ProviderError(STILL_SEARCHING, 408);
    if (res.ok && code === "NOT_FOUND") return null;
    if (!res.ok || data.success !== true) throw new ProviderError(`GetProspect: ${code ?? `HTTP ${res.status}`}`, res.ok ? 400 : res.status);
    return obj(data.data);
  }

  async credits(key: string): Promise<ProviderCredits> {
    const d = await this.call(key, "/credits");
    const left = num(obj(d?.email_search).available);
    if (left === null) throw new ProviderError("GetProspect did not say how many credits are left", 400);
    const reset = str(d?.reset_at);
    const renewsAt = reset ? new Date(reset) : null;
    return { left, renewsAt: renewsAt && !Number.isNaN(renewsAt.getTime()) ? renewsAt : null };
  }

  async byLinkedIn(key: string, url: string): Promise<Answer<RevealedPerson>> {
    const p = await this.call(key, "/people/enrich", { data: { linkedin_url: url }, enrich_email: true, enrich_phone: false });
    if (!p) return { result: null, used: 0 };
    const slot = obj(p.email);
    if (slot.status === "searching") throw new ProviderError(STILL_SEARCHING, 408);
    return { result: getprospectPerson(p), used: slot.revealed === true ? 1 : 0 };
  }

  async findEmail(key: string, fullName: string, domain: string): Promise<Answer<FoundEmail>> {
    const d = await this.call(key, "/email/find", { data: { full_name: fullName, domain } });
    const email = d?.status === "valid" && d.free_email !== true ? workEmail(d.email) : null;
    return { result: email ? { email, score: 95, verification: "valid", position: null, sources: 1 } : null, used: d?.status === "valid" ? 1 : 0 };
  }
}

const STILL_SEARCHING = "GetProspect is still searching (no credit used): ask again in a few minutes";

export class GetProspectService extends CreditProvider {
  constructor(
    db: PrismaClient,
    private readonly client: GetProspectClient,
    box: SecretBox,
  ) {
    super(db, box, { provider: "getprospect", label: "GetProspect", keyPattern: /^[A-Za-z0-9_.-]{16,300}$/, keyHelp: "GetProspect → Settings → API", credits: (key) => client.credits(key) });
  }

  lookUpProfiles(urls: string[], deliver: Deliver) {
    return this.profiles(urls, deliver, (key, url) => this.client.byLinkedIn(key, url));
  }

  async findEmail(fullNameInput: string, domain: string): Promise<LookupOutcome<FoundEmail>> {
    const fullName = fullNameInput.replace(/\s+/g, " ").trim();
    if (fullName.split(" ").length < 2) throw Errors.badRequest("Give the person's first and last name");
    return this.emailLookup(`getprospect:${fullName.toLowerCase()}|${domain}`, (key) => this.client.findEmail(key, fullName, domain));
  }
}
