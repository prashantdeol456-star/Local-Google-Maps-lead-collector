import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { useState, type FormEvent, type ReactNode } from "react";
import { EmptyState, ErrorBox, PageHeader, Spinner } from "../components/ui";
import { api } from "../lib/api";
import { formatRelative, safeHref } from "../lib/format";

// LinkedIn Posts: posts worth answering. They come from the user's own Google Alerts feeds or are
// added by hand (link, text and comments pasted). Nothing here logs in to LinkedIn or writes on it:
// the AI only drafts, and the user posts the comment or message themselves.

const STATUSES = ["new", "saved", "replied", "contacted", "skipped"] as const;
type Status = (typeof STATUSES)[number];
const STATUS_LABEL: Record<Status, string> = { new: "New", saved: "Saved", replied: "Replied", contacted: "Contacted", skipped: "Skipped" };

interface Found {
  value: string;
  line: string;
}
interface Post {
  id: string;
  url: string;
  source: "feed" | "manual";
  author: string | null;
  title: string;
  text: string;
  commentsText: string;
  hashtags: string[];
  phones: Found[];
  emails: Found[];
  matched: string[];
  publishedAt: string | null;
  status: Status;
  note: string | null;
  aiComment: string | null;
  aiDm: string | null;
  aiAt: string | null;
  createdAt: string;
}
interface PostList {
  items: Post[];
  total: number;
  page: number;
  pageSize: number;
  counts: Partial<Record<Status, number>>;
}
interface Feed {
  id: string;
  name: string;
  rssUrl: string;
  include: string[];
  exclude: string[];
  enabled: boolean;
  lastFetchAt: string | null;
  lastNote: string | null;
  totalAdded: number;
}

const POSTS = ["linkedin-posts"];
const FEEDS = ["linkedin-post-feeds"];
const list = (s: string) =>
  s
    .split(/[,;\n]/)
    .map((x) => x.trim())
    .filter(Boolean);

function CopyButton({ text, label = "Copy" }: { text: string; label?: string }) {
  const [done, setDone] = useState(false);
  return (
    <button
      type="button"
      className="btn px-2 py-1 text-xs"
      onClick={() => {
        void navigator.clipboard?.writeText(text).then(() => {
          setDone(true);
          setTimeout(() => setDone(false), 1500);
        });
      }}
    >
      {done ? "Copied ✓" : label}
    </button>
  );
}

// ---- One post ----

function PostCard({ post }: { post: Post }) {
  const client = useQueryClient();
  const [open, setOpen] = useState(false);
  const [editing, setEditing] = useState(false);
  const [text, setText] = useState(post.text);
  const [comments, setComments] = useState(post.commentsText);
  const [author, setAuthor] = useState(post.author ?? "");
  const [note, setNote] = useState(post.note ?? "");
  const done = () => void client.invalidateQueries({ queryKey: POSTS });
  const update = useMutation({ mutationFn: (body: object) => api<Post>(`/linkedin-posts/${post.id}`, { method: "PUT", body }), onSuccess: done });
  const draft = useMutation({ mutationFn: () => api<Post>(`/linkedin-posts/${post.id}/draft`, { method: "POST" }), onSuccess: done });
  const remove = useMutation({ mutationFn: () => api(`/linkedin-posts/${post.id}`, { method: "DELETE" }), onSuccess: done });
  const error = update.error ?? draft.error ?? remove.error;
  const body = post.text || post.title;
  return (
    <div className="card space-y-3 p-4">
      <div className="flex flex-wrap items-center gap-2">
        <div className="flex-1">
          <strong>{post.author ?? "LinkedIn post"}</strong>
          <span className="ml-2 text-xs text-slate-500">
            {post.source === "feed" ? "Google Alert" : "Added by hand"} · {post.publishedAt ? formatRelative(post.publishedAt) : `added ${formatRelative(post.createdAt)}`}
          </span>
        </div>
        <select className="input w-auto" value={post.status} onChange={(e) => update.mutate({ status: e.target.value })} aria-label="Status">
          {STATUSES.map((s) => (
            <option key={s} value={s}>
              {STATUS_LABEL[s]}
            </option>
          ))}
        </select>
        <a className="btn" href={safeHref(post.url) ?? undefined} target="_blank" rel="noreferrer">
          Open on LinkedIn ↗
        </a>
      </div>

      {body ? (
        <p className={`whitespace-pre-line text-sm ${open ? "" : "line-clamp-4"}`}>{body}</p>
      ) : (
        <p className="text-sm text-slate-500">Only the link is saved: open the post, copy its text and press Edit to paste it here.</p>
      )}
      {body.length > 300 && (
        <button type="button" className="text-xs text-brand-600 hover:underline" onClick={() => setOpen(!open)}>
          {open ? "Show less" : "Show more"}
        </button>
      )}
      {(post.hashtags.length > 0 || post.matched.length > 0) && (
        <div className="flex flex-wrap gap-1 text-xs">
          {post.matched.map((m) => (
            <span key={m} className="rounded bg-brand-50 px-2 py-0.5 text-brand-700 dark:bg-brand-500/10 dark:text-brand-300">
              {m}
            </span>
          ))}
          {post.hashtags.map((h) => (
            <span key={h} className="rounded bg-slate-100 px-2 py-0.5 text-slate-600 dark:bg-slate-800 dark:text-slate-300">
              {h}
            </span>
          ))}
        </div>
      )}

      {(post.phones.length > 0 || post.emails.length > 0) && (
        <div className="space-y-2 rounded-lg border border-amber-200 bg-amber-50 p-3 text-sm dark:border-amber-500/30 dark:bg-amber-500/10">
          <p className="text-xs text-amber-800 dark:text-amber-200">Written in the text you pasted. Message each person once, about this post, and stop when they say so (no bulk sending).</p>
          {post.phones.map((p) => (
            <div key={p.value} className="flex flex-wrap items-center gap-2">
              <code>{p.value}</code>
              <span className="min-w-0 flex-1 truncate text-xs text-slate-600 dark:text-slate-300" title={p.line}>
                {p.line}
              </span>
              <a className="btn px-2 py-1 text-xs" target="_blank" rel="noreferrer" href={`https://wa.me/${p.value.replace(/\D/g, "")}${post.aiDm ? `?text=${encodeURIComponent(post.aiDm)}` : ""}`}>
                WhatsApp
              </a>
              <a className="btn px-2 py-1 text-xs" href={`tel:${p.value}`}>
                Call
              </a>
            </div>
          ))}
          {post.emails.map((e) => (
            <div key={e.value} className="flex flex-wrap items-center gap-2">
              <code>{e.value}</code>
              <span className="min-w-0 flex-1 truncate text-xs text-slate-600 dark:text-slate-300" title={e.line}>
                {e.line}
              </span>
              <a className="btn px-2 py-1 text-xs" href={`mailto:${e.value}`}>
                Email
              </a>
            </div>
          ))}
        </div>
      )}

      {(post.aiComment || post.aiDm) && (
        <div className="space-y-2 rounded-lg border border-slate-200 p-3 text-sm dark:border-slate-800">
          {post.aiComment && (
            <div>
              <div className="mb-1 flex items-center gap-2">
                <strong className="text-xs uppercase text-slate-500">Comment to post</strong>
                <CopyButton text={post.aiComment} />
              </div>
              <p className="whitespace-pre-line">{post.aiComment}</p>
            </div>
          )}
          {post.aiDm && (
            <div>
              <div className="mb-1 flex items-center gap-2">
                <strong className="text-xs uppercase text-slate-500">Message to send</strong>
                <CopyButton text={post.aiDm} />
              </div>
              <p className="whitespace-pre-line">{post.aiDm}</p>
            </div>
          )}
          <p className="text-xs text-slate-500">A draft only: read it, change what you like and post it yourself on LinkedIn.</p>
        </div>
      )}

      <div className="flex flex-wrap items-center gap-2">
        <button className="btn btn-primary" disabled={draft.isPending} onClick={() => draft.mutate()}>
          {draft.isPending ? "Writing…" : post.aiComment ? "Write again" : "AI draft (comment + message)"}
        </button>
        <button className="btn" onClick={() => setEditing(!editing)}>
          {editing ? "Close" : "Edit / paste text"}
        </button>
        <input
          className="input min-w-40 flex-1"
          placeholder="Note"
          maxLength={1000}
          value={note}
          onChange={(e) => setNote(e.target.value)}
          onBlur={() => note !== (post.note ?? "") && update.mutate({ note })}
          aria-label="Note"
        />
        <button
          className="btn btn-danger"
          disabled={remove.isPending}
          onClick={() => {
            if (window.confirm("Delete this post from the list?")) remove.mutate();
          }}
        >
          Delete
        </button>
      </div>

      {editing && (
        <form
          className="space-y-2"
          onSubmit={(e: FormEvent) => {
            e.preventDefault();
            update.mutate({ text, commentsText: comments, author }, { onSuccess: () => setEditing(false) });
          }}
        >
          <input className="input" placeholder="Author" maxLength={120} value={author} onChange={(e) => setAuthor(e.target.value)} aria-label="Author" />
          <textarea className="input" rows={5} placeholder="Paste the text of the post" maxLength={20000} value={text} onChange={(e) => setText(e.target.value)} aria-label="Post text" />
          <textarea className="input" rows={5} placeholder="Paste the comments (numbers and emails written in them are picked out)" maxLength={20000} value={comments} onChange={(e) => setComments(e.target.value)} aria-label="Comments" />
          <button className="btn btn-primary" disabled={update.isPending}>
            {update.isPending ? "Saving…" : "Save"}
          </button>
        </form>
      )}
      {error && <ErrorBox error={error} />}
    </div>
  );
}

// ---- Tab: posts ----

function PostsTab({ goFind }: { goFind: () => void }) {
  const [q, setQ] = useState("");
  const [status, setStatus] = useState("");
  const [source, setSource] = useState("");
  const [hashtag, setHashtag] = useState("");
  const [hasPhone, setHasPhone] = useState(false);
  const [page, setPage] = useState(1);
  const query = new URLSearchParams({ page: String(page), pageSize: "25", ...(q.trim() ? { q: q.trim() } : {}), ...(status ? { status } : {}), ...(source ? { source } : {}), ...(hashtag.trim() ? { hashtag: hashtag.trim() } : {}), ...(hasPhone ? { hasPhone: "true" } : {}) });
  const posts = useQuery({ queryKey: [...POSTS, query.toString()], queryFn: () => api<PostList>(`/linkedin-posts?${query}`) });
  const d = posts.data;
  const reset = <T,>(set: (v: T) => void) => (v: T) => {
    set(v);
    setPage(1);
  };
  const pages = d ? Math.max(1, Math.ceil(d.total / d.pageSize)) : 1;
  return (
    <div className="space-y-4">
      <div className="card flex flex-wrap items-center gap-2 p-3">
        <input className="input min-w-48 flex-1" placeholder="Search in the posts" value={q} onChange={(e) => reset(setQ)(e.target.value)} aria-label="Search" />
        <input className="input w-40" placeholder="#hashtag" value={hashtag} onChange={(e) => reset(setHashtag)(e.target.value)} aria-label="Hashtag" />
        <select className="input w-auto" value={status} onChange={(e) => reset(setStatus)(e.target.value)} aria-label="Status filter">
          <option value="">All statuses</option>
          {STATUSES.map((s) => (
            <option key={s} value={s}>
              {STATUS_LABEL[s]}
              {d?.counts[s] ? ` (${d.counts[s]})` : ""}
            </option>
          ))}
        </select>
        <select className="input w-auto" value={source} onChange={(e) => reset(setSource)(e.target.value)} aria-label="Source filter">
          <option value="">Any source</option>
          <option value="feed">Google Alerts</option>
          <option value="manual">Added by hand</option>
        </select>
        <label className="flex items-center gap-1 text-sm">
          <input type="checkbox" checked={hasPhone} onChange={(e) => reset(setHasPhone)(e.target.checked)} />
          With a number
        </label>
      </div>
      {posts.isPending && <Spinner />}
      {posts.error && <ErrorBox error={posts.error} />}
      {d && d.items.length === 0 && (
        <EmptyState title="No posts here">
          <button className="text-brand-600 underline" onClick={goFind}>
            Find posts
          </button>{" "}
          with a Google Alert, or add one by hand.
        </EmptyState>
      )}
      {d?.items.map((p) => (
        <PostCard key={`${p.id}-${p.aiAt ?? ""}`} post={p} />
      ))}
      {d && d.total > d.pageSize && (
        <div className="flex items-center gap-2">
          <button className="btn" disabled={page <= 1} onClick={() => setPage(page - 1)}>
            ← Prev
          </button>
          <span className="text-sm text-slate-500">
            Page {page} of {pages} · {d.total} posts
          </span>
          <button className="btn" disabled={page >= pages} onClick={() => setPage(page + 1)}>
            Next →
          </button>
        </div>
      )}
    </div>
  );
}

// ---- Tab: find posts ----

const INTENT = ["looking for", "need", "requirement", "hiring", "recommend", "anyone can", "seeking"];

/** The words for Google: the topic, the intent phrases (any of them), hashtags, place, and what to leave out. */
function buildQuery(f: { topic: string; intents: string[]; hashtags: string; place: string; leave: string }) {
  const quote = (s: string) => (/\s/.test(s) ? `"${s}"` : s);
  const parts = ["site:linkedin.com/posts"];
  list(f.topic).forEach((t) => parts.push(quote(t)));
  if (f.intents.length) parts.push(`(${f.intents.map(quote).join(" OR ")})`);
  list(f.hashtags).forEach((h) => parts.push(h.startsWith("#") ? h : `#${h}`));
  list(f.place).forEach((p) => parts.push(quote(p)));
  list(f.leave).forEach((w) => parts.push(`-${quote(w)}`));
  return parts.join(" ");
}

function FindTab() {
  const client = useQueryClient();
  const [f, setF] = useState({ topic: "", intents: ["looking for", "need"], hashtags: "", place: "", leave: "" });
  const feeds = useQuery({ queryKey: FEEDS, queryFn: () => api<{ items: Feed[] }>("/linkedin-post-feeds"), refetchInterval: 60_000 });
  const [name, setName] = useState("");
  const [rssUrl, setRssUrl] = useState("");
  const [include, setInclude] = useState("");
  const [exclude, setExclude] = useState("");
  const done = () => {
    void client.invalidateQueries({ queryKey: FEEDS });
    void client.invalidateQueries({ queryKey: POSTS });
  };
  const create = useMutation({
    mutationFn: () => api("/linkedin-post-feeds", { method: "POST", body: { name, rssUrl, include: list(include), exclude: list(exclude) } }),
    onSuccess: () => {
      setName("");
      setRssUrl("");
      setInclude("");
      setExclude("");
      done();
    },
  });
  const change = useMutation({ mutationFn: (v: { id: string; body: object }) => api(`/linkedin-post-feeds/${v.id}`, { method: "PUT", body: v.body }), onSettled: done });
  const fetchNow = useMutation({ mutationFn: (id: string) => api(`/linkedin-post-feeds/${id}/fetch`, { method: "POST" }), onSettled: done });
  const remove = useMutation({ mutationFn: (id: string) => api(`/linkedin-post-feeds/${id}`, { method: "DELETE" }), onSettled: done });
  const query = buildQuery(f);
  const hasTopic = list(f.topic).length > 0;
  const error = feeds.error ?? create.error ?? change.error ?? fetchNow.error ?? remove.error;
  return (
    <div className="space-y-6">
      <div className="card space-y-3 p-4">
        <h2 className="font-semibold">1. Build the search</h2>
        <p className="text-sm text-slate-500">Tell what kind of post you want. The search is made for Google: it finds public LinkedIn posts without anyone logging in to LinkedIn.</p>
        <div className="grid gap-3 sm:grid-cols-2">
          <label className="text-sm">
            What do they ask for? <span className="text-slate-500">(comma-separated)</span>
            <input className="input mt-1" placeholder="website development, mobile app" value={f.topic} onChange={(e) => setF({ ...f, topic: e.target.value })} />
          </label>
          <label className="text-sm">
            Place <span className="text-slate-500">(optional)</span>
            <input className="input mt-1" placeholder="Noida, Delhi" value={f.place} onChange={(e) => setF({ ...f, place: e.target.value })} />
          </label>
          <label className="text-sm">
            Hashtags <span className="text-slate-500">(optional)</span>
            <input className="input mt-1" placeholder="#webdevelopment" value={f.hashtags} onChange={(e) => setF({ ...f, hashtags: e.target.value })} />
          </label>
          <label className="text-sm">
            Leave out <span className="text-slate-500">(optional)</span>
            <input className="input mt-1" placeholder="hiring, job, vacancy" value={f.leave} onChange={(e) => setF({ ...f, leave: e.target.value })} />
          </label>
        </div>
        <div className="flex flex-wrap items-center gap-x-4 gap-y-2 text-sm">
          <span className="text-slate-500">The post says (any of):</span>
          {INTENT.map((w) => (
            <label key={w} className="flex items-center gap-1">
              <input type="checkbox" checked={f.intents.includes(w)} onChange={(e) => setF({ ...f, intents: e.target.checked ? [...f.intents, w] : f.intents.filter((x) => x !== w) })} />
              {w}
            </label>
          ))}
        </div>
        <div className="flex flex-wrap items-center gap-2 rounded-lg bg-slate-50 p-3 text-sm dark:bg-slate-900">
          <code className="min-w-0 flex-1 break-all">{query}</code>
          <CopyButton text={query} label="Copy search" />
          <a className="btn" aria-disabled={!hasTopic} target="_blank" rel="noreferrer" href={hasTopic ? `https://www.google.com/search?q=${encodeURIComponent(query)}&tbs=qdr:w` : undefined}>
            Search on Google (this week) ↗
          </a>
          <a
            className="btn"
            aria-disabled={!hasTopic}
            target="_blank"
            rel="noreferrer"
            href={hasTopic ? `https://www.linkedin.com/search/results/content/?keywords=${encodeURIComponent(list(f.topic).join(" "))}&datePosted=%22past-week%22&sortBy=%22date_posted%22` : undefined}
          >
            Look on LinkedIn myself ↗
          </a>
        </div>
      </div>

      <div className="card space-y-3 p-4">
        <h2 className="font-semibold">2. Get new posts by themselves (Google Alerts)</h2>
        <ol className="list-decimal space-y-1 pl-5 text-sm text-slate-600 dark:text-slate-300">
          <li>
            Open <a className="text-brand-600 underline" href="https://www.google.com/alerts" target="_blank" rel="noreferrer">google.com/alerts</a>, paste the search above and press <b>Show options</b>.
          </li>
          <li>
            Choose <b>Deliver to: RSS feed</b>, <b>How often: As-it-happens</b>, then <b>Create Alert</b>.
          </li>
          <li>Press the small orange RSS icon next to the alert: copy that page&apos;s address and paste it below.</li>
        </ol>
        <form
          className="grid gap-2 sm:grid-cols-2"
          onSubmit={(e: FormEvent) => {
            e.preventDefault();
            create.mutate();
          }}
        >
          <input className="input" placeholder="Name, e.g. Website development" maxLength={100} value={name} onChange={(e) => setName(e.target.value)} aria-label="Feed name" />
          <input className="input" placeholder="https://www.google.com/alerts/feeds/…" value={rssUrl} onChange={(e) => setRssUrl(e.target.value)} aria-label="RSS address" />
          <input className="input" placeholder="Keep only posts with one of these words (optional)" value={include} onChange={(e) => setInclude(e.target.value)} aria-label="Words to keep" />
          <input className="input" placeholder="Drop posts with any of these words (optional)" value={exclude} onChange={(e) => setExclude(e.target.value)} aria-label="Words to drop" />
          <button className="btn btn-primary sm:col-span-2" disabled={create.isPending || !rssUrl.trim()}>
            {create.isPending ? "Saving…" : "Add feed"}
          </button>
        </form>
        {error && <ErrorBox error={error} />}
        {feeds.isPending && <Spinner />}
        <ul className="divide-y divide-slate-100 dark:divide-slate-800">
          {feeds.data?.items.map((fd) => (
            <li key={fd.id} className="flex flex-wrap items-center gap-2 py-2 text-sm">
              <div className="flex-1">
                <strong>{fd.name}</strong> {!fd.enabled && <span className="text-amber-700">(paused)</span>}
                <span className="block text-xs text-slate-500">
                  {fd.totalAdded} posts added{fd.lastFetchAt ? ` · read ${formatRelative(fd.lastFetchAt)}` : " · not read yet"}
                  {fd.include.length > 0 && ` · keep: ${fd.include.join(", ")}`}
                  {fd.exclude.length > 0 && ` · drop: ${fd.exclude.join(", ")}`}
                </span>
                {fd.lastNote && <span className="block text-xs text-slate-600 dark:text-slate-300">{fd.lastNote}</span>}
              </div>
              <button className="btn" disabled={fetchNow.isPending} onClick={() => fetchNow.mutate(fd.id)}>
                {fetchNow.isPending && fetchNow.variables === fd.id ? "Reading…" : "Read now"}
              </button>
              <button className="btn" onClick={() => change.mutate({ id: fd.id, body: { enabled: !fd.enabled } })}>
                {fd.enabled ? "Pause" : "Start"}
              </button>
              <button className="btn btn-danger" onClick={() => remove.mutate(fd.id)}>
                Delete
              </button>
            </li>
          ))}
        </ul>
        <p className="text-xs text-slate-500">Feeds are read once an hour while the website is awake. Google shows only some posts; it is a help, not a complete list.</p>
      </div>
    </div>
  );
}

// ---- Tab: add by hand ----

function AddTab({ onAdded }: { onAdded: () => void }) {
  const client = useQueryClient();
  const [url, setUrl] = useState("");
  const [author, setAuthor] = useState("");
  const [text, setText] = useState("");
  const [comments, setComments] = useState("");
  const [many, setMany] = useState("");
  const done = () => {
    void client.invalidateQueries({ queryKey: POSTS });
    onAdded();
  };
  const add = useMutation({
    mutationFn: () => api("/linkedin-posts", { method: "POST", body: { url, author: author || null, text: text || null, commentsText: comments || null } }),
    onSuccess: () => {
      setUrl("");
      setAuthor("");
      setText("");
      setComments("");
      done();
    },
  });
  const addMany = useMutation({
    mutationFn: () => api<{ added: number; known: number; bad: string[] }>("/linkedin-posts/links", { method: "POST", body: { urls: many.split(/[\s,]+/).filter(Boolean) } }),
    onSuccess: (r) => {
      if (!r.bad.length) setMany("");
      done();
    },
  });
  return (
    <div className="space-y-6">
      <form
        className="card space-y-3 p-4"
        onSubmit={(e: FormEvent) => {
          e.preventDefault();
          add.mutate();
        }}
      >
        <h2 className="font-semibold">Add one post</h2>
        <p className="text-sm text-slate-500">Open the post on LinkedIn, copy its link (··· → Copy link to post), and paste what you want to keep. Nothing is read from LinkedIn for you.</p>
        <input className="input" placeholder="https://www.linkedin.com/posts/…" value={url} onChange={(e) => setUrl(e.target.value)} aria-label="Post link" />
        <input className="input" placeholder="Author (optional)" maxLength={120} value={author} onChange={(e) => setAuthor(e.target.value)} aria-label="Author" />
        <textarea className="input" rows={5} placeholder="The text of the post (optional, but the AI needs it)" maxLength={20000} value={text} onChange={(e) => setText(e.target.value)} aria-label="Post text" />
        <textarea className="input" rows={5} placeholder="Comments pasted from the page (optional). Numbers and emails people wrote in them are picked out." maxLength={20000} value={comments} onChange={(e) => setComments(e.target.value)} aria-label="Comments" />
        <button className="btn btn-primary" disabled={add.isPending || !url.trim()}>
          {add.isPending ? "Saving…" : "Save post"}
        </button>
        {add.error && <ErrorBox error={add.error} />}
      </form>
      <form
        className="card space-y-3 p-4"
        onSubmit={(e: FormEvent) => {
          e.preventDefault();
          addMany.mutate();
        }}
      >
        <h2 className="font-semibold">Many links at once</h2>
        <textarea className="input" rows={4} placeholder="One link per line" value={many} onChange={(e) => setMany(e.target.value)} aria-label="Post links" />
        <button className="btn" disabled={addMany.isPending || !many.trim()}>
          {addMany.isPending ? "Saving…" : "Add the links"}
        </button>
        {addMany.data && (
          <p className="text-sm">
            {addMany.data.added} added, {addMany.data.known} were there already{addMany.data.bad.length ? `, ${addMany.data.bad.length} are not post links` : ""}.
          </p>
        )}
        {addMany.error && <ErrorBox error={addMany.error} />}
      </form>
    </div>
  );
}

export function LinkedInPostsPage() {
  const [tab, setTab] = useState<"posts" | "find" | "add">("posts");
  const tabs: [typeof tab, ReactNode][] = [
    ["posts", "Posts"],
    ["find", "Find posts"],
    ["add", "Add a post"],
  ];
  return (
    <>
      <PageHeader
        title="LinkedIn Posts"
        subtitle="Posts where people ask for what you offer: find them with a Google Alert or add them by hand, let the AI draft a comment and a message, and post it yourself. Nothing here logs in to LinkedIn or writes on it."
      />
      <nav className="mb-4 flex gap-1 border-b border-slate-200 dark:border-slate-800" aria-label="LinkedIn Posts">
        {tabs.map(([id, label]) => (
          <button
            key={id}
            type="button"
            aria-current={tab === id ? "page" : undefined}
            onClick={() => setTab(id)}
            className={`-mb-px border-b-2 px-4 py-2 text-sm font-medium ${tab === id ? "border-brand-600 text-brand-600" : "border-transparent text-slate-500 hover:text-slate-800 dark:hover:text-slate-200"}`}
          >
            {label}
          </button>
        ))}
      </nav>
      {tab === "posts" && <PostsTab goFind={() => setTab("find")} />}
      {tab === "find" && <FindTab />}
      {tab === "add" && <AddTab onAdded={() => setTab("posts")} />}
    </>
  );
}
