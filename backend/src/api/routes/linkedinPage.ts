import type { FastifyInstance, FastifyReply } from "fastify";
import { z } from "zod";
import { MAX_REPLY, type LinkedInPageService } from "../../services/social/linkedinPageService.js";
import { requireSession } from "../middleware/auth.js";
import { IdParams, parse } from "../validation.js";

// The user's own LinkedIn company page, live from LinkedIn (nothing stored; see the service).
// Admin panel only: no API tokens, no caching on the way.

const refresh = z.enum(["1"]).optional();
const urn = z.string().trim().max(100);

export async function linkedinPageRoutes(app: FastifyInstance, opts: { pages: LinkedInPageService }) {
  const { pages } = opts;
  const noStore = (reply: FastifyReply) => void reply.header("Cache-Control", "no-store");
  const limit = (max: number) => ({ config: { rateLimit: { max, timeWindow: "1 minute" } } });

  app.get("/api/social/linkedin-page", async (request) => {
    requireSession(request);
    return { items: await pages.pages() };
  });
  app.get("/api/social/linkedin-page/:id/posts", limit(30), async (request, reply) => {
    requireSession(request);
    const q = parse(z.object({ page: z.coerce.number().int().min(1).max(50).default(1), refresh }), request.query);
    noStore(reply);
    return pages.posts(parse(IdParams, request.params).id, q.page, q.refresh === "1");
  });
  app.get("/api/social/linkedin-page/:id/post", limit(30), async (request, reply) => {
    requireSession(request);
    const q = parse(z.object({ urn, refresh }), request.query);
    noStore(reply);
    return pages.post(parse(IdParams, request.params).id, q.urn, q.refresh === "1");
  });
  app.post("/api/social/linkedin-page/:id/reply", limit(10), async (request) => {
    requireSession(request);
    const b = parse(z.object({ urn, text: z.string().max(MAX_REPLY + 100), commentUrn: z.string().trim().max(200).nullish() }), request.body);
    return pages.reply(parse(IdParams, request.params).id, b.urn, b.text, b.commentUrn ?? null);
  });
}
