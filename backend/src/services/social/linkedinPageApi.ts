// LinkedIn Community Management API (learn.microsoft.com/linkedin/marketing, checked 2026-11-29):
// the posts of a company page the user administers, and their comments, reactions and counts.
// Only builds requests and reads answers; nothing is stored here.

export const LINKEDIN_API_VERSION = "202611";
const BASE = "https://api.linkedin.com";

export class LinkedInPageError extends Error {
  constructor(
    message: string,
    /** HTTP status, 0 when LinkedIn could not be reached */
    readonly status: number,
  ) {
    super(message);
  }
}

export interface PageOrg {
  id: string;
  name: string;
}
export interface PagePost {
  urn: string;
  author: string;
  text: string;
  publishedAt: number | null;
}
export interface PageCounts {
  comments: number;
  reactions: number;
}
export interface PageComment {
  urn: string;
  actor: string;
  text: string;
  at: number | null;
  /** The thread LinkedIn names in the comment (needed to reply) */
  object: string;
  parent: string | null;
  replies: number;
  likes: number;
}
export interface PageReaction {
  actor: string;
  type: string;
  at: number | null;
}

type Json = Record<string, unknown>;
const enc = encodeURIComponent;
/** Inside List(…) and (entity:…) the brackets of a comment URN must be encoded too. */
const key = (urn: string) => enc(urn).replace(/\(/g, "%28").replace(/\)/g, "%29");
const str = (v: unknown) => (typeof v === "string" ? v : "");
const num = (v: unknown) => (typeof v === "number" && Number.isFinite(v) ? v : null);
const obj = (v: unknown) => (v && typeof v === "object" ? (v as Json) : {});
const list = (v: unknown) => (Array.isArray(v) ? (v as Json[]) : []);

/** Little Text Format of posts: "\(" → "(", "{hashtag|\#|Jobs}" → "#Jobs", "@[Name](urn:…)" → "Name". */
export function plainText(commentary: string): string {
  return commentary
    .replace(/\{hashtag\|\\?#\|([^}]*)\}/g, "#$1")
    .replace(/@\[([^\]]*)\]\([^)]*\)/g, "$1")
    .replace(/\\([|{}@[\]()<>#\\*_~])/g, "$1");
}

export class LinkedInPageApi {
  constructor(private readonly fetchImpl: typeof fetch = fetch) {}

  private async call(token: string, path: string, init: { method?: "GET" | "POST"; body?: unknown; finder?: boolean; unversioned?: boolean } = {}): Promise<Json> {
    let res: Response;
    try {
      const doFetch = this.fetchImpl;
      res = await doFetch(`${BASE}${path}`, {
        method: init.method ?? "GET",
        headers: {
          Authorization: `Bearer ${token}`,
          Accept: "application/json",
          "X-Restli-Protocol-Version": "2.0.0",
          ...(init.unversioned ? {} : { "Linkedin-Version": LINKEDIN_API_VERSION }),
          ...(init.finder ? { "X-RestLi-Method": "FINDER" } : {}),
          ...(init.body ? { "Content-Type": "application/json" } : {}),
        },
        ...(init.body ? { body: JSON.stringify(init.body) } : {}),
        signal: AbortSignal.timeout(20_000),
      });
    } catch {
      throw new LinkedInPageError("Could not reach LinkedIn. Try again in a minute.", 0);
    }
    const body = obj(await res.json().catch(() => null));
    if (!res.ok) throw new LinkedInPageError(`LinkedIn: ${str(body.message) || `HTTP ${res.status}`}`, res.status);
    return body;
  }

  /** Company pages the member administers. */
  async adminPages(token: string): Promise<PageOrg[]> {
    const acls = await this.call(token, "/rest/organizationAcls?q=roleAssignee&role=ADMINISTRATOR&state=APPROVED&count=100", { finder: true });
    const ids = [...new Set(list(acls.elements).map((e) => /^urn:li:organization:(\d+)$/.exec(str(e.organization) || str(e.organizationTarget))?.[1]))].filter((x): x is string => !!x);
    if (!ids.length) return [];
    const orgs = obj((await this.call(token, `/rest/organizations?ids=List(${ids.join(",")})`)).results);
    return ids.filter((id) => orgs[id]).map((id) => ({ id, name: str(obj(orgs[id]).localizedName) || "LinkedIn Page" }));
  }

  private post(e: Json): PagePost {
    return { urn: str(e.id), author: str(e.author), text: plainText(str(e.commentary)), publishedAt: num(e.publishedAt) ?? num(e.createdAt) };
  }

  async posts(token: string, orgId: string, start: number, count: number): Promise<{ posts: PagePost[]; more: boolean }> {
    const body = await this.call(token, `/rest/posts?author=${enc(`urn:li:organization:${orgId}`)}&q=author&start=${start}&count=${count}&sortBy=CREATED`, { finder: true });
    const all = list(body.elements);
    return {
      posts: all.filter((e) => str(e.id) && (!e.lifecycleState || e.lifecycleState === "PUBLISHED")).map((e) => this.post(e)),
      // A page can hold fewer than `count`; LinkedIn names the next one in its links.
      more: all.length === count || list(obj(body.paging).links).some((l) => l.rel === "next"),
    };
  }

  async getPost(token: string, urn: string): Promise<PagePost> {
    return this.post(await this.call(token, `/rest/posts/${enc(urn)}`));
  }

  /** Comment and reaction counts by post. */
  async counts(token: string, urns: string[]): Promise<Map<string, PageCounts>> {
    const out = new Map<string, PageCounts>();
    if (!urns.length) return out;
    const results = obj((await this.call(token, `/rest/socialMetadata?ids=List(${urns.map(key).join(",")})`)).results);
    for (const urn of urns) {
      const r = obj(results[urn] ?? results[enc(urn)]);
      const reactions = Object.values(obj(r.reactionSummaries)).reduce<number>((a, x) => a + (num(obj(x).count) ?? 0), 0);
      out.set(urn, { comments: num(obj(r.commentSummary).count) ?? 0, reactions });
    }
    return out;
  }

  /** Repost counts by post (posts without activity are left out by LinkedIn = 0). */
  async reposts(token: string, orgId: string, urns: string[]): Promise<Map<string, number>> {
    const out = new Map(urns.map((u) => [u, 0]));
    const ask = async (param: string, kind: string) => {
      const ids = urns.filter((u) => u.startsWith(`urn:li:${kind}:`)).map(key);
      if (!ids.length) return;
      const body = await this.call(token, `/rest/organizationalEntityShareStatistics?q=organizationalEntity&organizationalEntity=${enc(`urn:li:organization:${orgId}`)}&${param}=List(${ids.join(",")})`, { finder: true });
      for (const e of list(body.elements)) {
        const urn = str(e.share) || str(e.ugcPost);
        if (out.has(urn)) out.set(urn, num(obj(e.totalShareStatistics).shareCount) ?? 0);
      }
    };
    await ask("shares", "share");
    await ask("ugcPosts", "ugcPost");
    return out;
  }

  /** Comments on a post, or replies to a comment. */
  async comments(token: string, urn: string): Promise<PageComment[]> {
    const body = await this.call(token, `/rest/socialActions/${key(urn)}/comments?count=100`);
    return list(body.elements).map((c) => ({
      urn: str(c.commentUrn),
      actor: str(c.actor),
      text: str(obj(c.message).text),
      at: num(obj(c.created).time),
      object: str(c.object),
      parent: str(c.parentComment) || null,
      replies: num(obj(c.commentsSummary).aggregatedTotalComments) ?? 0,
      likes: num(obj(c.likesSummary).aggregatedTotalLikes) ?? 0,
    }));
  }

  async reactions(token: string, urn: string): Promise<PageReaction[]> {
    const body = await this.call(token, `/rest/reactions/(entity:${key(urn)})?q=entity&sort=(value:REVERSE_CHRONOLOGICAL)&count=100`, { finder: true });
    return list(body.elements).map((r) => ({ actor: str(obj(r.created).actor), type: str(r.reactionType), at: num(obj(r.created).time) }));
  }

  /** Names of members (only those whose privacy settings allow it). */
  async names(token: string, personUrns: string[]): Promise<Map<string, string>> {
    const ids = [...new Set(personUrns.map((u) => /^urn:li:person:([\w-]+)$/.exec(u)?.[1]))].filter((x): x is string => !!x).slice(0, 100);
    const out = new Map<string, string>();
    for (let i = 0; i < ids.length; i += 50) {
      const chunk = ids.slice(i, i + 50).map((id) => `(id:${id})`);
      const results = obj((await this.call(token, `/v2/people?ids=List(${chunk.join(",")})`, { unversioned: true })).results);
      for (const p of Object.values(results).map(obj)) {
        const name = [str(p.localizedFirstName), str(p.localizedLastName)].filter(Boolean).join(" ");
        if (name) out.set(`urn:li:person:${str(p.id)}`, name);
      }
    }
    return out;
  }

  /** Comments as the page: on a post, or as a reply under a comment. */
  async reply(token: string, orgId: string, postUrn: string, text: string, under: { urn: string; object: string } | null): Promise<void> {
    await this.call(token, `/rest/socialActions/${key(under?.urn ?? postUrn)}/comments`, {
      method: "POST",
      body: { actor: `urn:li:organization:${orgId}`, object: under?.object || postUrn, message: { text }, ...(under ? { parentComment: under.urn } : {}) },
    });
  }
}
