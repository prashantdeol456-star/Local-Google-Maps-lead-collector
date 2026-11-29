import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { createTestApp } from "./helpers.js";

// SignalHire by LinkedIn profile link: business contacts only, within the user's credits, alone or
// after Apollo. All keys here are made up.

const json = (body: unknown, status = 200, headers: Record<string, string> = {}) => new Response(JSON.stringify(body), { status, headers: { "Content-Type": "application/json", ...headers } });
const calls: { path: string; key: string | null; body: { items?: string[]; withoutWaterfall?: boolean } | null }[] = [];
let credits = 50;

const fakeSignalHire = (async (input: string | URL | Request, init?: RequestInit) => {
  const url = new URL(String(input));
  const key = new Headers(init?.headers).get("apikey");
  const body = init?.body ? JSON.parse(String(init.body)) : null;
  calls.push({ path: url.pathname, key, body });
  if (key?.startsWith("999.")) return json({ error: "Authentication failed" }, 401);
  if (url.pathname.endsWith("/credits")) return json({ credits });
  const item: string = body.items[0];
  const slug = item.slice(item.lastIndexOf("/") + 1);
  if (slug === "nobody") return json([{ item, status: "failed" }], 200, { "X-Credits-Left": String(credits) });
  if (slug === "queued") return json({ requestId: 5 }, 201);
  credits -= 1;
  return json(
    [
      {
        item,
        status: "success",
        candidate: {
          uid: `u-${slug}`,
          fullName: "Ravi Kumar",
          headLine: "Purchase Head at Nimbus Retail",
          locations: [{ name: "Noida, Uttar Pradesh, India" }],
          dob: "1980-01-01",
          addresses: ["12 Private Lane"],
          contacts: [
            { type: "email", value: "ravi.private@gmail.com", rating: 100, subType: "personal" },
            { type: "email", value: "hidden@yahoo.in", rating: 100, subType: null },
            { type: "email", value: "Ravi@nimbus.example.in", rating: 70, subType: "work" },
            { type: "phone", value: "+91 99999 11111", rating: 100, subType: "mobile" },
            { type: "phone", value: "+91 98888 22222", rating: 100, subType: null },
            { type: "phone", value: "+91 120 400 0000", rating: 100, subType: "work_phone" },
            { type: "whatsapp", value: "+91 97777 33333", rating: 100, subType: null },
          ],
          social: [{ type: "li", link: slug === "wrong-link" ? "https://www.linkedin.com/in/other" : item }],
          experience: [
            { position: "Buyer", company: "Old Mart", current: false, started: "2018-01-01T00:00:00+00:00", ended: "2021-03-01T00:00:00+00:00", website: "n/a" },
            { position: "Purchase Head", company: "Nimbus Retail", current: true, started: "2021-04-01T00:00:00+00:00", ended: null, website: "http://www.nimbus.example.in/", industry: "Retail", staffCount: 120 },
          ],
        },
      },
    ],
    200,
    { "X-Credits-Left": String(credits) },
  );
}) as typeof fetch;

// Apollo knows "with-email" (with email) and "no-email" (without), nobody else.
const apolloCalls: string[] = [];
const fakeApollo = (async (input: string | URL | Request) => {
  const url = new URL(String(input));
  if (url.pathname.endsWith("/credit_usage_stats")) return json({ credit_usage_stats: { lead_credit: { limit: 100, consumed: 0, left_over: 100 } } });
  const li = url.searchParams.get("linkedin_url")!;
  apolloCalls.push(li);
  const slug = li.slice(li.lastIndexOf("/") + 1);
  if (slug !== "with-email" && slug !== "no-email") return json({ person: null });
  return json({ person: { id: `a-${slug}`, name: "Apollo Person", title: "Manager", email: slug === "with-email" ? "person@apollo.example.in" : null, linkedin_url: li, match_confidence: "high", organization: { name: "Acme" } } });
}) as typeof fetch;

let t: Awaited<ReturnType<typeof createTestApp>>;
let superAuth: { authorization: string };
const link = (slug: string) => `https://www.linkedin.com/in/${slug}`;

async function customer(name: string) {
  await t.app.inject({ method: "POST", url: "/api/auth/register", payload: { email: `${name}@shop.in`, phone: "9876543210", username: name, password: `${name}-password-1` } });
  const id = ((await t.app.inject({ method: "GET", url: `/api/users?q=${name}`, headers: superAuth })).json().items[0] as { id: string }).id;
  await t.app.inject({ method: "POST", url: `/api/users/${id}/approve`, headers: superAuth });
  const res = await t.app.inject({ method: "POST", url: "/api/auth/login", payload: { email: name, password: `${name}-password-1` } });
  const c = res.cookies.find((x) => x.name === "mlc_session")!;
  return (method: "GET" | "POST" | "PUT", url: string, payload?: object) => t.app.inject({ method, url, headers: { cookie: `${c.name}=${c.value}` }, ...(payload ? { payload } : {}) });
}
const searches = () => calls.filter((c) => c.path.endsWith("/candidate/search")).length;
const statuses = (res: { json(): { items: { status: string }[] } }) => res.json().items.map((i) => i.status);

beforeAll(async () => {
  t = await createTestApp({ loginRateLimitPerMinute: 1000 }, { signalhireFetch: fakeSignalHire, apolloFetch: fakeApollo });
  superAuth = { authorization: `Bearer ${(await t.app.inject({ method: "POST", url: "/api/auth/token", payload: { email: t.credentials.email, password: t.credentials.password } })).json().token}` };
});
afterAll(async () => {
  await t.close();
});

describe("SignalHire by profile link", () => {
  it("keeps only business contacts and never pays twice", async () => {
    credits = 50;
    const req = await customer("sh_a");
    expect((await req("POST", "/api/linkedin/profile-lookup", { links: [link("ravi-kumar")], source: "signalhire" })).json().error.message).toMatch(/SignalHire API key/);
    expect((await req("PUT", "/api/enrich/signalhire/key", { key: "999.badbadbadbadbadbad" })).json().error.message).toMatch(/does not accept/);
    expect((await req("PUT", "/api/enrich/signalhire/key", { key: "short" })).statusCode).toBe(400);
    const saved = await req("PUT", "/api/enrich/signalhire/key", { key: "100.MadeUpKeyForTests1234" });
    expect(saved.json()).toMatchObject({ configured: true, keyHint: "…1234", credits: { left: 50, held: 0, margin: 5 } });
    expect(saved.body).not.toContain("MadeUpKey");

    const before = searches();
    const res = await req("POST", "/api/linkedin/profile-lookup", { links: [link("ravi-kumar"), link("nobody"), link("wrong-link"), link("queued")], tag: "Buyers", source: "signalhire" });
    expect(statuses(res), res.body).toEqual(["new", "not_found", "mismatch", "failed"]);
    expect(res.json().items[0]).toMatchObject({ provider: "signalhire", person: { name: "Ravi Kumar", title: "Purchase Head", company: "Nimbus Retail", email: "ravi@nimbus.example.in", phones: ["+91 120 400 0000"] } });
    expect(calls.at(-1)!.body).toEqual({ items: [link("queued")], withoutWaterfall: true });
    expect(calls.at(-1)!.key).toBe("100.MadeUpKeyForTests1234");
    expect(res.json().signalhireCreditsLeft).toBe(48);

    const lead = (await req("GET", "/api/linkedin/leads?source=signalhire")).json().items[0];
    expect(lead).toMatchObject({ name: "Ravi Kumar", headline: "Purchase Head at Nimbus Retail", location: "Noida, Uttar Pradesh, India", emails: ["ravi@nimbus.example.in"], phones: ["+91 120 400 0000"], tag: "Buyers" });

    // Personal email, mobile, messenger, birthday and address are nowhere: not shown, not stored.
    const everything = res.body + JSON.stringify([await t.db.enrichLookup.findMany(), await t.db.linkedInLead.findMany()]);
    for (const secret of ["ravi.private", "hidden@yahoo", "99999", "98888", "97777", "1980", "Private Lane"]) expect(everything).not.toContain(secret);

    // Again: from the ledger (the one that failed is asked again).
    const again = await req("POST", "/api/linkedin/profile-lookup", { links: [link("ravi-kumar"), link("nobody")], source: "signalhire" });
    expect(again.json().items.map((i: { cached: boolean }) => i.cached)).toEqual([true, true]);
    expect(searches() - before).toBe(4);
  });

  it("asks SignalHire only for the people Apollo has no email for", async () => {
    credits = 50;
    const req = await customer("sh_b");
    await req("PUT", "/api/enrich/signalhire/key", { key: "100.MadeUpKeyForTests5678" });
    await req("PUT", "/api/enrich/apollo/key", { key: "APOLLOKEY123456789abcd" });
    const before = searches();
    const res = await req("POST", "/api/linkedin/profile-lookup", { links: [link("with-email"), link("no-email"), link("only-sh"), link("nobody")], source: "both" });
    expect(statuses(res), res.body).toEqual(["new", "new", "new", "not_found"]);
    expect(res.json().items.map((i: { provider: string }) => i.provider)).toEqual(["apollo", "signalhire", "signalhire", "apollo"]);
    expect(searches() - before).toBe(3);
    // The lead Apollo made gets the email and phone SignalHire has; its name stays.
    const lead = (await req("GET", "/api/linkedin/leads?q=Apollo")).json().items.find((l: { profileUrl: string }) => l.profileUrl === link("no-email"));
    expect(lead).toMatchObject({ name: "Apollo Person", emails: ["ravi@nimbus.example.in"], phones: ["+91 120 400 0000"] });
    // The default (and LinkedIn Helper) asks Apollo only.
    const mid = searches();
    await req("POST", "/api/linkedin/profile-lookup", { links: [link("someone-else")] });
    expect(searches()).toBe(mid);
  });

  it("works with both when only SignalHire has a key, and stops at the credit margin", async () => {
    const req = await customer("sh_c");
    credits = 2;
    await req("PUT", "/api/enrich/signalhire/key", { key: "100.MadeUpKeyForTests9999" });
    const asked = apolloCalls.length;
    const res = await req("POST", "/api/linkedin/profile-lookup", { links: [link("one"), link("two")], source: "both" });
    expect(statuses(res), res.body).toEqual(["new", "blocked"]);
    expect(apolloCalls.length).toBe(asked);
    expect(credits).toBe(1);
  });
});
