// Apollo auto-fetch: a saved people search that the server works through by itself, up to a daily
// number of people, with the user's own Apollo keys (official API, the same credit rules as the
// screen). New matches with an email go to Contacts, and (when chosen) into the user's Apollo
// account as contacts. A day is counted in the platform's time zone.

import type { PrismaClient, ApolloAutoFetch } from "../../generated/prisma/client.js";
import { ownerScope } from "../../database/ownerScope.js";
import { AppError, Errors } from "../../utils/errors.js";
import type { ApolloFilters } from "./apollo.js";
import { MAX_REVEAL, type ApolloService } from "./apolloService.js";

export const MAX_SEARCHES = 5;
export const MAX_DAILY = 200;
/** Between two batches of one search */
export const GAP_MS = 5 * 60 * 1000;
/** Pages read in one round while everyone on them is already known */
const PAGES_PER_ROUND = 3;

export interface AutoInput {
  name: string;
  filters: ApolloFilters;
  dailyLimit: number;
  saveToApollo: boolean;
  apolloSlot: number;
}

const ownerKey = () => ownerScope.getStore()?.userId ?? "default";

export class ApolloAutoService {
  /** Searches being worked on now, so the worker and "Run now" cannot both pay for them */
  private readonly busy = new Set<string>();

  constructor(
    private readonly db: PrismaClient,
    private readonly apollo: ApolloService,
    private readonly opts: { timeZone: string; now?: () => Date },
  ) {}

  private now() {
    return this.opts.now?.() ?? new Date();
  }

  private today() {
    return new Intl.DateTimeFormat("en-CA", { timeZone: this.opts.timeZone }).format(this.now());
  }

  private view(row: ApolloAutoFetch) {
    const { filters, ...rest } = row;
    return { ...rest, filters: JSON.parse(filters) as ApolloFilters, fetchedToday: row.day === this.today() ? row.fetchedToday : 0 };
  }

  async list() {
    const rows = await this.db.apolloAutoFetch.findMany({ where: { ownerId: ownerKey() }, orderBy: { createdAt: "asc" } });
    return { items: rows.map((r) => this.view(r)) };
  }

  async create(input: AutoInput) {
    const f = input.filters;
    const has = (a?: string[]) => (a ?? []).some((v) => v.trim());
    if (!has(f.titles) && !has(f.seniorities) && !has(f.personLocations) && !has(f.organizationLocations) && !has(f.domains) && !has(f.industries) && !f.keywords?.trim()) {
      throw Errors.badRequest("Add at least one filter: job title, location, industry, company website or keywords");
    }
    if (!(await this.apollo.usable())) throw Errors.badRequest("Add your Apollo API key first (Email finder → Apollo people search)");
    if ((await this.db.apolloAutoFetch.count({ where: { ownerId: ownerKey() } })) >= MAX_SEARCHES) throw Errors.badRequest(`At most ${MAX_SEARCHES} saved searches: delete one first`);
    const row = await this.db.apolloAutoFetch.create({
      data: { ownerId: ownerKey(), name: input.name.trim() || "Apollo auto", filters: JSON.stringify(f), dailyLimit: input.dailyLimit, saveToApollo: input.saveToApollo, apolloSlot: input.apolloSlot },
    });
    return this.view(row);
  }

  private async find(id: string) {
    const row = await this.db.apolloAutoFetch.findFirst({ where: { id, ownerId: ownerKey() } });
    if (!row) throw Errors.notFound("Saved search not found");
    return row;
  }

  async update(id: string, change: { enabled?: boolean; dailyLimit?: number }) {
    await this.find(id);
    return this.view(await this.db.apolloAutoFetch.update({ where: { id }, data: { ...change, ...(change.enabled ? { lastRunAt: null } : {}) } }));
  }

  async remove(id: string) {
    await this.find(id);
    await this.db.apolloAutoFetch.delete({ where: { id } });
  }

  async runNow(id: string) {
    await this.runBatch(await this.find(id));
    return this.view(await this.find(id));
  }

  /** The next saved search that is due, one batch of it. Returns false when none is waiting. */
  async step(): Promise<boolean> {
    const due = new Date(this.now().getTime() - GAP_MS);
    const rows = await this.db.apolloAutoFetch.findMany({ where: { enabled: true, OR: [{ lastRunAt: null }, { lastRunAt: { lte: due } }] }, orderBy: { lastRunAt: "asc" } });
    const today = this.today();
    for (const row of rows) {
      // Done for today (limit reached, nothing left, or out of credits).
      if (row.doneDay === today || (row.day === today && row.fetchedToday >= row.dailyLimit)) continue;
      const owner = row.ownerId && row.ownerId !== "default" ? await this.db.adminUser.findUnique({ where: { id: row.ownerId } }) : null;
      if (row.ownerId && row.ownerId !== "default" && owner?.status !== "active") continue;
      const scope = owner ? { userId: owner.id, ownerId: owner.id, customer: owner.role !== "super_admin" } : null;
      const run = () => this.runBatch(row);
      await (scope ? ownerScope.run(scope, run) : run());
      return true;
    }
    return false;
  }

  private async runBatch(row: ApolloAutoFetch) {
    if (this.busy.has(row.id)) throw Errors.conflict("BUSY", "This search is being fetched right now");
    this.busy.add(row.id);
    try {
      await this.work(row.id);
    } finally {
      this.busy.delete(row.id);
    }
  }

  private async work(id: string) {
    const row = await this.db.apolloAutoFetch.findUnique({ where: { id } });
    if (!row) return;
    const today = this.today();
    const before = row.day === today ? row.fetchedToday : 0;
    let page = row.nextPage;
    let fetched = 0;
    let doneDay: string | null = null;
    let note: string;
    try {
      const room = Math.min(MAX_REVEAL, row.dailyLimit - before);
      if (room <= 0) {
        note = "Today's number is reached; it goes on tomorrow";
        doneDay = today;
      } else {
        let fresh: string[] = [];
        for (let i = 0; i < PAGES_PER_ROUND; i++) {
          const found = await this.apollo.search(JSON.parse(row.filters) as ApolloFilters, page);
          // Only people with an email who were never asked for: each answer costs a credit.
          fresh = found.people.filter((p) => p.hasEmail && p.revealed === null).map((p) => p.id);
          if (fresh.length) break;
          if (page >= found.pages) {
            // Read to the end: tomorrow from the start again, for people Apollo added since.
            page = 1;
            doneDay = today;
            break;
          }
          page++;
        }
        if (!fresh.length) note = doneDay ? "No new people in this search today; it looks again tomorrow" : "Looking further through the results";
        else {
          const { items } = await this.apollo.reveal(fresh.slice(0, room));
          const paid = items.filter((i) => i.status === "found");
          fetched = paid.length;
          const withEmail = paid.filter((i) => i.person?.email).map((i) => i.id);
          const parts = [`${fetched} fetched, ${withEmail.length} with email`];
          if (withEmail.length) {
            await this.apollo.toContacts(withEmail, row.name).catch((err) => void parts.push(`Contacts: ${message(err)}`));
            if (row.saveToApollo) {
              await this.apollo.saveToApollo(withEmail, row.name, row.apolloSlot).then(
                (r) => parts.push(`${r.created} saved in Apollo${r.existing ? `, ${r.existing} were there` : ""}`),
                (err) => parts.push(`Apollo contacts: ${message(err)}`),
              );
            }
          }
          const blocked = items.find((i) => i.status === "blocked");
          const failed = items.find((i) => i.status === "failed");
          if (blocked) {
            parts.push(blocked.error ?? "Not enough Apollo credits");
            doneDay = today;
          } else if (failed) parts.push(failed.error ?? "Apollo did not answer");
          note = parts.join(" · ");
        }
      }
    } catch (err) {
      note = message(err);
      // No credits or no key: not worth asking again today.
      if (err instanceof AppError && ["NO_CREDITS", "APOLLO_DISABLED"].includes(err.code)) doneDay = today;
    }
    // updateMany: the search may have been deleted meanwhile.
    await this.db.apolloAutoFetch.updateMany({
      where: { id },
      data: { nextPage: page, day: today, fetchedToday: before + fetched, totalFetched: { increment: fetched }, lastRunAt: this.now(), lastNote: note.slice(0, 500), doneDay },
    });
  }
}

const message = (err: unknown) => (err instanceof Error ? err.message : String(err));
