import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { createTestApp } from "./helpers.js";

// Apollo people search (free) and work emails (1 Apollo credit each, within the user's credits).

const json = (body: unknown, status = 200) => new Response(JSON.stringify(body), { status, headers: { "Content-Type": "application/json" } });
const calls: { url: URL; key: string | null }[] = [];
let credits = { limit: 100, consumed: 10, left_over: 90 };

const fakeApollo = (async (input: string | URL | Request, init?: RequestInit) => {
  const url = new URL(typeof input === "string" ? input : input instanceof URL ? input.href : input.url);
  const key = new Headers(init?.headers).get("x-api-key");
  calls.push({ url, key });
  if (key === "BADKEY0000000000000000") return json({ error: "Invalid access credentials." }, 401);
  if (key === "NOSTATS000000000000000") return json({ error: "This endpoint is not accessible with this API key" }, 403);
  if (url.pathname.endsWith("/usage_stats/credit_usage_stats")) {
    return json({ credit_usage_stats: { lead_credit: credits, direct_dial_credit: { limit: 0, consumed: 0, left_over: 0 } }, current_credit_cycle: { start_date: "2026-11-01T00:00:00Z", end_date: "2026-12-01T00:00:00Z" } });
  }
  if (url.pathname.endsWith("/mixed_people/api_search")) {
    return json({
      total_entries: 2,
      people: [
        { id: "p1aaaaaaaa", first_name: "Asha", last_name_obfuscated: "Ve***a", title: "HR Manager", has_email: true, has_city: true, organization: { name: "Acme Infotech", primary_domain: "acme.example.in" } },
        { id: "p2bbbbbbbb", first_name: "Rohit", last_name_obfuscated: "Ma***a", title: "HR Head", has_email: false, organization: { name: "Beta Soft" } },
      ],
    });
  }
  if (url.pathname.endsWith("/people/match")) {
    if (key === "NOMATCH000000000000000") return json({ error: "api/v1/people/match is not accessible with this api_key" }, 403);
    const id = url.searchParams.get("id");
    const li = url.searchParams.get("linkedin_url");
    if (li) {
      const slug = li.slice(li.lastIndexOf("/") + 1);
      if (slug === "nobody") return json({ person: null });
      credits = { ...credits, consumed: credits.consumed + 1, left_over: credits.left_over - 1 };
      return json({
        person: {
          id: `p-${slug}`, name: slug === "ravi-kumar" ? "Ravi Kumar" : "Someone Else", title: "Purchase Head", headline: "Purchase Head at Nimbus Retail", email: `${slug}@nimbus.example.in`, email_status: "verified",
          linkedin_url: slug === "wrong-link" ? "http://www.linkedin.com/in/other-person" : `http://www.linkedin.com/in/${slug}`, city: "Noida", state: "Uttar Pradesh", country: "India", match_confidence: "high",
          organization: { name: "Nimbus Retail", primary_domain: "nimbus.example.in" },
          employment_history: [{ title: "Purchase Head", organization_name: "Nimbus Retail", start_date: "2021-04-01", end_date: null, current: true }, { title: "Buyer", organization_name: "Old Mart", start_date: "2018-01-01", end_date: "2021-03-01", current: false }],
        },
      });
    }
    if (id === "p1aaaaaaaa") {
      credits = { ...credits, consumed: credits.consumed + 1, left_over: credits.left_over - 1 };
      return json({ person: { id, name: "Asha Verma", first_name: "Asha", last_name: "Verma", title: "HR Manager", email: "Asha.Verma@acme.example.in", email_status: "verified", linkedin_url: "http://www.linkedin.com/in/asha-verma", city: "Noida", country: "India", match_confidence: "high", phone_numbers: [{ raw_number: "+91 99999 00000" }], organization: { name: "Acme Infotech", primary_domain: "acme.example.in", industry: "information technology & services", estimated_num_employees: 850, phone: "+91 120 400 0000" } } });
    }
    return json({ person: null });
  }
  return json({ error: "unexpected" }, 500);
}) as typeof fetch;

let t: Awaited<ReturnType<typeof createTestApp>>;
let superAuth: { authorization: string };

async function customer(name: string) {
  await t.app.inject({ method: "POST", url: "/api/auth/register", payload: { email: `${name}@shop.in`, phone: "9876543210", username: name, password: `${name}-password-1` } });
  const id = ((await t.app.inject({ method: "GET", url: `/api/users?q=${name}`, headers: superAuth })).json().items[0] as { id: string }).id;
  await t.app.inject({ method: "POST", url: `/api/users/${id}/approve`, headers: superAuth });
  const res = await t.app.inject({ method: "POST", url: "/api/auth/login", payload: { email: name, password: `${name}-password-1` } });
  const c = res.cookies.find((x) => x.name === "mlc_session")!;
  return { id, session: { cookie: `${c.name}=${c.value}` } };
}

beforeAll(async () => {
  t = await createTestApp({ loginRateLimitPerMinute: 1000 }, { apolloFetch: fakeApollo });
  superAuth = { authorization: `Bearer ${(await t.app.inject({ method: "POST", url: "/api/auth/token", payload: { email: t.credentials.email, password: t.credentials.password } })).json().token}` };
});
afterAll(async () => {
  await t.close();
});

describe("Apollo people search", () => {
  it("checks the key, searches for free and reveals emails within the credits", async () => {
    const a = await customer("ap_a");
    const req = (method: "GET" | "POST" | "PUT", url: string, payload?: unknown) => t.app.inject({ method, url, headers: a.session, ...(payload !== undefined ? { payload: payload as object } : {}) });

    expect((await req("POST", "/api/enrich/apollo/search", { titles: ["HR"] })).statusCode).toBe(400);
    expect((await req("PUT", "/api/enrich/apollo/key", { key: "BADKEY0000000000000000" })).json().error.message).toMatch(/does not accept/);
    expect((await req("PUT", "/api/enrich/apollo/key", { key: "NOSTATS000000000000000" })).json().error.message).toMatch(/Credit Usage/);
    const saved = await req("PUT", "/api/enrich/apollo/key", { key: "GOODKEY123456789abcd" });
    expect(saved.statusCode, saved.body).toBe(200);
    expect(saved.json()).toMatchObject({ configured: true, keyHint: "…abcd", credits: { limit: 100, used: 10, left: 90, held: 0 } });
    expect(saved.body).not.toContain("GOODKEY");

    expect((await req("POST", "/api/enrich/apollo/search", {})).statusCode).toBe(400);
    const found = await req("POST", "/api/enrich/apollo/search", { titles: ["HR Manager"], seniorities: ["manager"], organizationLocations: ["Noida, India"], page: 1 });
    expect(found.statusCode, found.body).toBe(200);
    expect(found.json()).toMatchObject({ total: 2, page: 1, people: [{ id: "p1aaaaaaaa", firstName: "Asha", lastName: "Ve***a", company: "Acme Infotech", domain: "acme.example.in", hasEmail: true, revealed: null }, { id: "p2bbbbbbbb" }] });
    const search = calls.find((c) => c.url.pathname.endsWith("/mixed_people/api_search"))!;
    expect(search.key).toBe("GOODKEY123456789abcd");
    expect(search.url.searchParams.getAll("person_titles[]")).toEqual(["HR Manager"]);
    expect(search.url.searchParams.getAll("organization_locations[]")).toEqual(["Noida, India"]);
    expect(search.url.searchParams.get("per_page")).toBe("100");
    expect(search.url.searchParams.has("include_similar_titles")).toBe(false);
    await req("POST", "/api/enrich/apollo/search", { titles: ["HR Manager"], exactTitles: true, emailStatuses: ["verified"], industries: ["information technology & services"] });
    const filtered = calls.filter((c) => c.url.pathname.endsWith("/mixed_people/api_search")).at(-1)!.url.searchParams;
    expect(filtered.getAll("contact_email_status[]")).toEqual(["verified"]);
    expect(filtered.getAll("organization_industries[]")).toEqual(["information technology & services"]);
    expect(filtered.get("include_similar_titles")).toBe("false");
    expect((await req("POST", "/api/enrich/apollo/search", { emailStatuses: ["anything"] })).statusCode).toBe(400);

    const revealed = await req("POST", "/api/enrich/apollo/reveal", { ids: ["p1aaaaaaaa", "p2bbbbbbbb"] });
    expect(revealed.json()).toMatchObject({
      items: [
        { id: "p1aaaaaaaa", status: "found", person: { name: "Asha Verma", email: "asha.verma@acme.example.in", emailStatus: "verified" } },
        { id: "p2bbbbbbbb", status: "not_found", person: null },
      ],
      creditsLeft: 89,
    });
    const match = calls.find((c) => c.url.pathname.endsWith("/people/match"))!;
    expect(match.url.searchParams.get("reveal_phone_number")).toBe("false");
    expect(match.url.searchParams.get("reveal_personal_emails")).toBe("false");

    // Company details come with it; the person's own number is never kept.
    expect(revealed.json().items[0].person).toMatchObject({ industry: "information technology & services", employees: 850, companyPhone: "+91 120 400 0000" });
    expect(revealed.body).not.toContain("99999");
    const csv = await req("GET", "/api/enrich/apollo/export.csv");
    expect(csv.headers["content-type"]).toContain("text/csv");
    expect(csv.body).toContain("Asha Verma");
    expect(csv.body).toContain("850");
    expect(csv.body.trim().split("\n")).toHaveLength(2);

    // Again: from the ledger, no new request and no credit.
    const before = calls.length;
    expect((await req("POST", "/api/enrich/apollo/reveal", { ids: ["p1aaaaaaaa"] })).json().items[0]).toMatchObject({ status: "cached", person: { name: "Asha Verma" } });
    expect(calls.length).toBe(before);
    // The search shows who was revealed.
    expect((await req("POST", "/api/enrich/apollo/search", { titles: ["HR Manager"] })).json().people[0].revealed).toMatchObject({ email: "asha.verma@acme.example.in" });

    const added = await req("POST", "/api/enrich/apollo/to-contacts", { ids: ["p1aaaaaaaa", "p2bbbbbbbb"], listName: "HR Noida" });
    expect(added.statusCode, added.body).toBe(200);
    expect(await t.db.outreachContact.findFirst({ where: { ownerId: a.id, email: "asha.verma@acme.example.in", listName: "HR Noida" } })).not.toBeNull();

    // Hunter's credits and lookups are not mixed with Apollo's.
    expect((await req("GET", "/api/enrich/status")).json()).toMatchObject({ configured: false, recent: [] });
  });

  it("never goes beyond the credits left (10 % kept back) and keeps users apart", async () => {
    const b = await customer("ap_b");
    const req = (method: "GET" | "POST" | "PUT", url: string, payload?: unknown) => t.app.inject({ method, url, headers: b.session, ...(payload !== undefined ? { payload: payload as object } : {}) });
    credits = { limit: 10, consumed: 9, left_over: 1 };
    expect((await req("PUT", "/api/enrich/apollo/key", { key: "OTHERKEY123456789wxyz" })).statusCode).toBe(200);
    const before = calls.filter((c) => c.url.pathname.endsWith("/people/match")).length;
    const res = (await req("POST", "/api/enrich/apollo/reveal", { ids: ["p1aaaaaaaa"] })).json();
    expect(res.items[0]).toMatchObject({ status: "blocked" });
    expect(calls.filter((c) => c.url.pathname.endsWith("/people/match")).length).toBe(before);
    expect((await req("GET", "/api/enrich/apollo/export.csv")).body).not.toContain("Asha");
    // B's search does not show A's revealed people.
    expect((await req("POST", "/api/enrich/apollo/search", { titles: ["HR"] })).json().people[0].revealed).toBeNull();
  });
});

describe("LinkedIn Leads: details by profile link", () => {
  it("saves the people behind the links, never pays twice and never overwrites what was read on LinkedIn", async () => {
    credits = { limit: 100, consumed: 10, left_over: 90 };
    const c = await customer("ap_c");
    const req = (method: "GET" | "POST" | "PUT", url: string, payload?: unknown) => t.app.inject({ method, url, headers: c.session, ...(payload !== undefined ? { payload: payload as object } : {}) });
    expect((await req("POST", "/api/linkedin/profile-lookup", { links: ["https://www.linkedin.com/in/ravi-kumar"] })).json().error.message).toMatch(/Apollo API key/);
    await req("PUT", "/api/enrich/apollo/key", { key: "THIRDKEY123456789abcd" });
    // Saved earlier by hand: its headline must stay.
    await req("POST", "/api/linkedin/leads", { lead: { profileUrl: "https://www.linkedin.com/in/saved-one", name: "Saved One", headline: "Read on LinkedIn" } });

    const matches = () => calls.filter((x) => x.url.pathname.endsWith("/people/match")).length;
    const before = matches();
    const links = ["https://in.linkedin.com/in/Ravi-Kumar/?utm=1", "linkedin.com/in/ravi-kumar", "https://www.linkedin.com/in/nobody", "https://www.linkedin.com/in/wrong-link", "https://www.linkedin.com/company/acme", "https://www.linkedin.com/in/saved-one"];
    const res = await req("POST", "/api/linkedin/profile-lookup", { links, tag: "Buyers" });
    expect(res.statusCode, res.body).toBe(200);
    expect(res.json().items.map((i: { status: string }) => i.status)).toEqual(["new", "not_found", "mismatch", "invalid", "updated"]);
    expect(res.json().creditsLeft).toBe(87);
    expect(matches() - before).toBe(4);
    const call = calls.filter((x) => x.url.pathname.endsWith("/people/match")).at(-1)!;
    expect(call.url.searchParams.get("linkedin_url")).toBe("https://www.linkedin.com/in/saved-one");
    expect(call.url.searchParams.get("reveal_phone_number")).toBe("false");
    expect(call.url.searchParams.get("reveal_personal_emails")).toBe("false");

    const leads = (await req("GET", "/api/linkedin/leads?source=apollo")).json().items;
    expect(leads).toHaveLength(1);
    expect(leads[0]).toMatchObject({ profileUrl: "https://www.linkedin.com/in/ravi-kumar", name: "Ravi Kumar", headline: "Purchase Head at Nimbus Retail", company: "Nimbus Retail", location: "Noida, Uttar Pradesh, India", emails: ["ravi-kumar@nimbus.example.in"], tag: "Buyers" });
    expect(leads[0].experience.map((e: { dates: string }) => e.dates)).toEqual(["Apr 2021 – Present", "Jan 2018 – Mar 2021"]);
    const saved = (await req("GET", "/api/linkedin/leads?q=Saved")).json().items[0];
    expect(saved).toMatchObject({ name: "Saved One", headline: "Read on LinkedIn", company: "Nimbus Retail", emails: ["saved-one@nimbus.example.in"], source: "admin" });

    // Again (also the ones Apollo did not know): from the ledger, free.
    const again = (await req("POST", "/api/linkedin/profile-lookup", { links })).json().items;
    expect(again.filter((i: { cached: boolean }) => i.cached)).toHaveLength(4);
    expect(matches() - before).toBe(4);
    // LinkedIn Helper asks with its token.
    const token = (await t.app.inject({ method: "POST", url: "/api/auth/token", payload: { email: "ap_c", password: "ap_c-password-1" } })).json().token;
    const viaHelper = await t.app.inject({ method: "POST", url: "/api/linkedin/profile-lookup", headers: { authorization: `Bearer ${token}` }, payload: { links: ["https://www.linkedin.com/in/ravi-kumar"], tag: null } });
    expect(viaHelper.json().items[0], viaHelper.body).toMatchObject({ status: "updated", cached: true });
    // Someone already paid for in people search is free by link too.
    await req("POST", "/api/enrich/apollo/reveal", { ids: ["p1aaaaaaaa"] });
    const paid = matches();
    expect((await req("POST", "/api/linkedin/profile-lookup", { links: ["https://www.linkedin.com/in/asha-verma"] })).json().items[0]).toMatchObject({ status: "new", cached: true, person: { name: "Asha Verma" } });
    expect(matches()).toBe(paid);

    const sheet = "Name,Profile\nRavi,https://www.linkedin.com/in/ravi-kumar\nX,see linkedin.com/in/x-y-1 and https://in.linkedin.com/in/ravi-kumar/\n";
    expect((await req("POST", "/api/linkedin/profile-links", { fileName: "a.csv", data: Buffer.from(sheet).toString("base64") })).json()).toEqual({ links: ["https://www.linkedin.com/in/ravi-kumar", "https://www.linkedin.com/in/x-y-1"], total: 2 });
    expect((await req("POST", "/api/linkedin/profile-links", { fileName: "a.csv", data: Buffer.from("Name\nRavi\n").toString("base64") })).statusCode).toBe(400);
  });

  it("says why when Apollo refuses the details although the key works", async () => {
    const d = await customer("ap_nomatch");
    const req = (method: "POST" | "PUT", url: string, payload: object) => t.app.inject({ method, url, headers: d.session, payload });
    expect((await req("PUT", "/api/enrich/apollo/key", { key: "NOMATCH000000000000000" })).statusCode).toBe(200);
    const res = await req("POST", "/api/linkedin/profile-lookup", { links: ["https://www.linkedin.com/in/ravi-kumar"], source: "apollo" });
    const item = (res.json().items as { status: string; error: string }[])[0]!;
    expect(item.status).toBe("failed");
    expect(item.error).toContain("refused People Enrichment");
    expect(item.error).toContain("not accessible with this api_key");
    expect((await t.app.inject({ method: "GET", url: "/api/enrich/apollo/status", headers: d.session })).json().credits.held).toBe(0);
  });

  it("stops at the credit margin, and stops paying Apollo when the platform balance is used up", async () => {
    const d = await customer("ap_d");
    const req = (method: "GET" | "POST" | "PUT", url: string, payload?: unknown) => t.app.inject({ method, url, headers: d.session, ...(payload !== undefined ? { payload: payload as object } : {}) });
    credits = { limit: 10, consumed: 9, left_over: 1 };
    await req("PUT", "/api/enrich/apollo/key", { key: "FOURTHKEY123456789abcd" });
    const matches = () => calls.filter((x) => x.url.pathname.endsWith("/people/match")).length;
    let before = matches();
    expect((await req("POST", "/api/linkedin/profile-lookup", { links: ["https://www.linkedin.com/in/ravi-kumar"] })).json().items[0].status).toBe("blocked");
    expect(matches()).toBe(before);

    credits = { limit: 100, consumed: 0, left_over: 100 };
    await t.db.adminUser.update({ where: { id: d.id }, data: { freeLeadsUsed: 1000, creditBalancePaise: 0 } });
    before = matches();
    const items = (await req("POST", "/api/linkedin/profile-lookup", { links: ["https://www.linkedin.com/in/aa-one", "https://www.linkedin.com/in/bb-two"] })).json().items;
    expect(items.map((i: { status: string }) => i.status)).toEqual(["not_saved", "failed"]);
    expect(matches() - before).toBe(1);
  });
});
