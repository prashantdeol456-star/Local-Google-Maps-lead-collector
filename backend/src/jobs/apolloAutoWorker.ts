// Apollo auto-fetch: looks every minute for a saved search that is due and fetches one batch of it.

import type { ApolloAutoService } from "../services/enrich/apolloAuto.js";

export class ApolloAutoWorker {
  private timer: ReturnType<typeof setInterval> | null = null;
  private round: Promise<unknown> | null = null;

  constructor(
    private readonly auto: ApolloAutoService,
    private readonly opts: { everyMs?: number; log: (msg: string) => void },
  ) {}

  start() {
    this.timer ??= setInterval(() => void this.runOnce(), this.opts.everyMs ?? 60_000);
  }

  async stop() {
    if (this.timer) clearInterval(this.timer);
    this.timer = null;
    await this.round;
  }

  runOnce() {
    this.round ??= this.auto
      .step()
      .catch((err) => this.opts.log(`Apollo auto-fetch: ${err instanceof Error ? err.message : String(err)}`))
      .finally(() => (this.round = null));
    return this.round;
  }
}
