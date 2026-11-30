// LinkedIn Leads → "Get by profile link": the person behind a LinkedIn profile link, from Apollo.io,
// SignalHire, Prospeo, GetProspect and/or Lusha with the user's own keys (at most 1 credit each, see their services for the
// spending rules). LinkedIn itself is never opened or read. Found people are saved as LinkedIn
// leads; a lead that is saved already only gets its empty fields filled. Business contacts only:
// work emails and (SignalHire) work phones, never personal emails or mobiles.

import { normalizeLinkedInProfileUrl } from "@platform/shared";
import { AppError, Errors } from "../../utils/errors.js";
import { readSheet } from "../contacts/sheet.js";
import type { RevealedPerson } from "../enrich/apollo.js";
import type { ApolloService, RevealOutcome } from "../enrich/apolloService.js";
import type { SignalHireService } from "../enrich/signalhireService.js";
import type { Deliver } from "../enrich/creditProvider.js";
import type { LinkedInService } from "./linkedinService.js";

/** Links in one request (the page sends more in several requests). */
export const MAX_LINKS = 25;
export const MAX_SHEET_LINKS = 500;

export const LOOKUP_SOURCES = ["apollo", "signalhire", "prospeo", "getprospect", "lusha", "all", "both"] as const;
/** all (older name: both): Apollo first, then SignalHire, Prospeo, GetProspect and Lusha for the ones without an email */
export type LookupSource = (typeof LOOKUP_SOURCES)[number];
const PROVIDERS = ["apollo", "signalhire", "prospeo", "getprospect", "lusha"] as const;
type Provider = (typeof PROVIDERS)[number];
const LABEL: Record<Provider, string> = { apollo: "Apollo", signalhire: "SignalHire", prospeo: "Prospeo", getprospect: "GetProspect", lusha: "Lusha" };

interface ProfileProvider {
  usable(): Promise<boolean>;
  lookUpProfiles(urls: string[], deliver: Deliver): Promise<{ items: RevealOutcome[]; creditsLeft: number | null }>;
}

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

/** One person's answers from two providers as one result. */
function merge(before: ProfileOutcome | undefined, o: ProfileOutcome): ProfileOutcome {
  if (!before) return o;
  if (isSaved(o) && isSaved(before)) return { ...o, status: before.status, person: { ...o.person!, email: o.person!.email ?? before.person!.email, phones: [...new Set([...before.person!.phones, ...o.person!.phones])] } };
  if (isSaved(before)) return before;
  // "No credits" or "failed" of one provider does not count when another one could be asked: the
  // rest of the list goes on with that one.
  const unasked = (x: ProfileOutcome) => x.status === "blocked" || x.status === "failed";
  return isSaved(o) || o.status === "not_saved" || (unasked(before) && !unasked(o)) ? o : before;
}

export class ProfileLookupService {
  constructor(
    private readonly apollo: ApolloService,
    private readonly signalhire: SignalHireService,
    private readonly others: { prospeo: ProfileProvider; getprospect: ProfileProvider; lusha: ProfileProvider },
    private readonly linkedin: LinkedInService,
  ) {}

  /** Profile links anywhere in an Excel / CSV sheet. */
  async linksInSheet(fileName: string, data: Buffer) {
    const links = profileLinksIn((await readSheet(fileName, data)).map((r) => r.join("\n")).join("\n"));
    if (!links.length) throw Errors.badRequest("No LinkedIn profile links (linkedin.com/in/…) in this sheet");
    return { links: links.slice(0, MAX_SHEET_LINKS), total: links.length };
  }

  async lookUp(
    inputs: string[],
    tag: string | null,
    source: LookupSource = "apollo",
  ): Promise<{ items: ProfileOutcome[]; creditsLeft: number | null; signalhireCreditsLeft: number | null; prospeoCreditsLeft: number | null }> {
    const given = [...new Set(inputs.map((s) => s.trim()).filter(Boolean))].slice(0, MAX_LINKS);
    const byUrl = new Map<string, string>();
    const items: ProfileOutcome[] = [];
    for (const input of given) {
      const url = normalizeLinkedInProfileUrl(input);
      if (!url) items.push({ input, profileUrl: null, status: "invalid", cached: false, leadId: null, provider: null, person: null, error: "Not a LinkedIn profile link (linkedin.com/in/…)" });
      else if (!byUrl.has(url)) byUrl.set(url, input);
    }
    const left: Record<Provider, number | null> = { apollo: null, signalhire: null, prospeo: null, getprospect: null, lusha: null };
    const urls = [...byUrl.keys()];
    const done = new Map<string, ProfileOutcome>();
    let problem: AppError | null = null;
    for (const provider of urls.length ? await this.order(source) : []) {
      // Not for people who could not be saved: asking another provider would not change that.
      if ([...done.values()].some((o) => o.status === "not_saved")) break;
      const missing = urls.filter((u) => {
        const o = done.get(u);
        return !o || !(isSaved(o) && o.person?.email);
      });
      if (!missing.length) break;
      try {
        const r = await this.ask(provider, missing, byUrl, tag);
        left[provider] = r.creditsLeft;
        for (const [url, o] of r.done) done.set(url, merge(done.get(url), o));
      } catch (err) {
        // One provider's problem (key, limit…) must not stop the others or lose what was found.
        if (!(err instanceof AppError)) throw err;
        problem = err;
      }
    }
    if (problem && !done.size) throw problem;
    items.push(...done.values());
    const position = new Map(given.map((g, i) => [g, i]));
    items.sort((a, b) => position.get(a.input)! - position.get(b.input)!);
    return { items, creditsLeft: left.apollo, signalhireCreditsLeft: left.signalhire, prospeoCreditsLeft: left.prospeo };
  }

  /** Who is asked, in which order. "all" works with whichever keys are there. */
  private async order(source: LookupSource): Promise<Provider[]> {
    if (source !== "all" && source !== "both") return [source];
    const usable: Provider[] = [];
    for (const p of PROVIDERS) if (await this.service(p).usable()) usable.push(p);
    return usable.length ? usable : ["apollo"];
  }

  private service(p: Provider) {
    return p === "apollo" ? this.apollo : p === "signalhire" ? this.signalhire : this.others[p];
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
            notes: person.companyPhone ? `Company phone (${LABEL[provider]}): ${person.companyPhone}` : null,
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
    const res: { items: RevealOutcome[]; creditsLeft: number | null } = await this.service(provider).lookUpProfiles(urls, deliver);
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
