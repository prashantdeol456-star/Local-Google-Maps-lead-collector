import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { emailsIn, hashtagsIn, parseAlertFeed, passes, phonesIn, postUrl } from "../src/services/linkedin/postRadar.js";
import type { ReplyWriter } from "../src/services/inbox/replyWriter.js";
import { createTestApp } from "./helpers.js";

// LinkedIn Posts: posts from a (made-up) Google Alerts feed or added by hand, filters, the AI draft
// and the numbers written in pasted comments. Nothing here talks to LinkedIn.

const FEED_URL = "https://www.google.com/alerts/feeds/12345678901234567890/98765432109876543210";
const wrap = (url: string) => `https://www.google.com/url?rct=j&amp;sa=t&amp;url=${encodeURIComponent(url)}&amp;ct=ga&amp;cd=abc`;
const entry = (title: string, url: string, snippet: string, at: string) =>
  `<entry><id>x</id><title type="html">${title}</title><link href="${wrap(url)}"/><published>${at}</published><content type="html">${snippet}</content></entry>`;
const feedXml = `<?xml version="1.0"?><feed>${[
  entry("Ravi Kumar on LinkedIn: &lt;b&gt;Looking&lt;/b&gt; for a website developer", "https://in.linkedin.com/posts/ravi-kumar_website-activity-7000000000000000001-AbCd?utm_source=share", "We need &lt;b&gt;website development&lt;/b&gt; for our shop #Noida #WebDev", "2026-12-09T10:00:00Z"),
  entry("Asha on LinkedIn: Hiring a sales manager", "https://www.linkedin.com/posts/asha_hiring-activity-7000000000000000002-XyZw", "We are hiring a sales manager in Delhi", "2026-12-09T09:00:00Z"),
  entry("Blog about websites", "https://example.com/blog", "website development tips", "2026-12-09T08:00:00Z"),
  entry("Meera on LinkedIn: Need website development, not a job", "https://www.linkedin.com/feed/update/urn:li:activity:7000000000000000003/", "Need website development urgently. Freelance only, no agency please", "2026-12-08T09:00:00Z"),
].join("")}</feed>`;
let feedCalls = 0;
const fakeFeed = (async (input: string | URL | Request) => {
  feedCalls++;
  expect(String(input)).toBe(FEED_URL);
  return new Response(feedXml, { status: 200, headers: { "Content-Type": "application/atom+xml" } });
}) as typeof fetch;

const asked: string[] = [];
const fakeWriter: ReplyWriter = {
  model: "fake",
  async write(c) {
    const text = c.messages[0]!.text;
    asked.push(text.includes("PUBLIC COMMENT") ? "comment" : "message");
    return { intent: "lead", summary: "", language: "English", should_reply: true, reply: text.includes("PUBLIC COMMENT") ? "We build websites for shops: happy to help." : "Hi, saw your post. Can we talk for 10 minutes?", confidence: 0.9, needs_human: false, reason: "" };
  },
};

describe("reading text", () => {
  it("cleans post links", () => {
    expect(postUrl("https://in.linkedin.com/posts/ravi-kumar_x-activity-70001-AbCd?utm_source=share&utm_medium=member_desktop")).toBe("https://www.linkedin.com/posts/ravi-kumar_x-activity-70001-AbCd");
    expect(postUrl("linkedin.com/feed/update/urn:li:activity:7000000000000000003/")).toBe("https://www.linkedin.com/feed/update/urn:li:activity:7000000000000000003");
    expect(postUrl("https://www.linkedin.com/in/ravi")).toBeNull();
    expect(postUrl("https://evil.com/posts/linkedin.com/x")).toBeNull();
    expect(postUrl("not a link")).toBeNull();
  });

  it("finds numbers, emails and hashtags in text", () => {
    const t = "Interested! Call 98765 43210\nmy no +91-98111-22233 or 09876543211\nreach me: Ravi@Shop.in\nratio 1234567890123 or 5000000\n+44 20 7946 0958 #Noida #WebDev #noida";
    expect(phonesIn(t).map((p) => p.value)).toEqual(["+919876543210", "+919811122233", "+919876543211", "+442079460958"]);
    expect(phonesIn(t)[0]!.line).toBe("Interested! Call 98765 43210");
    expect(emailsIn(t).map((e) => e.value)).toEqual(["ravi@shop.in"]);
    expect(hashtagsIn(t)).toEqual(["#noida", "#webdev"]);
  });

  it("reads a Google Alerts feed and applies the words", () => {
    const entries = parseAlertFeed(feedXml);
    expect(entries.map((e) => e.url)).toEqual([
      "https://www.linkedin.com/posts/ravi-kumar_website-activity-7000000000000000001-AbCd",
      "https://www.linkedin.com/posts/asha_hiring-activity-7000000000000000002-XyZw",
      "https://www.linkedin.com/feed/update/urn:li:activity:7000000000000000003",
    ]);
    expect(entries[0]).toMatchObject({ author: "Ravi Kumar", title: "Ravi Kumar on LinkedIn: Looking for a website developer", snippet: "We need website development for our shop #Noida #WebDev" });
    expect(passes("Need Website Development", ["website development"], ["agency"])).toEqual({ ok: true, matched: ["website development"] });
    expect(passes("website development, no agency", ["website development"], ["agency"]).ok).toBe(false);
    expect(passes("anything", [], []).ok).toBe(true);
    expect(passes("sales manager", ["website"], []).ok).toBe(false);
  });
});

describe("LinkedIn Posts", () => {
  let t: Awaited<ReturnType<typeof createTestApp>>;
  let superAuth: { authorization: string };
  beforeAll(async () => {
    t = await createTestApp({ loginRateLimitPerMinute: 1000 }, { postFeedFetch: fakeFeed, replyWriter: fakeWriter });
    superAuth = { authorization: `Bearer ${(await t.app.inject({ method: "POST", url: "/api/auth/token", payload: { email: t.credentials.email, password: t.credentials.password } })).json().token}` };
  });
  afterAll(async () => {
    await t.close();
  });

  async function customer(name: string) {
    await t.app.inject({ method: "POST", url: "/api/auth/register", payload: { email: `${name}@shop.in`, phone: "9876543210", username: name, password: `${name}-password-1` } });
    const id = ((await t.app.inject({ method: "GET", url: `/api/users?q=${name}`, headers: superAuth })).json().items[0] as { id: string }).id;
    await t.app.inject({ method: "POST", url: `/api/users/${id}/approve`, headers: superAuth });
    const res = await t.app.inject({ method: "POST", url: "/api/auth/login", payload: { email: name, password: `${name}-password-1` } });
    const c = res.cookies.find((x) => x.name === "mlc_session")!;
    return (method: "GET" | "POST" | "PUT" | "DELETE", url: string, payload?: object) => t.app.inject({ method, url, headers: { cookie: `${c.name}=${c.value}` }, ...(payload ? { payload } : {}) });
  }

  it("collects posts from a feed by the user's words, once", async () => {
    const req = await customer("pr_a");
    expect((await req("POST", "/api/linkedin-post-feeds", { name: "x", rssUrl: "https://evil.com/alerts/feeds/1/2" })).statusCode).toBe(400);
    const feed = (await req("POST", "/api/linkedin-post-feeds", { name: "Website development", rssUrl: FEED_URL, include: ["Website Development"], exclude: ["agency"] })).json();
    expect(feed).toMatchObject({ include: ["website development"], exclude: ["agency"], enabled: true });
    const ran = (await req("POST", `/api/linkedin-post-feeds/${feed.id}/fetch`)).json();
    expect(ran).toMatchObject({ totalAdded: 1 });
    expect(ran.lastNote).toMatch(/3 in the feed, 1 new, 2 left out/);
    const list = (await req("GET", "/api/linkedin-posts")).json();
    expect(list.items).toHaveLength(1);
    expect(list.items[0]).toMatchObject({ author: "Ravi Kumar", source: "feed", status: "new", hashtags: ["#noida", "#webdev"], matched: ["website development"] });
    // Again: nothing new.
    expect((await req("POST", `/api/linkedin-post-feeds/${feed.id}/fetch`)).json().totalAdded).toBe(1);
    expect((await req("GET", "/api/linkedin-posts")).json().total).toBe(1);

    // The worker reads feeds that are due, and not again within the hour.
    const calls = feedCalls;
    await t.db.linkedInPostFeed.update({ where: { id: feed.id }, data: { lastFetchAt: new Date(Date.now() - 2 * 3600_000) } });
    expect(await t.app.postRadar.step()).toBe(true);
    expect(feedCalls).toBe(calls + 1);
    expect(await t.app.postRadar.step()).toBe(false);
  });

  it("adds posts by hand, finds numbers in pasted comments and filters", async () => {
    const req = await customer("pr_b");
    expect((await req("POST", "/api/linkedin-posts", { url: "https://www.linkedin.com/in/ravi" })).statusCode).toBe(400);
    const links = (await req("POST", "/api/linkedin-posts/links", { urls: ["https://www.linkedin.com/posts/a_one-activity-1-Zz", "linkedin.com/posts/a_one-activity-1-Zz?utm=1", "https://google.com/x"] })).json();
    expect(links).toEqual({ added: 1, known: 1, bad: ["https://google.com/x"] });
    const added = await req("POST", "/api/linkedin-posts", {
      url: "https://www.linkedin.com/posts/b_two-activity-2-Yy",
      author: "Neha",
      text: "Looking for an IT company for our clinic website #Healthcare",
      commentsText: "Rahul Sen: we can help, call 98765 43210\nAsha: interested, mail me asha@clinic.in\nVikram: great post",
    });
    expect(added.statusCode).toBe(201);
    expect(added.json().post).toMatchObject({ hashtags: ["#healthcare"], phones: [{ value: "+919876543210", line: "Rahul Sen: we can help, call 98765 43210" }], emails: [{ value: "asha@clinic.in" }] });

    expect((await req("GET", "/api/linkedin-posts?hasPhone=true")).json().total).toBe(1);
    expect((await req("GET", "/api/linkedin-posts?q=clinic")).json().total).toBe(1);
    expect((await req("GET", "/api/linkedin-posts?hashtag=healthcare")).json().total).toBe(1);
    expect((await req("GET", "/api/linkedin-posts?hashtag=%23healthcare&source=manual&status=new")).json().total).toBe(1);
    expect((await req("GET", "/api/linkedin-posts?status=replied")).json().total).toBe(0);

    const id = added.json().post.id;
    expect((await req("PUT", `/api/linkedin-posts/${id}`, { status: "contacted", note: "Called Rahul" })).json()).toMatchObject({ status: "contacted", note: "Called Rahul" });
    const edited = (await req("PUT", `/api/linkedin-posts/${id}`, { commentsText: "No comments yet" })).json();
    expect(edited.phones).toEqual([]);
    expect((await req("GET", "/api/linkedin-posts")).json().counts).toMatchObject({ new: 1, contacted: 1 });
  });

  it("writes a comment and a message, only for the owner", async () => {
    const a = await customer("pr_c");
    const b = await customer("pr_d");
    const post = (await a("POST", "/api/linkedin-posts", { url: "https://www.linkedin.com/posts/c_three-activity-3-Xx", author: "Ravi", text: "We need a website developer for our shop in Noida, any suggestions?" })).json().post;
    asked.length = 0;
    const drafted = (await a("POST", `/api/linkedin-posts/${post.id}/draft`)).json();
    expect(drafted).toMatchObject({ aiComment: "We build websites for shops: happy to help.", aiDm: "Hi, saw your post. Can we talk for 10 minutes?" });
    expect(asked).toEqual(["comment", "message"]);
    expect((await b("POST", `/api/linkedin-posts/${post.id}/draft`)).statusCode).toBe(404);
    expect((await b("DELETE", `/api/linkedin-posts/${post.id}`)).statusCode).toBe(404);
    expect((await b("GET", "/api/linkedin-posts")).json().total).toBe(0);
    const empty = (await a("POST", "/api/linkedin-posts", { url: "https://www.linkedin.com/posts/d_four-activity-4-Ww" })).json().post;
    expect((await a("POST", `/api/linkedin-posts/${empty.id}/draft`)).json().error.message).toMatch(/Paste the text/);
    expect((await a("DELETE", `/api/linkedin-posts/${post.id}`)).statusCode).toBe(200);
  });
});

describe("service access", () => {
  it("belongs to the LinkedIn service", async () => {
    const { serviceForRoute } = await import("../src/services/auth/serviceAccess.js");
    expect(serviceForRoute("/api/linkedin-posts")).toBe("linkedin");
    expect(serviceForRoute("/api/linkedin-posts/:id/draft")).toBe("linkedin");
    expect(serviceForRoute("/api/linkedin-post-feeds/:id")).toBe("linkedin");
  });
});
