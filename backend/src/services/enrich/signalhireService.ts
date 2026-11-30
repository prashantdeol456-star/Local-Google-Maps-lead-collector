// SignalHire lookups by LinkedIn profile link, with the user's own SignalHire API key.
//
// Same "zero-cost gateway" rules as Hunter, Apollo and Snov.io:
//   - no key, a switched-off key or unknown credits → no request;
//   - credits are read first (free); a lookup is sent only if credits left − credits held for
//     unfinished lookups − a 10 % safety margin (of the most credits seen, at least 1) covers it;
//   - 1 credit is held first, then settled (1 when a person was found, 0 when not);
//   - a lookup that timed out keeps its credit held; a refused key is switched off;
//   - the same link within 30 days is answered from the ledger.
// Only business contacts are kept (see signalhire.ts).

import type { PrismaClient } from "../../generated/prisma/client.js";
import { ownerScope } from "../../database/ownerScope.js";
import { Errors } from "../../utils/errors.js";
import type { SecretBox } from "../../utils/secretBox.js";
import type { RevealedPerson } from "./apollo.js";
import type { RevealOutcome } from "./apolloService.js";
import { CACHE_DAYS, SAFETY_MARGIN } from "./enrichmentService.js";
import { currentSlot, inSlot, listAcrossKeys, refuseSameKey, slotId, slotOrder, slotOverview } from "./keySlots.js";
import { SignalHireError, type SignalHireClient } from "./signalhire.js";

const PROVIDER = "signalhire";
const DAY = 24 * 60 * 60 * 1000;
const MAX = 25;
const ownerKey = () => ownerScope.getStore()?.userId ?? "default";
const queryKey = (url: string) => `signalhire:li:${url.slice(url.lastIndexOf("/") + 1)}`;

export class SignalHireService {
  private readonly locks = new Map<string, Promise<unknown>>();

  constructor(
    private readonly db: PrismaClient,
    private readonly client: SignalHireClient,
    private readonly box: SecretBox,
    private readonly opts: { now?: () => Date } = {},
  ) {}

  private now() {
    return this.opts.now?.() ?? new Date();
  }

  private serial<T>(fn: () => Promise<T>): Promise<T> {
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

  status() {
    return slotOverview(() => this.statusHere());
  }

  private async statusHere() {
    const acc = await this.db.signalHireAccount.findUnique({ where: { id: slotId(ownerKey()) } });
    return {
      configured: !!acc,
      keyHint: acc?.keyHint ?? null,
      status: acc?.status ?? null,
      statusReason: acc?.statusReason ?? null,
      credits: acc && acc.credits !== null ? { left: acc.credits, held: await this.heldUnits(), margin: this.margin(acc.creditsPeak ?? acc.credits) } : null,
      checkedAt: acc?.checkedAt ?? null,
    };
  }

  async usable(): Promise<boolean> {
    return (await this.status()).keys.some((k) => k.status !== "disabled");
  }

  private async usableHere(): Promise<boolean> {
    const acc = await this.db.signalHireAccount.findUnique({ where: { id: slotId(ownerKey()) } });
    return !!acc && acc.status !== "disabled";
  }

  /** Saves (or removes, with null) the user's API key after checking it. */
  setKey(key: string | null, slot = 1) {
    return inSlot(slot, () => this.setKeyHere(key));
  }

  private async setKeyHere(key: string | null) {
    const id = slotId(ownerKey());
    if (key === null) {
      await this.db.signalHireAccount.deleteMany({ where: { id } });
      return this.status();
    }
    const trimmed = key.trim();
    if (!/^[A-Za-z0-9._-]{16,200}$/.test(trimmed)) throw Errors.badRequest("That does not look like a SignalHire API key (SignalHire → Integrations & API)");
    await refuseSameKey(() => this.statusHere(), `…${trimmed.slice(-4)}`);
    let credits: number;
    try {
      credits = await this.client.credits(trimmed);
    } catch (err) {
      throw this.userError(err);
    }
    const data = { keyEnc: this.box.seal(trimmed), keyHint: `…${trimmed.slice(-4)}`, status: "ok", statusReason: null, credits, creditsPeak: credits, checkedAt: this.now() };
    await this.db.signalHireAccount.upsert({ where: { id }, create: { id, ...data }, update: data });
    return this.status();
  }

  async refresh(slot?: number) {
    const slots = slot ? [slot] : (await this.status()).keys.map((k) => k.slot);
    for (const n of slots.length ? slots : [1]) await inSlot(n, () => this.serial(async () => void (await this.readCredits(await this.account()))));
    return this.status();
  }

  private async account() {
    const acc = await this.db.signalHireAccount.findUnique({ where: { id: slotId(ownerKey()) } });
    if (!acc) throw Errors.badRequest("Add your SignalHire API key first (Email finder → Apollo people search)");
    if (acc.status === "disabled") throw Errors.conflict("SIGNALHIRE_DISABLED", `SignalHire key switched off: ${acc.statusReason ?? "save it again to use it"}`);
    return acc;
  }

  private async readCredits(acc: { id: string; keyEnc: string; creditsPeak: number | null }): Promise<{ left: number; peak: number }> {
    try {
      const left = await this.client.credits(this.box.open(acc.keyEnc));
      const peak = Math.max(acc.creditsPeak ?? 0, left);
      await this.db.signalHireAccount.update({ where: { id: acc.id }, data: { credits: left, creditsPeak: peak, checkedAt: this.now(), status: "ok", statusReason: null } });
      return { left, peak };
    } catch (err) {
      await this.failed(acc.id, err);
      throw this.userError(err);
    }
  }

  private async heldUnits(): Promise<number> {
    const since = new Date(this.now().getTime() - 31 * DAY);
    const rows = await this.db.enrichLookup.findMany({ where: { provider: PROVIDER, keySlot: currentSlot(), status: { in: ["reserved", "unknown"] }, createdAt: { gte: since } }, select: { reservedUnits: true } });
    return rows.reduce((a, r) => a + r.reservedUnits, 0);
  }

  private async failed(id: string, err: unknown) {
    if (err instanceof SignalHireError && err.status === 401) {
      await this.db.signalHireAccount.update({ where: { id }, data: { status: "disabled", statusReason: "SignalHire rejected the key (401). Save a working key again." } });
    }
  }

  private userError(err: unknown) {
    if (!(err instanceof SignalHireError)) return err;
    if (err.status === 401) return Errors.badRequest("SignalHire does not accept this key: copy it again from SignalHire → Integrations & API");
    if (err.status === 402) return Errors.conflict("NO_CREDITS", "Your SignalHire credits are used up");
    if (err.status === 403) return Errors.badRequest("SignalHire refused: API access is not on for this account");
    if (err.status === 429) return Errors.conflict("SIGNALHIRE_RATE_LIMIT", "SignalHire asks to slow down: try again in a minute");
    return Errors.badRequest(err.message);
  }

  /**
   * The people behind LinkedIn profile links (canonical ones), at most 1 credit each. `deliver`
   * gets each person right away; when it returns a reason, nothing more is asked.
   */
  async lookUpProfiles(urls: string[], deliver: (url: string, person: RevealedPerson) => Promise<string | null>) {
    const all = [...new Set(urls)].slice(0, MAX);
    return listAcrossKeys(all, await slotOrder(() => this.statusHere()), () => this.usableHere(), (some) => this.lookUpHere(some, deliver));
  }

  private lookUpHere(links: string[], deliver: (url: string, person: RevealedPerson) => Promise<string | null>) {
    return this.serial(async () => {
      const out: RevealOutcome[] = [];
      let stop: string | null = null;
      let keyStop = false;
      const since = new Date(this.now().getTime() - CACHE_DAYS * DAY);
      const cached = await this.db.enrichLookup.findMany({ where: { provider: PROVIDER, queryKey: { in: links.map(queryKey) }, status: { in: ["done", "not_found"] }, createdAt: { gte: since } }, orderBy: { createdAt: "desc" } });
      const todo: string[] = [];
      for (const url of links) {
        const c = cached.find((r) => r.queryKey === queryKey(url));
        if (!c) {
          todo.push(url);
          continue;
        }
        const person = c.result ? (JSON.parse(c.result) as RevealedPerson) : null;
        out.push({ id: url, status: "cached", person });
        if (person) stop = (await deliver(url, person)) ?? stop;
      }
      if (!todo.length) return { items: out, creditsLeft: null as number | null };

      const acc = await this.account();
      const key = this.box.open(acc.keyEnc);
      const credits = await this.readCredits(acc);
      const margin = this.margin(credits.peak);
      let left = credits.left;
      let held = await this.heldUnits();
      for (const url of todo) {
        if (stop) {
          out.push({ id: url, status: "failed", person: null, error: stop, ...(keyStop ? { nextKey: true } : {}) });
          continue;
        }
        if (left - held - margin < 1) {
          out.push({ id: url, status: "blocked", person: null, nextKey: true, error: `Not enough SignalHire credits (${left} left, ${margin} kept as a safety margin)` });
          continue;
        }
        const row = await this.db.enrichLookup.create({ data: { provider: PROVIDER, keySlot: currentSlot(), kind: "signalhire_profile", queryKey: queryKey(url), reservedUnits: 1, status: "reserved" } });
        let found: RevealedPerson | null = null;
        try {
          const a = await this.client.byLinkedIn(key, url);
          if (a.status === "no_credits") throw new SignalHireError("Your SignalHire credits are used up", 402);
          found = a.person;
          // What SignalHire says wins; otherwise one credit for a person found.
          left = a.creditsLeft ?? left - (found ? 1 : 0);
          await this.db.enrichLookup.update({ where: { id: row.id }, data: { status: found ? "done" : "not_found", usedUnits: found ? 1 : 0, result: found ? JSON.stringify(found) : null, settledAt: this.now() } });
          out.push({ id: url, status: found ? "found" : "not_found", person: found });
        } catch (err) {
          const unknown = err instanceof SignalHireError && (err.status === 0 || err.status >= 500);
          const message = err instanceof Error ? err.message.slice(0, 300) : String(err);
          await this.db.enrichLookup.update({ where: { id: row.id }, data: unknown ? { status: "unknown", error: message } : { status: "failed", usedUnits: 0, error: message, settledAt: this.now() } });
          if (unknown) held += 1;
          await this.failed(acc.id, err);
          const e = this.userError(err);
          const msg = e instanceof Error ? e.message : message;
          const keyProblem = err instanceof SignalHireError && [401, 402, 403].includes(err.status);
          out.push({ id: url, status: "failed", person: null, error: msg, ...(keyProblem ? { nextKey: true } : {}) });
          if (err instanceof SignalHireError && [401, 402, 403, 429].includes(err.status)) {
            stop = msg;
            keyStop = keyProblem;
          }
        }
        if (found) stop = (await deliver(url, found)) ?? stop;
      }
      await this.db.signalHireAccount.update({ where: { id: acc.id }, data: { credits: Math.max(0, left) } });
      return { items: out, creditsLeft: Math.max(0, left) };
    });
  }
}
