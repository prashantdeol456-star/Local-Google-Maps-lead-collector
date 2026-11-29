// Lusha V3 (https://docs.lusha.com, checked 2026-11-29): a person's details and work email from their
// LinkedIn profile link, with the user's own key.
//
//   GET  /v3/account/usage     free (5 a minute); credits.remaining
//   POST /v3/contacts/search   1 credit when the person is found; says what an email would cost
//   POST /v3/contacts/enrich   the email's credit; only asked when it costs at most 1
// Only "emails" is revealed (never phones), and the account's paid third-party fallback
// ("waterfall") is switched off for our calls. Lusha also sends private emails: only "work" is kept.

import type { PrismaClient } from "../../generated/prisma/client.js";
import type { SecretBox } from "../../utils/secretBox.js";
import type { RevealedPerson } from "./apollo.js";
import { CreditProvider, ProviderError, workEmail, type Answer, type Deliver, type ProviderCredits } from "./creditProvider.js";

const BASE = "https://api.lusha.com/v3";
const SEARCH_CREDITS = 1;
const MAX_EMAIL_CREDITS = 1;
type Json = Record<string, unknown>;
const obj = (v: unknown) => (v && typeof v === "object" ? (v as Json) : {});
const list = (v: unknown) => (Array.isArray(v) ? v.map(obj) : []);
const str = (v: unknown) => (typeof v === "string" && v.trim() ? v.trim() : null);
const num = (v: unknown) => (typeof v === "number" && Number.isFinite(v) ? v : null);

export function lushaPerson(r: Json): RevealedPerson | null {
  const name = str(r.fullName) ?? [str(r.firstName), str(r.lastName)].filter(Boolean).join(" ");
  if (!name) return null;
  const company = obj(r.company);
  const job = obj(r.jobTitle);
  const loc = obj(r.location);
  const work = list(r.emails).find((e) => e.type === "work" && workEmail(e.email));
  const title = str(job.title);
  return {
    id: str(r.id) ?? name,
    name,
    title,
    company: str(company.name),
    domain: str(company.domain)?.replace(/^https?:\/\//i, "").replace(/^www\./i, "").replace(/\/.*$/, "") || null,
    email: work ? workEmail(work.email) : null,
    emailStatus: work && str(work.confidence) ? `confidence ${str(work.confidence)}` : null,
    linkedinUrl: str(obj(r.socialLinks).linkedin),
    city: str(loc.city),
    state: str(loc.state),
    country: str(loc.country),
    experience: [
      ...(title ? [{ title, company: str(company.name), dates: str(job.startDate) ? `${str(job.startDate)!.slice(0, 7)} – Present` : null }] : []),
      ...list(r.previousEmployment).flatMap((e) => {
        const t = str(obj(e.jobTitle).title);
        return t ? [{ title: t, company: str(obj(e.company).name), dates: null }] : [];
      }),
    ].slice(0, 15),
    industry: str(company.industry),
  };
}

export class LushaClient {
  constructor(private readonly fetchImpl: typeof fetch = fetch) {}

  private async call(key: string, path: string, body?: unknown): Promise<Json> {
    const doFetch = this.fetchImpl;
    let res: Response;
    try {
      res = await doFetch(`${BASE}${path}`, { method: body ? "POST" : "GET", headers: { api_key: key, "Content-Type": "application/json", Accept: "application/json" }, ...(body ? { body: JSON.stringify(body) } : {}), signal: AbortSignal.timeout(30_000) });
    } catch {
      throw new ProviderError("Lusha did not answer in time", 0);
    }
    const data = obj(await res.json().catch(() => null));
    if (res.ok) return data;
    if (res.status === 401) throw new ProviderError("Lusha: invalid API key", 401);
    if (res.status === 402) throw new ProviderError("Lusha: no credits left", 402);
    if (res.status === 429) throw new ProviderError("Lusha: limit reached", 429);
    throw new ProviderError(`Lusha: ${str(data.message)?.slice(0, 160) ?? `HTTP ${res.status}`}`, res.status);
  }

  async credits(key: string): Promise<ProviderCredits> {
    const u = await this.call(key, "/account/usage");
    const left = num(obj(u.credits).remaining);
    if (left === null) throw new ProviderError("Lusha did not say how many credits are left", 400);
    const end = str(obj(u.plan).endDate);
    const renewsAt = end ? new Date(end) : null;
    return { left, renewsAt: renewsAt && !Number.isNaN(renewsAt.getTime()) ? renewsAt : null };
  }

  async byLinkedIn(key: string, url: string): Promise<Answer<RevealedPerson>> {
    const search = await this.call(key, "/contacts/search", { contacts: [{ linkedinUrl: url }] });
    const found = list(search.results)[0];
    if (!found || found.error || !str(found.id)) return { result: null, used: num(obj(search.billing).creditsCharged) ?? 0 };
    const searchUsed = num(obj(search.billing).creditsCharged) ?? SEARCH_CREDITS;
    const offer = list(found.canReveal).find((o) => o.field === "emails");
    if (!offer || (num(offer.credits) ?? Infinity) > MAX_EMAIL_CREDITS) return { result: lushaPerson(found), used: searchUsed };
    const enrich = await this.call(key, "/contacts/enrich", { ids: [str(found.id)], reveal: ["emails"], waterfallEnabled: false });
    const full = list(enrich.results)[0];
    const used = searchUsed + (num(obj(enrich.billing).creditsCharged) ?? num(offer.credits) ?? 0);
    return { result: lushaPerson(full && !full.error ? { ...found, ...full } : found), used };
  }
}

export class LushaService extends CreditProvider {
  constructor(
    db: PrismaClient,
    private readonly client: LushaClient,
    box: SecretBox,
  ) {
    super(db, box, { provider: "lusha", label: "Lusha", keyPattern: /^[A-Za-z0-9_.-]{16,300}$/, keyHelp: "Lusha → API → Copy API key", credits: (key) => client.credits(key), holdUnits: SEARCH_CREDITS + MAX_EMAIL_CREDITS });
  }

  lookUpProfiles(urls: string[], deliver: Deliver) {
    return this.profiles(urls, deliver, (key, url) => this.client.byLinkedIn(key, url));
  }
}
