import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { createTestApp } from "./helpers.js";

// Apollo auto-fetch (a saved search fetched by the server, a number of people a day) and saving
// people into the user's own Apollo account. All keys and people are made up.

const json = (body: unknown, status = 200) => new Response(JSON.stringify(body), { status, headers: { "Content-Type": "application/json" } });
const MASTER = "APOLLOMASTERKEY000001";
const PLAIN = "APOLLOPLAINKEY0000002";
let left = 100;
const matched: string[] = [];
const saved: { key: string; body: { contacts: Record<string, string>[]; append_label_names: string[]; run_dedupe: boolean } }[] = [];
/** 7 people over 2 pages; "p4" has no email */
const people = Array.from({ length: 7 }, (_, i) => `person0000${i + 1}`);

const fakeApollo = (async (input: string | URL | Request, init?: RequestInit) => {
  const url = new URL(String(input));
  const key = new Headers(init?.headers).get("x-api-key")!;
  if (url.pathname.endsWith("/credit_usage_stats")) return json({ credit_usage_stats: { lead_credit: { limit: 100, consumed: 100 - left, left_over: left } } });
  if (url.pathname.endsWith("/mixed_people/api_search")) {
    const page = Number(url.searchParams.get("page"));
    const some = page === 1 ? people.slice(0, 4) : people.slice(4);
    return json({ total_entries: 101, people: some.map((id) => ({ id, first_name: "Asha", has_email: !id.endsWith("4"), organization: { name: "Acme" } })) });
  }
  if (url.pathname.endsWith("/contacts/bulk_create")) {
    if (key === PLAIN) return json({ error: "not accessible with this api_key" }, 403);
    const body = JSON.parse(String(init!.body));
    saved.push({ key, body });
    return json({ created_contacts: body.contacts.map(() => ({ id: "c" })), existing_contacts: [] });
  }
  const id = url.searchParams.get("id")!;
  matched.push(id);
  left -= 1;
  return json({ person: { id, name: `Asha ${id.slice(-1)}`, title: "Buyer", email: `a${id.slice(-1)}@acme.example.in`, city: "Noida", organization: { name: "Acme", phone: "+91 120 400 0000" } } });
}) as typeof fetch;

let t: Awaited<ReturnType<typeof createTestApp>>;
let superAuth: { authorization: string };

async function customer(name: string) {
  await t.app.inject({ method: "POST", url: "/api/auth/register", payload: { email: `${name}@shop.in`, phone: "9876543210", username: name, password: `${name}-password-1` } });
  const id = ((await t.app.inject({ method: "GET", url: `/api/users?q=${name}`, headers: superAuth })).json().items[0] as { id: string }).id;
  await t.app.inject({ method: "POST", url: `/api/users/${id}/approve`, headers: superAuth });
  const res = await t.app.inject({ method: "POST", url: "/api/auth/login", payload: { email: name, password: `${name}-password-1` } });
  const c = res.cookies.find((x) => x.name === "mlc_session")!;
  return (method: "GET" | "POST" | "PUT" | "DELETE", url: string, payload?: object) => t.app.inject({ method, url, headers: { cookie: `${c.name}=${c.value}` }, ...(payload ? { payload } : {}) });
}

beforeAll(async () => {
  t = await createTestApp({ loginRateLimitPerMinute: 1000 }, { apolloFetch: fakeApollo });
  superAuth = { authorization: `Bearer ${(await t.app.inject({ method: "POST", url: "/api/auth/token", payload: { email: t.credentials.email, password: t.credentials.password } })).json().token}` };
});
afterAll(async () => {
  await t.close();
});

describe("Apollo auto-fetch", () => {
  const search = { name: "Buyers Noida", filters: { titles: ["Buyer"] }, dailyLimit: 5, saveToApollo: true };

  it("fetches new people up to the daily number, into Contacts and Apollo", async () => {
    const req = await customer("au_a");
    expect((await req("POST", "/api/enrich/apollo/auto", search)).json().error.message).toMatch(/Apollo API key/);
    await req("PUT", "/api/enrich/apollo/key", { key: MASTER });
    expect((await req("POST", "/api/enrich/apollo/auto", { ...search, filters: {} })).statusCode).toBe(400);
    const row = (await req("POST", "/api/enrich/apollo/auto", search)).json();
    expect(row).toMatchObject({ name: "Buyers Noida", dailyLimit: 5, enabled: true, fetchedToday: 0 });

    // The background worker: page 1 (three with an email), then page 2 up to the limit of 5.
    expect(await t.app.apolloAuto.step()).toBe(true);
    // Not due again straight away.
    expect(await t.app.apolloAuto.step()).toBe(false);
    expect(matched).toEqual(["person00001", "person00002", "person00003"]);
    const second = (await req("POST", `/api/enrich/apollo/auto/${row.id}/run`)).json();
    expect(second, JSON.stringify(second)).toMatchObject({ fetchedToday: 5, totalFetched: 5, nextPage: 2 });
    expect(matched.slice(3)).toEqual(["person00005", "person00006"]);

    // The limit: nothing more today.
    const third = (await req("POST", `/api/enrich/apollo/auto/${row.id}/run`)).json();
    expect(third.lastNote).toMatch(/tomorrow/);
    expect(matched).toHaveLength(5);

    expect(saved.map((s) => s.body.contacts.length)).toEqual([3, 2]);
    expect(saved[0]!.body).toMatchObject({ append_label_names: ["Buyers Noida"], run_dedupe: true });
    expect(saved[0]!.body.contacts[0]).toEqual({ first_name: "Asha", last_name: "1", email: "a1@acme.example.in", title: "Buyer", organization_name: "Acme", present_raw_address: "Noida" });
    expect(JSON.stringify(await t.db.outreachContact.findMany())).toContain("a6@acme.example.in");
  });

  it("is private to its owner, can be paused, and says when Apollo refuses to save contacts", async () => {
    left = 100;
    const a = await customer("au_b");
    const b = await customer("au_c");
    await a("PUT", "/api/enrich/apollo/key", { key: PLAIN });
    const row = (await a("POST", "/api/enrich/apollo/auto", search)).json();
    expect((await b("GET", "/api/enrich/apollo/auto")).json().items).toEqual([]);
    expect((await b("POST", `/api/enrich/apollo/auto/${row.id}/run`)).statusCode).toBe(404);
    expect((await b("DELETE", `/api/enrich/apollo/auto/${row.id}`)).statusCode).toBe(404);

    const n = matched.length;
    await a("PUT", `/api/enrich/apollo/auto/${row.id}`, { enabled: false });
    expect(await t.app.apolloAuto.step()).toBe(false);
    expect(matched).toHaveLength(n);
    await a("PUT", `/api/enrich/apollo/auto/${row.id}`, { enabled: true });
    const ran = (await a("POST", `/api/enrich/apollo/auto/${row.id}/run`)).json();
    expect(ran.lastNote).toMatch(/3 fetched.*master key/);
    // Credits are still counted for what was fetched.
    expect(ran.fetchedToday).toBe(3);

    expect((await a("POST", "/api/enrich/apollo/save-to-apollo", { ids: ["person00001"] })).json().error.message).toMatch(/master key/);
    expect((await a("DELETE", `/api/enrich/apollo/auto/${row.id}`)).statusCode).toBe(200);
  });

  it("stops for the day when the credits are used up", async () => {
    left = 10; // all of it is the 10 % margin
    const req = await customer("au_d");
    await req("PUT", "/api/enrich/apollo/key", { key: MASTER });
    const row = (await req("POST", "/api/enrich/apollo/auto", search)).json();
    const n = matched.length;
    const ran = (await req("POST", `/api/enrich/apollo/auto/${row.id}/run`)).json();
    expect(ran.lastNote).toMatch(/Not enough Apollo credits/);
    expect(ran.doneDay).toBeTruthy();
    expect(matched).toHaveLength(n);
  });
});
