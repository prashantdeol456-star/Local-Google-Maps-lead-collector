// Apollo.io REST API (https://docs.apollo.io, checked 2026-11-26). Only builds requests and reads
// answers; the spending rules are in ApolloService. The key goes in a header and is never logged.
//
//   People API Search  POST /api/v1/mixed_people/api_search  0 credits; no emails or phones,
//                      last names hidden ("Ve***a"); 100 per page, up to 500 pages.
//   People Enrichment  POST /api/v1/people/match?id=…        1 credit when a person/email is
//                      returned (work email only; personal emails and phones are never asked for).
//                      ?linkedin_url=… instead of id: the person behind a LinkedIn profile link
//                      (from Apollo's own database; LinkedIn itself is never opened).
//   Bulk create        POST /api/v1/contacts/bulk_create    0 credits; adds contacts to the key's own
//                      Apollo account (up to 100; existing ones are left as they are). Needs the
//                      key permission contacts/bulk_create or a master key.
//   Credit usage       POST /api/v1/usage_stats/credit_usage_stats  0 credits; lead_credit pays
//                      for email reveals.
// Apollo API keys are limited to the endpoints ticked when the key is made: search, enrichment and
// usage are needed; bulk create contacts only for "Save to Apollo".

export const APOLLO_BASE = "https://api.apollo.io/api/v1";

export class ApolloError extends Error {
  constructor(
    message: string,
    /** HTTP status, or 0 when Apollo could not be reached / did not answer in time */
    readonly status: number,
  ) {
    super(message);
  }
}

export interface ApolloCredits {
  limit: number;
  used: number;
  left: number;
  cycleEnd: Date | null;
}

export interface ApolloFilters {
  titles?: string[];
  seniorities?: string[];
  personLocations?: string[];
  organizationLocations?: string[];
  domains?: string[];
  keywords?: string | null;
  employeeRanges?: string[];
  /** verified | likely to engage | unverified | unavailable */
  emailStatuses?: string[];
  /** Apollo's exact (lowercase) industry names */
  industries?: string[];
  /** Only these job titles, not similar ones */
  exactTitles?: boolean;
}

export interface ApolloPerson {
  id: string;
  firstName: string;
  /** Hidden by Apollo until the person is revealed, e.g. "Ve***a" */
  lastName: string | null;
  title: string | null;
  company: string | null;
  domain: string | null;
  hasEmail: boolean;
  hasLocation: boolean;
  /** Apollo knows an office phone of the company (shown after the details are fetched) */
  hasCompanyPhone: boolean;
}

export interface RevealedPerson {
  id: string;
  name: string;
  title: string | null;
  company: string | null;
  domain: string | null;
  email: string | null;
  /** verified | likely to engage | unverified | unavailable … */
  emailStatus: string | null;
  linkedinUrl: string | null;
  city: string | null;
  country: string | null;
  /** Only in answers since 2026-11-29 (older saved answers do not have them) */
  headline?: string | null;
  state?: string | null;
  experience?: { title: string; company: string | null; dates: string | null }[];
  /** The company's industry, size and office phone (never the person's own number) */
  industry?: string | null;
  employees?: number | null;
  companyPhone?: string | null;
  /** The person's business phones (SignalHire "work_phone" only) */
  workPhones?: string[];
}

const str = (v: unknown) => (typeof v === "string" && v.trim() ? v.trim() : null);
/** "2021-04-01", null, current → "Apr 2021 – Present" */
function datesOf(start: unknown, end: unknown, current: unknown): string | null {
  const month = (v: unknown) => {
    const m = /^(\d{4})-(\d{2})/.exec(str(v) ?? "");
    return m ? `${["Jan", "Feb", "Mar", "Apr", "May", "Jun", "Jul", "Aug", "Sep", "Oct", "Nov", "Dec"][Number(m[2]) - 1] ?? ""} ${m[1]}`.trim() : null;
  };
  const from = month(start);
  const to = current === true ? "Present" : month(end);
  return from && to ? `${from} – ${to}` : (from ?? to);
}

function experienceOf(v: unknown): NonNullable<RevealedPerson["experience"]> {
  if (!Array.isArray(v)) return [];
  return (v as Record<string, unknown>[])
    .map((e) => ({ title: str(e?.title) ?? "", company: str(e?.organization_name), dates: datesOf(e?.start_date, e?.end_date, e?.current) }))
    .filter((e) => e.title)
    .slice(0, 15);
}

/** The company's office phone: "phone", or primary_phone {number}. */
function officePhone(o: Record<string, unknown> | undefined): string | null {
  const p = str(o?.phone) ?? str((o?.primary_phone as Record<string, unknown> | undefined)?.number);
  return p && p.replace(/\D/g, "").length >= 6 && p.length <= 40 ? p : null;
}

const domainOf = (o: Record<string, unknown> | undefined) => str(o?.primary_domain) ?? (str(o?.website_url)?.replace(/^https?:\/\/(www\.)?/i, "").replace(/\/.*$/, "") || null);

export class ApolloClient {
  constructor(private readonly fetchImpl: typeof fetch = fetch) {}

  private async post<T>(key: string, path: string, params: [string, string][] = [], json: object = {}): Promise<T> {
    const url = new URL(`${APOLLO_BASE}/${path}`);
    for (const [k, v] of params) url.searchParams.append(k, v);
    let res: Response;
    try {
      res = await this.fetchImpl(url, { method: "POST", headers: { "x-api-key": key, "Content-Type": "application/json", Accept: "application/json", "Cache-Control": "no-cache" }, body: JSON.stringify(json), signal: AbortSignal.timeout(25_000) });
    } catch {
      throw new ApolloError("Apollo did not answer in time", 0);
    }
    const body = (await res.json().catch(() => null)) as (T & { error?: string; message?: string }) | null;
    if (!res.ok || !body) {
      const detail = body?.error ?? body?.message ?? `HTTP ${res.status}`;
      throw new ApolloError(`Apollo: ${detail}`, res.status);
    }
    return body;
  }

  /** Email credits in this billing cycle; this call itself is free. */
  async credits(key: string): Promise<ApolloCredits> {
    const body = await this.post<{ credit_usage_stats?: Record<string, { limit?: number; consumed?: number; left_over?: number }>; current_credit_cycle?: { end_date?: string | null } }>(key, "usage_stats/credit_usage_stats");
    const lead = body.credit_usage_stats?.lead_credit;
    if (!lead || typeof lead.limit !== "number") throw new ApolloError("Apollo did not say how many credits are left", 200);
    const used = lead.consumed ?? 0;
    return { limit: lead.limit, used, left: lead.left_over ?? Math.max(0, lead.limit - used), cycleEnd: body.current_credit_cycle?.end_date ? new Date(body.current_credit_cycle.end_date) : null };
  }

  /** People matching the filters (free; no emails). */
  async search(key: string, f: ApolloFilters, page: number, perPage: number): Promise<{ total: number; people: ApolloPerson[] }> {
    const params: [string, string][] = [];
    const list = (name: string, values?: string[]) => values?.forEach((v) => v.trim() && params.push([`${name}[]`, v.trim()]));
    list("person_titles", f.titles);
    list("person_seniorities", f.seniorities);
    list("person_locations", f.personLocations);
    list("organization_locations", f.organizationLocations);
    list("q_organization_domains_list", f.domains);
    list("organization_num_employees_ranges", f.employeeRanges);
    list("contact_email_status", f.emailStatuses);
    list("organization_industries", f.industries);
    if (f.exactTitles && f.titles?.some((v) => v.trim())) params.push(["include_similar_titles", "false"]);
    if (f.keywords?.trim()) params.push(["q_keywords", f.keywords.trim()]);
    params.push(["page", String(page)], ["per_page", String(perPage)]);
    const body = await this.post<{ total_entries?: number; people?: Record<string, unknown>[] }>(key, "mixed_people/api_search", params);
    const people = (body.people ?? [])
      .map((p): ApolloPerson | null => {
        const id = str(p.id);
        const firstName = str(p.first_name);
        if (!id || !firstName) return null;
        const org = p.organization as Record<string, unknown> | undefined;
        return {
          id,
          firstName,
          lastName: str(p.last_name_obfuscated) ?? str(p.last_name),
          title: str(p.title),
          company: str(org?.name),
          domain: domainOf(org),
          hasEmail: p.has_email === true,
          hasLocation: p.has_city === true || p.has_country === true,
          hasCompanyPhone: org?.has_phone === true,
        };
      })
      .filter((p): p is ApolloPerson => !!p);
    return { total: body.total_entries ?? people.length, people };
  }

  /** Adds people to the Apollo account of this key; ones already there are not changed. */
  async createContacts(key: string, people: RevealedPerson[], label: string): Promise<{ created: number; existing: number }> {
    const contacts = people.map((p) => {
      const [first, ...rest] = p.name.split(/\s+/);
      const fields = {
        first_name: first,
        last_name: rest.join(" "),
        email: p.email,
        title: p.title,
        organization_name: p.company,
        linkedin_url: p.linkedinUrl,
        present_raw_address: [p.city, p.state, p.country].filter(Boolean).join(", "),
      };
      // Empty values are left out.
      return Object.fromEntries(Object.entries(fields).filter(([, v]) => !!v));
    });
    const body = await this.post<{ created_contacts?: unknown[]; existing_contacts?: unknown[] }>(key, "contacts/bulk_create", [], { contacts, append_label_names: [label], run_dedupe: true });
    return { created: body.created_contacts?.length ?? 0, existing: body.existing_contacts?.length ?? 0 };
  }

  /** One person's full name and work email (1 credit when Apollo returns them). */
  reveal(key: string, id: string): Promise<RevealedPerson | null> {
    return this.match(key, "id", id);
  }

  /** The person behind a LinkedIn profile link (1 credit when Apollo returns them). */
  byLinkedIn(key: string, profileUrl: string): Promise<RevealedPerson | null> {
    return this.match(key, "linkedin_url", profileUrl);
  }

  private async match(key: string, by: "id" | "linkedin_url", value: string): Promise<RevealedPerson | null> {
    const body = await this.post<{ person?: Record<string, unknown> | null }>(key, "people/match", [
      [by, value],
      ["reveal_personal_emails", "false"],
      ["reveal_phone_number", "false"],
    ]);
    const p = body.person;
    if (!p || p.match_confidence === "none") return null;
    const org = p.organization as Record<string, unknown> | undefined;
    const email = str(p.email)?.toLowerCase() ?? null;
    const name = str(p.name) ?? [str(p.first_name), str(p.last_name)].filter(Boolean).join(" ");
    if (!name) return null;
    return {
      id: str(p.id) ?? value,
      name,
      title: str(p.title),
      company: str(org?.name),
      domain: domainOf(org),
      email: email && !/^email_not_unlocked@/.test(email) && /^[^\s@]+@[^\s@]+\.[a-z]{2,}$/.test(email) ? email : null,
      emailStatus: str(p.email_status),
      linkedinUrl: str(p.linkedin_url),
      city: str(p.city),
      country: str(p.country),
      headline: str(p.headline),
      state: str(p.state),
      experience: experienceOf(p.employment_history),
      industry: str(org?.industry) ?? (Array.isArray(org?.industries) ? str(org.industries[0]) : null),
      employees: typeof org?.estimated_num_employees === "number" ? org.estimated_num_employees : null,
      companyPhone: officePhone(org),
    };
  }
}
