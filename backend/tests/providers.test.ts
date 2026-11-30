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

let gpLeft = 30;
const gpBodies: { path: string; body: Record<string, unknown> | null }[] = [];
const fakeGetProspect = (async (input: string | URL | Request, init?: RequestInit) => {
  const url = new URL(String(input));
  const body = init?.body ? JSON.parse(String(init.body)) : null;
  gpBodies.push({ path: url.pathname, body });
  const ok = (data: unknown) => json({ success: true, data, metadata: {} });
  const none = () => json({ success: false, data: null, metadata: {}, errors: [{ name: "NOT_FOUND", message: "x" }] });
  if (new Headers(init?.headers).get("x-api-key") !== GOOD) return json({ success: false, data: null, errors: [{ name: "UNAUTHORIZED" }] }, 401);
  if (url.pathname === "/v2/credits") return ok({ email_search: { available: gpLeft }, reset_at: "2027-01-01T00:00:00.000Z" });
  if (url.pathname === "/v2/email/find") {
    if (body.data.full_name === "Nobody Here") return none();
    gpLeft -= 1;
    return ok({ email: `asha@${body.data.domain}`, status: "valid", free_email: false });
  }
  const li: string = body.data.linkedin_url;
  if (li.endsWith("gp-nobody")) return none();
  if (li.endsWith("gp-searching")) return ok({ id: "g2", full_name: "Late Person", email: { status: "searching", address: null, revealed: false, retry_after: 60 }, linkedin_url: li });
  gpLeft -= 1;
  return ok({
    id: "g1",
    full_name: "Gita Rao",
    email: { status: "valid", address: "Gita@gp.example.in", revealed: true },
    mobile_phone: { status: "not_requested", number: null },
    location: { city: "Pune", state: "Maharashtra", country: "India" },
    linkedin_url: li,
    primary_position: { job_title: "Buyer", start_date: "2022-01", company: { name: "GP Foods", website: "gp.example.in", industry: "Food", employee_count: 40 } },
  });
}) as typeof fetch;

let lushaLeft = 40;
const lushaBodies: { path: string; body: Record<string, unknown> | null }[] = [];
const fakeLusha = (async (input: string | URL | Request, init?: RequestInit) => {
  const url = new URL(String(input));
  const body = init?.body ? JSON.parse(String(init.body)) : null;
  lushaBodies.push({ path: url.pathname, body });
  if (new Headers(init?.headers).get("api_key") !== GOOD) return json({ statusCode: 401, message: "Invalid API key" }, 401);
  if (url.pathname === "/v3/account/usage") return json({ credits: { total: 40, used: 40 - lushaLeft, remaining: lushaLeft }, plan: {} });
  if (url.pathname === "/v3/contacts/search") {
    const li: string = body.contacts[0].linkedinUrl;
    if (li.endsWith("lu-nobody")) return json({ results: [{ error: { code: "NOT_FOUND" } }], billing: { creditsCharged: 0 } });
    lushaLeft -= 1;
    return json({ results: [{ id: li.endsWith("lu-dear") ? "dear" : "l1", firstName: "Lata", lastName: "Sen", jobTitle: { title: "Head of Buying" }, company: { name: "Lu Mart", domain: "www.lu.example.in" }, location: { city: "Kolkata", country: "India" }, socialLinks: { linkedin: li }, canReveal: [{ field: "emails", credits: li.endsWith("lu-dear") ? 5 : 1 }, { field: "phones", credits: 5 }] }], billing: { creditsCharged: 1 } });
  }
  lushaLeft -= 1;
  return json({ results: [{ id: "l1", fullName: "Lata Sen", emails: [{ email: "lata.home@private.example.com", type: "private" }, { email: "Lata@lu.example.in", type: "work", confidence: "A+" }], phones: [] }], billing: { creditsCharged: 1 } });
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
  t = await createTestApp({ loginRateLimitPerMinute: 1000 }, { prospeoFetch: fakeProspeo, skrappFetch: fakeSkrapp, getprospectFetch: fakeGetProspect, lushaFetch: fakeLusha, apolloFetch: fakeApollo });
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

describe("credits of one provider used up", () => {
  it("goes on with the next provider for the whole list", async () => {
    prospeoCredits = 1; // all of it is the safety margin
    gpLeft = 30;
    const req = await customer("next_a");
    await req("PUT", "/api/enrich/provider/prospeo/key", { key: GOOD });
    await req("PUT", "/api/enrich/provider/getprospect/key", { key: GOOD });
    const res = await req("POST", "/api/linkedin/profile-lookup", { links: [link("next-one"), link("gp-nobody")], source: "all" });
    expect(statuses(res), res.body).toEqual(["new", "not_found"]);
    expect(res.json().items.map((i: { provider: string }) => i.provider)).toEqual(["getprospect", "getprospect"]);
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

describe("GetProspect", () => {
  it("finds people by profile link, without phones, and does not pay for a running search", async () => {
    gpLeft = 30;
    const req = await customer("gp_a");
    expect((await req("PUT", "/api/enrich/provider/getprospect/key", { key: BAD })).json().error.message).toMatch(/does not accept/);
    expect((await req("PUT", "/api/enrich/provider/getprospect/key", { key: GOOD })).json()).toMatchObject({ credits: { left: 30, margin: 3 } });
    const links = [link("gita"), link("gp-nobody"), link("gp-searching")];
    const res = await req("POST", "/api/linkedin/profile-lookup", { links, source: "getprospect" });
    expect(statuses(res), res.body).toEqual(["new", "not_found", "failed"]);
    expect(res.json().items[0]).toMatchObject({ provider: "getprospect", person: { name: "Gita Rao", title: "Buyer", company: "GP Foods", email: "gita@gp.example.in", phones: [] } });
    expect(res.json().items[2].error).toMatch(/still searching/);
    expect(gpBodies.at(-1)!.body).toEqual({ data: { linkedin_url: link("gp-searching") }, enrich_email: true, enrich_phone: false });
    expect((await req("GET", "/api/enrich/provider/getprospect/status")).json().credits).toMatchObject({ left: 29, held: 0 });
    // Only the running search is asked again.
    const n = gpBodies.filter((b) => b.path === "/v2/people/enrich").length;
    await req("POST", "/api/linkedin/profile-lookup", { links, source: "getprospect" });
    expect(gpBodies.filter((b) => b.path === "/v2/people/enrich").length).toBe(n + 1);
  });

  it("is the last email finder", async () => {
    const req = await customer("gp_b");
    await req("PUT", "/api/enrich/provider/getprospect/key", { key: GOOD });
    const find = (fullName: string) => req("POST", "/api/enrich/find-email", { fullName, domain: "acme.example.in" });
    expect((await find("Asha Verma")).json()).toMatchObject({ status: "found", provider: "getprospect", result: { email: "asha@acme.example.in" } });
    expect((await find("Nobody Here")).json()).toMatchObject({ status: "not_found", provider: "getprospect" });
  });
});

describe("Lusha", () => {
  it("keeps the work email only, never reveals phones and skips dear emails", async () => {
    const req = await customer("lu_a");
    expect((await req("PUT", "/api/enrich/provider/lusha/key", { key: GOOD })).json()).toMatchObject({ credits: { left: 40, margin: 4 } });
    const res = await req("POST", "/api/linkedin/profile-lookup", { links: [link("lata"), link("lu-nobody"), link("lu-dear")], source: "lusha" });
    expect(statuses(res), res.body).toEqual(["new", "not_found", "new"]);
    expect(res.json().items[0]).toMatchObject({ provider: "lusha", person: { name: "Lata Sen", title: "Head of Buying", company: "Lu Mart", email: "lata@lu.example.in", phones: [] } });
    expect(res.json().items[2].person.email).toBeNull();
    expect(lushaBodies.filter((b) => b.path === "/v3/contacts/enrich").map((b) => b.body)).toEqual([{ ids: ["l1"], reveal: ["emails"], waterfallEnabled: false }]);
    expect((await req("GET", "/api/enrich/provider/lusha/status")).json().credits.left).toBe(37);
    expect(JSON.stringify([await t.db.enrichLookup.findMany(), await t.db.linkedInLead.findMany()])).not.toContain("lata.home");
  });

  it("needs room for both credits", async () => {
    lushaLeft = 2;
    const req = await customer("lu_b");
    await req("PUT", "/api/enrich/provider/lusha/key", { key: GOOD });
    expect(statuses(await req("POST", "/api/linkedin/profile-lookup", { links: [link("lata2")], source: "lusha" }))).toEqual(["blocked"]);
  });
});
