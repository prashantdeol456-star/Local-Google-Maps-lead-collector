import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { createTestApp } from "./helpers.js";

// Prospeo (LinkedIn profile link) and Skrapp (third email finder): business contacts only, within
// the user's credits. All keys here are made up.

const json = (body: unknown, status = 200) => new Response(JSON.stringify(body), { status, headers: { "Content-Type": "application/json" } });
const GOOD = "made_up_key_for_tests_1234";
const BAD = "made_up_bad_key_for_tests_1";

let prospeoCredits = 50;
const prospeoCalls: { path: string; body: unknown }[] = [];
const fakeProspeo = (async (input: string | URL | Request, init?: RequestInit) => {
  const url = new URL(String(input));
  const body = init?.body ? JSON.parse(String(init.body)) : null;
  prospeoCalls.push({ path: url.pathname, body });
  if (new Headers(init?.headers).get("x-key") !== GOOD) return json({ error: true, error_code: "INVALID_API_KEY" }, 401);
  if (url.pathname === "/account-information") return json({ error: false, response: { remaining_credits: prospeoCredits, used_credits: 0, next_quota_renewal_days: 12 } });
  const li: string = body.data.linkedin_url;
  const slug = li.slice(li.lastIndexOf("/") + 1);
  if (slug === "nobody") return json({ error: true, error_code: "NO_MATCH" }, 400);
  if (slug === "too-fast") return json({ error: true, error_code: "RATE_LIMITED" }, 429);
  if (slug === "slow") throw new Error("timeout");
  prospeoCredits -= 1;
  return json({
    error: false,
    free_enrichment: false,
    person: {
      person_id: `p-${slug}`,
      full_name: "Meera Nair",
      linkedin_url: li,
      current_job_title: "Purchase Manager",
      headline: "Purchase Manager at Lotus Foods",
      job_history: [{ title: "Purchase Manager", company_name: "Lotus Foods", current: true, start_year: 2021, start_month: 4, end_year: null, end_month: null }],
      mobile: { status: "VERIFIED", revealed: false, mobile: "+91 99999*****" },
      email: { status: "VERIFIED", revealed: true, email: slug === "free-mail" ? "meera.private@gmail.com" : "Meera@lotus.example.in" },
      location: { city: "Kochi", state: "Kerala", country: "India" },
    },
    company: { name: "Lotus Foods", domain: "lotus.example.in", industry: "Food", employee_count: 90, phone_hq: { phone_hq_international: "+91 484 400 0000" } },
  });
}) as typeof fetch;

let skrapp = { quota: 50, used: 0 };
let skrappFinds = 0;
const fakeSkrapp = (async (input: string | URL | Request, init?: RequestInit) => {
  const url = new URL(String(input));
  if (new Headers(init?.headers).get("x-access-key") !== GOOD) return json({ message: "Not authorized" }, 403);
  if (url.pathname === "/api/v2/account") return json({ credit: { email: skrapp } });
  skrappFinds++;
  const first = url.searchParams.get("firstName");
  if (first === "Nobody") return json({ message: "not found" }, 404);
  if (first === "Limit") return json({ email_limit_exeeded: true }, 403);
  skrapp = { ...skrapp, used: skrapp.used + 1 };
  return json({ email: `${first}@${url.searchParams.get("domain")}`, quality: { status: first === "Dead" ? "invalid" : "valid" } });
}) as typeof fetch;

const fakeApollo = (async (input: string | URL | Request) => {
  const url = new URL(String(input));
  if (url.pathname.endsWith("/credit_usage_stats")) return json({ credit_usage_stats: { lead_credit: { limit: 100, consumed: 0, left_over: 100 } } });
  const li = url.searchParams.get("linkedin_url")!;
  if (!li.endsWith("with-email")) return json({ person: null });
  return json({ person: { id: "a1", name: "Apollo Person", title: "Manager", email: "person@apollo.example.in", linkedin_url: li, match_confidence: "high", organization: { name: "Acme" } } });
}) as typeof fetch;

let t: Awaited<ReturnType<typeof createTestApp>>;
let superAuth: { authorization: string };
const link = (slug: string) => `https://www.linkedin.com/in/${slug}`;
const asked = () => prospeoCalls.filter((c) => c.path === "/enrich-person").length;
const statuses = (res: { json(): { items: { status: string }[] } }) => res.json().items.map((i) => i.status);

async function customer(name: string) {
  await t.app.inject({ method: "POST", url: "/api/auth/register", payload: { email: `${name}@shop.in`, phone: "9876543210", username: name, password: `${name}-password-1` } });
  const id = ((await t.app.inject({ method: "GET", url: `/api/users?q=${name}`, headers: superAuth })).json().items[0] as { id: string }).id;
  await t.app.inject({ method: "POST", url: `/api/users/${id}/approve`, headers: superAuth });
  const res = await t.app.inject({ method: "POST", url: "/api/auth/login", payload: { email: name, password: `${name}-password-1` } });
  const c = res.cookies.find((x) => x.name === "mlc_session")!;
  return (method: "GET" | "POST" | "PUT", url: string, payload?: object) => t.app.inject({ method, url, headers: { cookie: `${c.name}=${c.value}` }, ...(payload ? { payload } : {}) });
}

beforeAll(async () => {
  t = await createTestApp({ loginRateLimitPerMinute: 1000 }, { prospeoFetch: fakeProspeo, skrappFetch: fakeSkrapp, apolloFetch: fakeApollo });
  superAuth = { authorization: `Bearer ${(await t.app.inject({ method: "POST", url: "/api/auth/token", payload: { email: t.credentials.email, password: t.credentials.password } })).json().token}` };
});
afterAll(async () => {
  await t.close();
});

describe("Prospeo by profile link", () => {
  it("saves work contacts only and never pays twice", async () => {
    prospeoCredits = 50;
    const req = await customer("pr_a");
    expect((await req("POST", "/api/linkedin/profile-lookup", { links: [link("meera")], source: "prospeo" })).json().error.message).toMatch(/Prospeo API key/);
    expect((await req("PUT", "/api/enrich/provider/prospeo/key", { key: BAD })).json().error.message).toMatch(/does not accept/);
    expect((await req("PUT", "/api/enrich/provider/nobody/key", { key: GOOD })).statusCode).toBe(400);
    const saved = await req("PUT", "/api/enrich/provider/prospeo/key", { key: GOOD });
    expect(saved.json()).toMatchObject({ configured: true, keyHint: "…1234", credits: { left: 50, held: 0, margin: 5 } });
    expect(saved.body).not.toContain(GOOD);
    expect(JSON.stringify(await t.db.providerAccount.findMany())).not.toContain(GOOD);

    const before = asked();
    const res = await req("POST", "/api/linkedin/profile-lookup", { links: [link("meera"), link("nobody"), link("free-mail")], tag: "Food", source: "prospeo" });
    expect(statuses(res), res.body).toEqual(["new", "not_found", "new"]);
    expect(res.json()).toMatchObject({ prospeoCreditsLeft: 48, items: [{ provider: "prospeo", person: { name: "Meera Nair", email: "meera@lotus.example.in", emailStatus: "verified" } }, {}, { person: { email: null } }] });
    expect(prospeoCalls.at(-1)!.body).toEqual({ only_verified_email: true, data: { linkedin_url: link("free-mail") } });
    const lead = (await req("GET", "/api/linkedin/leads?source=prospeo&q=lotus.example.in")).json().items[0];
    expect(lead).toMatchObject({ name: "Meera Nair", headline: "Purchase Manager at Lotus Foods", location: "Kochi, Kerala, India", emails: ["meera@lotus.example.in"], phones: [], notes: "Company phone (Prospeo): +91 484 400 0000" });
    const everything = res.body + JSON.stringify([await t.db.enrichLookup.findMany(), await t.db.linkedInLead.findMany()]);
    for (const secret of ["meera.private", "99999"]) expect(everything).not.toContain(secret);

    await req("POST", "/api/linkedin/profile-lookup", { links: [link("meera"), link("nobody")], source: "prospeo" });
    expect(asked() - before).toBe(3);
  });

  it("stops at the rate limit, holds the credit of a lookup without an answer, and keeps the margin", async () => {
    prospeoCredits = 50;
    const req = await customer("pr_b");
    await req("PUT", "/api/enrich/provider/prospeo/key", { key: GOOD });
    const before = asked();
    const fast = await req("POST", "/api/linkedin/profile-lookup", { links: [link("too-fast"), link("after")], source: "prospeo" });
    expect(statuses(fast)).toEqual(["failed", "failed"]);
    expect(asked() - before).toBe(1);
    await req("POST", "/api/linkedin/profile-lookup", { links: [link("slow")], source: "prospeo" });
    expect((await req("GET", "/api/enrich/provider/prospeo/status")).json().credits.held).toBe(1);

    const other = await customer("pr_c");
    expect((await other("GET", "/api/enrich/provider/prospeo/status")).json()).toMatchObject({ configured: false, credits: null });
    prospeoCredits = 1;
    await other("PUT", "/api/enrich/provider/prospeo/key", { key: GOOD });
    expect(statuses(await other("POST", "/api/linkedin/profile-lookup", { links: [link("meera2")], source: "prospeo" }))).toEqual(["blocked"]);
  });

  it("is asked last, only for the people without an email", async () => {
    prospeoCredits = 50;
    const req = await customer("pr_d");
    await req("PUT", "/api/enrich/provider/prospeo/key", { key: GOOD });
    await req("PUT", "/api/enrich/apollo/key", { key: "APOLLOKEY123456789abcd" });
    const before = asked();
    const res = await req("POST", "/api/linkedin/profile-lookup", { links: [link("with-email"), link("only-prospeo")], source: "all" });
    expect(res.json().items.map((i: { provider: string }) => i.provider), res.body).toEqual(["apollo", "prospeo"]);
    expect(asked() - before).toBe(1);
  });
});

describe("Skrapp email finder", () => {
  it("answers when neither Hunter nor Snov.io can", async () => {
    const req = await customer("sk_a");
    expect((await req("PUT", "/api/enrich/provider/skrapp/key", { key: BAD })).json().error.message).toMatch(/does not accept/);
    expect((await req("PUT", "/api/enrich/provider/skrapp/key", { key: GOOD })).json()).toMatchObject({ credits: { left: 50, margin: 5 } });
    const find = (fullName: string) => req("POST", "/api/enrich/find-email", { fullName, domain: "https://www.acme.example.in" });
    const found = await find("Asha Verma");
    expect(found.json(), found.body).toMatchObject({ status: "found", provider: "skrapp", creditsLeft: 49, result: { email: "asha@acme.example.in", verification: "valid" } });
    const n = skrappFinds;
    expect((await find("Asha Verma")).json()).toMatchObject({ status: "cached", provider: "skrapp" });
    expect(skrappFinds).toBe(n);
    expect((await find("Nobody Here")).json()).toMatchObject({ status: "not_found", result: null, creditsLeft: 49 });
    expect((await find("Dead Address")).json()).toMatchObject({ status: "not_found", result: null });
    expect((await find("Limit Reached")).json().error).toMatchObject({ code: "NO_CREDITS" });
    // The key stays usable: only its credits were the problem.
    expect((await req("GET", "/api/enrich/provider/skrapp/status")).json().status).toBe("ok");
  });
});
