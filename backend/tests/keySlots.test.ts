import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { createTestApp } from "./helpers.js";

// Up to 5 keys per provider: the next one only when a key has no credits left or is refused.
// All keys here are made up.

const json = (body: unknown, status = 200) => new Response(JSON.stringify(body), { status, headers: { "Content-Type": "application/json" } });
const key = (n: number) => `made_up_account_key_000${n}`;

/** Credits per made-up Prospeo account; a key that is not here is refused. */
const prospeo = new Map<string, number>();
const prospeoAsked: string[] = [];
const fakeProspeo = (async (input: string | URL | Request, init?: RequestInit) => {
  const url = new URL(String(input));
  const k = new Headers(init?.headers).get("x-key")!;
  if (!prospeo.has(k)) return json({ error: true, error_code: "INVALID_API_KEY" }, 401);
  if (url.pathname === "/account-information") return json({ error: false, response: { remaining_credits: prospeo.get(k) } });
  const li: string = JSON.parse(String(init!.body)).data.linkedin_url;
  prospeoAsked.push(`${k.slice(-1)}:${li.slice(li.lastIndexOf("/") + 1)}`);
  if (li.endsWith("too-fast")) return json({ error: true }, 429);
  prospeo.set(k, prospeo.get(k)! - 1);
  return json({ error: false, person: { person_id: li, full_name: "Some Person", linkedin_url: li, email: { revealed: true, email: "some@acme.example.in", status: "VERIFIED" } }, company: {} });
}) as typeof fetch;

const apolloLeft = new Map<string, number>([["APOLLOACCOUNTONE00001", 1], ["APOLLOACCOUNTTWO00002", 50]]);
const apolloAsked: string[] = [];
const fakeApollo = (async (input: string | URL | Request, init?: RequestInit) => {
  const url = new URL(String(input));
  const k = new Headers(init?.headers).get("x-api-key")!;
  const left = apolloLeft.get(k)!;
  if (url.pathname.endsWith("/credit_usage_stats")) return json({ credit_usage_stats: { lead_credit: { limit: 50, consumed: 50 - left, left_over: left } } });
  const li = url.searchParams.get("linkedin_url")!;
  apolloAsked.push(`${k.slice(-1)}:${li.slice(li.lastIndexOf("/") + 1)}`);
  apolloLeft.set(k, left - 1);
  return json({ person: { id: li.slice(-6), name: "Apollo Person", email: "p@acme.example.in", linkedin_url: li, match_confidence: "high", organization: {} } });
}) as typeof fetch;

const gp = new Map<string, number>([[key(1), 1], [key(2), 20]]);
const fakeGetProspect = (async (input: string | URL | Request, init?: RequestInit) => {
  const url = new URL(String(input));
  const k = new Headers(init?.headers).get("x-api-key")!;
  if (url.pathname === "/v2/credits") return json({ success: true, data: { email_search: { available: gp.get(k) } }, metadata: {} });
  gp.set(k, gp.get(k)! - 1);
  return json({ success: true, data: { email: `asha@acme.example.in`, status: "valid", free_email: false }, metadata: {} });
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

beforeAll(async () => {
  t = await createTestApp({ loginRateLimitPerMinute: 1000 }, { prospeoFetch: fakeProspeo, apolloFetch: fakeApollo, getprospectFetch: fakeGetProspect });
  superAuth = { authorization: `Bearer ${(await t.app.inject({ method: "POST", url: "/api/auth/token", payload: { email: t.credentials.email, password: t.credentials.password } })).json().token}` };
});
afterAll(async () => {
  await t.close();
});

describe("several keys of one provider", () => {
  it("uses the next key when the credits of one end", async () => {
    prospeo.set(key(1), 12).set(key(2), 40);
    const req = await customer("k_a");
    const status = async () => (await req("GET", "/api/enrich/provider/prospeo/status")).json();
    const save = (n: number, value: string | null) => req("PUT", "/api/enrich/provider/prospeo/key", { key: value, slot: n });
    await save(1, key(1));
    expect((await save(2, key(1))).json().error.message).toMatch(/saved already/);
    expect((await save(6, key(2))).statusCode).toBe(400);
    prospeo.set(key(1), 3);
    await save(2, key(2));
    expect(await status()).toMatchObject({ configured: true, status: "ok", credits: { left: 52 }, keys: [{ slot: 1 }, { slot: 2 }] });

    // Key 1 keeps its margin (10 % of the 12 seen first = 2): one lookup, then key 2.
    const res = await req("POST", "/api/linkedin/profile-lookup", { links: [link("a-one"), link("a-two"), link("a-three")], source: "prospeo" });
    expect(res.json().items.map((i: { status: string }) => i.status), res.body).toEqual(["new", "new", "new"]);
    expect(prospeoAsked).toEqual(["1:a-one", "2:a-two", "2:a-three"]);
    expect(res.json().items[0].nextKey).toBeUndefined();
    expect((await status()).credits.left).toBe(40);

    // Asked before: answered from the ledger, whichever key paid.
    await req("POST", "/api/linkedin/profile-lookup", { links: [link("a-two")], source: "prospeo" });
    expect(prospeoAsked).toHaveLength(3);
  });

  it("uses the next key when one is refused, but not when the provider says slow down", async () => {
    prospeoAsked.length = 0;
    prospeo.set(key(3), 30).set(key(4), 30);
    const req = await customer("k_b");
    await req("PUT", "/api/enrich/provider/prospeo/key", { key: key(3), slot: 1 });
    await req("PUT", "/api/enrich/provider/prospeo/key", { key: key(4), slot: 3 });
    const fast = await req("POST", "/api/linkedin/profile-lookup", { links: [link("too-fast")], source: "prospeo" });
    expect(fast.json().items[0].status).toBe("failed");
    expect(prospeoAsked).toEqual(["3:too-fast"]);

    prospeo.delete(key(3));
    const res = await req("POST", "/api/linkedin/profile-lookup", { links: [link("b-one")], source: "prospeo" });
    expect(res.json().items[0].status, res.body).toBe("new");
    expect((await req("GET", "/api/enrich/provider/prospeo/status")).json()).toMatchObject({ status: "ok", keys: [{ slot: 1, status: "disabled" }, { slot: 3, status: "ok" }] });
    // Removing one key leaves the other.
    expect((await req("PUT", "/api/enrich/provider/prospeo/key", { key: null, slot: 1 })).json().keys).toHaveLength(1);
  });

  it("works for Apollo accounts too", async () => {
    const req = await customer("k_c");
    await req("PUT", "/api/enrich/apollo/key", { key: "APOLLOACCOUNTONE00001" });
    apolloLeft.set("APOLLOACCOUNTONE00001", 6); // 10 % of 50 = 5 kept: one lookup
    const saved = await req("PUT", "/api/enrich/apollo/key", { key: "APOLLOACCOUNTTWO00002", slot: 2 });
    expect(saved.json().keys, saved.body).toHaveLength(2);
    const res = await req("POST", "/api/linkedin/profile-lookup", { links: [link("c-one"), link("c-two")] });
    expect(res.json().items.map((i: { status: string }) => i.status), res.body).toEqual(["new", "new"]);
    expect(apolloAsked).toEqual(["1:c-one", "2:c-two"]);
  });

  it("works for the email finder", async () => {
    const req = await customer("k_d");
    gp.set(key(1), 10);
    await req("PUT", "/api/enrich/provider/getprospect/key", { key: key(1), slot: 1 });
    gp.set(key(1), 1); // all of it is the margin
    await req("PUT", "/api/enrich/provider/getprospect/key", { key: key(2), slot: 2 });
    const res = await req("POST", "/api/enrich/find-email", { fullName: "Asha Verma", domain: "acme.example.in" });
    expect(res.json(), res.body).toMatchObject({ status: "found", provider: "getprospect" });
    expect([gp.get(key(1)), gp.get(key(2))]).toEqual([1, 19]);
  });
});
