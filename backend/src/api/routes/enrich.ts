import type { FastifyInstance } from "fastify";
import { z } from "zod";
import type { EnrichmentService } from "../../services/enrich/enrichmentService.js";
import type { ApolloService } from "../../services/enrich/apolloService.js";
import type { SignalHireService } from "../../services/enrich/signalhireService.js";
import type { CreditProvider } from "../../services/enrich/creditProvider.js";
import type { SnovService } from "../../services/enrich/snovService.js";
import { MAX_DAILY, type ApolloAutoService } from "../../services/enrich/apolloAuto.js";
import { MAX_KEYS } from "../../services/enrich/keySlots.js";
import { templateCsv, type BulkEnrichService } from "../../services/enrich/bulkEnrich.js";
import { IdParams } from "../validation.js";
import { requireSession } from "../middleware/auth.js";
import { parse } from "../validation.js";

const text = (max: number) => z.string().trim().max(max).nullish();

const FindBody = z.object({
  fullName: z.string().trim().min(2).max(120),
  domain: text(253),
  company: text(200),
  linkedinUrl: text(500),
});

const terms = z.array(z.string().trim().max(120)).max(20).default([]);
const ApolloSearchBody = z.object({
  titles: terms,
  seniorities: z.array(z.enum(["owner", "founder", "c_suite", "partner", "vp", "head", "director", "manager", "senior", "entry", "intern"])).max(11).default([]),
  personLocations: terms,
  organizationLocations: terms,
  domains: z.array(z.string().trim().max(253)).max(50).default([]),
  employeeRanges: z.array(z.string().regex(/^\d+,\d+$/)).max(10).default([]),
  emailStatuses: z.array(z.enum(["verified", "likely to engage", "unverified", "unavailable"])).max(4).default([]),
  industries: terms,
  exactTitles: z.boolean().default(false),
  keywords: text(200),
  page: z.number().int().min(1).max(500).default(1),
});

const PROVIDER_NAMES = ["prospeo", "skrapp", "getprospect", "lusha"] as const;

// Up to MAX_KEYS keys per provider (not Hunter).
const Slot = z.number().int().min(1).max(MAX_KEYS).default(1);
const slotOf = (body: unknown) => parse(z.object({ slot: z.number().int().min(1).max(MAX_KEYS).optional() }), body ?? {}).slot;

const Daily = z.number().int().min(1).max(MAX_DAILY);

const MAX_BASE64 = Math.ceil((5 * 1024 * 1024 * 4) / 3); // 5 MB sheet

const JobBody = z.object({
  name: z.string().trim().max(120).default(""),
  fileName: z.string().trim().min(1).max(255),
  data: z.string().min(1).max(MAX_BASE64),
  useWebsites: z.boolean().default(true),
  useHunter: z.boolean().default(false),
  hunterBudget: z.number().int().min(0).max(1000).default(0),
});

export async function enrichRoutes(app: FastifyInstance, opts: { enrich: EnrichmentService; bulk: BulkEnrichService; apollo: ApolloService; auto: ApolloAutoService; snov: SnovService; signalhire: SignalHireService; providers: Record<(typeof PROVIDER_NAMES)[number], CreditProvider> }) {
  const { enrich, bulk, auto, apollo, snov, signalhire, providers } = opts;

  // ---- Bulk: a sheet of companies / people ----
  app.get("/api/enrich/template.csv", async (_request, reply) =>
    reply.header("Content-Type", "text/csv; charset=utf-8").header("Content-Disposition", 'attachment; filename="email-finder-sheet.csv"').send(templateCsv()),
  );
  app.post("/api/enrich/jobs", { bodyLimit: MAX_BASE64 + 64 * 1024 }, async (request) => {
    const body = parse(JobBody, request.body);
    return { job: await bulk.create({ ...body, data: Buffer.from(body.data, "base64") }) };
  });
  app.get("/api/enrich/jobs", async () => ({ items: await bulk.list() }));
  app.get("/api/enrich/jobs/:id", async (request) => {
    const q = parse(z.object({ page: z.coerce.number().int().min(1).max(100).default(1) }), request.query);
    return bulk.get(parse(IdParams, request.params).id, q.page);
  });
  app.post("/api/enrich/jobs/:id/:action", async (request) => {
    const { id, action } = parse(z.object({ id: z.string().min(1).max(64), action: z.enum(["pause", "resume", "stop"]) }), request.params);
    return { job: await bulk.setStatus(id, action) };
  });
  app.delete("/api/enrich/jobs/:id", async (request) => {
    await bulk.remove(parse(IdParams, request.params).id);
    return { ok: true };
  });
  app.get("/api/enrich/jobs/:id/export.csv", async (request, reply) => {
    const { id } = parse(IdParams, request.params);
    let out = "";
    await bulk.exportCsv(id, (chunk) => void (out += chunk));
    return reply.header("Content-Type", "text/csv; charset=utf-8").header("Content-Disposition", 'attachment; filename="email-finder-results.csv"').send(out);
  });
  app.post("/api/enrich/jobs/:id/to-contacts", async (request) => {
    const { listName } = parse(z.object({ listName: z.string().trim().max(100).nullish() }), request.body ?? {});
    return bulk.toContacts(parse(IdParams, request.params).id, listName ?? null);
  });


  // ---- SignalHire: work email and phone behind a LinkedIn profile link ----
  app.get("/api/enrich/signalhire/status", async () => signalhire.status());
  app.put("/api/enrich/signalhire/key", async (request) => {
    requireSession(request);
    const { key, slot } = parse(z.object({ key: z.string().max(300).nullable(), slot: Slot }), request.body);
    return signalhire.setKey(key, slot);
  });
  app.post("/api/enrich/signalhire/refresh", async (request) => signalhire.refresh(slotOf(request.body)));

  // ---- Providers with one API key: Prospeo, GetProspect, Lusha (profile link), Skrapp and GetProspect (email finder) ----
  const providerOf = (params: unknown) => providers[parse(z.object({ name: z.enum(PROVIDER_NAMES) }), params).name];
  app.get("/api/enrich/provider/:name/status", async (request) => providerOf(request.params).status());
  app.put("/api/enrich/provider/:name/key", async (request) => {
    requireSession(request);
    const { key, slot } = parse(z.object({ key: z.string().max(300).nullable(), slot: Slot }), request.body);
    return providerOf(request.params).setKey(key, slot);
  });
  app.post("/api/enrich/provider/:name/refresh", async (request) => providerOf(request.params).refresh(slotOf(request.body)));

  // ---- Snov.io: the second email finder (used when Hunter cannot answer) ----
  app.get("/api/enrich/snov/status", async () => snov.status());
  app.put("/api/enrich/snov/key", async (request) => {
    requireSession(request);
    const { key, slot } = parse(z.object({ key: z.object({ clientId: z.string().max(200), clientSecret: z.string().max(200) }).nullable(), slot: Slot }), request.body);
    return snov.setKey(key, slot);
  });
  app.post("/api/enrich/snov/refresh", async (request) => snov.refresh(slotOf(request.body)));

  // ---- Apollo people search (free) and emails (1 Apollo credit each) ----
  app.get("/api/enrich/apollo/status", async () => apollo.status());
  app.put("/api/enrich/apollo/key", async (request) => {
    requireSession(request);
    const { key, slot } = parse(z.object({ key: z.string().max(200).nullable(), slot: Slot }), request.body);
    return apollo.setKey(key, slot);
  });
  app.post("/api/enrich/apollo/refresh", async (request) => apollo.refresh(slotOf(request.body)));
  app.post("/api/enrich/apollo/search", { config: { rateLimit: { max: 30, timeWindow: "1 minute" } } }, async (request) => {
    const b = parse(ApolloSearchBody, request.body);
    return apollo.search(b, b.page);
  });
  app.post("/api/enrich/apollo/reveal", { config: { rateLimit: { max: 20, timeWindow: "1 minute" } } }, async (request) =>
    apollo.reveal(parse(z.object({ ids: z.array(z.string().max(40)).min(1).max(25) }), request.body).ids),
  );
  app.get("/api/enrich/apollo/export.csv", async (_request, reply) =>
    reply.header("Content-Type", "text/csv; charset=utf-8").header("Content-Disposition", 'attachment; filename="apollo-people.csv"').header("Cache-Control", "no-store").send(await apollo.exportCsv()),
  );
  app.post("/api/enrich/apollo/to-contacts", async (request) => {
    const b = parse(z.object({ ids: z.array(z.string().max(40)).min(1).max(500), listName: z.string().trim().max(100).nullish() }), request.body);
    return apollo.toContacts(b.ids, b.listName ?? null);
  });

  // Revealed people into the user's own Apollo account, as contacts.
  app.post("/api/enrich/apollo/save-to-apollo", { config: { rateLimit: { max: 20, timeWindow: "1 minute" } } }, async (request) => {
    const b = parse(z.object({ ids: z.array(z.string().max(40)).min(1).max(500), listName: z.string().trim().max(100).nullish(), slot: Slot }), request.body);
    return apollo.saveToApollo(b.ids, b.listName ?? null, b.slot);
  });

  // ---- Apollo auto-fetch: saved searches worked through by the server (spends credits) ----
  app.get("/api/enrich/apollo/auto", async () => auto.list());
  app.post("/api/enrich/apollo/auto", async (request) => {
    requireSession(request);
    const b = parse(z.object({ name: z.string().trim().max(100), filters: ApolloSearchBody.omit({ page: true }), dailyLimit: Daily.default(25), saveToApollo: z.boolean().default(false), apolloSlot: Slot }), request.body);
    return auto.create(b);
  });
  app.put("/api/enrich/apollo/auto/:id", async (request) => {
    requireSession(request);
    const b = parse(z.object({ enabled: z.boolean().optional(), dailyLimit: Daily.optional() }).strict(), request.body);
    return auto.update(parse(IdParams, request.params).id, b);
  });
  app.delete("/api/enrich/apollo/auto/:id", async (request) => {
    requireSession(request);
    await auto.remove(parse(IdParams, request.params).id);
    return { ok: true };
  });
  app.post("/api/enrich/apollo/auto/:id/run", { config: { rateLimit: { max: 6, timeWindow: "1 minute" } } }, async (request) => {
    requireSession(request);
    return auto.runNow(parse(IdParams, request.params).id);
  });

  app.get("/api/enrich/status", async () => enrich.status());
  // The key is typed in the admin panel only (never in an extension).
  app.put("/api/enrich/hunter-key", async (request) => {
    requireSession(request);
    const { key } = parse(z.object({ key: z.string().max(200).nullable() }), request.body);
    return enrich.setKey(key);
  });
  app.post("/api/enrich/refresh", async () => enrich.refresh());

  // Contact Finder (extension, bearer token) and the admin panel.
  app.post("/api/enrich/find-email", { config: { rateLimit: { max: 30, timeWindow: "1 minute" } } }, async (request) => enrich.findEmail(parse(FindBody, request.body)));
  app.post("/api/enrich/verify-email", { config: { rateLimit: { max: 30, timeWindow: "1 minute" } } }, async (request) =>
    enrich.verifyEmail(parse(z.object({ email: z.string().trim().min(3).max(254) }), request.body).email),
  );
  app.post("/api/enrich/domain-emails", { config: { rateLimit: { max: 20, timeWindow: "1 minute" } } }, async (request) => {
    const body = parse(z.object({ domain: z.string().trim().min(3).max(253), limit: z.number().int().min(1).max(5).optional() }), request.body);
    return enrich.domainEmails(body.domain, body.limit);
  });
}
