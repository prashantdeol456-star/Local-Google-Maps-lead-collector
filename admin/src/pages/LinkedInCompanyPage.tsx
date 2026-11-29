import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { useState, type FormEvent } from "react";
import { EmptyState, ErrorBox, PageHeader, Spinner } from "../components/ui";
import { api, qs } from "../lib/api";
import { formatDate, formatNumber, safeHref } from "../lib/format";
import { Link } from "../lib/router";

// LinkedIn Page: reactions, comments and repost counts of your own company page, live from
// LinkedIn, and replies as the page. LinkedIn's terms allow this data only for managing the page:
// no export, no leads, nothing kept (see backend linkedinPageService.ts).

interface Page {
  id: string;
  name: string;
  status: string;
  lastError: string | null;
  tokenExpiresAt: string | null;
}
interface Post {
  urn: string;
  text: string;
  publishedAt: number | null;
  url: string;
  comments: number;
  reactions: number;
  reposts: number | null;
}
interface By {
  name: string;
  kind: "member" | "page" | "organization";
}
interface Comment {
  urn: string;
  text: string;
  at: number | null;
  parent: string | null;
  likes: number;
  by: By;
}
interface Detail {
  comments: Comment[];
  reactions: { by: By; type: string; at: number | null }[];
}

const REACTION: Record<string, string> = { LIKE: "👍 Like", PRAISE: "👏 Celebrate", EMPATHY: "❤ Love", INTEREST: "💡 Insightful", APPRECIATION: "🤝 Support", ENTERTAINMENT: "😄 Funny", MAYBE: "🤔 Curious" };
const when = (ms: number | null) => (ms ? formatDate(new Date(ms).toISOString()) : "");

function ReplyForm({ pageId, urn, commentUrn, label, onSent }: { pageId: string; urn: string; commentUrn: string | null; label: string; onSent: () => void }) {
  const [text, setText] = useState("");
  const send = useMutation({
    mutationFn: () => api(`/social/linkedin-page/${pageId}/reply`, { method: "POST", body: { urn, text, commentUrn } }),
    onSuccess: () => {
      setText("");
      onSent();
    },
  });
  return (
    <form
      className="space-y-2"
      onSubmit={(e: FormEvent) => {
        e.preventDefault();
        send.mutate();
      }}
    >
      <textarea className="input" rows={2} maxLength={1250} value={text} onChange={(e) => setText(e.target.value)} placeholder={label} aria-label={label} />
      <button className="btn btn-primary px-3 py-1 text-sm" disabled={send.isPending || !text.trim()}>
        {send.isPending ? "Posting…" : "Post as your page"}
      </button>
      {send.error && <ErrorBox error={send.error} />}
    </form>
  );
}

function CommentRow({ c, pageId, urn, onSent }: { c: Comment; pageId: string; urn: string; onSent: () => void }) {
  const [open, setOpen] = useState(false);
  return (
    <li className={`space-y-1 py-3 ${c.parent ? "ml-8" : ""}`}>
      <p className="text-sm">
        <strong>{c.by.name}</strong> <span className="text-xs text-slate-500">{when(c.at)}</span>
        {c.likes > 0 && <span className="ml-2 text-xs text-slate-500">👍 {c.likes}</span>}
      </p>
      <p className="whitespace-pre-wrap text-sm">{c.text || "(no text)"}</p>
      {c.by.kind !== "page" && (
        <button className="text-xs text-brand-600 hover:underline" onClick={() => setOpen(!open)}>
          {open ? "Cancel" : "Reply"}
        </button>
      )}
      {open && (
        <ReplyForm
          pageId={pageId}
          urn={urn}
          commentUrn={c.urn}
          label={`Reply to ${c.by.name}`}
          onSent={() => {
            setOpen(false);
            onSent();
          }}
        />
      )}
    </li>
  );
}

function PostDetail({ pageId, post }: { pageId: string; post: Post }) {
  const client = useQueryClient();
  const key = ["linkedin-page", pageId, "post", post.urn];
  const load = (refresh: boolean) => api<Detail>(`/social/linkedin-page/${pageId}/post${qs({ urn: post.urn, refresh: refresh ? "1" : null })}`);
  // gcTime: nothing about people stays in the browser's memory for long either.
  const detail = useQuery({ queryKey: key, queryFn: () => load(false), gcTime: 5 * 60_000, retry: false });
  const refresh = useMutation({ mutationFn: () => load(true), onSuccess: (d) => client.setQueryData(key, d) });
  const sent = () => {
    void client.invalidateQueries({ queryKey: ["linkedin-page", pageId] });
  };
  if (detail.isPending) return <Spinner />;
  if (detail.error) return <ErrorBox error={detail.error} />;
  const d = detail.data;
  // Replies under the comment they answer.
  const top = d.comments.filter((c) => !c.parent || !d.comments.some((x) => x.urn === c.parent));
  const ordered = top.flatMap((c) => [c, ...d.comments.filter((r) => r.parent === c.urn)]);
  return (
    <div className="space-y-4 border-t border-slate-200 p-5 dark:border-slate-800">
      <div className="flex justify-end">
        <button className="btn px-2 py-1 text-xs" disabled={refresh.isPending} onClick={() => refresh.mutate()}>
          {refresh.isPending ? "Reading…" : "⟳ Read again"}
        </button>
      </div>
      {refresh.error && <ErrorBox error={refresh.error} />}
      <div className="grid gap-6 lg:grid-cols-3">
        <section className="lg:col-span-2">
          <h3 className="font-medium">Comments ({d.comments.length})</h3>
          {ordered.length === 0 && <p className="py-2 text-sm text-slate-500">No comments yet.</p>}
          <ul className="divide-y divide-slate-100 dark:divide-slate-800">
            {ordered.map((c) => (
              <CommentRow key={c.urn} c={c} pageId={pageId} urn={post.urn} onSent={sent} />
            ))}
          </ul>
          <div className="mt-3">
            <ReplyForm pageId={pageId} urn={post.urn} commentUrn={null} label="Comment on this post as your page" onSent={sent} />
          </div>
        </section>
        <section>
          <h3 className="font-medium">Reactions ({d.reactions.length})</h3>
          {d.reactions.length === 0 && <p className="py-2 text-sm text-slate-500">No reactions yet.</p>}
          <ul className="mt-2 max-h-96 space-y-1 overflow-auto text-sm">
            {d.reactions.map((r, i) => (
              <li key={i}>
                {REACTION[r.type] ?? r.type} · {r.by.name}
              </li>
            ))}
          </ul>
        </section>
      </div>
    </div>
  );
}

function Posts({ pageId }: { pageId: string }) {
  const client = useQueryClient();
  const [page, setPage] = useState(1);
  const [open, setOpen] = useState<string | null>(null);
  const key = ["linkedin-page", pageId, "posts", page];
  const load = (refresh: boolean) => api<{ items: Post[]; more: boolean }>(`/social/linkedin-page/${pageId}/posts${qs({ page, refresh: refresh ? "1" : null })}`);
  const posts = useQuery({ queryKey: key, queryFn: () => load(false), gcTime: 5 * 60_000, retry: false });
  const refresh = useMutation({ mutationFn: () => load(true), onSuccess: (d) => client.setQueryData(key, d) });
  if (posts.isPending) return <Spinner />;
  if (posts.error) return <ErrorBox error={posts.error} />;
  return (
    <div className="space-y-4">
      <div className="flex justify-end">
        <button className="btn" disabled={refresh.isPending} onClick={() => refresh.mutate()}>
          {refresh.isPending ? "Reading…" : "⟳ Read posts again"}
        </button>
      </div>
      {refresh.error && <ErrorBox error={refresh.error} />}
      {posts.data.items.length === 0 && <EmptyState title="No posts">This page has no published posts here.</EmptyState>}
      {posts.data.items.map((p) => (
        <article key={p.urn} className="card">
          <div className="space-y-2 p-5">
            <p className="text-xs text-slate-500">
              {when(p.publishedAt)}
              <a className="ml-2 text-brand-600 hover:underline" href={safeHref(p.url)} target="_blank" rel="noreferrer noopener">
                Open on LinkedIn ↗
              </a>
            </p>
            <p className="line-clamp-4 whitespace-pre-wrap text-sm">{p.text || "(no text)"}</p>
            <div className="flex flex-wrap items-center gap-4 text-sm text-slate-600 dark:text-slate-300">
              <span>👍 {formatNumber(p.reactions)} reactions</span>
              <span>💬 {formatNumber(p.comments)} comments</span>
              <span>🔁 {p.reposts === null ? "—" : formatNumber(p.reposts)} reposts</span>
              <button className="btn ml-auto px-3 py-1 text-sm" aria-expanded={open === p.urn} onClick={() => setOpen(open === p.urn ? null : p.urn)}>
                {open === p.urn ? "Close" : "Comments and reactions"}
              </button>
            </div>
          </div>
          {open === p.urn && <PostDetail pageId={pageId} post={p} />}
        </article>
      ))}
      <div className="flex gap-2">
        <button className="btn" disabled={page <= 1} onClick={() => setPage(page - 1)}>
          ← Newer
        </button>
        <button className="btn" disabled={!posts.data.more} onClick={() => setPage(page + 1)}>
          Older →
        </button>
      </div>
    </div>
  );
}

export function LinkedInCompanyPage() {
  const pages = useQuery({ queryKey: ["linkedin-page", "pages"], queryFn: () => api<{ items: Page[] }>("/social/linkedin-page").then((r) => r.items) });
  const [picked, setPicked] = useState("");
  const current = pages.data?.find((p) => p.id === picked) ?? pages.data?.[0];
  return (
    <>
      <PageHeader title="LinkedIn Page" subtitle="Reactions, comments and repost counts of your own company page, live from LinkedIn. Answer comments as your page." />
      <div className="mb-6 rounded-lg border border-slate-200 bg-slate-50 px-4 py-3 text-sm text-slate-600 dark:border-slate-800 dark:bg-slate-900 dark:text-slate-300">
        LinkedIn allows this only for looking after your page: people who like or comment must not be exported, saved as leads or messaged in bulk. Nothing about them is stored here, and only you see it.
        LinkedIn gives names only of members whose settings allow it, and reposts only as a number.
      </div>
      {pages.isPending && <Spinner />}
      {pages.error && <ErrorBox error={pages.error} />}
      {pages.data?.length === 0 && (
        <EmptyState title="No LinkedIn page connected">
          Connect it under{" "}
          <Link className="text-brand-600 underline" to="/social">
            Social Accounts
          </Link>{" "}
          → LinkedIn company page (you must be a Super admin of the page).
        </EmptyState>
      )}
      {current && (
        <>
          <div className="mb-4 flex flex-wrap items-center gap-3">
            <select className="input w-auto" aria-label="LinkedIn page" value={current.id} onChange={(e) => setPicked(e.target.value)}>
              {pages.data!.map((p) => (
                <option key={p.id} value={p.id}>
                  {p.name}
                </option>
              ))}
            </select>
            {current.tokenExpiresAt && <span className="text-xs text-slate-500">Login valid until {formatDate(current.tokenExpiresAt)}</span>}
          </div>
          {current.lastError && <p className="mb-4 text-sm text-red-600">{current.lastError}</p>}
          {current.status !== "expired" && <Posts key={current.id} pageId={current.id} />}
        </>
      )}
    </>
  );
}
