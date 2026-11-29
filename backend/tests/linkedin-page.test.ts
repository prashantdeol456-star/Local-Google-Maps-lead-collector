import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { plainText } from "../src/services/social/linkedinPageApi.js";
import { createTestApp } from "./helpers.js";

// LinkedIn Page: live view of the user's own company page and replies. LinkedIn's terms: nothing
// about members is stored, exported or turned into leads, and only the connecting user sees it.

const json = (body: unknown, status = 200) => new Response(JSON.stringify(body), { status, headers: { "Content-Type": "application/json" } });
const calls: { url: string; method: string; headers: Headers; body: unknown }[] = [];
const POST_URN = "urn:li:share:7001234567890";
const ACTIVITY = "urn:li:activity:7001234567891";
const C1 = `urn:li:comment:(${ACTIVITY},111)`;
const R1 = `urn:li:comment:(${ACTIVITY},222)`;
let failWith: number | null = null;

const fakeLinkedIn = (async (input: string | URL | Request, init?: RequestInit) => {
  const url = typeof input === "string" ? input : input instanceof URL ? input.href : input.url;
  calls.push({ url, method: init?.method ?? "GET", headers: new Headers(init?.headers), body: init?.body ? String(init.body) : null });
  if (url === "https://www.linkedin.com/oauth/v2/accessToken") return json({ access_token: "PAGE_TOKEN", expires_in: 5_184_000 });
  const path = url.replace("https://api.linkedin.com", "");
  if (path.startsWith("/rest/organizationAcls?")) return json({ elements: [{ role: "ADMINISTRATOR", state: "APPROVED", organization: "urn:li:organization:5515715" }, { organization: "urn:li:organizationBrand:9" }] });
  if (path.startsWith("/rest/organizations?ids=List(5515715)")) return json({ results: { "5515715": { localizedName: "Acme Infotech" } } });
  if (failWith) return json({ message: "nope" }, failWith);
  if (path.startsWith("/rest/posts?")) return json({ elements: [{ id: POST_URN, author: "urn:li:organization:5515715", commentary: "We are hiring \\(Noida\\) {hashtag|\\#|jobs}", publishedAt: 1764000000000, lifecycleState: "PUBLISHED" }], paging: { links: [] } });
  if (path === `/rest/posts/${encodeURIComponent(POST_URN)}`) return json({ id: POST_URN, author: "urn:li:organization:5515715" });
  if (path.startsWith("/rest/posts/")) return json({ id: "urn:li:share:99999", author: "urn:li:organization:1" });
  if (path.startsWith("/rest/socialMetadata?")) return json({ results: { [POST_URN]: { commentSummary: { count: 2 }, reactionSummaries: { LIKE: { count: 3 }, PRAISE: { count: 1 } } } } });
  if (path.startsWith("/rest/organizationalEntityShareStatistics")) return json({ elements: [{ share: POST_URN, totalShareStatistics: { shareCount: 5 } }] });
  if (path.startsWith("/rest/reactions/")) return json({ elements: [{ created: { actor: "urn:li:person:abc", time: 1764000100000 }, reactionType: "PRAISE" }] });
  if (path.startsWith("/v2/people?")) return json({ results: { "(id:abc)": { id: "abc", localizedFirstName: "Secretname", localizedLastName: "Verma" } } });
  if (path.startsWith("/rest/socialActions/") && init?.method === "POST") return json({ id: "333" }, 201);
  if (path.startsWith(`/rest/socialActions/${encodeURIComponent(POST_URN)}/comments`)) {
    return json({ elements: [{ actor: "urn:li:person:abc", commentUrn: C1, message: { text: "Secretcomment: what is the price?" }, created: { time: 1764000200000 }, object: ACTIVITY, commentsSummary: { aggregatedTotalComments: 1 } }] });
  }
  if (path.includes("/comments")) return json({ elements: [{ actor: "urn:li:organization:5515715", commentUrn: R1, message: { text: "Thanks!" }, created: { time: 1764000300000 }, object: ACTIVITY, parentComment: C1 }] });
  return json({ message: `unexpected ${url}` }, 500);
}) as typeof fetch;

let t: Awaited<ReturnType<typeof createTestApp>>;
let superCookie: string;
let superAuth: { authorization: string };

async function customer(name: string) {
  await t.app.inject({ method: "POST", url: "/api/auth/register", payload: { email: `${name}@shop.in`, phone: "9876543210", username: name, password: `${name}-password-1` } });
  const id = ((await t.app.inject({ method: "GET", url: `/api/users?q=${name}`, headers: superAuth })).json().items[0] as { id: string }).id;
  await t.app.inject({ method: "POST", url: `/api/users/${id}/approve`, headers: superAuth });
  const res = await t.app.inject({ method: "POST", url: "/api/auth/login", payload: { email: name, password: `${name}-password-1` } });
  const c = res.cookies.find((x) => x.name === "mlc_session")!;
  return { id, cookie: `${c.name}=${c.value}` };
}
const call = (cookie: string, method: "GET" | "POST", url: string, payload?: object) => t.app.inject({ method, url, headers: { cookie }, ...(payload ? { payload } : {}) });

beforeAll(async () => {
  t = await createTestApp(
    {
      loginRateLimitPerMinute: 1000,
      social: { meta: null, linkedin: null, linkedinPage: { clientId: "page-client", clientSecret: "page-secret", scopes: ["rw_organization_admin", "r_organization_social_feed"] }, redirectBaseUrl: "http://localhost:3000" },
    },
    { socialFetch: fakeLinkedIn },
  );
  superAuth = { authorization: `Bearer ${(await t.app.inject({ method: "POST", url: "/api/auth/token", payload: { email: t.credentials.email, password: t.credentials.password } })).json().token}` };
  const login = await t.app.inject({ method: "POST", url: "/api/auth/login", payload: { email: t.credentials.email, password: t.credentials.password } });
  superCookie = String(login.headers["set-cookie"]).split(";")[0]!;
});
afterAll(async () => {
  await t.close();
});

describe("LinkedIn page", () => {
  it("connects, shows posts, comments and reactions live, and replies as the page", async () => {
    const a = await customer("lp_a");
    const url = new URL((await call(a.cookie, "POST", "/api/social/connect/linkedin_page")).json().url);
    expect(url.searchParams.get("client_id")).toBe("page-client");
    expect(url.searchParams.get("redirect_uri")).toBe("http://localhost:3000/api/oauth/callback/linkedin_page");
    const back = await t.app.inject({ method: "GET", url: `/api/oauth/callback/linkedin_page?code=OK&state=${url.searchParams.get("state")}` });
    expect(back.headers.location).toBe("/admin/social?connected=1&provider=linkedin_page");

    const { items } = (await call(a.cookie, "GET", "/api/social/linkedin-page")).json();
    expect(items).toMatchObject([{ name: "Acme Infotech", status: "connected" }]);
    expect((new Date(items[0].tokenExpiresAt).getTime() - Date.now()) / 86_400_000).toBeLessThan(56);
    const base = `/api/social/linkedin-page/${items[0].id}`;

    const posts = await call(a.cookie, "GET", `${base}/posts`);
    expect(posts.statusCode, posts.body).toBe(200);
    expect(posts.headers["cache-control"]).toBe("no-store");
    expect(posts.json()).toMatchObject({ page: 1, more: false, items: [{ urn: POST_URN, text: "We are hiring (Noida) #jobs", comments: 2, reactions: 4, reposts: 5 }] });
    const req = calls.find((c) => c.url.includes("/rest/posts?"))!;
    expect(req.headers.get("authorization")).toBe("Bearer PAGE_TOKEN");
    expect(req.headers.get("linkedin-version")).toMatch(/^\d{6}$/);

    const q = `urn=${encodeURIComponent(POST_URN)}`;
    const detail = (await call(a.cookie, "GET", `${base}/post?${q}`)).json();
    expect(detail.comments).toMatchObject([
      { urn: C1, text: "Secretcomment: what is the price?", by: { name: "Secretname Verma", kind: "member" }, parent: null },
      { urn: R1, by: { name: "Your page", kind: "page" }, parent: C1 },
    ]);
    expect(detail.reactions).toMatchObject([{ type: "PRAISE", by: { name: "Secretname Verma" } }]);
    expect(JSON.stringify(detail)).not.toContain("urn:li:person");

    // Shown again without new requests, until refreshed.
    const before = calls.length;
    await call(a.cookie, "GET", `${base}/post?${q}`);
    expect(calls.length).toBe(before);
    await call(a.cookie, "GET", `${base}/post?${q}&refresh=1`);
    expect(calls.length).toBeGreaterThan(before);

    // A reply to a reply goes under the first comment, as the page.
    expect((await call(a.cookie, "POST", `${base}/reply`, { urn: POST_URN, text: "  Please check your messages  ", commentUrn: R1 })).json()).toEqual({ ok: true });
    const sent = calls.filter((c) => c.method === "POST" && c.url.includes("/rest/socialActions/")).at(-1)!;
    expect(JSON.parse(String(sent.body))).toEqual({ actor: "urn:li:organization:5515715", object: ACTIVITY, message: { text: "Please check your messages" }, parentComment: C1 });
    expect(sent.url).toContain("%28urn%3Ali%3Aactivity");
    expect((await call(a.cookie, "POST", `${base}/reply`, { urn: POST_URN, text: "x", commentUrn: "urn:li:comment:(urn:li:activity:1,1)" })).statusCode).toBe(404);
    expect((await call(a.cookie, "POST", `${base}/reply`, { urn: POST_URN, text: "   " })).statusCode).toBe(400);

    // Only posts of the own page.
    expect((await call(a.cookie, "GET", `${base}/post?urn=urn:li:share:99999`)).statusCode).toBe(404);
    expect((await call(a.cookie, "GET", `${base}/post?urn=../../me`)).statusCode).toBe(400);

    failWith = 429;
    expect((await call(a.cookie, "GET", `${base}/posts?refresh=1`)).json().error.message).toMatch(/limit/);
    failWith = 403;
    expect((await call(a.cookie, "GET", `${base}/posts?refresh=1`)).json().error.message).toMatch(/Community Management/);
    failWith = null;

    // Nothing about members is stored, and the log does not keep the page's name.
    const stored = JSON.stringify([await t.db.socialAccount.findMany(), await t.db.agentLog.findMany(), await t.db.socialPerson.findMany(), await t.db.socialPost.findMany(), await t.db.socialEngagement.findMany(), await t.db.outreachContact.findMany(), await t.db.linkedInLead.findMany(), await t.db.lead.findMany()]);
    expect(stored).not.toContain("Secretname");
    expect(stored).not.toContain("Secretcomment");
    expect(stored).not.toContain("PAGE_TOKEN");
    expect(JSON.stringify(await t.db.agentLog.findMany())).not.toContain("Acme Infotech");
    expect(await t.db.socialPerson.count()).toBe(0);
  });

  it("is only for the person who connected the page, in the admin panel", async () => {
    const account = (await t.db.socialAccount.findFirst({ where: { platform: "linkedin_page" } }))!;
    const b = await customer("lp_b");
    const base = `/api/social/linkedin-page/${account.id}`;
    expect((await call(b.cookie, "GET", "/api/social/linkedin-page")).json().items).toEqual([]);
    expect((await call(b.cookie, "GET", `${base}/posts`)).statusCode).toBe(404);
    expect((await call(superCookie, "GET", `${base}/posts`)).statusCode).toBe(404);
    expect((await call(superCookie, "GET", "/api/social/linkedin-page")).json().items).toEqual([]);
    expect((await t.app.inject({ method: "GET", url: `${base}/posts`, headers: superAuth })).statusCode).toBe(403);
  });

  it("forgets the page's name when the login ended", async () => {
    await t.db.socialAccount.updateMany({ where: { platform: "linkedin_page" }, data: { tokenExpiresAt: new Date(Date.now() - 1000) } });
    await t.app.maintenance.run();
    expect((await t.db.socialAccount.findFirst({ where: { platform: "linkedin_page" } }))!.name).toBe("LinkedIn Page");
  });

  it("turns LinkedIn's post markup into plain text", () => {
    expect(plainText("Hi @[Asha](urn:li:person:x) \\#1 {hashtag|\\#|sale} \\(50%\\)")).toBe("Hi Asha #1 #sale (50%)");
  });
});
