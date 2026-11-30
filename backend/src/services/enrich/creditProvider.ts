// Shared base for lookup providers that work with one API key of the user's own account (Prospeo,
// GetProspect, Lusha, Skrapp). Keeps the key (encrypted) and the "zero-cost gateway" rules in one place:
//   - no key, a switched-off key or unknown credits → no request;
//   - credits are read first (free; not again within a minute of a batch); a lookup is sent only if credits left − credits held for
//     unfinished lookups − a 10 % safety margin (of the most credits seen, at least 1) covers it;
//   - the most a lookup can cost (usually 1 credit) is held first, then settled with what it cost;
//   - a lookup that timed out keeps its credit held; a refused key is switched off;
//   - the same question within 30 days is answered from the ledger.
// One lookup at a time per user, so two at once cannot both take the last credit.

import type { PrismaClient } from "../../generated/prisma/client.js";
import { ownerScope } from "../../database/ownerScope.js";
import { AppError, Errors } from "../../utils/errors.js";
import type { SecretBox } from "../../utils/secretBox.js";
import type { RevealedPerson } from "./apollo.js";
import type { RevealOutcome } from "./apolloService.js";
import { CACHE_DAYS, SAFETY_MARGIN, type LookupOutcome } from "./enrichmentService.js";
import { currentSlot, inSlot, listAcrossKeys, oneAcrossKeys, refuseSameKey, slotId, slotOrder, slotOverview } from "./keySlots.js";

/** status: HTTP-like. 0 = no answer, 401 = key refused, 402 = no credits, 429 = too fast. */
export class ProviderError extends Error {
  constructor(
    message: string,
    readonly status: number,
  ) {
    super(message);
  }
}

export interface ProviderCredits {
  left: number;
  renewsAt: Date | null;
}
export interface Answer<T> {
  result: T | null;
  /** Credits this lookup cost */
  used: number;
}
export type AskOutcome<T> =
  | { status: "cached" | "found" | "not_found"; result: T | null; creditsLeft: number | null }
  | { status: "blocked" | "failed"; result: null; creditsLeft: number | null; error: string; /** The next question would fail the same way */ stop: boolean; code: "NO_CREDITS" | "DISABLED" | "OTHER" };

export interface ProviderInfo {
  /** Ledger name, e.g. "prospeo" */
  provider: string;
  label: string;
  keyPattern: RegExp;
  /** Where the user finds the key */
  keyHelp: string;
  credits: (key: string) => Promise<ProviderCredits>;
  /** Pause between two paid requests (the provider's rate limit) */
  spacingMs?: number;
  /** The most credits one lookup can cost (default 1) */
  holdUnits?: number;
}

/** See ApolloService.lookUpProfiles: saves a found person; a text stops the batch. */
export type Deliver = (url: string, person: RevealedPerson) => Promise<string | null>;

const FREE_MAIL = /@(gmail|googlemail|yahoo|ymail|hotmail|outlook|live|msn|icloud|me|aol|rediffmail|proton|protonmail|zoho)\.[a-z.]+$/;
/** The address when it is a work email; null for free mailboxes and masked or broken ones. */
export function workEmail(v: unknown): string | null {
  const email = typeof v === "string" ? v.trim().toLowerCase() : "";
  return /^[^\s@*]+@[^\s@*]+\.[a-z]{2,}$/.test(email) && !FREE_MAIL.test(email) ? email : null;
}

const MAX_PROFILES = 25;

const FRESH_MS = 60_000;
const DAY = 24 * 60 * 60 * 1000;
const ownerKey = () => ownerScope.getStore()?.userId ?? "default";

export class CreditProvider {
  private readonly locks = new Map<string, Promise<unknown>>();
  private readonly lastPaid = new Map<string, number>();
  /** Credits read less than FRESH_MS ago, kept in step with what was used since */
  private readonly fresh = new Map<string, { at: number; left: number; peak: number }>();

  constructor(
    protected readonly db: PrismaClient,
    private readonly box: SecretBox,
    readonly info: ProviderInfo,
  ) {}

  private id() {
    return slotId(`${this.info.provider}:${ownerKey()}`);
  }

  private find() {
    return this.db.providerAccount.findUnique({ where: { id: this.id() } });
  }

  protected serial<T>(fn: () => Promise<T>): Promise<T> {
    const key = ownerKey();
    const prev = this.locks.get(key) ?? Promise.resolve();
    const run = prev.then(fn, fn);
    const tail = run.catch(() => {});
    this.locks.set(key, tail);
    void tail.then(() => this.locks.get(key) === tail && this.locks.delete(key));
    return run;
  }

  private margin(peak: number) {
    return Math.max(1, Math.ceil(peak * SAFETY_MARGIN));
  }

  private async heldUnits(): Promise<number> {
    const rows = await this.db.enrichLookup.findMany({ where: { provider: this.info.provider, keySlot: currentSlot(), status: { in: ["reserved", "unknown"] }, createdAt: { gte: new Date(Date.now() - 31 * DAY) } }, select: { reservedUnits: true } });
    return rows.reduce((a, r) => a + r.reservedUnits, 0);
  }

  /** All saved keys and their credits added up. */
  status() {
    return slotOverview(() => this.statusHere());
  }

  private async statusHere() {
    const acc = await this.find();
    return {
      configured: !!acc,
      keyHint: acc?.keyHint ?? null,
      status: acc?.status ?? null,
      statusReason: acc?.statusReason ?? null,
      credits: acc && acc.credits !== null ? { left: acc.credits, held: await this.heldUnits(), margin: this.margin(acc.creditsPeak ?? acc.credits) } : null,
      renewsAt: acc?.renewsAt ?? null,
      checkedAt: acc?.checkedAt ?? null,
    };
  }

  /** Can it be asked now? (key saved and not switched off) */
  async usable(): Promise<boolean> {
    return (await this.status()).keys.some((k) => k.status !== "disabled");
  }

  private async usableHere(): Promise<boolean> {
    const acc = await this.find();
    return !!acc && acc.status !== "disabled";
  }

  private order() {
    return slotOrder(() => this.statusHere());
  }

  /** Saves (or removes, with null) the key of one slot (1–5). */
  setKey(key: string | null, slot = 1) {
    return inSlot(slot, () => this.setKeyHere(key));
  }

  private async setKeyHere(key: string | null) {
    const id = this.id();
    this.fresh.delete(id);
    if (key === null) {
      await this.db.providerAccount.deleteMany({ where: { id } });
      return this.status();
    }
    const trimmed = key.trim();
    if (!this.info.keyPattern.test(trimmed)) throw Errors.badRequest(`That does not look like a ${this.info.label} API key (${this.info.keyHelp})`);
    await refuseSameKey(() => this.statusHere(), `…${trimmed.slice(-4)}`);
    let c: ProviderCredits;
    try {
      c = await this.info.credits(trimmed);
    } catch (err) {
      throw this.userError(err);
    }
    const data = { provider: this.info.provider, keyEnc: this.box.seal(trimmed), keyHint: `…${trimmed.slice(-4)}`, status: "ok", statusReason: null, credits: c.left, creditsPeak: c.left, renewsAt: c.renewsAt, checkedAt: new Date() };
    await this.db.providerAccount.upsert({ where: { id }, create: { id, ...data }, update: data });
    return this.status();
  }

  async refresh(slot?: number) {
    const slots = slot ? [slot] : (await this.status()).keys.map((k) => k.slot);
    for (const n of slots.length ? slots : [1]) await inSlot(n, () => this.serial(async () => void (await this.readCredits(await this.account()))));
    return this.status();
  }

  protected async account() {
    const acc = await this.find();
    if (!acc) throw Errors.badRequest(`Add your ${this.info.label} API key first (Email finder page)`);
    if (acc.status === "disabled") throw Errors.conflict("PROVIDER_DISABLED", `${this.info.label} key switched off: ${acc.statusReason ?? "save it again to use it"}`);
    return acc;
  }

  private async readCredits(acc: { id: string; keyEnc: string; creditsPeak: number | null }): Promise<{ left: number; peak: number }> {
    try {
      const c = await this.info.credits(this.box.open(acc.keyEnc));
      const peak = Math.max(acc.creditsPeak ?? 0, c.left);
      await this.db.providerAccount.update({ where: { id: acc.id }, data: { credits: c.left, creditsPeak: peak, renewsAt: c.renewsAt, checkedAt: new Date(), status: "ok", statusReason: null } });
      const read = { at: Date.now(), left: c.left, peak };
      this.fresh.set(acc.id, read);
      return read;
    } catch (err) {
      await this.failed(acc.id, err);
      throw this.userError(err);
    }
  }

  private async failed(id: string, err: unknown) {
    if (err instanceof ProviderError && err.status === 401) {
      await this.db.providerAccount.update({ where: { id }, data: { status: "disabled", statusReason: `${this.info.label} rejected the key. Save a working key again.` } });
    }
  }

  private userError(err: unknown) {
    if (!(err instanceof ProviderError)) return err;
    if (err.status === 401) return Errors.badRequest(`${this.info.label} does not accept this key: copy it again (${this.info.keyHelp})`);
    if (err.status === 402) return Errors.conflict("NO_CREDITS", `${this.info.label}: your credits (or today's limit) are used up`);
    if (err.status === 429) return Errors.conflict("RATE_LIMIT", `${this.info.label} asks to slow down: try again in a minute (or your plan's limit for the day or month is used up)`);
    return Errors.badRequest(err.message);
  }

  /** The people behind LinkedIn profile links, one question each. */
  protected async profiles(urls: string[], deliver: Deliver, call: (key: string, url: string) => Promise<Answer<RevealedPerson>>) {
    const all = [...new Set(urls)].slice(0, MAX_PROFILES);
    return listAcrossKeys(all, await this.order(), () => this.usableHere(), (some) => this.profilesHere(some, deliver, call));
  }

  private async profilesHere(urls: string[], deliver: Deliver, call: (key: string, url: string) => Promise<Answer<RevealedPerson>>) {
    if (!(await this.usableHere())) await this.account(); // says what is missing
    const items: RevealOutcome[] = [];
    let creditsLeft: number | null = null;
    let stop: { status: "blocked" | "failed"; error: string; nextKey?: boolean } | null = null;
    for (const url of urls) {
      if (stop) {
        items.push({ id: url, person: null, ...stop });
        continue;
      }
      const r = await this.ask<RevealedPerson>(`${this.info.provider}:li:${url.slice(url.lastIndexOf("/") + 1)}`, `${this.info.provider}_profile`, (key) => call(key, url));
      creditsLeft = r.creditsLeft ?? creditsLeft;
      if (r.status === "blocked" || r.status === "failed") {
        const nextKey = r.code !== "OTHER";
        items.push({ id: url, status: r.status, person: null, error: r.error, ...(nextKey ? { nextKey } : {}) });
        if (r.stop) stop = { status: r.status, error: r.error, ...(nextKey ? { nextKey } : {}) };
        continue;
      }
      items.push({ id: url, status: r.status, person: r.result });
      const reason: string | null = r.result ? await deliver(url, r.result) : null;
      if (reason) stop = { status: "failed", error: reason };
    }
    return { items, creditsLeft };
  }

  /** A work email by name and website; throws when the provider could not be asked. */
  protected async emailLookup<T>(queryKey: string, call: (key: string) => Promise<Answer<T>>): Promise<LookupOutcome<T>> {
    return oneAcrossKeys(await this.order(), () => this.usableHere(), () => this.emailHere(queryKey, call));
  }

  private async emailHere<T>(queryKey: string, call: (key: string) => Promise<Answer<T>>): Promise<LookupOutcome<T>> {
    if (!(await this.usableHere())) await this.account();
    const r = await this.ask<T>(queryKey, "email_finder", call);
    if (r.status === "blocked" || r.status === "failed") throw Errors.conflict(r.code === "NO_CREDITS" ? "NO_CREDITS" : "PROVIDER_FAILED", r.error);
    return { status: r.status, result: r.result, creditsLeft: r.creditsLeft };
  }

  /** Asks one question under the rules above. Never throws for provider problems (see AskOutcome). */
  protected ask<T>(queryKey: string, kind: string, call: (key: string) => Promise<Answer<T>>): Promise<AskOutcome<T>> {
    const provider = this.info.provider;
    return this.serial(async (): Promise<AskOutcome<T>> => {
      const cached = await this.db.enrichLookup.findFirst({ where: { provider, queryKey, status: { in: ["done", "not_found"] }, createdAt: { gte: new Date(Date.now() - CACHE_DAYS * DAY) } }, orderBy: { createdAt: "desc" } });
      if (cached) return { status: "cached", result: cached.result ? (JSON.parse(cached.result) as T) : null, creditsLeft: null };

      const acc = await this.account();
      let credits: { left: number; peak: number };
      try {
        const known = this.fresh.get(acc.id);
        credits = known && Date.now() - known.at < FRESH_MS ? known : await this.readCredits(acc);
      } catch (err) {
        const code = err instanceof AppError && err.code === "NO_CREDITS" ? "NO_CREDITS" : (await this.usableHere()) ? "OTHER" : "DISABLED";
        return { status: "failed", result: null, creditsLeft: null, error: err instanceof Error ? err.message : String(err), stop: true, code };
      }
      const margin = this.margin(credits.peak);
      const hold = this.info.holdUnits ?? 1;
      if (credits.left - (await this.heldUnits()) - margin < hold) {
        return { status: "blocked", result: null, creditsLeft: credits.left, error: `Not enough ${this.info.label} credits (${credits.left} left, ${margin} kept as a safety margin)`, stop: true, code: "NO_CREDITS" };
      }
      const wait = (this.lastPaid.get(acc.id) ?? 0) + (this.info.spacingMs ?? 0) - Date.now();
      if (wait > 0) await new Promise((r) => setTimeout(r, wait));
      this.lastPaid.set(acc.id, Date.now());
      const row = await this.db.enrichLookup.create({ data: { provider, keySlot: currentSlot(), kind, queryKey, reservedUnits: hold, status: "reserved" } });
      try {
        const a = await call(this.box.open(acc.keyEnc));
        await this.db.enrichLookup.update({ where: { id: row.id }, data: { status: a.result ? "done" : "not_found", usedUnits: a.used, result: a.result ? JSON.stringify(a.result) : null, settledAt: new Date() } });
        const left = Math.max(0, credits.left - a.used);
        credits.left = left;
        await this.db.providerAccount.update({ where: { id: acc.id }, data: { credits: left } });
        return { status: a.result ? "found" : "not_found", result: a.result, creditsLeft: left };
      } catch (err) {
        this.fresh.delete(acc.id);
        const unknown = err instanceof ProviderError && (err.status === 0 || err.status >= 500);
        const message = err instanceof Error ? err.message.slice(0, 300) : String(err);
        await this.db.enrichLookup.update({ where: { id: row.id }, data: unknown ? { status: "unknown", error: message } : { status: "failed", usedUnits: 0, error: message, settledAt: new Date() } });
        await this.failed(acc.id, err);
        const e = this.userError(err);
        const status = err instanceof ProviderError ? err.status : 0;
        return { status: "failed", result: null, creditsLeft: credits.left, error: e instanceof Error ? e.message : message, stop: [401, 402, 429].includes(status), code: status === 402 ? "NO_CREDITS" : status === 401 ? "DISABLED" : "OTHER" };
      }
    });
  }
}
