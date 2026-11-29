import {
  buildSearchQuery,
  checkAiAction,
  isDirectorySource,
  isOn,
  nextStatus,
  parseKeywords,
  validateCollectorSettings,
  startsNewJob,
  type AiAction,
  type CollectorCommand,
  type CollectorSettings,
} from "@platform/shared";
import { loadAuthState } from "../storage/auth";
import { IdbOutboxStore, type OutboxPayload } from "../storage/outbox";
import {
  addProcessedKey,
  clearOtherProcessedKeys,
  clearPageState,
  loadCollectorState,
  loadPageState,
  loadProcessedKeys,
  loadSeenIndex,
  nextQueued,
  saveCollectorState,
  savePageState,
  saveSeenIndex,
  withLog,
  type CollectorState,
  type SearchQueue,
} from "../storage/state";
import { buildMapsSearchUrl, MAPS_HOSTS, type MapsPageState } from "../utils/maps";
import type { ContentCommand, ContentEvent, ExtensionMessage, MessageResponse } from "../utils/messages";
import { apiRequest, type ApiResult } from "./apiClient";
import { checkBackend, login, logout } from "./backendSession";
import {
  applyCommand,
  applyFinished,
  applyItemError,
  applyListing,
  applyStartNext,
  applySyncEvent,
  applyJustdialNext,
  applyWatchdog,
  backendStatusFor,
  isCurrentRun,
  newJustdialRun,
} from "./jobController";
import { GrotalRunner } from "./grotalRunner";
import { SulekhaRunner } from "./sulekhaRunner";
import { JustdialRunner } from "./justdialRunner";
import { checkLocalDuplicate } from "./localDedupe";
import { SyncEngine, type SyncEvent } from "./sync";

/** Fixed pause between listings (polite pacing; not randomized). */
const COLLECT_DELAY_MS = 1500;
/** Fast mode: fixed pause between pages of results. */
const FAST_PAGE_DELAY_MS = 1500;
/** Fast mode: pause before the next queued search starts by itself. */
const NEXT_SEARCH_DELAY_MS = 5000;
const MAX_WAIT_MS = 15_000;
const WATCHDOG_ALARM = "collector-watchdog";
const FLUSH_ALARM = "outbox-flush";
const SEARCH_LOAD_TIMEOUT_MS = 20_000;
/** An AI step can take a while (the backend calls the AI provider). */
const AI_STEP_TIMEOUT_MS = 45_000;

// Clicking the toolbar icon opens the side panel.
chrome.runtime.onInstalled.addListener(() => {
  chrome.sidePanel.setPanelBehavior({ openPanelOnActionClick: true }).catch(console.error);
});

chrome.tabs.onRemoved.addListener((tabId) => {
  clearPageState(tabId).catch(console.error);
});

async function getActiveTabId(): Promise<number | null> {
  const [tab] = await chrome.tabs.query({ active: true, lastFocusedWindow: true });
  return tab?.id ?? null;
}

async function loadPage(tabId: number | null): Promise<MapsPageState | null> {
  return tabId === null ? null : loadPageState(tabId);
}

async function tabExists(tabId: number | null): Promise<boolean> {
  if (tabId === null) return false;
  return chrome.tabs.get(tabId).then(() => true, () => false);
}

/** The job's own Maps tab while it is still open, else the active tab. */
async function jobOrActiveTab(state: CollectorState): Promise<number | null> {
  return (await tabExists(state.tabId)) && (await loadPage(state.tabId))?.isMaps ? state.tabId : getActiveTabId();
}

const sleep = (ms: number) => new Promise<void>((r) => setTimeout(r, ms));

// ---- Notifications: the job tells you when it is done or needs you ----

async function notify(title: string, message: string) {
  await chrome.action.setBadgeText({ text: title.startsWith("Done") ? "" : "!" }).catch(() => undefined);
  await chrome.action.setBadgeBackgroundColor({ color: "#b91c1c" }).catch(() => undefined);
  await chrome.notifications
    .create(`collector-${Date.now()}`, { type: "basic", iconUrl: chrome.runtime.getURL("icon-128.png"), title, message, priority: 1 })
    .catch(console.error);
}

chrome.notifications.onClicked.addListener(async (id) => {
  if (!id.startsWith("collector-")) return;
  const state = await loadCollectorState();
  if (state.tabId !== null && (await tabExists(state.tabId))) {
    const tab = await chrome.tabs.update(state.tabId, { active: true });
    if (tab?.windowId !== undefined) await chrome.windows.update(tab.windowId, { focused: true });
  }
  await chrome.action.setBadgeText({ text: "" }).catch(() => undefined);
  chrome.notifications.clear(id);
});

// ---- State updates (one at a time, so rapid clicks / events cannot interleave writes) ----
// Never await a backend call or outbox flush inside updateState.

let queue: Promise<unknown> = Promise.resolve();
function serialized<T>(task: () => Promise<T>): Promise<T> {
  const run = queue.then(task, task);
  queue = run.catch(() => undefined);
  return run;
}

function updateState(update: (s: CollectorState) => CollectorState | null | Promise<CollectorState | null>) {
  return serialized(async () => {
    const state = await loadCollectorState();
    const next = await update(state);
    if (next && next !== state) await saveCollectorState(next);
    return next ?? state;
  });
}

// ---- Backend ----

async function api<T>(method: "GET" | "POST" | "PATCH", path: string, body?: unknown): Promise<ApiResult<T>> {
  const auth = await loadAuthState();
  if (!auth.token) return { ok: false, error: { kind: "unauthorized", message: "Not logged in" } };
  return apiRequest<T>({ baseUrl: auth.backendUrl, token: auth.token }, path, { method, body });
}

// ---- Outbox: everything for the backend goes through here, in order ----

const outbox = new IdbOutboxStore();

async function onSyncEvent(event: SyncEvent) {
  const pending = await outbox.count();
  await updateState((s) => applySyncEvent(s, event, pending));
}

const sync = new SyncEngine(outbox, (method, path, body) => api(method, path, body), onSyncEvent);

function flushSoon() {
  sync
    .flush()
    .then(async (summary) => {
      if (summary.remaining > 0) await chrome.alarms.create(FLUSH_ALARM, { delayInMinutes: 0.5 });
      else await chrome.alarms.clear(FLUSH_ALARM);
    })
    .catch(console.error);
}

async function enqueue(payload: OutboxPayload) {
  await outbox.add(payload, Date.now());
  const pending = await outbox.count();
  await updateState((s) => ({ ...s, sync: { ...s.sync, pending } }));
  flushSoon();
}

function statusUpdate(jobId: string | null, status: Extract<OutboxPayload, { kind: "status" }>["status"], reason: string | null) {
  return jobId ? enqueue({ kind: "status", jobId, status, reason }) : Promise.resolve();
}

// ---- Justdial and Grotal jobs (the background drives the job's own tab) ----

const runnerDeps = {
  loadState: loadCollectorState,
  updateState,
  enqueue,
  statusUpdate,
  finished: (state: CollectorState) => afterRun(state),
};
const justdial = new JustdialRunner(runnerDeps);
const grotal = new GrotalRunner(runnerDeps);
const sulekha = new SulekhaRunner(runnerDeps);

/** Jobs the background drives by itself (Justdial, Grotal, Sulekha): no Maps page needed. */
const isJustdial = (s: CollectorState) => isDirectorySource(s.jobSettings?.source);

/** Runs the current Justdial, Grotal or Sulekha job (each runner only takes its own source). */
function runDirectory() {
  justdial.run().catch(console.error);
  grotal.run().catch(console.error);
  sulekha.run().catch(console.error);
}

async function startJustdialJob(settings: CollectorSettings): Promise<MessageResponse<unknown>> {
  const keywords = parseKeywords(settings.keyword);
  const current = await loadCollectorState();
  if (!nextStatus(current.status, "start")) return { ok: false, error: `Cannot start while ${current.status}` };
  const firstError = Object.values(validateCollectorSettings(settings))[0];
  if (firstError) return { ok: false, error: firstError };

  if (current.queue) {
    for (const job of current.queue.jobs.slice(current.queue.index + 1)) await statusUpdate(job.id, "stopped", "queue_replaced");
  }
  await sync.flush();
  const created = await createBackendJob(settings, keywords);
  if (!created.ok) return created;

  // Shown to the user (they asked for Justdial or Grotal); the Google Maps look-up tab stays in the background.
  const tab = await chrome.tabs.create({ url: "about:blank", active: true });
  if (tab.id === undefined) return { ok: false, error: `Could not open a ${settings.source === "grotal" ? "Grotal" : settings.source === "sulekha" ? "Sulekha" : "Justdial"} tab` };
  const now = Date.now();
  let state = newJustdialRun({ ...current, queue: null }, settings, keywords[0]!, now, tab.id);
  await clearOtherProcessedKeys(state.runId);
  state = await updateState(() => ({ ...state, backendJobId: created.jobId, queue: created.queue }));

  // "Send the new leads to an email campaign" for every search of this job.
  if (settings.jdTemplateId && settings.source === "justdial") {
    const ids = created.queue ? created.queue.jobs.map((j) => j.id) : [created.jobId];
    for (const id of ids) {
      const res = await api("POST", `/api/justdial/jobs/${encodeURIComponent(id)}/auto-campaign`, { templateId: settings.jdTemplateId });
      if (!res.ok) state = await updateState((s) => withLog(s, "warning", `Automatic email campaign not set: ${res.error.message}`));
    }
    state = await updateState((s) => withLog(s, "info", "New leads with an email will go into an email campaign when the search finishes"));
  }
  await chrome.alarms.create(WATCHDOG_ALARM, { periodInMinutes: 0.5 });
  runDirectory();
  return { ok: true, data: state };
}

async function startNextJustdial(): Promise<MessageResponse<unknown>> {
  const current = await loadCollectorState();
  const dry = applyJustdialNext(current);
  if (!dry.ok) return dry;
  await sync.flush();
  const run = await markRunning(dry.state.backendJobId!);
  if (!run.ok) return { ok: false, error: `Backend: ${run.error}` };
  let tabId = dry.state.tabId;
  if (!(await tabExists(tabId))) tabId = (await chrome.tabs.create({ url: "about:blank", active: false })).id ?? null;
  await clearOtherProcessedKeys(dry.state.runId);
  const state = await updateState(() => ({ ...dry.state, tabId }));
  runDirectory();
  return { ok: true, data: state };
}

// ---- Content script runner ----

async function sendToTab(tabId: number, command: ContentCommand): Promise<boolean> {
  try {
    await chrome.tabs.sendMessage(tabId, command);
    return true;
  } catch {
    return false;
  }
}

/** Starts (or resumes) the content-script runner for the current job. */
async function startRunner(): Promise<void> {
  const state = await loadCollectorState();
  if (!state.runId || state.tabId === null || !state.jobSettings) return;
  const ok = await sendToTab(state.tabId, {
    type: "RUN_JOB",
    runId: state.runId,
    searchKeyword: state.jobSettings.keyword.trim(),
    searchQuery: buildSearchQuery(state.jobSettings.keyword, state.jobSettings.location),
    fast: isOn(state.jobSettings.fastMode),
    location: state.jobSettings.location.trim() || null,
    fields: state.jobSettings.fields,
    maxRecords: state.jobSettings.maxRecords,
    processedKeys: await loadProcessedKeys(state.runId),
    delayMs: isOn(state.jobSettings.fastMode) ? FAST_PAGE_DELAY_MS : COLLECT_DELAY_MS,
    aiAssist: !!state.jobSettings.aiAssist,
  });
  if (ok) {
    await chrome.alarms.create(WATCHDOG_ALARM, { periodInMinutes: 0.5 });
    return;
  }
  await updateState((s) =>
    withLog({ ...s, status: "paused" }, "error", "Could not reach the Maps tab. Reload the Google Maps tab, then press RESUME"),
  );
  await statusUpdate(state.backendJobId, "paused", "maps_tab_unreachable");
}

/** One AI step for the content script: asked from the backend (the AI key never reaches the extension). */
async function aiAssist(event: Extract<ContentEvent, { type: "JOB_AI_ASSIST" }>, tabId: number): Promise<MessageResponse<AiAction>> {
  const state = await loadCollectorState();
  if (!isCurrentRun(state, event.runId) || state.tabId !== tabId || !state.jobSettings) return { ok: false, error: "Not the current run" };
  if (!state.jobSettings.aiAssist) return { ok: false, error: "AI assist is off for this job" };
  if (!state.backendJobId) return { ok: false, error: "AI assist needs the backend connection" };

  const auth = await loadAuthState();
  if (!auth.token) return { ok: false, error: "Not logged in to the backend" };
  const query = buildSearchQuery(state.jobSettings.keyword, state.jobSettings.location);
  const res = await apiRequest<{ action: AiAction; stepsLeft: number }>(
    { baseUrl: auth.backendUrl, token: auth.token, timeoutMs: AI_STEP_TIMEOUT_MS },
    "/api/ai/next-action",
    { method: "POST", body: { jobId: state.backendJobId, query, snapshot: event.snapshot, history: event.history } },
  );
  if (!res.ok) {
    await updateState((s) => withLog(s, "warning", `AI assist: ${res.error.message}`));
    return { ok: false, error: res.error.message };
  }
  const checked = checkAiAction(res.data.action, event.snapshot);
  if (!checked.ok) return { ok: false, error: `AI answer rejected: ${checked.error}` };
  const a = checked.action;
  const label = a.action === "click" ? event.snapshot.candidates.find((c) => c.i === a.target)?.label : null;
  await updateState((s) =>
    withLog(s, "info", `AI step: ${a.action}${label ? ` "${label}"` : ""}${a.note ? ` (${a.note})` : ""}. ${res.data.stepsLeft} left for this job`),
  );
  return { ok: true, data: a };
}

/** AI assist asked to open the job's search again: done here, always the job's own Maps search URL. */
async function reopenSearch(): Promise<void> {
  const state = await loadCollectorState();
  if (state.status !== "running" || state.tabId === null || !state.jobSettings) return;
  const query = buildSearchQuery(state.jobSettings.keyword, state.jobSettings.location);
  const since = Date.now();
  await chrome.tabs.update(state.tabId, { url: buildMapsSearchUrl(query) });
  if (await waitForSearchPage(state.tabId, query, since)) {
    await startRunner();
    return;
  }
  await updateState((s) => withLog({ ...s, status: "paused" }, "error", `The search "${query}" did not load in Maps. Check the tab, then press RESUME`));
  await statusUpdate(state.backendJobId, "paused", "search_did_not_load");
}

async function handleContentEvent(event: ContentEvent, tabId: number): Promise<MessageResponse<unknown>> {
  if (event.type === "PAGE_STATE") {
    await savePageState(tabId, event.page);
    return { ok: true, data: undefined };
  }
  if (event.type === "JOB_AI_ASSIST") return aiAssist(event, tabId);
  if (event.type === "JOB_WAIT") {
    // Fast mode keeps time here: Chrome slows timers in background tabs, not in the extension.
    const current = await loadCollectorState();
    if (!isCurrentRun(current, event.runId) || current.tabId !== tabId) return { ok: false, error: "Not the current run" };
    await updateState((s) => (isCurrentRun(s, event.runId) ? { ...s, lastHeartbeatAt: Date.now() } : null));
    await sleep(Math.min(Math.max(0, event.ms), MAX_WAIT_MS));
    return { ok: true, data: undefined };
  }

  let toSend: OutboxPayload | null = null;
  let backendStatus: { status: "completed" | "paused"; reason: string } | null = null;

  const state = await updateState(async (s) => {
    // Ignore events from an older run or from a different tab.
    if (!isCurrentRun(s, event.runId) || s.tabId !== tabId) return null;
    switch (event.type) {
      case "JOB_PROCESSED":
        await addProcessedKey(event.runId, event.clientKey);
        return null;
      case "JOB_LISTING": {
        const { duplicateOf, index } = await checkLocalDuplicate(await loadSeenIndex(event.runId), event.listing);
        await saveSeenIndex(event.runId, index);
        if (s.backendJobId) {
          const { clientKey, ...lead } = event.listing;
          toSend = { kind: "lead", jobId: s.backendJobId, clientKey, lead };
        }
        return applyListing(s, event.listing, Date.now(), duplicateOf);
      }
      case "JOB_ITEM_ERROR":
        if (s.backendJobId) {
          toSend = { kind: "error", jobId: s.backendJobId, clientKey: event.clientKey, name: event.name, message: event.message };
        }
        return applyItemError(s, event.name, event.message);
      case "JOB_HEARTBEAT":
        return { ...s, lastHeartbeatAt: Date.now() };
      case "JOB_FINISHED":
        backendStatus = backendStatusFor(event.outcome);
        return applyFinished(s, event.outcome);
    }
  });

  if (toSend) await enqueue(toSend);
  const bs = backendStatus as { status: "completed" | "paused"; reason: string } | null;
  if (bs) await statusUpdate(state.backendJobId, bs.status, bs.reason);
  if (event.type === "JOB_FINISHED" && event.outcome.reason === "ai_search" && state.runId === event.runId) {
    if (state.status === "running") reopenSearch().catch(console.error);
    else await statusUpdate(state.backendJobId, "paused", "ai_search_limit");
  }
  if (event.type === "JOB_FINISHED" && state.runId === event.runId) afterRun(state).catch(console.error);
  return { ok: true, data: undefined };
}

/** After a search ends: start the next queued one by itself, or tell the user. */
async function afterRun(state: CollectorState): Promise<void> {
  const total = (s: CollectorState) => `${s.counters.found} listings read`;
  if (state.status === "paused") {
    const why = [...state.log].reverse().find((l) => l.level === "error")?.message ?? "The job is paused";
    await notify("Maps collector needs you", why);
    return;
  }
  if (state.status !== "completed") return;
  const next = nextQueued(state);
  if (next && state.jobSettings && isOn(state.jobSettings.autoNext)) {
    await updateState((s) => withLog(s, "info", `Next search starts in ${NEXT_SEARCH_DELAY_MS / 1000} s: "${next.keyword}"`));
    await sleep(NEXT_SEARCH_DELAY_MS);
    // The user may have started something else meanwhile.
    const now = await loadCollectorState();
    if (now.runId !== state.runId || now.status !== "completed") return;
    const res = isJustdial(now) ? await startNextJustdial() : await startNextInQueue(true);
    if (!res.ok) {
      await updateState((s) => withLog(s, "error", `Could not start the next search: ${res.error}. Press START NEXT`));
      await notify("Maps collector needs you", `Could not start the next search: ${res.error}`);
    }
    return;
  }
  const searches = state.queue ? `${state.queue.jobs.length} searches, ` : "";
  await notify("Done: Maps collector", `${searches}${total(state)} (last search: ${state.jobLabel ?? ""})`);
}

// ---- Commands ----

/** Creates the backend job(s) for a new search and marks the first one running. */
async function createBackendJob(
  settings: CollectorSettings,
  keywords: string[],
): Promise<{ ok: true; jobId: string; queue: SearchQueue | null } | { ok: false; error: string }> {
  const location = settings.location.trim() || null;
  let jobId: string;
  let searchQueue: SearchQueue | null = null;

  if (keywords.length > 1) {
    const res = await api<{ queueId: string; jobs: { id: string; searchKeyword: string }[] }>("POST", "/api/jobs/queue", {
      keywords,
      location,
      maxRecords: settings.maxRecords,
    });
    if (!res.ok) return { ok: false, error: `Could not create the job on the backend: ${res.error.message}` };
    searchQueue = { queueId: res.data.queueId, jobs: res.data.jobs.map((j) => ({ id: j.id, keyword: j.searchKeyword })), index: 0 };
    jobId = searchQueue.jobs[0]!.id;
  } else {
    const res = await api<{ job: { id: string } }>("POST", "/api/jobs", {
      searchKeyword: keywords[0],
      location,
      maxRecords: settings.maxRecords,
    });
    if (!res.ok) return { ok: false, error: `Could not create the job on the backend: ${res.error.message}` };
    jobId = res.data.job.id;
  }

  const run = await markRunning(jobId);
  return run.ok ? { ok: true, jobId, queue: searchQueue } : run;
}

async function markRunning(jobId: string): Promise<{ ok: true } | { ok: false; error: string }> {
  const res = await api("PATCH", `/api/jobs/${encodeURIComponent(jobId)}`, { status: "running" });
  return res.ok ? { ok: true } : { ok: false, error: res.error.message };
}

/** Opens the search in a new tab behind the current one and waits until Maps shows it. */
async function openBackgroundSearch(query: string): Promise<{ tabId: number; page: MapsPageState } | { error: string }> {
  const since = Date.now();
  const tab = await chrome.tabs.create({ url: buildMapsSearchUrl(query), active: false });
  if (tab.id === undefined) return { error: "Could not open a Google Maps tab" };
  const page = await waitForSearchPage(tab.id, query, since);
  return page ? { tabId: tab.id, page } : { error: `The search "${query}" did not load in Maps. Try again` };
}

async function startNewJob(settings: CollectorSettings): Promise<MessageResponse<unknown>> {
  if (isDirectorySource(settings.source)) return startJustdialJob(settings);
  // A source this background does not know (the panel is newer): never fall back to Google Maps.
  if (settings.source && settings.source !== "google_maps") return { ok: false, error: "The extension was updated: reload it on chrome://extensions, then start again" };
  const keywords = parseKeywords(settings.keyword);
  const current = await loadCollectorState();
  let tabId = await getActiveTabId();
  let page = await loadPage(tabId);
  if (isOn(settings.runInBackground) && keywords[0]) {
    // Check the settings before opening anything.
    if (!nextStatus(current.status, "start")) return { ok: false, error: `Cannot start while ${current.status}` };
    const firstError = Object.values(validateCollectorSettings(settings))[0];
    if (firstError) return { ok: false, error: firstError };
    const opened = await openBackgroundSearch(buildSearchQuery(keywords[0], settings.location));
    if ("error" in opened) return { ok: false, error: opened.error };
    ({ tabId, page } = opened);
  }
  const dry = applyCommand(current, "start", settings, page, Date.now(), tabId, keywords[0]);
  if (!dry.ok) return dry;

  // Searches left over from a previous queue are cancelled, then pending updates are sent first
  // so the backend sees the previous job's final status before this one starts.
  if (current.queue) {
    for (const job of current.queue.jobs.slice(current.queue.index + 1)) await statusUpdate(job.id, "stopped", "queue_replaced");
  }
  await sync.flush();

  const created = await createBackendJob(settings, keywords);
  if (!created.ok) return created;

  await clearOtherProcessedKeys(dry.state.runId);
  let state = await updateState(() => ({ ...dry.state, backendJobId: created.jobId, queue: created.queue }));
  if (settings.aiAssist) {
    const ai = await api<{ enabled: boolean; model: string | null }>("GET", "/api/ai/status");
    state = await updateState((s) =>
      ai.ok && ai.data.enabled
        ? withLog(s, "info", `AI assist on (${ai.data.model}): used only if the results list cannot be found`)
        : withLog(s, "warning", "AI assist is not set up on the backend (AI_PROVIDER), so it will not be used"),
    );
  }
  await startRunner();
  return { ok: true, data: state };
}

async function waitForSearchPage(tabId: number, query: string, since: number): Promise<MapsPageState | null> {
  const end = Date.now() + SEARCH_LOAD_TIMEOUT_MS;
  while (Date.now() < end) {
    const page = await loadPageState(tabId);
    if (page && page.updatedAt >= since && page.isSearch && page.query?.toLowerCase() === query.toLowerCase()) return page;
    await new Promise((r) => setTimeout(r, 500));
  }
  return null;
}

async function startNextInQueue(inJobTab = false): Promise<MessageResponse<unknown>> {
  const current = await loadCollectorState();
  const next = nextQueued(current);
  if (!next || !current.jobSettings) return { ok: false, error: "No more searches in the queue" };
  const tabId = inJobTab ? (current.tabId !== null && (await tabExists(current.tabId)) ? current.tabId : null) : await jobOrActiveTab(current);
  if (tabId === null || !(await loadPage(tabId))?.isMaps) return { ok: false, error: "Open Google Maps in the active tab first" };

  const query = buildSearchQuery(next.keyword, current.jobSettings.location);
  const since = Date.now();
  await chrome.tabs.update(tabId, { url: buildMapsSearchUrl(query) });
  const page = await waitForSearchPage(tabId, query, since);
  if (!page) return { ok: false, error: `The search "${query}" did not load in Maps. Try again` };

  const dry = applyStartNext(await loadCollectorState(), page, Date.now(), tabId);
  if (!dry.ok) return dry;
  await sync.flush();
  const run = await markRunning(next.id);
  if (!run.ok) return { ok: false, error: `Backend: ${run.error}` };

  await clearOtherProcessedKeys(dry.state.runId);
  const state = await updateState(() => dry.state);
  await startRunner();
  return { ok: true, data: state };
}

async function handleCommand(command: CollectorCommand, settings: CollectorSettings): Promise<MessageResponse<unknown>> {
  const current = await loadCollectorState();
  if (command === "start" && startsNewJob(current.status)) return startNewJob(settings);
  if (command === "start" && isJustdial(current) && current.status === "paused") {
    // Justdial runs from the background: resume in the job's tab (reopened if it was closed).
    let tabId = current.tabId;
    if (!(await tabExists(tabId))) tabId = (await chrome.tabs.create({ url: "about:blank", active: false })).id ?? null;
    const state = await updateState((s) => withLog({ ...s, status: "running", tabId, lastHeartbeatAt: Date.now() }, "info", "Job resumed"));
    await statusUpdate(state.backendJobId, "running", null);
    await chrome.alarms.create(WATCHDOG_ALARM, { periodInMinutes: 0.5 });
    runDirectory();
    return { ok: true, data: state };
  }

  let error: string | null = null;
  const state = await updateState(async (s) => {
    const tabId = await jobOrActiveTab(s);
    const result = applyCommand(s, command, settings, await loadPage(tabId), Date.now(), tabId);
    if (!result.ok) {
      error = result.error;
      return null;
    }
    return result.state;
  });
  if (error) return { ok: false, error };

  if (command === "start") {
    await statusUpdate(state.backendJobId, "running", null); // resume
    await startRunner();
  } else {
    if (current.tabId !== null && current.runId) {
      await sendToTab(current.tabId, { type: "CONTROL", runId: current.runId, control: command });
    }
    await statusUpdate(state.backendJobId, command === "pause" ? "paused" : "stopped", "user");
  }
  return { ok: true, data: state };
}

// ---- Message routing ----

async function handle(message: ExtensionMessage, sender: chrome.runtime.MessageSender): Promise<MessageResponse<unknown>> {
  // Messages from content scripts (inside web pages) are limited to page/job reports.
  // Everything else must come from an extension page such as the side panel.
  if (sender.tab) {
    if (sender.tab.id === undefined) return { ok: false, error: "No sender tab" };
    if (message.type === "PAGE_STATE" || message.type.startsWith("JOB_")) {
      return handleContentEvent(message as ContentEvent, sender.tab.id);
    }
    return { ok: false, error: "Not allowed from a web page" };
  }

  switch (message.type) {
    case "GET_BACKEND_STATUS":
      return { ok: true, data: await checkBackend() };

    case "LOGIN": {
      const status = await login(message.backendUrl, message.email, message.password);
      flushSoon(); // send anything that waited while logged out
      return { ok: true, data: status };
    }

    case "LOGOUT":
      return { ok: true, data: await logout() };

    case "GET_ACTIVE_PAGE":
      return { ok: true, data: await loadPage(await getActiveTabId()) };

    case "OPEN_SEARCH": {
      const query = message.query.trim();
      if (!query) return { ok: false, error: "Enter a search keyword first" };
      const url = buildMapsSearchUrl(query);
      const tabId = await getActiveTabId();
      const page = await loadPage(tabId);
      // Reuse the active tab only when it is already Google Maps.
      if (tabId !== null && page?.isMaps) await chrome.tabs.update(tabId, { url });
      else await chrome.tabs.create({ url });
      return { ok: true, data: undefined };
    }

    case "COMMAND":
      return handleCommand(message.command, message.settings);

    case "START_NEXT":
      await chrome.action.setBadgeText({ text: "" }).catch(() => undefined);
      return isJustdial(await loadCollectorState()) ? startNextJustdial() : startNextInQueue();

    case "GET_EMAIL_TEMPLATES": {
      const res = await api<{ items: { id: string; name: string; channel?: string }[] }>("GET", "/api/templates");
      if (!res.ok) return { ok: false, error: res.error.message };
      return { ok: true, data: res.data.items.filter((t) => !t.channel || t.channel === "email").map((t) => ({ id: t.id, name: t.name })) };
    }

    case "RETRY_SYNC":
      flushSoon();
      return { ok: true, data: undefined };

    default:
      return { ok: false, error: "Unknown message" };
  }
}

chrome.runtime.onMessage.addListener((message: ExtensionMessage, sender, sendResponse) => {
  handle(message, sender)
    .then(sendResponse)
    .catch((err: unknown) => sendResponse({ ok: false, error: err instanceof Error ? err.message : String(err) }));
  return true; // keep the channel open for the async response
});

chrome.alarms.onAlarm.addListener((alarm) => {
  if (alarm.name === FLUSH_ALARM) {
    flushSoon();
    return;
  }
  if (alarm.name !== WATCHDOG_ALARM) return;
  // If the Maps tab goes silent while running (navigated to a CAPTCHA page, closed, crashed),
  // pause the job instead of showing "running" forever.
  let pausedJobId: string | null = null;
  updateState(async (state) => {
    if (state.status !== "running") {
      await chrome.alarms.clear(WATCHDOG_ALARM);
      return null;
    }
    if (isJustdial(state)) {
      // The background drives Justdial jobs: if Chrome restarted the background, carry on.
      if (!justdial.isActive(state.runId) && !grotal.isActive(state.runId) && !sulekha.isActive(state.runId)) runDirectory();
      return null;
    }
    const next = applyWatchdog(state);
    if (next) pausedJobId = state.backendJobId;
    return next;
  })
    .then(async () => {
      if (!pausedJobId) return;
      await statusUpdate(pausedJobId, "paused", "lost_contact_with_maps_tab");
      await notify("Maps collector needs you", "Lost contact with the Maps tab (closed, changed, or a security check). Check it, then press RESUME");
    })
    .catch(console.error);
});

// Whenever the service worker starts (browser start, wake-up): send anything left in the outbox.
outbox
  .count()
  .then((pending) => updateState((s) => ({ ...s, sync: { ...s.sync, pending } })))
  .then(flushSoon)
  .catch(console.error);

console.info(`[maps-collector] service worker ready (hosts: ${MAPS_HOSTS.join(", ")})`);
