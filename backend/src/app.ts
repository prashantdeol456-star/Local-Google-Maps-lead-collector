import cookie from "@fastify/cookie";
import cors from "@fastify/cors";
import rateLimit from "@fastify/rate-limit";
import Fastify, { type FastifyInstance } from "fastify";
import { authRoutes } from "./api/routes/auth.js";
import { healthRoutes } from "./api/routes/health.js";
import { jobRoutes } from "./api/routes/jobs.js";
import { leadRoutes } from "./api/routes/leads.js";
import { adminRoutes, isAdminPageRequest, sendAdminIndex } from "./api/routes/admin.js";
import { extensionRoutes } from "./api/routes/extensions.js";
import { userRoutes } from "./api/routes/users.js";
import { senderRoutes, senderWebhookRoutes } from "./api/routes/senders.js";
import { billingRoutes, razorpayWebhookRoutes } from "./api/routes/billing.js";
import { quickSendRoutes } from "./api/routes/quickSend.js";
import { PaymentService } from "./services/billing/paymentService.js";
import { razorpayFromEnv } from "./services/billing/razorpay.js";
import { PlatformIntegrations } from "./services/integrations/platformIntegrations.js";
import type { SocialConfig } from "./providers/social/config.js";
import { siteRoutes } from "./api/routes/site.js";
import { SiteService } from "./services/site/siteService.js";
import { UserService } from "./services/auth/userService.js";
import { SenderService } from "./services/senders/senderService.js";
import { withOwnerScope } from "./database/ownerScope.js";
import { eventRoutes } from "./api/routes/events.js";
import { campaignRoutes } from "./api/routes/campaigns.js";
import { emailRoutes } from "./api/routes/email.js";
import { clickRoutes, replyRoutes, trackingWebhookRoutes } from "./api/routes/tracking.js";
import { unsubscribeRoutes } from "./api/routes/unsubscribe.js";
import { whatsappRoutes, whatsappWebhookRoutes } from "./api/routes/whatsapp.js";
import { createWhatsAppProvider, type WhatsAppProvider } from "./providers/whatsapp/index.js";
import { WhatsAppService } from "./services/whatsapp/whatsappService.js";
import { whatsappCampaignRoutes } from "./api/routes/whatsappCampaigns.js";
import { whatsappChatRoutes } from "./api/routes/whatsappChat.js";
import { WhatsAppChatService } from "./services/whatsapp/chatService.js";
import { WhatsAppConsentService } from "./services/whatsapp/consent.js";
import { WhatsAppCampaignService } from "./services/whatsapp/whatsappCampaignService.js";
import { WhatsAppTemplateService } from "./services/whatsapp/whatsappTemplateService.js";
import { WhatsAppWorker } from "./jobs/whatsappWorker.js";
import { WhatsAppTrackingService } from "./services/whatsapp/trackingService.js";
import { preferenceRoutes } from "./api/routes/preferences.js";
import { PreferenceService } from "./services/outreach/preferenceService.js";
import { aiRoutes } from "./api/routes/ai.js";
import { createAiNavigator, type AiNavigator } from "./providers/ai/index.js";
import { AiNavigationService } from "./services/ai/navigationService.js";
import { integrationRoutes } from "./api/routes/integrations.js";
import { linkedinPageRoutes } from "./api/routes/linkedinPage.js";
import { LinkedInPageApi } from "./services/social/linkedinPageApi.js";
import { LinkedInPageService } from "./services/social/linkedinPageService.js";
import { linkedinRoutes } from "./api/routes/linkedin.js";
import { ProfileLookupService } from "./services/linkedin/profileLookup.js";
import { LinkedInService } from "./services/linkedin/linkedinService.js";
import { contactRoutes } from "./api/routes/contacts.js";
import { linkedinOutreachRoutes } from "./api/routes/linkedinOutreach.js";
import { ContactService } from "./services/contacts/contactService.js";
import { ChannelTemplateService } from "./services/contacts/channelTemplates.js";
import { CampaignLogService } from "./services/outreach/campaignLogService.js";
import { LinkedInOutreachService } from "./services/linkedin/outreachService.js";
import { socialRoutes } from "./api/routes/social.js";
import { socialLeadRoutes } from "./api/routes/socialLeads.js";
import { justdialRoutes } from "./api/routes/justdial.js";
import { JustdialService, JustdialWorker } from "./services/justdial/justdialService.js";
import { SocialLeadService } from "./services/social/socialLeadService.js";
import { SocialService } from "./services/social/socialService.js";
import { inboxRoutes } from "./api/routes/inbox.js";
import { InboxService } from "./services/inbox/inboxService.js";
import type { ReplyWriter } from "./services/inbox/replyWriter.js";
import { MetaMessaging } from "./services/inbox/channels.js";
import { InboxRuntime } from "./services/inbox/runtime.js";
import { InboxWorker } from "./jobs/inboxWorker.js";
import { EngagementWorker } from "./jobs/engagementWorker.js";
import { messageRoutes } from "./api/routes/messages.js";
import { enrichRoutes } from "./api/routes/enrich.js";
import { EnrichmentService } from "./services/enrich/enrichmentService.js";
import { HunterClient } from "./services/enrich/hunter.js";
import { ApolloClient } from "./services/enrich/apollo.js";
import { SignalHireClient } from "./services/enrich/signalhire.js";
import { SignalHireService } from "./services/enrich/signalhireService.js";
import { ProspeoClient, ProspeoService } from "./services/enrich/prospeo.js";
import { GetProspectClient, GetProspectService } from "./services/enrich/getprospect.js";
import { LushaClient, LushaService } from "./services/enrich/lusha.js";
import { SkrappClient, SkrappService } from "./services/enrich/skrapp.js";
import { SnovClient } from "./services/enrich/snov.js";
import { SnovService } from "./services/enrich/snovService.js";
import { ApolloService } from "./services/enrich/apolloService.js";
import { BulkEnrichService } from "./services/enrich/bulkEnrich.js";
import { linkedinPostRoutes } from "./api/routes/linkedinPosts.js";
import { PostFeedWorker } from "./jobs/postFeedWorker.js";
import { PostRadarService } from "./services/linkedin/postRadar.js";
import { ApolloAutoWorker } from "./jobs/apolloAutoWorker.js";
import { ApolloAutoService } from "./services/enrich/apolloAuto.js";
import { EnrichWorker } from "./jobs/enrichWorker.js";
import { UnifiedInboxService } from "./services/inbox/unifiedInbox.js";
import { ChatContactsService } from "./services/inbox/chatContacts.js";
import { engagementRoutes, engagementWebhookRoutes } from "./api/routes/engagement.js";
import { EngagementService, engagementVerifyToken } from "./services/engagement/engagementService.js";
import { MetaEngagementApi } from "./services/engagement/metaEngagement.js";
import { YouTubeApi } from "./services/engagement/youtube.js";
import { WebhookWorker } from "./jobs/webhookWorker.js";
import { MaintenanceWorker } from "./jobs/maintenanceWorker.js";
import { IntegrationService } from "./services/integrations/integrationService.js";
import { SecretBox } from "./utils/secretBox.js";
import { TrackingService } from "./services/email/trackingService.js";
import { EmailWorker } from "./jobs/emailWorker.js";
import { CampaignService } from "./services/email/campaignService.js";
import { TemplateService } from "./services/email/templateService.js";
import { exportRoutes } from "./api/routes/export.js";
import { createEmailProvider, type EmailProvider } from "./providers/email/index.js";
import { EmailService } from "./services/email/emailService.js";
import { ExportService } from "./services/export/exportService.js";
import { statsRoutes } from "./api/routes/stats.js";
import { EventBus } from "./services/events.js";
import { JobService } from "./services/collection/jobService.js";
import { DedupeService } from "./services/lead/dedupeService.js";
import { QuickSendService } from "./services/outreach/quickSendService.js";
import { LeadService } from "./services/lead/leadService.js";
import { StatsService } from "./services/statsService.js";
import { AppError } from "./utils/errors.js";
import { AuthService } from "./services/auth/authService.js";
import { registerAuthGuard } from "./api/middleware/auth.js";
import type { AppConfig } from "./config.js";
import type { PrismaClient } from "./database/client.js";
import { createRepositories } from "./database/repositories/index.js";

export interface AppDeps {
  config: AppConfig;
  db: PrismaClient;
  logger?: boolean;
  /** Override the providers built from config (tests). */
  emailProvider?: EmailProvider;
  whatsappProvider?: WhatsAppProvider;
  /** Override the AI navigator built from config (tests). */
  aiNavigator?: AiNavigator | null;
  /** Fake network for Facebook/LinkedIn OAuth (tests). */
  socialFetch?: typeof fetch;
  /** Tests: fake Hunter API */
  hunterFetch?: typeof fetch;
  apolloFetch?: typeof fetch;
  snovFetch?: typeof fetch;
  signalhireFetch?: typeof fetch;
  prospeoFetch?: typeof fetch;
  skrappFetch?: typeof fetch;
  getprospectFetch?: typeof fetch;
  lushaFetch?: typeof fetch;
  /** Tests: fake Google Alerts feeds */
  postFeedFetch?: typeof fetch;
  /** Tests: fake websites for Email finder → Bulk */
  siteFetch?: (url: string) => Promise<{ url: string; html: string } | null>;
  /** Fake AI writer / network for the AI Inbox (tests). */
  replyWriter?: ReplyWriter | null;
  inboxFetch?: typeof fetch;
  /** Fake Razorpay API (tests). */
  razorpayFetch?: typeof fetch;
}

export async function buildApp({ config, db: rawDb, logger = true, emailProvider, whatsappProvider, aiNavigator, socialFetch, replyWriter, inboxFetch, razorpayFetch, hunterFetch, apolloFetch, snovFetch, signalhireFetch, prospeoFetch, skrappFetch, getprospectFetch, lushaFetch, postFeedFetch, siteFetch }: AppDeps): Promise<FastifyInstance> {
  const app = Fastify({
    logger: logger
      ? {
          level: config.logLevel,
          // Never write credentials to the logs.
          redact: ["req.headers.authorization", "req.headers.cookie", "req.headers[\"x-lead-platform-token\"]", "res.headers[\"set-cookie\"]"],
        }
      : false,
    // Behind a reverse proxy: real client IPs for rate limits, and https detection.
    // A number means "trust that many proxy hops".
    trustProxy: typeof config.trustProxy === "number" ? (_address: string, hop: number) => hop < (config.trustProxy as number) : config.trustProxy,
  });

  // Basic security headers on every response (the admin panel adds its own CSP).
  app.addHook("onSend", async (request, reply) => {
    if (!reply.hasHeader("X-Content-Type-Options")) reply.header("X-Content-Type-Options", "nosniff");
    if (!reply.hasHeader("Referrer-Policy")) reply.header("Referrer-Policy", "no-referrer");
    if (!reply.hasHeader("X-Frame-Options")) reply.header("X-Frame-Options", "DENY");
    if (config.isProduction && request.protocol === "https") reply.header("Strict-Transport-Security", "max-age=31536000; includeSubDomains");
  });

  // Every query goes through the per-user data scope (database/ownerScope.ts).
  const db = withOwnerScope(rawDb);
  const repos = createRepositories(db);
  const auth = new AuthService(repos, { sessionTtlMs: config.sessionTtlMs, apiTokenTtlMs: config.apiTokenTtlMs });
  const bus = new EventBus();
  const jobs = new JobService(repos, bus);
  const leads = new LeadService(repos, bus);
  const dedupe = new DedupeService(repos, bus);
  const quickSend = new QuickSendService(repos, dedupe);
  const stats = new StatsService(repos, config.timeZone);
  const exporter = new ExportService(repos, config.timeZone);
  const mailer = emailProvider ?? createEmailProvider(config.email);
  const email = new EmailService(mailer, config.email, repos, { publicBaseUrl: config.publicBaseUrl, trackClicks: config.trackClicks });
  const templates = new TemplateService(repos);
  const campaigns = new CampaignService(repos, {
    provider: mailer.name,
    timeZone: config.timeZone,
    publicBaseUrl: config.publicBaseUrl,
    bus,
    senderFor: (ownerId) => senders.emailFor(ownerId),
  });
  const tracking = new TrackingService(repos, bus);
  const waProvider = whatsappProvider ?? createWhatsAppProvider(config.whatsapp);
  // Customers send with their own email/WhatsApp accounts; super admins with the .env ones.
  const senders = new SenderService(db, new SecretBox(config.sessionSecret, "sender-secrets"), {
    platformEmail: mailer,
    platformWhatsApp: waProvider,
    publicBaseUrl: config.publicBaseUrl,
    allowLogProvider: !config.isProduction,
  });
  const whatsapp = new WhatsAppService(waProvider, config.whatsapp, repos, config.publicBaseUrl);
  const waTemplates = new WhatsAppTemplateService(repos, waProvider.name);
  const waCampaigns = new WhatsAppCampaignService(repos, {
    provider: waProvider.name,
    timeZone: config.timeZone,
    bus,
    senderFor: (ownerId) => senders.whatsappFor(ownerId),
  });
  const waConsent = new WhatsAppConsentService(repos, bus);
  const preferences = new PreferenceService(repos, bus);
  const linkedin = new LinkedInService(repos);
  const contacts = new ContactService(repos);
  const channelTemplates = new ChannelTemplateService(repos);
  const campaignLogs = new CampaignLogService(repos);
  const linkedinOutreach = new LinkedInOutreachService(repos, { timeZone: config.timeZone, bus });
  const webhookSecrets = new SecretBox(config.sessionSecret, "webhook-secrets");
  // Meta / LinkedIn app keys can be changed on the Integrations page: the services share this copy.
  const socialConfig: SocialConfig = { ...config.social };
  const platform = new PlatformIntegrations(db, new SecretBox(config.sessionSecret, "platform-integrations"), socialConfig, {
    razorpay: razorpayFromEnv(process.env),
    meta: config.social.meta,
    linkedin: config.social.linkedin,
    linkedinPage: config.social.linkedinPage,
    google: config.social.google,
    metaGraphVersion: process.env.META_GRAPH_VERSION || "v26.0",
  }, { publicBaseUrl: config.publicBaseUrl, fetch: razorpayFetch });
  await platform.load();
  const payments = new PaymentService(db, platform, { timeZone: config.timeZone });
  const social = new SocialService(repos, socialConfig, new SecretBox(config.sessionSecret, "social-tokens"), { fetch: socialFetch });
  const metaMessaging = new MetaMessaging(socialConfig.meta?.graphVersion ?? (process.env.META_GRAPH_VERSION || "v26.0"), inboxFetch);
  const metaReady = () => !!socialConfig.meta;
  const inboxRuntime = new InboxRuntime(repos, new SecretBox(config.sessionSecret, "inbox-secrets"), config.inbox, { writerOverride: replyWriter, fetch: inboxFetch });
  const inbox = new InboxService(repos, { runtime: inboxRuntime, meta: metaMessaging, metaReady, social, timeZone: config.timeZone, bus });
  const inboxWorker = new InboxWorker(repos, inbox, { runtime: inboxRuntime, meta: metaMessaging, metaReady, social, pollSeconds: config.inbox.pollSeconds, log: (msg) => app.log.info(msg) });
  const engagement = new EngagementService(db, {
    api: new MetaEngagementApi(() => socialConfig.meta?.graphVersion ?? (process.env.META_GRAPH_VERSION || "v26.0"), socialFetch ?? fetch),
    social,
    bus,
    meta: () => socialConfig.meta,
    youtube: new YouTubeApi(socialFetch ?? fetch),
    google: () => socialConfig.google,
    verifyToken: engagementVerifyToken(config.sessionSecret),
    publicBaseUrl: config.publicBaseUrl,
    onMessages: (ids) => inboxWorker.pollAccountsSoon(ids),
    log: (msg) => app.log.warn(msg),
  });
  const engagementWorker = new EngagementWorker(db, engagement, {
    intervalMinutes: Number(process.env.ENGAGEMENT_POLL_MINUTES ?? 15),
    ready: () => true,
    log: (msg) => app.log.warn(msg),
  });
  const integrations = new IntegrationService(repos, webhookSecrets, bus, (msg) => app.log.error(msg));
  integrations.start();
  const webhookWorker = new WebhookWorker(repos, webhookSecrets, { log: (msg) => app.log.error(msg) });
  const maintenance = new MaintenanceWorker(repos, { log: (msg) => app.log.info(msg), also: () => social.clearExpiredPageNames() });
  const navigation = new AiNavigationService(aiNavigator === undefined ? createAiNavigator(config.ai) : aiNavigator, config.ai, repos);
  const waTracking = new WhatsAppTrackingService(repos, waProvider.name, bus);
  const waChats = new WhatsAppChatService(db, {
    providerFor: (ownerId) => senders.whatsappFor(ownerId),
    repos,
    bus,
    runtime: inboxRuntime,
    timeZone: config.timeZone,
    log: (msg) => app.log.error(msg),
  });
  waTracking.attachChats(waChats);
  const whatsappWorker = new WhatsAppWorker(repos, (campaign) => senders.whatsappFor(campaign.ownerId), { bus, log: (msg) => app.log.error(msg) });
  const emailWorker = new EmailWorker(repos, (campaign) => senders.emailFor(campaign.ownerId), {
    trackClicks: config.trackClicks,
    baseUrl: config.publicBaseUrl ?? `http://${config.host}:${config.port}`,
    unsubscribeSecret: config.sessionSecret,
    bus,
    log: (msg) => app.log.error(msg),
  });

  // Only allow-listed browser origins get CORS headers; others are blocked by the browser.
  const allowedOrigins = new Set(config.corsOrigins);
  await app.register(cors, {
    origin: (origin, cb) => cb(null, origin !== undefined && allowedOrigins.has(origin)),
    methods: ["GET", "POST", "PATCH", "DELETE"],
    allowedHeaders: ["Content-Type", "Authorization"],
    credentials: true,
    maxAge: 600,
  });
  await app.register(cookie, { secret: config.sessionSecret });
  await app.register(rateLimit, { global: false });

  app.setErrorHandler((error, request, reply) => {
    if (error instanceof AppError) {
      return reply.code(error.statusCode).send({ error: { code: error.code, message: error.message } });
    }
    const status = (error as { statusCode?: number }).statusCode ?? 500;
    if (status === 429) {
      return reply.code(429).send({ error: { code: "TOO_MANY_REQUESTS", message: "Too many attempts, try again later" } });
    }
    if (status < 500) {
      return reply.code(status).send({ error: { code: "BAD_REQUEST", message: (error as Error).message } });
    }
    request.log.error(error);
    return reply.code(500).send({ error: { code: "INTERNAL_ERROR", message: "Something went wrong" } });
  });

  app.setNotFoundHandler((request, reply) => {
    // Client-side routes of the admin panel (e.g. /admin/leads/abc) are not files.
    if (isAdminPageRequest(request, config.adminDir)) return sendAdminIndex(reply, config.adminDir);
    return reply.code(404).send({ error: { code: "NOT_FOUND", message: "Route not found" } });
  });

  registerAuthGuard(app, auth);
  await app.register(healthRoutes, { db });
  await app.register(authRoutes, {
    auth,
    secureCookies: config.isProduction,
    loginRateLimitPerMinute: config.loginRateLimitPerMinute,
  });
  await app.register(jobRoutes, { jobs });
  const justdial = new JustdialService(db, { campaigns, log: (msg) => app.log.info(msg) });
  const justdialWorker = new JustdialWorker(justdial, { log: (msg) => app.log.error(msg) });
  await app.register(leadRoutes, { leads, dedupe, timeZone: config.timeZone, justdial });
  await app.register(justdialRoutes, { justdial, timeZone: config.timeZone });
  await app.register(quickSendRoutes, { quickSend });
  await app.register(billingRoutes, { payments, integrations: platform, timeZone: config.timeZone });
  await app.register(razorpayWebhookRoutes, { payments });
  await app.register(statsRoutes, { stats });
  await app.register(eventRoutes, { bus });
  await app.register(exportRoutes, { exporter, timeZone: config.timeZone });
  await app.register(emailRoutes, { email });
  await app.register(campaignRoutes, { templates, campaigns });
  await app.register(unsubscribeRoutes, { repos, secret: config.sessionSecret, bus, tracking });
  await app.register(trackingWebhookRoutes, { provider: mailer, tracking });
  await app.register(clickRoutes, { tracking });
  await app.register(replyRoutes, { tracking });
  await app.register(whatsappRoutes, { whatsapp });
  await app.register(whatsappCampaignRoutes, { templates: waTemplates, campaigns: waCampaigns, consent: waConsent, repos });
  await app.register(whatsappChatRoutes, { chats: waChats });
  await app.register(preferenceRoutes, { preferences });
  await app.register(aiRoutes, { navigation });
  await app.register(integrationRoutes, { integrations, worker: webhookWorker });
  await app.register(contactRoutes, { contacts, channelTemplates, logs: campaignLogs });
  await app.register(linkedinOutreachRoutes, { outreach: linkedinOutreach });
  await app.register(socialRoutes, { social });
  await app.register(linkedinPageRoutes, { pages: new LinkedInPageService(social, new LinkedInPageApi(socialFetch ?? fetch)) });
  await app.register(socialLeadRoutes, { socialLeads: new SocialLeadService(db, repos), timeZone: config.timeZone });
  await app.register(inboxRoutes, { inbox, worker: inboxWorker, runtime: inboxRuntime });
  await app.register(engagementRoutes, { engagement });
  const snov = new SnovService(db, new SnovClient(snovFetch ?? fetch, snovFetch ? { pollMs: 1 } : {}), new SecretBox(config.sessionSecret, "snov-keys"));
  const skrapp = new SkrappService(db, new SkrappClient(skrappFetch ?? fetch), new SecretBox(config.sessionSecret, "skrapp-keys"));
  const getprospect = new GetProspectService(db, new GetProspectClient(getprospectFetch ?? fetch), new SecretBox(config.sessionSecret, "getprospect-keys"));
  const lusha = new LushaService(db, new LushaClient(lushaFetch ?? fetch), new SecretBox(config.sessionSecret, "lusha-keys"));
  const enrich = new EnrichmentService(db, new HunterClient(hunterFetch ?? fetch), new SecretBox(config.sessionSecret, "hunter-keys"), {
    fallbacks: [
      { provider: "snov", usable: () => snov.usable(), findEmail: (name, domain) => snov.findEmail(name, domain) },
      { provider: "skrapp", usable: () => skrapp.usable(), findEmail: (name, domain) => skrapp.findEmail(name, domain) },
      { provider: "getprospect", usable: () => getprospect.usable(), findEmail: (name, domain) => getprospect.findEmail(name, domain) },
    ],
  });
  const bulkEnrich = new BulkEnrichService(db, enrich, { fetchText: siteFetch, importContacts: (fileName, data, listName) => contacts.importSheet(fileName, data, listName) });
  const enrichWorker = new EnrichWorker(bulkEnrich, { log: (msg) => app.log.warn(msg) });
  const apollo = new ApolloService(db, new ApolloClient(apolloFetch ?? fetch), new SecretBox(config.sessionSecret, "apollo-keys"), {
    importContacts: (fileName, data, listName) => contacts.importSheet(fileName, data, listName),
  });
  const apolloAuto = new ApolloAutoService(db, apollo, { timeZone: config.timeZone });
  const apolloAutoWorker = new ApolloAutoWorker(apolloAuto, { log: (msg) => app.log.warn(msg) });
  const postRadar = new PostRadarService(
    db,
    {
      writer: () => inboxRuntime.writer(),
      business: async () => {
        const s = await repos.inbox.getSettings();
        return { profile: s.businessProfile, faqs: s.faqs, style: s.style, neverSay: s.neverSay };
      },
    },
    { timeZone: config.timeZone, fetch: postFeedFetch },
  );
  const postFeedWorker = new PostFeedWorker(postRadar, { log: (msg) => app.log.warn(msg) });
  const signalhire = new SignalHireService(db, new SignalHireClient(signalhireFetch ?? fetch), new SecretBox(config.sessionSecret, "signalhire-keys"));
  const prospeo = new ProspeoService(db, new ProspeoClient(prospeoFetch ?? fetch), new SecretBox(config.sessionSecret, "prospeo-keys"), prospeoFetch ? { spacingMs: 1 } : {});
  await app.register(linkedinRoutes, { linkedin, profiles: new ProfileLookupService(apollo, signalhire, { prospeo, getprospect, lusha }, linkedin), timeZone: config.timeZone });
  await app.register(linkedinPostRoutes, { posts: postRadar });
  await app.register(enrichRoutes, { enrich, bulk: bulkEnrich, auto: apolloAuto, apollo, snov, signalhire, providers: { prospeo, skrapp, getprospect, lusha } });
  await app.register(messageRoutes, { unified: new UnifiedInboxService({ whatsapp: waChats, inbox }), contacts: new ChatContactsService(db) });
  await app.register(engagementWebhookRoutes, { engagement });
  await app.register(whatsappWebhookRoutes, { provider: waProvider, onEvents: (events) => waTracking.handle(events) });
  await app.register(senderRoutes, { senders });
  await app.register(senderWebhookRoutes, { senders, tracking, whatsappTracking: waTracking });
  await app.register(userRoutes, { users: new UserService(repos), registerRateLimitPerMinute: config.loginRateLimitPerMinute });
  await app.register(extensionRoutes, { extensionsDir: config.extensionsDir });
  await app.register(siteRoutes, { site: new SiteService(db), publicBaseUrl: config.publicBaseUrl, contactRateLimitPerMinute: config.loginRateLimitPerMinute, timeZone: config.timeZone });
  await app.register(adminRoutes, { adminDir: config.adminDir });

  app.decorate("authService", auth);
  app.decorate("events", bus);
  app.decorate("emailWorker", emailWorker);
  app.decorate("whatsappWorker", whatsappWorker);
  app.decorate("inboxWorker", inboxWorker);
  app.decorate("engagementWorker", engagementWorker);
  app.decorate("engagement", engagement);
  app.decorate("enrichWorker", enrichWorker);
  app.decorate("bulkEnrich", bulkEnrich);
  app.decorate("postFeedWorker", postFeedWorker);
  app.decorate("postRadar", postRadar);
  app.decorate("apolloAutoWorker", apolloAutoWorker);
  app.decorate("apolloAuto", apolloAuto);
  app.decorate("webhookWorker", webhookWorker);
  app.decorate("maintenance", maintenance);
  app.decorate("justdialWorker", justdialWorker);
  app.addHook("onClose", async () => {
    integrations.stop();
    maintenance.stop();
    justdialWorker.stop();
    await Promise.all([emailWorker.stop(), whatsappWorker.stop(), webhookWorker.stop(), inboxWorker.stop(), engagementWorker.stop(), enrichWorker.stop(), apolloAutoWorker.stop(), postFeedWorker.stop()]);
  });
  return app;
}

declare module "fastify" {
  interface FastifyInstance {
    authService: AuthService;
    events: EventBus;
    emailWorker: EmailWorker;
    whatsappWorker: WhatsAppWorker;
    inboxWorker: InboxWorker;
    engagementWorker: EngagementWorker;
    engagement: EngagementService;
    enrichWorker: EnrichWorker;
    apolloAutoWorker: ApolloAutoWorker;
    apolloAuto: ApolloAutoService;
    postFeedWorker: PostFeedWorker;
    postRadar: PostRadarService;
    bulkEnrich: BulkEnrichService;
    justdialWorker: JustdialWorker;
    webhookWorker: WebhookWorker;
    maintenance: MaintenanceWorker;
  }
}
