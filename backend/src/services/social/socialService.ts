// Connects Facebook Pages, Instagram professional accounts and LinkedIn profiles with the
// platforms' own login (OAuth 2.0). The user types their password only on facebook.com /
// linkedin.com; this backend receives an access token, stores it encrypted and never shows it.
//
// Meta: one login returns every Facebook Page the user manages, and the Instagram Business /
// Creator account linked to each Page. Page tokens obtained from a long-lived user token do not
// expire (until the password changes or the app is removed).
// LinkedIn: the member's own profile ("Sign In with LinkedIn using OpenID Connect").
// Google: the YouTube channel(s) of the Google account (YouTube Data API); a refresh token is
// kept (encrypted) and short-lived access tokens are made from it when needed.

import { ownerScope } from "../../database/ownerScope.js";
import { randomBytes } from "node:crypto";
import type { Repositories, SocialAccountRecord, SocialPlatform } from "../../database/repositories/index.js";
import type { SocialConfig } from "../../providers/social/config.js";
import { LinkedInPageApi } from "./linkedinPageApi.js";
import { Errors } from "../../utils/errors.js";
import type { SecretBox } from "../../utils/secretBox.js";

export type OAuthProvider = "meta" | "linkedin" | "linkedin_page" | "google";

/** LinkedIn lets a page's own name be kept for eight weeks: connect again after that. */
const LINKEDIN_PAGE_MAX_MS = 55 * 24 * 60 * 60_000;
const PAGE_PLACEHOLDER = "LinkedIn Page";

const STATE_TTL_MS = 10 * 60_000;
const MAX_PENDING_STATES = 50;

export interface PublicSocialAccount {
  id: string;
  platform: SocialPlatform;
  externalId: string;
  name: string;
  username: string | null;
  pictureUrl: string | null;
  tokenExpiresAt: Date | null;
  scopes: string[];
  status: string;
  lastError: string | null;
  linkedPageId: string | null;
  connectedById: string | null;
  lastCheckedAt: Date | null;
  createdAt: Date;
  updatedAt: Date;
}

export class OAuthError extends Error {}

interface GraphPage {
  id: string;
  name: string;
  access_token?: string;
  picture?: { data?: { url?: string } };
  instagram_business_account?: { id: string; username?: string; name?: string; profile_picture_url?: string };
}

export class SocialService {
  /** state → who started it, for which provider, until when. In memory: a restart cancels pending logins. */
  private readonly states = new Map<string, { provider: OAuthProvider; adminId: string; expiresAt: number }>();

  constructor(
    private readonly repos: Repositories,
    private readonly config: SocialConfig,
    private readonly box: SecretBox,
    private readonly opts: { fetch?: typeof fetch; now?: () => number } = {},
  ) {}

  private get fetch() {
    return this.opts.fetch ?? fetch;
  }
  private now() {
    return this.opts.now?.() ?? Date.now();
  }

  redirectUri(provider: OAuthProvider) {
    return `${this.config.redirectBaseUrl}/api/oauth/callback/${provider}`;
  }

  /** What the admin panel shows: which apps are set up, and what to register on each platform. */
  providers() {
    return {
      meta: { configured: !!this.config.meta, redirectUri: this.redirectUri("meta"), scopes: this.config.meta?.scopes ?? [], graphVersion: this.config.meta?.graphVersion ?? null },
      linkedin: { configured: !!this.config.linkedin, redirectUri: this.redirectUri("linkedin"), scopes: this.config.linkedin?.scopes ?? [] },
      linkedin_page: { configured: !!this.config.linkedinPage, redirectUri: this.redirectUri("linkedin_page"), scopes: this.config.linkedinPage?.scopes ?? [] },
      google: { configured: !!this.config.google, redirectUri: this.redirectUri("google"), scopes: this.config.google?.scopes ?? [] },
    };
  }

  async list(): Promise<PublicSocialAccount[]> {
    const rows = await this.repos.socialAccounts.list();
    const now = this.now();
    return rows.map((r) => this.toPublic(r, now));
  }

  private toPublic(r: SocialAccountRecord, now: number): PublicSocialAccount {
    let meta: { pageId?: string } = {};
    try {
      meta = JSON.parse(r.meta);
    } catch {
      /* ignore */
    }
    let scopes: string[] = [];
    try {
      scopes = JSON.parse(r.scopes);
    } catch {
      /* ignore */
    }
    const expired = r.tokenExpiresAt !== null && r.tokenExpiresAt.getTime() <= now;
    return {
      id: r.id,
      platform: r.platform as SocialPlatform,
      externalId: r.externalId,
      name: r.name,
      username: r.username,
      pictureUrl: r.pictureUrl,
      tokenExpiresAt: r.tokenExpiresAt,
      scopes,
      status: expired ? "expired" : r.status,
      lastError: expired ? "The login expired. Connect again." : r.lastError,
      linkedPageId: meta.pageId ?? null,
      connectedById: r.connectedById,
      lastCheckedAt: r.lastCheckedAt,
      createdAt: r.createdAt,
      updatedAt: r.updatedAt,
    };
  }

  /** Starts a login: returns the platform's authorization page to send the browser to. */
  start(provider: OAuthProvider, adminId: string): string {
    const now = this.now();
    for (const [key, s] of this.states) if (s.expiresAt <= now) this.states.delete(key);
    if (this.states.size >= MAX_PENDING_STATES) throw Errors.conflict("TOO_MANY_LOGINS", "Too many logins in progress; try again in a few minutes");
    const state = randomBytes(32).toString("base64url");

    if (provider === "meta") {
      const meta = this.config.meta;
      if (!meta) throw Errors.badRequest("Facebook login is not set up: the administrator adds the Meta app on the Integrations page");
      this.states.set(state, { provider, adminId, expiresAt: now + STATE_TTL_MS });
      const url = new URL(`https://www.facebook.com/${meta.graphVersion}/dialog/oauth`);
      url.search = new URLSearchParams({ client_id: meta.appId, redirect_uri: this.redirectUri("meta"), state, response_type: "code", scope: meta.scopes.join(",") }).toString();
      return url.toString();
    }
    if (provider === "google") {
      const g = this.config.google;
      if (!g) throw Errors.badRequest("YouTube login is not set up: the administrator adds the Google app on the Integrations page");
      this.states.set(state, { provider, adminId, expiresAt: now + STATE_TTL_MS });
      const url = new URL("https://accounts.google.com/o/oauth2/v2/auth");
      // offline + consent: Google gives a refresh token, so the channel stays connected.
      url.search = new URLSearchParams({ client_id: g.clientId, redirect_uri: this.redirectUri("google"), response_type: "code", scope: g.scopes.join(" "), state, access_type: "offline", prompt: "consent", include_granted_scopes: "true" }).toString();
      return url.toString();
    }
    const li = provider === "linkedin_page" ? this.config.linkedinPage : this.config.linkedin;
    const which = provider === "linkedin_page" ? "LinkedIn page" : "LinkedIn";
    if (!li) throw Errors.badRequest(`${which} login is not set up: the administrator adds the ${which} app on the Integrations page`);
    this.states.set(state, { provider, adminId, expiresAt: now + STATE_TTL_MS });
    const url = new URL("https://www.linkedin.com/oauth/v2/authorization");
    url.search = new URLSearchParams({ response_type: "code", client_id: li.clientId, redirect_uri: this.redirectUri(provider), state, scope: li.scopes.join(" ") }).toString();
    return url.toString();
  }

  /** The platform redirected back. Returns how many accounts were connected. */
  async callback(provider: OAuthProvider, query: { code?: string; state?: string; error?: string; error_description?: string; error_reason?: string }) {
    const pending = query.state ? this.states.get(query.state) : undefined;
    if (query.state) this.states.delete(query.state); // single use
    if (!pending || pending.provider !== provider || pending.expiresAt <= this.now()) {
      throw new OAuthError("This login link is invalid or expired. Start again from the admin panel.");
    }
    if (query.error) {
      const denied = query.error === "access_denied" || query.error_reason === "user_denied" || query.error === "user_cancelled_login";
      throw new OAuthError(denied ? "The login was cancelled." : `${provider === "meta" ? "Facebook" : provider === "google" ? "Google" : "LinkedIn"} refused: ${query.error_description ?? query.error}`);
    }
    if (!query.code) throw new OAuthError("No authorization code came back.");

    // The redirect carries no login: the accounts belong to whoever started the connection.
    const code = query.code;
    const accounts = await ownerScope.run({ userId: pending.adminId, ownerId: pending.adminId, customer: true }, () =>
      provider === "meta"
        ? this.connectMeta(code, pending.adminId)
        : provider === "google"
          ? this.connectGoogle(code, pending.adminId)
          : provider === "linkedin_page"
            ? this.connectLinkedInPage(code, pending.adminId)
            : this.connectLinkedIn(code, pending.adminId),
    );
    await this.repos.agentLogs.create({
      jobId: null,
      action: "social_connected",
      status: "success",
      message: accounts.map(logName).join(", "),
    });
    return accounts;
  }

  // ---- Meta (Facebook Pages + Instagram) ----

  private async graph<T>(path: string, params: Record<string, string>): Promise<T> {
    const meta = this.config.meta!;
    const url = new URL(`https://graph.facebook.com/${meta.graphVersion}/${path.replace(/^\//, "")}`);
    url.search = new URLSearchParams(params).toString();
    let res: Response;
    try {
      res = await this.fetch(url, { headers: { Accept: "application/json" }, signal: AbortSignal.timeout(15_000) });
    } catch {
      throw new OAuthError("Could not reach Facebook. Check the internet connection and try again.");
    }
    const body = (await res.json().catch(() => null)) as (T & { error?: { message?: string; code?: number } }) | null;
    if (!res.ok || !body || body.error) throw new OAuthError(`Facebook: ${body?.error?.message ?? `HTTP ${res.status}`}`);
    return body;
  }

  private async connectMeta(code: string, adminId: string) {
    const meta = this.config.meta!;
    const short = await this.graph<{ access_token: string }>("oauth/access_token", {
      client_id: meta.appId,
      client_secret: meta.appSecret,
      redirect_uri: this.redirectUri("meta"),
      code,
    });
    // Long-lived user token (about 60 days); Page tokens taken from it do not expire.
    const long = await this.graph<{ access_token: string }>("oauth/access_token", {
      grant_type: "fb_exchange_token",
      client_id: meta.appId,
      client_secret: meta.appSecret,
      fb_exchange_token: short.access_token,
    });
    const granted = await this.graph<{ data: { permission: string; status: string }[] }>("me/permissions", { access_token: long.access_token });
    const scopes = granted.data.filter((p) => p.status === "granted").map((p) => p.permission);

    const pages: GraphPage[] = [];
    let after: string | undefined;
    for (let i = 0; i < 10; i++) {
      const page = await this.graph<{ data: GraphPage[]; paging?: { cursors?: { after?: string }; next?: string } }>("me/accounts", {
        access_token: long.access_token,
        fields: "id,name,access_token,picture{url},instagram_business_account{id,username,name,profile_picture_url}",
        limit: "100",
        ...(after ? { after } : {}),
      });
      pages.push(...page.data);
      after = page.paging?.next ? page.paging.cursors?.after : undefined;
      if (!after) break;
    }
    const usable = pages.filter((p) => p.access_token);
    if (usable.length === 0) {
      throw new OAuthError(
        "No Facebook Pages came back. Pick at least one Page in the Facebook dialog (Instagram must be a Business or Creator account linked to a Page), or check that you are an admin of the Page.",
      );
    }

    const saved: SocialAccountRecord[] = [];
    for (const p of usable) {
      saved.push(
        await this.repos.socialAccounts.upsert({
          platform: "facebook_page",
          externalId: p.id,
          name: p.name,
          username: null,
          pictureUrl: p.picture?.data?.url ?? null,
          tokenEnc: this.box.seal(p.access_token!),
          tokenExpiresAt: null,
          scopes: JSON.stringify(scopes.filter((s) => !s.startsWith("instagram_"))),
          meta: "{}",
          connectedById: adminId,
        }),
      );
      const ig = p.instagram_business_account;
      if (ig) {
        saved.push(
          await this.repos.socialAccounts.upsert({
            platform: "instagram",
            externalId: ig.id,
            name: ig.name || ig.username || "Instagram account",
            username: ig.username ?? null,
            pictureUrl: ig.profile_picture_url ?? null,
            // The Instagram Graph API is used with the linked Page's token.
            tokenEnc: this.box.seal(p.access_token!),
            tokenExpiresAt: null,
            scopes: JSON.stringify(scopes.filter((s) => s.startsWith("instagram_") || s === "pages_show_list" || s === "business_management")),
            meta: JSON.stringify({ pageId: p.id, pageName: p.name }),
            connectedById: adminId,
          }),
        );
      }
    }
    return saved;
  }

  // ---- Google (YouTube) ----

  private readonly googleTokens = new Map<string, { token: string; expiresAt: number }>();

  private async googleToken(params: Record<string, string>): Promise<{ access_token: string; expires_in?: number; refresh_token?: string; scope?: string }> {
    let res: Response;
    try {
      res = await this.fetch("https://oauth2.googleapis.com/token", {
        method: "POST",
        headers: { "Content-Type": "application/x-www-form-urlencoded", Accept: "application/json" },
        body: new URLSearchParams(params).toString(),
        signal: AbortSignal.timeout(15_000),
      });
    } catch {
      throw new OAuthError("Could not reach Google. Check the internet connection and try again.");
    }
    const body = (await res.json().catch(() => null)) as { access_token?: string; expires_in?: number; refresh_token?: string; scope?: string; error?: string; error_description?: string } | null;
    if (!res.ok || !body?.access_token) {
      if (body?.error === "invalid_grant") throw new OAuthError("Google says the YouTube login was removed or expired. Connect the channel again.");
      throw new OAuthError(`Google: ${body?.error_description ?? body?.error ?? `HTTP ${res.status}`}`);
    }
    return body as { access_token: string; expires_in?: number; refresh_token?: string; scope?: string };
  }

  private async youtubeChannels(accessToken: string) {
    let res: Response;
    try {
      res = await this.fetch("https://www.googleapis.com/youtube/v3/channels?part=snippet&mine=true", { headers: { Authorization: `Bearer ${accessToken}`, Accept: "application/json" }, signal: AbortSignal.timeout(15_000) });
    } catch {
      throw new OAuthError("Could not reach YouTube. Check the internet connection and try again.");
    }
    const body = (await res.json().catch(() => null)) as { items?: { id: string; snippet?: { title?: string; customUrl?: string; thumbnails?: { default?: { url?: string } } } }[]; error?: { message?: string } } | null;
    if (!res.ok || !body) throw new OAuthError(`YouTube: ${body?.error?.message ?? `HTTP ${res.status}`}`);
    return body.items ?? [];
  }

  private async connectGoogle(code: string, adminId: string) {
    const g = this.config.google!;
    const token = await this.googleToken({ code, client_id: g.clientId, client_secret: g.clientSecret, redirect_uri: this.redirectUri("google"), grant_type: "authorization_code" });
    if (!token.refresh_token) {
      throw new OAuthError("Google gave no lasting login. Remove the app at myaccount.google.com/permissions, then connect again.");
    }
    const channels = await this.youtubeChannels(token.access_token);
    if (!channels.length) throw new OAuthError("This Google account has no YouTube channel. Pick the account (or brand account) that owns the channel.");
    const saved: SocialAccountRecord[] = [];
    for (const c of channels) {
      const account = await this.repos.socialAccounts.upsert({
        platform: "youtube_channel",
        externalId: c.id,
        name: c.snippet?.title || "YouTube channel",
        username: c.snippet?.customUrl ?? null,
        pictureUrl: c.snippet?.thumbnails?.default?.url ?? null,
        tokenEnc: this.box.seal(token.refresh_token),
        tokenExpiresAt: null,
        scopes: JSON.stringify((token.scope ?? g.scopes.join(" ")).split(/\s+/).filter(Boolean)),
        meta: "{}",
        connectedById: adminId,
      });
      this.googleTokens.set(account.id, { token: token.access_token, expiresAt: this.now() + (token.expires_in ?? 3600) * 1000 - 60_000 });
      saved.push(account);
    }
    return saved;
  }

  /** A fresh access token for a connected YouTube channel (made from its refresh token). */
  async googleAccessToken(accountId: string): Promise<string> {
    const cached = this.googleTokens.get(accountId);
    if (cached && cached.expiresAt > this.now()) return cached.token;
    const g = this.config.google;
    if (!g) throw new OAuthError("YouTube login is not set up (Integrations page → Google app)");
    const { token: refresh } = await this.tokenFor(accountId);
    try {
      const t = await this.googleToken({ refresh_token: refresh, client_id: g.clientId, client_secret: g.clientSecret, grant_type: "refresh_token" });
      this.googleTokens.set(accountId, { token: t.access_token, expiresAt: this.now() + (t.expires_in ?? 3600) * 1000 - 60_000 });
      return t.access_token;
    } catch (err) {
      if (err instanceof OAuthError) await this.repos.socialAccounts.update(accountId, { status: "error", lastError: err.message.slice(0, 500), lastCheckedAt: new Date(this.now()) });
      throw err;
    }
  }

  // ---- LinkedIn ----

  /** Company pages the member administers (Community Management API). */
  private async connectLinkedInPage(code: string, adminId: string) {
    const token = await this.linkedinToken(code, this.config.linkedinPage!, "linkedin_page");
    let pages;
    try {
      pages = await new LinkedInPageApi(this.fetch).adminPages(token.access_token);
    } catch (err) {
      throw new OAuthError(err instanceof Error ? err.message : "LinkedIn did not answer");
    }
    if (!pages.length) throw new OAuthError("LinkedIn shows no company page you are a Super admin of.");
    const saved: SocialAccountRecord[] = [];
    for (const p of pages) {
      saved.push(
        await this.repos.socialAccounts.upsert({
          platform: "linkedin_page",
          externalId: p.id,
          name: p.name,
          username: null,
          pictureUrl: null,
          tokenEnc: this.box.seal(token.access_token),
          tokenExpiresAt: new Date(this.now() + Math.min((token.expires_in ?? 3600) * 1000, LINKEDIN_PAGE_MAX_MS)),
          scopes: JSON.stringify((token.scope ?? this.config.linkedinPage!.scopes.join(" ")).split(/[\s,]+/).filter(Boolean)),
          meta: "{}",
          connectedById: adminId,
        }),
      );
    }
    return saved;
  }

  /** Expired LinkedIn pages lose their name (LinkedIn's storage limit); run by the maintenance job. */
  async clearExpiredPageNames(): Promise<number> {
    let n = 0;
    for (const a of await this.repos.socialAccounts.list()) {
      if (a.platform !== "linkedin_page" || a.name === PAGE_PLACEHOLDER || !a.tokenExpiresAt || a.tokenExpiresAt.getTime() > this.now()) continue;
      await this.repos.socialAccounts.update(a.id, { name: PAGE_PLACEHOLDER });
      n++;
    }
    return n;
  }

  private async linkedinToken(code: string, li: { clientId: string; clientSecret: string }, provider: OAuthProvider) {
    let tokenRes: Response;
    try {
      tokenRes = await this.fetch("https://www.linkedin.com/oauth/v2/accessToken", {
        method: "POST",
        headers: { "Content-Type": "application/x-www-form-urlencoded", Accept: "application/json" },
        body: new URLSearchParams({ grant_type: "authorization_code", code, redirect_uri: this.redirectUri(provider), client_id: li.clientId, client_secret: li.clientSecret }).toString(),
        signal: AbortSignal.timeout(15_000),
      });
    } catch {
      throw new OAuthError("Could not reach LinkedIn. Check the internet connection and try again.");
    }
    const token = (await tokenRes.json().catch(() => null)) as { access_token?: string; expires_in?: number; scope?: string; error_description?: string; error?: string } | null;
    if (!tokenRes.ok || !token?.access_token) throw new OAuthError(`LinkedIn: ${token?.error_description ?? token?.error ?? `HTTP ${tokenRes.status}`}`);
    return token as { access_token: string; expires_in?: number; scope?: string };
  }

  private async connectLinkedIn(code: string, adminId: string) {
    const li = this.config.linkedin!;
    const token = await this.linkedinToken(code, li, "linkedin");
    const user = await this.linkedinUserinfo(token.access_token);
    const saved = await this.repos.socialAccounts.upsert({
      platform: "linkedin",
      externalId: user.sub,
      name: user.name ?? ([user.given_name, user.family_name].filter(Boolean).join(" ") || "LinkedIn member"),
      username: user.email ?? null,
      pictureUrl: user.picture ?? null,
      tokenEnc: this.box.seal(token.access_token),
      tokenExpiresAt: token.expires_in ? new Date(this.now() + token.expires_in * 1000) : null,
      scopes: JSON.stringify((token.scope ?? li.scopes.join(" ")).split(/[\s,]+/).filter(Boolean)),
      meta: "{}",
      connectedById: adminId,
    });
    return [saved];
  }

  private async linkedinUserinfo(accessToken: string) {
    let res: Response;
    try {
      res = await this.fetch("https://api.linkedin.com/v2/userinfo", { headers: { Authorization: `Bearer ${accessToken}`, Accept: "application/json" }, signal: AbortSignal.timeout(15_000) });
    } catch {
      throw new OAuthError("Could not reach LinkedIn. Check the internet connection and try again.");
    }
    const body = (await res.json().catch(() => null)) as { sub?: string; name?: string; given_name?: string; family_name?: string; email?: string; picture?: string; message?: string } | null;
    if (!res.ok || !body?.sub) throw new OAuthError(`LinkedIn: ${body?.message ?? `HTTP ${res.status}`}`);
    return body as { sub: string; name?: string; given_name?: string; family_name?: string; email?: string; picture?: string };
  }

  // ---- Status ----

  /** Calls the platform with the stored token to see whether it still works. */
  async check(id: string): Promise<PublicSocialAccount> {
    const account = await this.repos.socialAccounts.findById(id);
    if (!account) throw Errors.notFound("Account not found");
    let token: string;
    try {
      token = this.box.open(account.tokenEnc);
    } catch {
      await this.repos.socialAccounts.update(id, { status: "error", lastError: "The stored login cannot be read (SESSION_SECRET changed?). Connect again.", lastCheckedAt: new Date(this.now()) });
      return this.toPublic((await this.repos.socialAccounts.findById(id))!, this.now());
    }
    try {
      if (account.platform === "youtube_channel") {
        this.googleTokens.delete(id);
        const [c] = await this.youtubeChannels(await this.googleAccessToken(id));
        await this.repos.socialAccounts.update(id, { status: "connected", lastError: null, name: c?.snippet?.title || account.name, pictureUrl: c?.snippet?.thumbnails?.default?.url ?? account.pictureUrl, lastCheckedAt: new Date(this.now()) });
      } else if (account.platform === "linkedin_page") {
        const page = (await new LinkedInPageApi(this.fetch).adminPages(token)).find((x) => x.id === account.externalId);
        if (!page) throw new OAuthError("You are no longer a Super admin of this page");
        await this.repos.socialAccounts.update(id, { status: "connected", lastError: null, name: page.name, lastCheckedAt: new Date(this.now()) });
      } else if (account.platform === "linkedin") {
        if (!this.config.linkedin) throw new OAuthError("LinkedIn login is not set up in backend/.env");
        const user = await this.linkedinUserinfo(token);
        await this.repos.socialAccounts.update(id, { status: "connected", lastError: null, name: user.name ?? account.name, pictureUrl: user.picture ?? account.pictureUrl, lastCheckedAt: new Date(this.now()) });
      } else {
        if (!this.config.meta) throw new OAuthError("Facebook login is not set up in backend/.env");
        const fields = account.platform === "instagram" ? "id,username,name,profile_picture_url" : "id,name,picture{url}";
        const info = await this.graph<{ name?: string; username?: string; profile_picture_url?: string; picture?: { data?: { url?: string } } }>(account.externalId, {
          access_token: token,
          fields,
        });
        await this.repos.socialAccounts.update(id, {
          status: "connected",
          lastError: null,
          name: info.name || info.username || account.name,
          username: info.username ?? account.username,
          pictureUrl: info.profile_picture_url ?? info.picture?.data?.url ?? account.pictureUrl,
          lastCheckedAt: new Date(this.now()),
        });
      }
    } catch (err) {
      const message = err instanceof Error ? err.message : String(err);
      await this.repos.socialAccounts.update(id, { status: "error", lastError: message.slice(0, 500), lastCheckedAt: new Date(this.now()) });
    }
    return this.toPublic((await this.repos.socialAccounts.findById(id))!, this.now());
  }

  /** Forgets the token here. (To revoke it on the platform too, remove the app in its settings.) */
  async disconnect(id: string) {
    const account = await this.repos.socialAccounts.findById(id);
    if (!account || !(await this.repos.socialAccounts.delete(id))) throw Errors.notFound("Account not found");
    await this.repos.agentLogs.create({ jobId: null, action: "social_disconnected", status: "info", message: logName(account) });
  }

  /** For later features (publishing, inbox): the decrypted token of a connected account. */
  async tokenFor(id: string): Promise<{ account: SocialAccountRecord; token: string }> {
    const account = await this.repos.socialAccounts.findById(id);
    if (!account) throw Errors.notFound("Account not found");
    return { account, token: this.box.open(account.tokenEnc) };
  }
}

/** For the activity log, which is kept: no names of LinkedIn pages. */
const logName = (a: { platform: string; name: string }) => (a.platform === "linkedin_page" ? "LinkedIn page" : `${label(a.platform)}: ${a.name}`);

function label(platform: string) {
  return platform === "facebook_page" ? "Facebook Page" : platform === "instagram" ? "Instagram" : platform === "youtube_channel" ? "YouTube" : "LinkedIn";
}
