// LinkedIn Posts: reads the user's Google Alerts feeds that are due (every hour).

import type { PostRadarService } from "../services/linkedin/postRadar.js";

export class PostFeedWorker {
  private timer: ReturnType<typeof setInterval> | null = null;
  private round: Promise<unknown> | null = null;

  constructor(
    private readonly posts: PostRadarService,
    private readonly opts: { everyMs?: number; log: (msg: string) => void },
  ) {}

  start() {
    this.timer ??= setInterval(() => void this.runOnce(), this.opts.everyMs ?? 5 * 60_000);
  }

  async stop() {
    if (this.timer) clearInterval(this.timer);
    this.timer = null;
    await this.round;
  }

  runOnce() {
    this.round ??= this.posts
      .step()
      .catch((err) => this.opts.log(`LinkedIn Posts: ${err instanceof Error ? err.message : String(err)}`))
      .finally(() => (this.round = null));
    return this.round;
  }
}
