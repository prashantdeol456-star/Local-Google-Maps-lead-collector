// Skrapp (https://skrapp.io/api, checked 2026-11-29): a person's work email from their name and
// company website, with the user's own key. Used after Snov.io when Hunter cannot answer.
//
//   GET /api/v2/account         free; credit.email {quota, used}
//   GET /api/v3/people/email    1 credit for an email found the first time; nothing when not found
//                               (free plans are not refunded for an email that turns out invalid)
// Phone lookups are not used.

import type { PrismaClient } from "../../generated/prisma/client.js";
import type { SecretBox } from "../../utils/secretBox.js";
import { Errors } from "../../utils/errors.js";
import { CreditProvider, ProviderError, type Answer, type ProviderCredits } from "./creditProvider.js";
import type { LookupOutcome } from "./enrichmentService.js";
import type { FoundEmail } from "./hunter.js";

const BASE = "https://api.skrapp.io";
type Json = Record<string, unknown>;
const obj = (v: unknown) => (v && typeof v === "object" ? (v as Json) : {});
/** The key itself is refused (not its credits) */
const refused = (status: number, body: Json) => status === 401 || (status === 404 && body.code === "KNF") || (status === 403 && /not authorized/i.test(JSON.stringify(body)));
function dateOf(v: unknown): Date | null {
  const d = typeof v === "number" ? new Date(v < 1e11 ? v * 1000 : v) : typeof v === "string" ? new Date(v) : null;
  return d && !Number.isNaN(d.getTime()) ? d : null;
}

export class SkrappClient {
  constructor(private readonly fetchImpl: typeof fetch = fetch) {}

  private async call(key: string, path: string): Promise<{ status: number; body: Json }> {
    const doFetch = this.fetchImpl;
    let res: Response;
    try {
      res = await doFetch(`${BASE}${path}`, { headers: { "X-Access-Key": key, Accept: "application/json" }, signal: AbortSignal.timeout(20_000) });
    } catch {
      throw new ProviderError("Skrapp did not answer in time", 0);
    }
    return { status: res.status, body: obj(await res.json().catch(() => null)) };
  }

  async credits(key: string): Promise<ProviderCredits> {
    const { status, body } = await this.call(key, "/api/v2/account");
    if (refused(status, body)) throw new ProviderError("Skrapp: invalid API key", 401);
    if (status === 403) throw new ProviderError("Skrapp refused: today's limit", 402);
    if (status === 429) throw new ProviderError("Skrapp: too many requests", 429);
    const e = obj(obj(body.credit).email);
    if (status !== 200 || typeof e.quota !== "number" || typeof e.used !== "number") throw new ProviderError("Skrapp did not say how many credits are left", status === 200 ? 200 : status);
    return { left: Math.max(0, e.quota - e.used), renewsAt: dateOf(body.packageRDate) };
  }

  async findEmail(key: string, q: { firstName: string; lastName: string; domain: string }): Promise<Answer<FoundEmail>> {
    const { status, body } = await this.call(key, `/api/v3/people/email?${new URLSearchParams(q).toString()}`);
    if (refused(status, body)) throw new ProviderError("Skrapp: invalid API key", 401);
    if (status === 404) return { result: null, used: 0 };
    // No credits, today's limit or a block.
    if (status === 403) throw new ProviderError("Skrapp refused: no credits or today's limit", 402);
    if (status === 429) throw new ProviderError("Skrapp: too many requests", 429);
    if (status === 408) throw new ProviderError("Skrapp could not finish the search; no credit was used", 408);
    const email = typeof body.email === "string" ? body.email.trim().toLowerCase() : "";
    if (status !== 200) throw new ProviderError(`Skrapp: HTTP ${status}`, status);
    if (!/^[^\s@]+@[^\s@]+\.[a-z]{2,}$/.test(email)) return { result: null, used: 0 };
    const verdict = String(obj(body.quality).status ?? "unknown");
    if (verdict === "invalid") return { result: null, used: 1 };
    return { result: { email, score: verdict === "valid" ? 90 : verdict === "catch-all" ? 60 : 40, verification: verdict, position: null, sources: 1 }, used: 1 };
  }
}

export class SkrappService extends CreditProvider {
  constructor(
    db: PrismaClient,
    private readonly client: SkrappClient,
    box: SecretBox,
  ) {
    super(db, box, { provider: "skrapp", label: "Skrapp", keyPattern: /^[A-Za-z0-9_-]{16,200}$/, keyHelp: "Skrapp → Integrations → API key", credits: (key) => client.credits(key) });
  }

  async findEmail(fullNameInput: string, domain: string): Promise<LookupOutcome<FoundEmail>> {
    const fullName = fullNameInput.replace(/\s+/g, " ").trim();
    const [firstName, ...rest] = fullName.split(" ");
    if (!firstName || !rest.length) throw Errors.badRequest("Give the person's first and last name");
    if (!(await this.usable())) await this.account();
    const r = await this.ask<FoundEmail>(`skrapp:${fullName.toLowerCase()}|${domain}`, "email_finder", (key) => this.client.findEmail(key, { firstName, lastName: rest.join(" "), domain }));
    if (r.status === "blocked" || r.status === "failed") throw Errors.conflict(r.code === "NO_CREDITS" ? "NO_CREDITS" : "SKRAPP_FAILED", r.error);
    return { status: r.status, result: r.result, creditsLeft: r.creditsLeft };
  }
}
