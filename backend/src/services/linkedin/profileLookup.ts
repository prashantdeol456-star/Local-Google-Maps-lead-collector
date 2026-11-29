// LinkedIn Leads → "Get by profile link": the person behind a LinkedIn profile link, from Apollo.io's
// database with the user's own key (1 Apollo credit each, ApolloService's spending rules). LinkedIn
// itself is never opened or read. Found people are saved as LinkedIn leads; a lead that is saved
// already only gets its empty fields filled. Work emails only: personal emails and phones are
// never asked for.

import { normalizeLinkedInProfileUrl } from "@platform/shared";
import { AppError, Errors } from "../../utils/errors.js";
import { readSheet } from "../contacts/sheet.js";
import type { RevealedPerson } from "../enrich/apollo.js";
import type { ApolloService } from "../enrich/apolloService.js";
import type { LinkedInService } from "./linkedinService.js";

/** Links in one request (the page sends more in several requests). */
export const MAX_LINKS = 25;
export const MAX_SHEET_LINKS = 500;

export interface ProfileOutcome {
  /** The link as given */
  input: string;
  profileUrl: string | null;
  /**
   * new / updated: saved as a LinkedIn lead; not_found: Apollo does not know the link;
   * mismatch: Apollo answered with another profile (not saved); not_saved: found, but could not
   * be saved (asking again within 30 days is free); blocked: not enough Apollo credits;
   * invalid: not a profile link; failed
   */
  status: "new" | "updated" | "not_found" | "mismatch" | "not_saved" | "blocked" | "invalid" | "failed";
  /** Answered from an earlier lookup (no credit) */
  cached: boolean;
  leadId: string | null;
  person: Pick<RevealedPerson, "name" | "title" | "company" | "email" | "emailStatus" | "linkedinUrl"> | null;
  error?: string;
}

const LINK = /(?:https?:\/\/)?(?:[a-z]{2,3}\.)?linkedin\.com\/in\/[^\s,;"'<>|)\]]+/gi;

/** Every different profile link in a text. */
export function profileLinksIn(text: string): string[] {
  const out = new Set<string>();
  for (const m of text.match(LINK) ?? []) {
    const url = normalizeLinkedInProfileUrl(m);
    if (url) out.add(url);
  }
  return [...out];
}

export class ProfileLookupService {
  constructor(
    private readonly apollo: ApolloService,
    private readonly linkedin: LinkedInService,
  ) {}

  /** Profile links anywhere in an Excel / CSV sheet. */
  async linksInSheet(fileName: string, data: Buffer) {
    const links = profileLinksIn(
      (await readSheet(fileName, data))
        .map((r) => r.join("\n"))
        .join("\n"),
    );
    if (!links.length) throw Errors.badRequest("No LinkedIn profile links (linkedin.com/in/…) in this sheet");
    return { links: links.slice(0, MAX_SHEET_LINKS), total: links.length };
  }

  async lookUp(inputs: string[], tag: string | null): Promise<{ items: ProfileOutcome[]; creditsLeft: number | null }> {
    const given = [...new Set(inputs.map((s) => s.trim()).filter(Boolean))].slice(0, MAX_LINKS);
    const byUrl = new Map<string, string>();
    const items: ProfileOutcome[] = [];
    const blank = { cached: false, leadId: null, person: null };
    for (const input of given) {
      const url = normalizeLinkedInProfileUrl(input);
      if (!url) items.push({ input, profileUrl: null, status: "invalid", ...blank, error: "Not a LinkedIn profile link (linkedin.com/in/…)" });
      else if (!byUrl.has(url)) byUrl.set(url, input);
    }
    if (!byUrl.size) return { items, creditsLeft: null };

    const saved = new Map<string, Pick<ProfileOutcome, "status" | "leadId" | "error">>();
    const res = await this.apollo.lookUpProfiles([...byUrl.keys()], async (url, person) => {
      const answered = normalizeLinkedInProfileUrl(person.linkedinUrl);
      if (answered && answered !== url) {
        saved.set(url, { status: "mismatch", leadId: null, error: "Apollo answered with a different profile, so it was not saved" });
        return null;
      }
      try {
        const r = await this.linkedin.save(
          {
            profileUrl: url,
            name: person.name,
            headline: person.headline ?? person.title,
            company: person.company,
            location: [person.city, person.state, person.country].filter(Boolean).join(", ") || null,
            emails: person.email ? [person.email] : [],
            websites: person.domain ? [{ url: person.domain, label: "Company" }] : [],
            experience: (person.experience ?? []).map((e) => ({ ...e, employmentType: null, location: null })),
            // The office number is the company's, so it is a note and not one of the person's phones.
            notes: person.companyPhone ? `Company phone (Apollo): ${person.companyPhone}` : null,
            tag,
          },
          "apollo",
          { fillOnly: true },
        );
        saved.set(url, { status: r.result, leadId: r.lead.id });
        return null;
      } catch (err) {
        const message = err instanceof Error ? err.message : String(err);
        saved.set(url, { status: "not_saved", leadId: null, error: message });
        // No platform balance: do not pay Apollo for people who cannot be saved.
        return err instanceof AppError && err.statusCode === 402 ? message : null;
      }
    });
    for (const o of res.items) {
      const s = saved.get(o.id);
      const p = o.person;
      items.push({
        input: byUrl.get(o.id)!,
        profileUrl: o.id,
        status: s?.status ?? (o.status === "blocked" || o.status === "failed" ? o.status : "not_found"),
        cached: o.status === "cached",
        leadId: s?.leadId ?? null,
        person: p && { name: p.name, title: p.title, company: p.company, email: p.email, emailStatus: p.emailStatus, linkedinUrl: p.linkedinUrl },
        ...((s?.error ?? o.error) ? { error: s?.error ?? o.error } : {}),
      });
    }
    const order = new Map(given.map((g, i) => [g, i]));
    items.sort((a, b) => order.get(a.input)! - order.get(b.input)!);
    return { items, creditsLeft: res.creditsLeft };
  }
}
