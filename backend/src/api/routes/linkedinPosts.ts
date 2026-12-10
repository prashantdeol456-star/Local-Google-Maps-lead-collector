import type { FastifyInstance } from "fastify";
import { z } from "zod";
import { POST_SOURCES, POST_STATUSES, type PostRadarService } from "../../services/linkedin/postRadar.js";
import { requireSession } from "../middleware/auth.js";
import { IdParams, parse } from "../validation.js";

const bool = z
  .enum(["true", "false"])
  .optional()
  .transform((v) => v === "true");
const words = z.array(z.string().trim().max(60)).max(30).default([]);

/** LinkedIn Posts: posts to answer, from Google Alerts feeds or added by hand (nothing touches LinkedIn). */
export async function linkedinPostRoutes(app: FastifyInstance, opts: { posts: PostRadarService }) {
  const { posts } = opts;

  app.get("/api/linkedin-posts", async (request) => {
    const q = parse(
      z.object({
        q: z.string().trim().max(200).optional(),
        status: z.enum(POST_STATUSES).optional(),
        source: z.enum(POST_SOURCES).optional(),
        hashtag: z.string().trim().max(61).optional(),
        hasPhone: bool,
        feedId: z.string().max(64).optional(),
        page: z.coerce.number().int().min(1).max(1000).default(1),
        pageSize: z.coerce.number().int().min(1).max(100).default(25),
      }),
      request.query,
    );
    return posts.list(q);
  });

  const Body = z.object({
    url: z.string().trim().min(10).max(600),
    text: z.string().max(20_000).nullish(),
    commentsText: z.string().max(20_000).nullish(),
    author: z.string().trim().max(120).nullish(),
    note: z.string().trim().max(1000).nullish(),
  });
  app.post("/api/linkedin-posts", async (request, reply) => {
    const r = await posts.add(parse(Body, request.body));
    return reply.code(r.created ? 201 : 200).send(r);
  });
  app.post("/api/linkedin-posts/links", async (request) => posts.addLinks(parse(z.object({ urls: z.array(z.string().max(600)).min(1).max(100) }), request.body).urls));

  app.put("/api/linkedin-posts/:id", async (request) => {
    const b = parse(
      z.object({ status: z.enum(POST_STATUSES).optional(), note: z.string().max(1000).nullish(), text: z.string().max(20_000).optional(), commentsText: z.string().max(20_000).optional(), author: z.string().max(120).nullish() }).strict(),
      request.body,
    );
    return posts.update(parse(IdParams, request.params).id, b);
  });
  app.delete("/api/linkedin-posts/:id", async (request) => {
    await posts.remove(parse(IdParams, request.params).id);
    return { ok: true };
  });
  // Costs the user's own AI key (two short answers).
  app.post("/api/linkedin-posts/:id/draft", { config: { rateLimit: { max: 20, timeWindow: "1 minute" } } }, async (request) => posts.draft(parse(IdParams, request.params).id));

  // ---- Google Alerts feeds ----
  app.get("/api/linkedin-post-feeds", async () => posts.feeds());
  app.post("/api/linkedin-post-feeds", async (request) => {
    requireSession(request);
    return posts.createFeed(parse(z.object({ name: z.string().trim().max(100).default(""), rssUrl: z.string().trim().max(300), include: words, exclude: words }), request.body));
  });
  app.put("/api/linkedin-post-feeds/:id", async (request) => {
    requireSession(request);
    const b = parse(z.object({ enabled: z.boolean().optional(), include: words.optional(), exclude: words.optional() }).strict(), request.body);
    return posts.updateFeed(parse(IdParams, request.params).id, b);
  });
  app.delete("/api/linkedin-post-feeds/:id", async (request) => {
    requireSession(request);
    await posts.removeFeed(parse(IdParams, request.params).id);
    return { ok: true };
  });
  app.post("/api/linkedin-post-feeds/:id/fetch", { config: { rateLimit: { max: 10, timeWindow: "1 minute" } } }, async (request) => posts.fetchNow(parse(IdParams, request.params).id));
}
