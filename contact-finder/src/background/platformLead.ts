// What your Lead Platform already has for the LinkedIn profile you opened (LinkedIn Leads).
// Reads only: the profile's link goes to your own platform, nothing is saved or changed there.

import type { PlatformLead } from "../messages";
import { apiRequest, type ApiClientOptions } from "./apiClient";

const path = (p: string, owner: string | null) => (owner ? `${p}?viewOwner=${encodeURIComponent(owner)}` : p);
const texts = (v: unknown): string[] => (Array.isArray(v) ? v.filter((x): x is string => typeof x === "string" && !!x.trim()) : []);

type LeadView = { id: string; emails?: unknown; phones?: unknown; websites?: unknown; company?: string | null; tag?: string | null; notes?: string | null };

/** The saved lead, or null when the platform does not have this profile. Your own data first (a super admin may also see other users' leads). */
export async function findPlatformLead(api: ApiClientOptions, adminId: string | null, profileUrl: string): Promise<PlatformLead | null> {
  for (const owner of adminId ? [adminId, null] : [null]) {
    const check = await apiRequest<{ saved: Record<string, string> }>(api, path("/api/linkedin/leads/check", owner), { method: "POST", body: { profileUrls: [profileUrl] } });
    if (!check.ok) throw new Error(check.error.kind === "unauthorized" ? "Your Lead Platform login has ended: log in again under Settings" : check.error.message);
    const id = check.data.saved?.[profileUrl];
    if (!id) continue;
    const res = await apiRequest<{ lead: LeadView }>(api, path(`/api/linkedin/leads/${encodeURIComponent(id)}`, owner));
    if (!res.ok) throw new Error(res.error.message);
    const l = res.data.lead;
    return {
      id: l.id,
      emails: texts(l.emails),
      phones: texts(l.phones),
      websites: Array.isArray(l.websites) ? texts(l.websites.map((w: unknown) => (w as { url?: unknown } | null)?.url)) : [],
      company: l.company ?? null,
      tag: l.tag ?? null,
      notes: l.notes ?? null,
      adminUrl: `${api.baseUrl}/admin/linkedin/${encodeURIComponent(l.id)}`,
    };
  }
  return null;
}
