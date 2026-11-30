import { describe, expect, it } from "vitest";
import { findPlatformLead } from "../src/background/platformLead";

const URL_ = "https://www.linkedin.com/in/asha-verma";
const json = (body: unknown, status = 200) => new Response(JSON.stringify(body), { status, headers: { "Content-Type": "application/json" } });

function platform(answer: (path: string) => Response) {
  const calls: { path: string; method: string; auth: string | null }[] = [];
  const fetchImpl = (async (input: string | URL | Request, init?: RequestInit) => {
    const path = String(input).replace("https://leads.example.test", "");
    calls.push({ path, method: init?.method ?? "GET", auth: new Headers(init?.headers).get("authorization") });
    return answer(path);
  }) as typeof fetch;
  return { calls, api: { baseUrl: "https://leads.example.test", token: "t", fetchImpl } };
}

describe("what the Lead Platform already has", () => {
  it("shows the saved phone, website and notes of the open profile, reading only", async () => {
    const p = platform((path) => (path.includes("/check") ? json({ saved: { [URL_]: "L1" } }) : json({ lead: { id: "L1", emails: [], phones: ["9810012345"], websites: [{ url: "acme.in", label: "Company" }, null], tag: "Buyers", notes: null } })));
    expect(await findPlatformLead(p.api, "me", URL_)).toMatchObject({ phones: ["9810012345"], emails: [], websites: ["acme.in"], tag: "Buyers", adminUrl: "https://leads.example.test/admin/linkedin/L1" });
    expect(p.calls.map((c) => `${c.method} ${c.path}`)).toEqual(["POST /api/linkedin/leads/check?viewOwner=me", "GET /api/linkedin/leads/L1?viewOwner=me"]);
    expect(p.calls.every((c) => c.auth === "Bearer t")).toBe(true);
  });
  it("looks in your own leads first, then in the others you may see", async () => {
    const p = platform((path) => (path.endsWith("/check") ? json({ saved: { [URL_]: "L2" } }) : path.includes("/check") ? json({ saved: {} }) : json({ lead: { id: "L2", emails: ["a@b.in"], phones: null } })));
    expect(await findPlatformLead(p.api, "me", URL_)).toMatchObject({ id: "L2", emails: ["a@b.in"], phones: [] });
  });
  it("answers null when it is not saved, and says when the login has ended", async () => {
    expect(await findPlatformLead(platform(() => json({ saved: {} })).api, "me", URL_)).toBeNull();
    await expect(findPlatformLead(platform(() => json({ error: { message: "Invalid or expired token" } }, 401)).api, "me", URL_)).rejects.toThrow(/log in again/);
  });
});
