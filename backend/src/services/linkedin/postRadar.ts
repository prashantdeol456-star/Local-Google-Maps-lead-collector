// LinkedIn Posts ("Post Radar"): posts worth answering, collected without touching LinkedIn.
//
//   - Google Alerts feeds: the user's own alerts (e.g. site:linkedin.com/posts "website development"
//     "looking for") delivered as an RSS feed; new posts are added to the list, filtered by the
//     feed's include / exclude words. Only google.com/alerts/feeds addresses are fetched.
//   - Posts the user adds by hand: the link, and optionally the post text and the comments pasted
//     from the page.
// Nothing here logs in to LinkedIn, reads its pages or writes on it. An AI draft of a comment and a
// message is made on request; the user posts it themselves. Phone numbers and emails are only
// picked out of text the user pasted (what people wrote in public comments), and are offered as
// one-to-one links (WhatsApp, call): there is no bulk sending from here.

import type { PrismaClient, LinkedInPost, LinkedInPostFeed } from "../../generated/prisma/client.js";
import { ownerScope } from "../../database/ownerScope.js";
import { Errors } from "../../utils/errors.js";
import type { ReplyWriter } from "../inbox/replyWriter.js";

export const POST_STATUSES = ["new", "saved", "replied", "contacted", "skipped"] as const;
export const POST_SOURCES = ["feed", "manual"] as const;
export const MAX_FEEDS = 5;
export const FEED_EVERY_MS = 60 * 60 * 1000;
const FEED_URL = /^https:\/\/www\.google\.com\/alerts\/feeds\/\d+\/\d+$/;
const MAX_TEXT = 20_000;

const ownerKey = () => ownerScope.getStore()?.userId ?? "default";
const json = <T>(s: string | null | undefined, fallback: T): T => {
  try {
    return s ? (JSON.parse(s) as T) : fallback;
  } catch {
    return fallback;
  }
};

// ---- Reading text ----

/** A LinkedIn post address, cleaned of tracking; null when it is not a post. */
export function postUrl(input: string): string | null {
  let u: URL;
  try {
    u = new URL(input.trim().startsWith("http") ? input.trim() : `https://${input.trim()}`);
  } catch {
    return null;
  }
  if (!/(^|\.)linkedin\.com$/i.test(u.hostname)) return null;
  const path = u.pathname.replace(/\/+$/, "");
  if (!/^\/(posts\/[^/]+|feed\/update\/urn:li:(activity|share|ugcPost):\d+)$/i.test(path)) return null;
  return `https://www.linkedin.com${path}`;
}

export const hashtagsIn = (text: string) => [...new Set((text.match(/#[\p{L}\p{N}_]{2,60}/gu) ?? []).map((h) => h.toLowerCase()))].slice(0, 30);

export interface Found {
  value: string;
  /** The line it was written on */
  line: string;
}

/** Phone numbers written in a text: Indian mobiles (10 digits, +91 or 0 in front), or +country numbers. */
export function phonesIn(text: string): Found[] {
  const out = new Map<string, Found>();
  for (const line of text.split(/\r?\n/)) {
    for (const m of line.matchAll(/\+?\d[\d\s().-]{8,17}\d/g)) {
      const raw = m[0];
      const digits = raw.replace(/\D/g, "");
      let value: string | null = null;
      if (/^[6-9]\d{9}$/.test(digits)) value = `+91${digits}`;
      else if (/^0[6-9]\d{9}$/.test(digits)) value = `+91${digits.slice(1)}`;
      else if (/^91[6-9]\d{9}$/.test(digits)) value = `+${digits}`;
      else if (raw.startsWith("+") && digits.length >= 10 && digits.length <= 14) value = `+${digits}`;
      if (value && !out.has(value)) out.set(value, { value, line: line.trim().slice(0, 300) });
    }
  }
  return [...out.values()].slice(0, 40);
}

export function emailsIn(text: string): Found[] {
  const out = new Map<string, Found>();
  for (const line of text.split(/\r?\n/)) {
    for (const m of line.matchAll(/[A-Za-z0-9._%+-]+@[A-Za-z0-9.-]+\.[A-Za-z]{2,}/g)) {
      const value = m[0].toLowerCase();
      if (!out.has(value)) out.set(value, { value, line: line.trim().slice(0, 300) });
    }
  }
  return [...out.values()].slice(0, 40);
}

const ENTITIES: Record<string, string> = { amp: "&", lt: "<", gt: ">", quot: '"', apos: "'", nbsp: " " };
const decode = (s: string) =>
  s
    .replace(/&#(\d+);/g, (_, n: string) => String.fromCodePoint(Number(n)))
    .replace(/&#x([0-9a-f]+);/gi, (_, n: string) => String.fromCodePoint(parseInt(n, 16)))
    .replace(/&([a-z]+);/gi, (m, n: string) => ENTITIES[n.toLowerCase()] ?? m);
/** Atom text is HTML inside XML: decode, drop tags, decode again. */
const plain = (s: string) => decode(decode(s).replace(/<[^>]*>/g, " ")).replace(/\s+/g, " ").trim();

export interface FeedEntry {
  url: string;
  title: string;
  snippet: string;
  author: string | null;
  publishedAt: Date | null;
}

/** The posts in a Google Alerts Atom feed (entries that are not LinkedIn posts are left out). */
export function parseAlertFeed(xml: string): FeedEntry[] {
  const out: FeedEntry[] = [];
  for (const m of xml.matchAll(/<entry>([\s\S]*?)<\/entry>/g)) {
    const e = m[1]!;
    const href = /<link[^>]*href="([^"]+)"/.exec(e)?.[1];
    if (!href) continue;
    let target = decode(href);
    try {
      // Google wraps the address: google.com/url?...&url=<real address>
      const u = new URL(target);
      if (/(^|\.)google\.com$/i.test(u.hostname) && u.searchParams.get("url")) target = u.searchParams.get("url")!;
    } catch {
      continue;
    }
    const url = postUrl(target);
    if (!url) continue;
    const title = plain(/<title[^>]*>([\s\S]*?)<\/title>/.exec(e)?.[1] ?? "");
    const snippet = plain(/<content[^>]*>([\s\S]*?)<\/content>/.exec(e)?.[1] ?? "");
    const published = /<published>([^<]+)<\/published>/.exec(e)?.[1];
    const date = published ? new Date(published) : null;
    out.push({ url, title, snippet, author: /^(.{2,80}?) on LinkedIn/i.exec(title)?.[1] ?? null, publishedAt: date && !Number.isNaN(date.getTime()) ? date : null });
  }
  return out;
}

const words = (list: string[]) => list.map((w) => w.trim().toLowerCase()).filter(Boolean);
/** Include: any of the words (when there are some). Exclude: none of the words. */
export function passes(text: string, include: string[], exclude: string[]): { ok: boolean; matched: string[] } {
  const t = text.toLowerCase();
  const matched = words(include).filter((w) => t.includes(w));
  if (words(exclude).some((w) => t.includes(w))) return { ok: false, matched };
  return { ok: !words(include).length || matched.length > 0, matched };
}

// ---- The service ----

export interface PostFilters {
  q?: string;
  status?: string;
  source?: string;
  hashtag?: string;
  hasPhone?: boolean;
  feedId?: string;
  page: number;
  pageSize: number;
}

export interface PostAi {
  writer: () => Promise<ReplyWriter | null>;
  business: () => Promise<{ profile: string; faqs: string; style: string; neverSay: string }>;
}

export class PostRadarService {
  /** Feeds being read now */
  private readonly busy = new Set<string>();

  constructor(
    private readonly db: PrismaClient,
    private readonly ai: PostAi,
    private readonly opts: { timeZone: string; fetch?: typeof fetch; now?: () => Date },
  ) {}

  private now() {
    return this.opts.now?.() ?? new Date();
  }

  private view(p: LinkedInPost) {
    const { phones, emails, hashtags, matched, ...rest } = p;
    return { ...rest, phones: json<Found[]>(phones, []), emails: json<Found[]>(emails, []), hashtags: json<string[]>(hashtags, []), matched: json<string[]>(matched, []) };
  }

  // ---- Posts ----

  async list(f: PostFilters) {
    const where: Record<string, unknown> = { ownerId: ownerKey() };
    if (f.status) where.status = f.status;
    if (f.source) where.source = f.source;
    if (f.feedId) where.feedId = f.feedId;
    if (f.hasPhone) where.phones = { not: "[]" };
    if (f.hashtag) where.hashtags = { contains: `"${f.hashtag.toLowerCase().replace(/^#?/, "#")}"` };
    if (f.q?.trim()) {
      const q = f.q.trim();
      where.OR = [{ text: { contains: q } }, { title: { contains: q } }, { author: { contains: q } }, { note: { contains: q } }];
    }
    const [items, total, counts] = await Promise.all([
      this.db.linkedInPost.findMany({ where, orderBy: [{ publishedAt: { sort: "desc", nulls: "last" } }, { createdAt: "desc" }], skip: (f.page - 1) * f.pageSize, take: f.pageSize }),
      this.db.linkedInPost.count({ where }),
      this.db.linkedInPost.groupBy({ by: ["status"], where: { ownerId: ownerKey() }, _count: { _all: true } }),
    ]);
    return { items: items.map((p) => this.view(p)), total, page: f.page, pageSize: f.pageSize, counts: Object.fromEntries(counts.map((c) => [c.status, c._count._all])) };
  }

  private async find(id: string) {
    const p = await this.db.linkedInPost.findFirst({ where: { id, ownerId: ownerKey() } });
    if (!p) throw Errors.notFound("Post not found");
    return p;
  }

  /** Adds a post by its link, with the text (and comments) the user pasted, or updates it when it is there. */
  async add(input: { url: string; text?: string | null; commentsText?: string | null; author?: string | null; note?: string | null }) {
    const url = postUrl(input.url);
    if (!url) throw Errors.badRequest("That is not a LinkedIn post link (linkedin.com/posts/… or linkedin.com/feed/update/…)");
    return this.save({ url, source: "manual", title: "", text: input.text ?? "", commentsText: input.commentsText ?? "", author: input.author ?? null, note: input.note ?? null });
  }

  private async save(p: { url: string; source: string; feedId?: string | null; title: string; text: string; commentsText?: string; author: string | null; publishedAt?: Date | null; matched?: string[]; note?: string | null }) {
    const text = p.text.trim().slice(0, MAX_TEXT);
    const commentsText = (p.commentsText ?? "").trim().slice(0, MAX_TEXT);
    const mine = `${p.title}\n${text}`;
    const fields = {
      text,
      commentsText,
      hashtags: JSON.stringify(hashtagsIn(mine)),
      // Numbers and emails: only from what the user pasted (comments and the post itself).
      phones: JSON.stringify(phonesIn(`${text}\n${commentsText}`)),
      emails: JSON.stringify(emailsIn(`${text}\n${commentsText}`)),
    };
    const existing = await this.db.linkedInPost.findFirst({ where: { ownerId: ownerKey(), url: p.url } });
    if (existing) {
      // A manual add of a post that is in the list: fill what was missing.
      const row = await this.db.linkedInPost.update({
        where: { id: existing.id },
        data: {
          ...(text ? { text: fields.text, hashtags: fields.hashtags } : {}),
          ...(commentsText || text ? { commentsText: commentsText || existing.commentsText, phones: fields.phones, emails: fields.emails } : {}),
          ...(p.author && !existing.author ? { author: p.author } : {}),
          ...(p.note ? { note: p.note } : {}),
        },
      });
      return { created: false, post: this.view(row) };
    }
    const row = await this.db.linkedInPost.create({
      data: { ownerId: ownerKey(), url: p.url, source: p.source, feedId: p.feedId ?? null, title: p.title, author: p.author, publishedAt: p.publishedAt ?? null, matched: JSON.stringify(p.matched ?? []), note: p.note ?? null, ...fields },
    });
    return { created: true, post: this.view(row) };
  }

  async addLinks(urls: string[]) {
    let added = 0;
    let known = 0;
    const bad: string[] = [];
    for (const raw of [...new Set(urls.map((u) => u.trim()).filter(Boolean))].slice(0, 100)) {
      const url = postUrl(raw);
      if (!url) bad.push(raw);
      else if ((await this.save({ url, source: "manual", title: "", text: "", author: null })).created) added++;
      else known++;
    }
    return { added, known, bad };
  }

  async update(id: string, change: { status?: string; note?: string | null; text?: string; commentsText?: string; author?: string | null }) {
    const p = await this.find(id);
    const text = change.text ?? p.text;
    const commentsText = change.commentsText ?? p.commentsText;
    const reread = change.text !== undefined || change.commentsText !== undefined;
    const row = await this.db.linkedInPost.update({
      where: { id },
      data: {
        ...(change.status ? { status: change.status } : {}),
        ...(change.note !== undefined ? { note: change.note?.trim() || null } : {}),
        ...(change.author !== undefined ? { author: change.author?.trim() || null } : {}),
        ...(reread
          ? {
              text: text.trim().slice(0, MAX_TEXT),
              commentsText: commentsText.trim().slice(0, MAX_TEXT),
              hashtags: JSON.stringify(hashtagsIn(`${p.title}\n${text}`)),
              phones: JSON.stringify(phonesIn(`${text}\n${commentsText}`)),
              emails: JSON.stringify(emailsIn(`${text}\n${commentsText}`)),
            }
          : {}),
      },
    });
    return this.view(row);
  }

  async remove(id: string) {
    await this.find(id);
    await this.db.linkedInPost.delete({ where: { id } });
  }

  // ---- AI draft ----

  /** A comment and a message for this post, for the user to read and post by themselves. */
  async draft(id: string) {
    const p = await this.find(id);
    const text = `${p.title ? `${p.title}\n` : ""}${p.text}`.trim();
    if (text.length < 20) throw Errors.badRequest("Paste the text of the post first (Edit): the AI needs to read it");
    const writer = await this.ai.writer();
    if (!writer) throw Errors.badRequest("Add a Claude or Gemini key first (AI Inbox → Setup)");
    const business = await this.ai.business();
    const ask = async (kind: "comment" | "message") => {
      const how =
        kind === "comment"
          ? "Write a short PUBLIC COMMENT (1-3 sentences) that the business can post under this LinkedIn post: helpful and genuine, say what we can do for them, no hard selling, no phone number or link unless the business information has one for this purpose."
          : "Write a short PRIVATE MESSAGE (2-4 sentences) the business can send to the author of this LinkedIn post: polite, refer to their post, offer a short call or to share relevant work, no pressure.";
      const r = await writer.write({
        platform: "linkedin",
        participantName: p.author ?? "the author",
        participantUsername: null,
        messages: [{ direction: "in", text: `${how}\n\n<linkedin_post>\n${text.slice(0, 6000)}\n</linkedin_post>`, sentAt: this.now() }],
        business,
        timeZone: this.opts.timeZone,
      });
      return r.should_reply ? r.reply : "";
    };
    const [aiComment, aiDm] = [await ask("comment"), await ask("message")];
    const row = await this.db.linkedInPost.update({ where: { id }, data: { aiComment, aiDm, aiAt: this.now() } });
    return this.view(row);
  }

  // ---- Google Alerts feeds ----

  private feedView(f: LinkedInPostFeed) {
    const { include, exclude, ...rest } = f;
    return { ...rest, include: json<string[]>(include, []), exclude: json<string[]>(exclude, []) };
  }

  async feeds() {
    const rows = await this.db.linkedInPostFeed.findMany({ where: { ownerId: ownerKey() }, orderBy: { createdAt: "asc" } });
    return { items: rows.map((f) => this.feedView(f)) };
  }

  async createFeed(input: { name: string; rssUrl: string; include: string[]; exclude: string[] }) {
    const rssUrl = input.rssUrl.trim();
    if (!FEED_URL.test(rssUrl)) throw Errors.badRequest("Paste the RSS address of a Google Alert (https://www.google.com/alerts/feeds/…): in Google Alerts choose “Deliver to: RSS feed”");
    if ((await this.db.linkedInPostFeed.count({ where: { ownerId: ownerKey() } })) >= MAX_FEEDS) throw Errors.badRequest(`At most ${MAX_FEEDS} feeds: delete one first`);
    const row = await this.db.linkedInPostFeed.create({
      data: { ownerId: ownerKey(), name: input.name.trim() || "Google Alert", rssUrl, include: JSON.stringify(words(input.include)), exclude: JSON.stringify(words(input.exclude)) },
    });
    return this.feedView(row);
  }

  private async findFeed(id: string) {
    const f = await this.db.linkedInPostFeed.findFirst({ where: { id, ownerId: ownerKey() } });
    if (!f) throw Errors.notFound("Feed not found");
    return f;
  }

  async updateFeed(id: string, change: { enabled?: boolean; include?: string[]; exclude?: string[] }) {
    await this.findFeed(id);
    const row = await this.db.linkedInPostFeed.update({
      where: { id },
      data: { ...(change.enabled !== undefined ? { enabled: change.enabled } : {}), ...(change.include ? { include: JSON.stringify(words(change.include)) } : {}), ...(change.exclude ? { exclude: JSON.stringify(words(change.exclude)) } : {}) },
    });
    return this.feedView(row);
  }

  async removeFeed(id: string) {
    await this.findFeed(id);
    await this.db.linkedInPostFeed.delete({ where: { id } });
  }

  async fetchNow(id: string) {
    await this.readFeed(await this.findFeed(id));
    return this.feedView(await this.findFeed(id));
  }

  /** The next feed that is due (every hour), in its owner's scope. false when none is waiting. */
  async step(): Promise<boolean> {
    const due = new Date(this.now().getTime() - FEED_EVERY_MS);
    const feeds = await this.db.linkedInPostFeed.findMany({ where: { enabled: true, OR: [{ lastFetchAt: null }, { lastFetchAt: { lte: due } }] }, orderBy: { lastFetchAt: "asc" }, take: 5 });
    for (const feed of feeds) {
      const owner = feed.ownerId && feed.ownerId !== "default" ? await this.db.adminUser.findUnique({ where: { id: feed.ownerId } }) : null;
      if (feed.ownerId && feed.ownerId !== "default" && owner?.status !== "active") continue;
      const scope = owner ? { userId: owner.id, ownerId: owner.id, customer: owner.role !== "super_admin" } : null;
      const run = () => this.readFeed(feed).catch(() => undefined);
      await (scope ? ownerScope.run(scope, run) : run());
      return true;
    }
    return false;
  }

  private async readFeed(feed: LinkedInPostFeed) {
    if (this.busy.has(feed.id)) return;
    this.busy.add(feed.id);
    let note: string;
    let added = 0;
    try {
      const doFetch = this.opts.fetch ?? fetch;
      const res = await doFetch(feed.rssUrl, { headers: { Accept: "application/atom+xml, application/xml, text/xml" }, signal: AbortSignal.timeout(20_000) });
      if (!res.ok) throw new Error(`Google answered HTTP ${res.status}`);
      const entries = parseAlertFeed(await res.text());
      const include = json<string[]>(feed.include, []);
      const exclude = json<string[]>(feed.exclude, []);
      let skipped = 0;
      for (const e of entries) {
        const check = passes(`${e.title} ${e.snippet}`, include, exclude);
        if (!check.ok) {
          skipped++;
          continue;
        }
        const r = await this.save({ url: e.url, source: "feed", feedId: feed.id, title: e.title, text: e.snippet, author: e.author, publishedAt: e.publishedAt, matched: check.matched });
        if (r.created) added++;
      }
      note = `${entries.length} in the feed, ${added} new${skipped ? `, ${skipped} left out by your words` : ""}`;
    } catch (err) {
      note = `Could not read the feed: ${err instanceof Error ? err.message : String(err)}`.slice(0, 300);
    } finally {
      this.busy.delete(feed.id);
    }
    await this.db.linkedInPostFeed.updateMany({ where: { id: feed.id }, data: { lastFetchAt: this.now(), lastNote: note, totalAdded: { increment: added } } });
  }
}
