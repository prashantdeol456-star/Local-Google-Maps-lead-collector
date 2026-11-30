// Apollo people search with the user's own Apollo.io key (Email finder → Apollo people search).
//
// Searching is free. Getting a person's full name and work email costs 1 Apollo credit, so it goes
// through the same "zero-cost gateway" rules as Hunter:
//   - no key, a switched-off key or unknown credits → no paid request;
//   - credits are read first (free), and a reveal is sent only if credits left − credits held for
//     unfinished reveals − a 10 % safety margin covers it; 1 credit is held first, then settled
//     (1 when Apollo returned the person, 0 when not);
//   - a reveal that timed out keeps its credit held; 401 switches the key off until saved again;
//   - a person revealed in the last 30 days is answered from the ledger, without a request;
//   - personal emails and phone numbers are never asked for.
// One batch at a time per user, so two at once cannot both take the last credit.

import type { PrismaClient } from "../../generated/prisma/client.js";
import { ownerScope } from "../../database/ownerScope.js";
import { Errors } from "../../utils/errors.js";
import { csvRow, UTF8_BOM } from "../export/csv.js";
import type { SecretBox } from "../../utils/secretBox.js";
import { normalizeLinkedInProfileUrl } from "@platform/shared";
import { ApolloError, type ApolloClient, type ApolloCredits, type ApolloFilters, type RevealedPerson } from "./apollo.js";
import { CACHE_DAYS, SAFETY_MARGIN } from "./enrichmentService.js";
import { currentSlot, inSlot, listAcrossKeys, refuseSameKey, slotId, slotOrder, slotOverview } from "./keySlots.js";

export const PER_PAGE = 100;
export const MAX_REVEAL = 25;
const MAX_PAGE = 500;
const DAY = 24 * 60 * 60 * 1000;
const PROVIDER = "apollo";
const KIND = "apollo_reveal";

const ownerKey = () => ownerScope.getStore()?.userId ?? "default";
const queryKey = (id: string) => `apollo:${id}`;

/** One paid question: what it is called in the ledger and how to ask it. */
interface Question {
  id: string;
  queryKey: string;
  kind: string;
  ask: (key: string) => Promise<RevealedPerson | null>;
  /** An answer already paid for under another question */
  known?: () => Promise<RevealedPerson | null>;
}

export interface RevealOutcome {
  id: string;
  /** found: name (and maybe email) returned; not_found: Apollo had nothing (no credit); cached: revealed before; blocked: not enough credits; failed */
  status: "found" | "not_found" | "cached" | "blocked" | "failed";
  person: RevealedPerson | null;
  error?: string;
  /** This key cannot ask it (no credits, refused): another saved key may */
  nextKey?: boolean;
}

const csvCell = (v: string | null | undefined) => {
  const s = v ?? "";
  return /[",\n]/.test(s) ? `"${s.replace(/"/g, '""')}"` : s;
};

export class ApolloService {
  private readonly locks = new Map<string, Promise<unknown>>();

  constructor(
    private readonly db: PrismaClient,
    private readonly apollo: ApolloClient,
    private readonly box: SecretBox,
    private readonly opts: { now?: () => Date; importContacts?: (fileName: string, data: Buffer, listName: string) => Promise<object> } = {},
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

  // ---- The key ----

  /** All saved keys and their credits added up. */
  status() {
    return slotOverview(() => this.statusHere());
  }

  private async statusHere() {
    const acc = await this.db.apolloAccount.findUnique({ where: { id: slotId(ownerKey()) } });
    const held = await this.heldUnits();
    return {
      configured: !!acc,
      keyHint: acc?.keyHint ?? null,
      status: acc?.status ?? null,
      statusReason: acc?.statusReason ?? null,
      credits: acc && acc.creditsLimit !== null ? { limit: acc.creditsLimit, used: acc.creditsUsed ?? 0, left: Math.max(0, acc.creditsLimit - (acc.creditsUsed ?? 0)), held } : null,
      cycleEnd: acc?.cycleEnd ?? null,
      checkedAt: acc?.checkedAt ?? null,
    };
  }

  /** Can Apollo be asked now? (configured and not switched off) */
  async usable(): Promise<boolean> {
    return (await this.status()).keys.some((k) => k.status !== "disabled");
  }

  private async usableHere(): Promise<boolean> {
    const acc = await this.db.apolloAccount.findUnique({ where: { id: slotId(ownerKey()) } });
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
    const id = slotId(ownerKey());
    if (key === null) {
      await this.db.apolloAccount.deleteMany({ where: { id } });
      return this.status();
    }
    const trimmed = key.trim();
    if (!/^[A-Za-z0-9_-]{16,100}$/.test(trimmed)) throw Errors.badRequest("That does not look like an Apollo API key (Apollo → Settings → Integrations → API → API keys)");
    await refuseSameKey(() => this.statusHere(), `…${trimmed.slice(-4)}`);
    let credits: ApolloCredits;
    try {
      credits = await this.apollo.credits(trimmed);
    } catch (err) {
      throw this.userError(err);
    }
    const data = { keyEnc: this.box.seal(trimmed), keyHint: `…${trimmed.slice(-4)}`, status: "ok", statusReason: null, ...this.creditFields(credits) };
    await this.db.apolloAccount.upsert({ where: { id }, create: { id, ...data }, update: data });
    return this.status();
  }

  private creditFields(c: ApolloCredits) {
    return { creditsLimit: c.limit, creditsUsed: c.used, cycleEnd: c.cycleEnd, checkedAt: this.now() };
  }

  /** Reads the credits of one slot, or of every saved key. */
  async refresh(slot?: number) {
    const slots = slot ? [slot] : (await this.status()).keys.map((k) => k.slot);
    for (const n of slots.length ? slots : [1]) {
      await inSlot(n, () =>
        this.serial(async () => {
          const acc = await this.account();
          await this.readCredits(acc.id, this.box.open(acc.keyEnc));
        }),
      );
    }
    return this.status();
  }

  private async account() {
    const acc = await this.db.apolloAccount.findUnique({ where: { id: slotId(ownerKey()) } });
    if (!acc) throw Errors.badRequest("Add your Apollo API key first (Email finder → Apollo people search)");
    if (acc.status === "disabled") throw Errors.conflict("APOLLO_DISABLED", `Apollo key switched off: ${acc.statusReason ?? "save it again to use it"}`);
    return acc;
  }

  private async readCredits(id: string, key: string): Promise<ApolloCredits> {
    try {
      const c = await this.apollo.credits(key);
      await this.db.apolloAccount.update({ where: { id }, data: { ...this.creditFields(c), status: "ok", statusReason: null } });
      return c;
    } catch (err) {
      await this.failed(id, err);
      throw this.userError(err);
    }
  }

  private async heldUnits(): Promise<number> {
    const since = new Date(this.now().getTime() - 31 * DAY);
    const rows = await this.db.enrichLookup.findMany({ where: { provider: PROVIDER, keySlot: currentSlot(), status: { in: ["reserved", "unknown"] }, createdAt: { gte: since } }, select: { reservedUnits: true } });
    return rows.reduce((a, r) => a + r.reservedUnits, 0);
  }

  private async failed(id: string, err: unknown) {
    if (err instanceof ApolloError && err.status === 401) {
      await this.db.apolloAccount.update({ where: { id }, data: { status: "disabled", statusReason: "Apollo rejected the key (401). Save a working key again." } });
    }
  }

  private userError(err: unknown, step: "key" | "details" = "key") {
    if (!(err instanceof ApolloError)) return err;
    if (err.status === 401) return Errors.badRequest("Apollo does not accept this key: copy it again from Apollo → Settings → Integrations → API");
    // The credits were read with this key just before, so the key itself works: only the details are refused.
    if (err.status === 403 && step === "details")
      return Errors.badRequest(
        `Your Apollo key works, but Apollo refused People Enrichment (no credit used). Either the key was made without People Enrichment (make a new key with it, or a master key, and save it again), or the Apollo account is a free one not registered with a work email or not eligible. ${err.message.slice(0, 200)}`,
      );
    if (err.status === 403)
      return Errors.badRequest(
        "Apollo refused: the key must allow People API Search, People Enrichment and View Credit Usage Stats (or be a master key), and free Apollo accounts must be registered with a work email",
      );
    if (err.status === 429) return Errors.conflict("APOLLO_RATE_LIMIT", "Apollo asks to slow down: try again in a minute");
    if (err.status === 422) return Errors.badRequest(err.message);
    return Errors.badRequest(err.message);
  }

  // ---- Search (free) ----

  async search(filters: ApolloFilters, page: number) {
    const has = (a?: string[]) => (a ?? []).some((v) => v.trim());
    if (!has(filters.titles) && !has(filters.seniorities) && !has(filters.personLocations) && !has(filters.organizationLocations) && !has(filters.domains) && !has(filters.industries) && !filters.keywords?.trim()) {
      throw Errors.badRequest("Add at least one filter: job title, location, industry, company website or keywords");
    }
    const p = Math.min(Math.max(1, page), MAX_PAGE);
    // Searching is free: the first key that works.
    const acc = await inSlot((await this.order())[0]!, () => this.account());
    let res;
    try {
      res = await this.apollo.search(this.box.open(acc.keyEnc), filters, p, PER_PAGE);
    } catch (err) {
      await this.failed(acc.id, err);
      throw this.userError(err);
    }
    const revealed = await this.revealedMap(res.people.map((x) => x.id));
    return {
      total: res.total,
      page: p,
      pageSize: PER_PAGE,
      pages: Math.min(MAX_PAGE, Math.ceil(res.total / PER_PAGE)),
      people: res.people.map((x) => ({ ...x, revealed: revealed.get(x.id) ?? null })),
    };
  }

  /** People revealed before (in this user's ledger), by Apollo id. */
  private async revealedMap(ids: string[]) {
    const map = new Map<string, RevealedPerson | false>();
    if (!ids.length) return map;
    const rows = await this.db.enrichLookup.findMany({
      where: { provider: PROVIDER, queryKey: { in: ids.map(queryKey) }, status: { in: ["done", "not_found"] } },
      orderBy: { createdAt: "asc" },
    });
    for (const r of rows) map.set(r.queryKey.slice("apollo:".length), r.result ? (JSON.parse(r.result) as RevealedPerson) : false);
    return map;
  }

  // ---- Reveal (1 credit each) ----

  reveal(idsInput: string[]) {
    const ids = [...new Set(idsInput.map((s) => s.trim()).filter((s) => /^[A-Za-z0-9]{6,40}$/.test(s)))].slice(0, MAX_REVEAL);
    if (!ids.length) throw Errors.badRequest("Choose the people to get emails for");
    return this.askKeys(ids, (some) => this.askAll(some.map((id) => ({ id, queryKey: queryKey(id), kind: KIND, ask: (key) => this.apollo.reveal(key, id) }))));
  }

  /**
   * The people behind LinkedIn profile links (canonical ones), 1 credit each, with the same rules
   * as reveal(). `deliver` gets each person right away; when it returns a reason, nothing more is
   * asked (e.g. the platform balance is used up, so paying Apollo for more makes no sense).
   */
  lookUpProfiles(urls: string[], deliver?: (url: string, person: RevealedPerson) => Promise<string | null>) {
    const list = [...new Set(urls)].slice(0, MAX_REVEAL);
    const since = new Date(this.now().getTime() - CACHE_DAYS * DAY);
    return this.askKeys(list, (some) => this.askAll(
      some.map((url) => ({
        id: url,
        queryKey: `apollo:li:${url.slice(url.lastIndexOf("/") + 1)}`,
        kind: "apollo_profile",
        ask: (key) => this.apollo.byLinkedIn(key, url),
        // Already paid for in Apollo people search?
        known: async () => {
          const rows = await this.db.enrichLookup.findMany({ where: { provider: PROVIDER, kind: KIND, status: "done", createdAt: { gte: since }, result: { contains: `${url.slice(url.lastIndexOf("/in/"))}"` } }, take: 5 });
          return rows.map((r) => JSON.parse(r.result!) as RevealedPerson).find((x) => normalizeLinkedInProfileUrl(x.linkedinUrl) === url) ?? null;
        },
      })),
      deliver,
    ));
  }

  private async askKeys(ids: string[], run: (ids: string[]) => Promise<{ items: RevealOutcome[]; creditsLeft: number | null }>) {
    return listAcrossKeys(ids, await this.order(), () => this.usableHere(), run);
  }

  private askAll(questions: Question[], deliver?: (id: string, person: RevealedPerson) => Promise<string | null>) {
    return this.serial(async () => {
      const out: RevealOutcome[] = [];
      let stop: string | null = null;
      /** The stop is this key's own problem */
      let keyStop = false;
      const since = new Date(this.now().getTime() - CACHE_DAYS * DAY);
      const cached = await this.db.enrichLookup.findMany({ where: { provider: PROVIDER, queryKey: { in: questions.map((q) => q.queryKey) }, status: { in: ["done", "not_found"] }, createdAt: { gte: since } }, orderBy: { createdAt: "desc" } });
      const todo: Question[] = [];
      for (const q of questions) {
        const c = cached.find((r) => r.queryKey === q.queryKey);
        const known = c ? null : ((await q.known?.()) ?? null);
        if (!c && !known) {
          todo.push(q);
          continue;
        }
        const person = known ?? (c?.result ? (JSON.parse(c.result) as RevealedPerson) : null);
        out.push({ id: q.id, status: "cached", person });
        if (person && deliver) stop = (await deliver(q.id, person)) ?? stop;
      }
      if (!todo.length) return { items: out, creditsLeft: null as number | null };

      const acc = await this.account();
      const key = this.box.open(acc.keyEnc);
      const credits = await this.readCredits(acc.id, key);
      const margin = Math.ceil(credits.limit * SAFETY_MARGIN);
      let free = credits.left - (await this.heldUnits()) - margin;
      let used = 0;
      for (const q of todo) {
        const id = q.id;
        if (stop) {
          out.push({ id, status: "failed", person: null, error: stop, ...(keyStop ? { nextKey: true } : {}) });
          continue;
        }
        if (free < 1) {
          out.push({ id, status: "blocked", person: null, nextKey: true, error: `Not enough Apollo credits (${credits.left - used} left, ${margin} kept as a safety margin)` });
          continue;
        }
        const row = await this.db.enrichLookup.create({ data: { provider: PROVIDER, keySlot: currentSlot(), kind: q.kind, queryKey: q.queryKey, reservedUnits: 1, status: "reserved" } });
        free -= 1;
        let answered: RevealedPerson | null = null;
        try {
          const person = await q.ask(key);
          const cost = person ? 1 : 0;
          used += cost;
          free += 1 - cost;
          await this.db.enrichLookup.update({ where: { id: row.id }, data: { status: person ? "done" : "not_found", usedUnits: cost, result: person ? JSON.stringify(person) : null, settledAt: this.now() } });
          out.push({ id, status: person ? "found" : "not_found", person });
          answered = person;
        } catch (err) {
          const unknown = err instanceof ApolloError && (err.status === 0 || err.status >= 500);
          const message = err instanceof Error ? err.message.slice(0, 300) : String(err);
          await this.db.enrichLookup.update({
            where: { id: row.id },
            data: unknown ? { status: "unknown", error: message } : { status: "failed", usedUnits: 0, error: message, settledAt: this.now() },
          });
          if (!unknown) free += 1;
          await this.failed(acc.id, err);
          const e = this.userError(err, "details");
          const msg = e instanceof Error ? e.message : message;
          const keyProblem = err instanceof ApolloError && [401, 402, 403].includes(err.status);
          out.push({ id, status: "failed", person: null, error: msg, ...(keyProblem ? { nextKey: true } : {}) });
          // A bad key, missing permission or rate limit stops the rest of the batch.
          if (err instanceof ApolloError && [401, 402, 403, 429].includes(err.status)) {
            stop = msg;
            keyStop = keyProblem;
          }
        }
        if (answered && deliver) stop = (await deliver(id, answered)) ?? stop;
      }
      await this.db.apolloAccount.update({ where: { id: acc.id }, data: { creditsUsed: credits.used + used } });
      const order = new Map(questions.map((q, i) => [q.id, i]));
      out.sort((a, b) => order.get(a.id)! - order.get(b.id)!);
      return { items: out, creditsLeft: Math.max(0, credits.left - used) };
    });
  }

  /** Everyone whose details this user got from Apollo (search and LinkedIn links), newest first. */
  async exportCsv(): Promise<string> {
    const rows = await this.db.enrichLookup.findMany({ where: { provider: PROVIDER, status: "done", ownerId: ownerKey() }, orderBy: { createdAt: "desc" }, take: 20_000 });
    let out = UTF8_BOM + csvRow(["Name", "Job title", "Company", "Work email", "Email status", "Company phone", "Industry", "Employees", "Company website", "City", "State", "Country", "LinkedIn", "Fetched"]);
    const seen = new Set<string>();
    for (const r of rows) {
      const p = JSON.parse(r.result ?? "null") as RevealedPerson | null;
      if (!p || seen.has(p.id)) continue;
      seen.add(p.id);
      out += csvRow([p.name, p.title, p.company, p.email, p.emailStatus, p.companyPhone ?? null, p.industry ?? null, p.employees ?? null, p.domain, p.city, p.state ?? null, p.country, p.linkedinUrl, r.createdAt.toISOString().slice(0, 10)]);
    }
    return out;
  }

  /**
   * Revealed people into the Apollo account of one of the user's keys, as contacts under a list
   * (label) name. Costs no credit.
   */
  async saveToApollo(ids: string[], listName: string | null, slot = 1) {
    const people = [...(await this.revealedMap(ids.slice(0, 500))).values()].filter((p): p is RevealedPerson => !!p);
    if (!people.length) throw Errors.badRequest("Get the details first: only revealed people can be saved");
    const acc = await inSlot(slot, () => this.account());
    const label = listName?.trim() || "Lead Platform";
    let created = 0;
    let existing = 0;
    for (let i = 0; i < people.length; i += 100) {
      try {
        const r = await this.apollo.createContacts(this.box.open(acc.keyEnc), people.slice(i, i + 100), label);
        created += r.created;
        existing += r.existing;
      } catch (err) {
        await inSlot(slot, () => this.failed(acc.id, err));
        if (err instanceof ApolloError && err.status === 403)
          throw Errors.badRequest(`Apollo refused to save contacts: make this key a master key (or tick contacts bulk create) and save it again. ${err.message.slice(0, 200)}`);
        throw this.userError(err);
      }
    }
    return { sent: people.length, created, existing };
  }

  /** Revealed people (with a name) into Contacts. */
  async toContacts(ids: string[], listName: string | null) {
    if (!this.opts.importContacts) throw Errors.badRequest("Contacts are not available");
    const people = [...(await this.revealedMap(ids.slice(0, 500))).values()].filter((p): p is RevealedPerson => !!p);
    if (!people.length) throw Errors.badRequest("Get the emails first: only revealed people can be added");
    let csv = "Name,LinkedIn URL,Contact Number,Email,Designation,Company\n";
    for (const p of people) csv += [p.name, p.linkedinUrl, null, p.email, p.title, p.company].map(csvCell).join(",") + "\n";
    const name = listName?.trim() || "Apollo";
    const result = await this.opts.importContacts(`${name}.csv`, Buffer.from(csv, "utf8"), name);
    return { sent: people.length, ...result };
  }
}
