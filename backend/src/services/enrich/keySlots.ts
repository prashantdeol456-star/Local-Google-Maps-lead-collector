// Up to 5 keys per provider, for a user who has several (paid) accounts of it. Key 1 is used until
// its credits run out or the provider refuses it, then key 2, and so on. A "slow down" (rate limit)
// answer never switches keys. Hunter is not included: its terms allow one account per person.
//
// Services read and write "the account of the current slot"; this file says which slot that is.

import { AsyncLocalStorage } from "node:async_hooks";
import { AppError, Errors } from "../../utils/errors.js";
import type { RevealOutcome } from "./apolloService.js";

export const MAX_KEYS = 5;
const SLOTS = Array.from({ length: MAX_KEYS }, (_, i) => i + 1);
const slot = new AsyncLocalStorage<number>();

export const currentSlot = () => slot.getStore() ?? 1;
export const inSlot = <T>(n: number, fn: () => T): T => slot.run(n, fn);
/** Account row id of the current slot; slot 1 keeps the id used before there were slots. */
export const slotId = (base: string) => (currentSlot() === 1 ? base : `${base}#${currentSlot()}`);

interface SlotStatus {
  configured: boolean;
  keyHint: string | null;
  status: string | null;
  credits: Record<string, number> | null;
}

/** All saved keys, and one summary of them: usable if any is, credits of the usable ones added up. */
export async function slotOverview<S extends SlotStatus>(here: () => Promise<S>) {
  const all = await Promise.all(SLOTS.map((n) => inSlot(n, async () => ({ slot: n, ...(await here()) }))));
  const keys = all.filter((k) => k.configured);
  const usable = keys.filter((k) => k.status !== "disabled");
  const first = usable[0] ?? keys[0] ?? all[0]!;
  let credits: Record<string, number> | null = null;
  for (const k of usable) {
    if (!k.credits) continue;
    // Held credits are counted per key, so they add up like the rest.
    credits = Object.fromEntries(Object.entries(k.credits).map(([name, v]) => [name, v + (credits?.[name] ?? 0)]));
  }
  const { slot: _slot, ...summary } = first;
  return { ...(summary as unknown as S), credits: credits as S["credits"], keys };
}

/** The saved keys that can be asked, in order; when there is none, the first saved one (so the caller hears why). */
export async function slotOrder(here: () => Promise<{ configured: boolean; status: string | null }>): Promise<number[]> {
  const all = await Promise.all(SLOTS.map((n) => inSlot(n, async () => ({ n, ...(await here()) }))));
  const usable = all.filter((k) => k.configured && k.status !== "disabled").map((k) => k.n);
  return usable.length ? usable : [all.find((k) => k.configured)?.n ?? 1];
}

/** The same key twice would only count its credits twice. */
export async function refuseSameKey(here: () => Promise<{ keyHint: string | null }>, hint: string) {
  for (const n of SLOTS) {
    if (n === currentSlot()) continue;
    if ((await inSlot(n, here)).keyHint === hint) throw Errors.badRequest(`This key is saved already (key ${n})`);
  }
}

/** Is this the key's own problem (no credits, refused), so that another key may answer? */
async function keyProblem(err: unknown, usableHere: () => Promise<boolean>) {
  if (!(err instanceof AppError)) return false;
  return err.code === "NO_CREDITS" || !(await usableHere());
}

/** One question: asked with the next key when this one has no credits left or is refused. */
export async function oneAcrossKeys<T>(slots: number[], usableHere: () => Promise<boolean>, run: () => Promise<T>): Promise<T> {
  for (let i = 0; ; i++) {
    try {
      return await inSlot(slots[i]!, run);
    } catch (err) {
      if (i + 1 >= slots.length || !(await inSlot(slots[i]!, () => keyProblem(err, usableHere)))) throw err;
    }
  }
}

/** A list: what one key could not ask (`nextKey`) goes to the next key. */
export async function listAcrossKeys<R extends { items: RevealOutcome[]; creditsLeft: number | null }>(
  ids: string[],
  slots: number[],
  usableHere: () => Promise<boolean>,
  run: (ids: string[]) => Promise<R>,
): Promise<{ items: RevealOutcome[]; creditsLeft: number | null }> {
  const done = new Map<string, RevealOutcome>();
  let creditsLeft: number | null = null;
  let remaining = ids;
  for (let i = 0; i < slots.length && remaining.length; i++) {
    let r: R;
    try {
      r = await inSlot(slots[i]!, () => run(remaining));
    } catch (err) {
      if (i + 1 < slots.length && (await inSlot(slots[i]!, () => keyProblem(err, usableHere)))) continue;
      if (done.size) break;
      throw err;
    }
    creditsLeft = r.creditsLeft ?? creditsLeft;
    for (const item of r.items) done.set(item.id, item);
    remaining = r.items.filter((x) => x.nextKey).map((x) => x.id);
  }
  const items = ids.flatMap((id) => {
    const item = done.get(id);
    if (!item) return [];
    const { nextKey: _nextKey, ...rest } = item;
    return [rest];
  });
  return { items, creditsLeft };
}
