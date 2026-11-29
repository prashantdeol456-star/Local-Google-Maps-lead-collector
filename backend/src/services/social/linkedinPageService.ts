// LinkedIn Page: the reactions, comments and repost counts of the user's own company page posts,
// and answering comments as the page.
//
// LinkedIn's Marketing API terms decide the shape of this feature (restricted-use-cases and
// data-storage-requirements, checked 2026-11-29). What members do may only be used to manage the
// page, so on purpose:
//   - nothing about members is written to the database: every answer is read from LinkedIn when
//     the screen asks and kept in memory for a few minutes (their limits: names 24 h, comments 48 h);
//   - no export, no people list, no leads, no Contacts, no campaigns, no joining with other data;
//   - only the person who connected the page sees it (not super admins looking at a customer).
// Do not connect this to leads or Social Engagement.

import { ownerScope } from "../../database/ownerScope.js";
import { Errors } from "../../utils/errors.js";
import { LinkedInPageError, type LinkedInPageApi, type PageComment } from "./linkedinPageApi.js";
import type { SocialService } from "./socialService.js";

const PAGE_SIZE = 10;
const CACHE_MS = 5 * 60_000;
/** Comments whose replies are read too (each is one request; LinkedIn allows few a day). */
const MAX_THREADS = 5;
export const MAX_REPLY = 1250;
const POST_URN = /^urn:li:(share|ugcPost):\d{5,25}$/;

export interface ActorView {
  name: string;
  kind: "member" | "page" | "organization";
}
interface Detail {
  comments: (Omit<PageComment, "actor" | "object"> & { by: ActorView })[];
  reactions: { by: ActorView; type: string; at: number | null }[];
  raw: PageComment[];
}

export class LinkedInPageService {
  private readonly cache = new Map<string, { value: Promise<unknown>; timer: ReturnType<typeof setTimeout> }>();

  constructor(
    private readonly social: SocialService,
    private readonly api: LinkedInPageApi,
  ) {}

  /** The user's own connected pages. */
  async pages() {
    const me = ownerScope.getStore()?.userId;
    const mine = (await this.social.list()).filter((a) => a.platform === "linkedin_page" && !!me && a.connectedById === me);
    return mine.map((a) => ({ id: a.id, name: a.name, status: a.status, lastError: a.lastError, tokenExpiresAt: a.tokenExpiresAt }));
  }

  private async page(id: string) {
    const { account, token } = await this.social.tokenFor(id);
    const me = ownerScope.getStore()?.userId;
    if (account.platform !== "linkedin_page" || !me || account.connectedById !== me) throw Errors.notFound("LinkedIn page not found");
    if (account.tokenExpiresAt && account.tokenExpiresAt.getTime() <= Date.now()) throw Errors.conflict("LINKEDIN_LOGIN_EXPIRED", "The LinkedIn login expired. Connect the page again under Social Accounts.");
    return { orgId: account.externalId, token };
  }

  /** In memory only, and removed by itself after CACHE_MS. */
  private cached<T>(key: string, load: () => Promise<T>, refresh: boolean): Promise<T> {
    if (refresh) this.forget(key);
    const hit = this.cache.get(key);
    if (hit) return hit.value as Promise<T>;
    const value = load();
    const timer = setTimeout(() => this.forget(key, value), CACHE_MS);
    timer.unref?.();
    this.cache.set(key, { value, timer });
    value.catch(() => this.forget(key, value));
    return value;
  }

  private forget(key: string, only?: Promise<unknown>) {
    const hit = this.cache.get(key);
    if (!hit || (only && hit.value !== only)) return;
    clearTimeout(hit.timer);
    this.cache.delete(key);
  }

  private async run<T>(fn: () => Promise<T>): Promise<T> {
    try {
      return await fn();
    } catch (err) {
      if (!(err instanceof LinkedInPageError)) throw err;
      if (err.status === 401) throw Errors.conflict("LINKEDIN_LOGIN_EXPIRED", "LinkedIn does not accept the login any more. Connect the page again under Social Accounts.");
      if (err.status === 403) throw Errors.conflict("LINKEDIN_NOT_ALLOWED", "LinkedIn refused: you must be an admin of the page, and the app needs LinkedIn's Community Management API approval with these permissions.");
      if (err.status === 429) throw Errors.conflict("LINKEDIN_LIMIT", "LinkedIn's limit of requests is used up. Try again later (daily limits start again at midnight UTC).");
      throw Errors.conflict("LINKEDIN_ERROR", err.message);
    }
  }

  async posts(id: string, page: number, refresh = false) {
    const { orgId, token } = await this.page(id);
    const load = async () => {
      const { posts, more } = await this.api.posts(token, orgId, (page - 1) * PAGE_SIZE, PAGE_SIZE);
      const urns = posts.map((p) => p.urn);
      const counts = await this.api.counts(token, urns);
      // Repost counts need another permission: without it the rest still shows.
      const reposts = await this.api.reposts(token, orgId, urns).catch(() => null);
      return {
        page,
        more,
        items: posts.map((p) => ({
          urn: p.urn,
          text: p.text,
          publishedAt: p.publishedAt,
          url: `https://www.linkedin.com/feed/update/${p.urn}/`,
          ...(counts.get(p.urn) ?? { comments: 0, reactions: 0 }),
          reposts: reposts?.get(p.urn) ?? null,
        })),
      };
    };
    return this.run(() => this.cached(`${id}|posts|${page}`, load, refresh));
  }

  private load(id: string, urn: string, orgId: string, token: string, refresh: boolean): Promise<Detail> {
    return this.cached(
      `${id}|post|${urn}`,
      async () => {
        // Only posts of this page (the post comes from the browser).
        const post = await this.api.getPost(token, urn);
        if (post.author !== `urn:li:organization:${orgId}`) throw Errors.notFound("This post is not from your page");
        const top = await this.api.comments(token, urn);
        const raw = [...top];
        for (const c of top.filter((x) => x.replies > 0).slice(0, MAX_THREADS)) raw.push(...(await this.api.comments(token, c.urn)).map((r) => ({ ...r, parent: r.parent ?? c.urn })));
        const reactions = await this.api.reactions(token, urn);
        const names = await this.api.names(token, [...raw.map((c) => c.actor), ...reactions.map((r) => r.actor)]).catch(() => new Map<string, string>());
        const by = (actor: string): ActorView => {
          if (actor === `urn:li:organization:${orgId}`) return { name: "Your page", kind: "page" };
          if (actor.startsWith("urn:li:person:")) return { name: names.get(actor) ?? "LinkedIn member", kind: "member" };
          return { name: "A company page", kind: "organization" };
        };
        return {
          comments: raw.map((c) => ({ urn: c.urn, text: c.text, at: c.at, parent: c.parent, replies: c.replies, likes: c.likes, by: by(c.actor) })),
          reactions: reactions.map((r) => ({ by: by(r.actor), type: r.type, at: r.at })),
          raw,
        };
      },
      refresh,
    );
  }

  private checkUrn(urn: string) {
    if (!POST_URN.test(urn)) throw Errors.badRequest("Not a LinkedIn post");
  }

  async post(id: string, urn: string, refresh = false) {
    this.checkUrn(urn);
    const { orgId, token } = await this.page(id);
    const { comments, reactions } = await this.run(() => this.load(id, urn, orgId, token, refresh));
    return { comments, reactions };
  }

  /** A comment as the page, or a reply to one of the post's comments. */
  async reply(id: string, urn: string, text: string, commentUrn: string | null) {
    this.checkUrn(urn);
    const message = text.trim();
    if (!message) throw Errors.badRequest("Write a reply first");
    if (message.length > MAX_REPLY) throw Errors.badRequest(`At most ${MAX_REPLY} characters`);
    const { orgId, token } = await this.page(id);
    await this.run(async () => {
      const { raw } = await this.load(id, urn, orgId, token, false);
      let under: { urn: string; object: string } | null = null;
      if (commentUrn) {
        const c = raw.find((x) => x.urn === commentUrn);
        if (!c) throw Errors.notFound("This comment is no longer there. Refresh and try again.");
        // LinkedIn threads are one level deep: a reply to a reply goes under the first comment.
        under = { urn: c.parent ?? c.urn, object: c.object };
      }
      await this.api.reply(token, orgId, urn, message, under);
    });
    for (const k of [...this.cache.keys()]) if (k === `${id}|post|${urn}` || k.startsWith(`${id}|posts|`)) this.forget(k);
    return { ok: true };
  }
}
