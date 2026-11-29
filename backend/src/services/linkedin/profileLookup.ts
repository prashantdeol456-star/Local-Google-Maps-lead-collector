// LinkedIn Leads → "Get by profile link": the person behind a LinkedIn profile link, from Apollo.io
// and/or SignalHire with the user's own keys (at most 1 credit each, see their services for the
// spending rules). LinkedIn itself is never opened or read. Found people are saved as LinkedIn
// leads; a lead that is saved already only gets its empty fields filled. Business contacts only:
// work emails and (SignalHire) work phones, never personal emails or mobiles.

import { normalizeLinkedInProfileUrl } from "@platform/shared";
import { AppError, Errors } from "../../utils/errors.js";
import { readSheet } from "../contacts/sheet.js";
import type { RevealedPerson } from "../enrich/apollo.js";
import type { ApolloService, RevealOutcome } from "../enrich/apolloService.js";
import type { SignalHireService } from "../enrich/signalhireService.js";
import type { LinkedInService } from "./linkedinService.js";

/** Links in one request (the page sends more in several requests). */
export const MAX_LINKS = 25;
export const MAX_SHEET_LINKS = 500;

export const LOOKUP_SOURCES = ["apollo", "signalhire", "both"] as const;
/** both: Apollo first, then SignalHire for the ones without an email */
export type LookupSource = (typeof LOOKUP_SOURCES)[number];
type Provider = "apollo" | "signalhire";
const LABEL: Record<Provider, string> = { apollo: "Apollo", signalhire: "SignalHire" };

export interface ProfileOutcome {
  /** The link as given */
  input: string;
  profileUrl: string | null;
  /**
   * new / updated: saved as a LinkedIn lead; not_found: the provider does not know the link;
   * mismatch: it answered with another profile (not saved); not_saved: found, but could not be
   * saved (asking again within 30 days is free); blocked: not enough credits; invalid: not a
   * profile link; failed
   */
  status: "new" | "updated" | "not_found" | "mismatch" | "not_saved" | "blocked" | "invalid" | "failed";
  /** Answered from an earlier lookup (no credit) */
  cached: boolean;
  leadId: string | null;
  /** Who answered */
  provider: Provider | null;
  person: (Pick<RevealedPerson, "name" | "title" | "company" | "email" | "emailStatus" | "linkedinUrl"> & { phones: string[] }) | null;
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

const isSaved = (o: ProfileOutcome) => o.status === "new" || o.status === "updated";

export class ProfileLookupService {
  constructor(
    private readonly apollo: ApolloService,
    private readonly signalhire: SignalHireService,
    private readonly linkedin: LinkedInService,
  ) {}

  /** Profile links anywhere in an Excel / CSV sheet. */
  async linksInSheet(fileName: string, data: Buffer) {
    const links = profileLinksIn((await readSheet(fileName, data)).map((r) => r.join("\n")).join("\n"));
    if (!links.length) throw Errors.badRequest("No LinkedIn profile links (linkedin.com/in/…) in this sheet");
    return { links: links.slice(0, MAX_SHEET_LINKS), total: links.length };
  }

  async lookUp(inputs: string[], tag: string | null, source: LookupSource = "apollo"): Promise<{ items: ProfileOutcome[]; creditsLeft: number | null; signalhireCreditsLeft: number | null }> {
    const given = [...new Set(inputs.map((s) => s.trim()).filter(Boolean))].slice(0, MAX_LINKS);
    const byUrl = new Map<string, string>();
    const items: ProfileOutcome[] = [];
    for (const input of given) {
      const url = normalizeLinkedInProfileUrl(input);
      if (!url) items.push({ input, profileUrl: null, status: "invalid", cached: false, leadId: null, provider: null, person: null, error: "Not a LinkedIn profile link (linkedin.com/in/…)" });
      else if (!byUrl.has(url)) byUrl.set(url, input);
    }
    if (!byUrl.size) return { items, creditsLeft: null, signalhireCreditsLeft: null };

    const urls = [...byUrl.keys()];
    let done = new Map<string, ProfileOutcome>();
    let creditsLeft: number | null = null;
    let signalhireCreditsLeft: number | null = null;
    // "both" works with whichever key is there.
    const useSignalHire = source === "signalhire" || (source === "both" && (await this.signalhire.usable()));
    const useApollo = source === "apollo" || (source === "both" && ((await this.apollo.usable()) || !useSignalHire));
    if (useApollo) {
      try {
        ({ done, creditsLeft } = await this.ask("apollo", urls, byUrl, tag));
      } catch (err) {
        // Apollo's problem (key, limit…) must not stop SignalHire.
        if (!useSignalHire || !(err instanceof AppError)) throw err;
      }
    }
    if (useSignalHire) {
      // Not for people who could not be saved: asking another provider would not change that.
      const missing = urls.filter((u) => {
        const o = done.get(u);
        return !o || (o.status !== "not_saved" && !(isSaved(o) && o.person?.email));
      });
      const outOfBalance = [...done.values()].some((o) => o.status === "not_saved");
      if (missing.length && !outOfBalance) {
        const sh = await this.ask("signalhire", missing, byUrl, tag);
        signalhireCreditsLeft = sh.creditsLeft;
        for (const [url, o] of sh.done) {
          const before = done.get(url);
          if (!before) done.set(url, o);
          else if (isSaved(o)) done.set(url, isSaved(before) ? { ...o, status: before.status, person: { ...o.person!, email: o.person!.email ?? before.person?.email ?? null } } : o);
          else if (!isSaved(before) && o.status === "not_saved") done.set(url, o);
        }
      }
    }
    items.push(...done.values());
    const order = new Map(given.map((g, i) => [g, i]));
    items.sort((a, b) => order.get(a.input)! - order.get(b.input)!);
    return { items, creditsLeft, signalhireCreditsLeft };
  }

  private async ask(provider: Provider, urls: string[], byUrl: Map<string, string>, tag: string | null) {
    const saved = new Map<string, Pick<ProfileOutcome, "status" | "leadId" | "error">>();
    const deliver = async (url: string, person: RevealedPerson): Promise<string | null> => {
      const answered = normalizeLinkedInProfileUrl(person.linkedinUrl);
      if (answered && answered !== url) {
        saved.set(url, { status: "mismatch", leadId: null, error: `${LABEL[provider]} answered with a different profile, so it was not saved` });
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
            phones: person.workPhones ?? [],
            websites: person.domain ? [{ url: person.domain, label: "Company" }] : [],
            experience: (person.experience ?? []).map((e) => ({ ...e, employmentType: null, location: null })),
            // The office number is the company's, so it is a note and not one of the person's phones.
            notes: person.companyPhone ? `Company phone (Apollo): ${person.companyPhone}` : null,
            tag,
          },
          provider,
          { fillOnly: true },
        );
        saved.set(url, { status: r.result, leadId: r.lead.id });
        return null;
      } catch (err) {
        const message = err instanceof Error ? err.message : String(err);
        saved.set(url, { status: "not_saved", leadId: null, error: message });
        // No platform balance: do not pay for people who cannot be saved.
        return err instanceof AppError && err.statusCode === 402 ? message : null;
      }
    };
    const res: { items: RevealOutcome[]; creditsLeft: number | null } = await (provider === "apollo" ? this.apollo.lookUpProfiles(urls, deliver) : this.signalhire.lookUpProfiles(urls, deliver));
    const done = new Map<string, ProfileOutcome>();
    for (const o of res.items) {
      const s = saved.get(o.id);
      const p = o.person;
      const error = s?.error ?? o.error;
      done.set(o.id, {
        input: byUrl.get(o.id)!,
        profileUrl: o.id,
        status: s?.status ?? (o.status === "blocked" || o.status === "failed" ? o.status : "not_found"),
        cached: o.status === "cached",
        leadId: s?.leadId ?? null,
        provider,
        person: p && { name: p.name, title: p.title, company: p.company, email: p.email, emailStatus: p.emailStatus, linkedinUrl: p.linkedinUrl, phones: p.workPhones ?? [] },
        ...(error ? { error } : {}),
      });
    }
    return { done, creditsLeft: res.creditsLeft };
  }
}
