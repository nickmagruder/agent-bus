import type { Platform } from '../shared/platform.ts';
import type { Budget, BudgetSource, BudgetWindow } from './budget.ts';
import { errorMessage, type Logger } from './log.ts';

/** A source of one platform's quota windows (#70, #121). */
export interface BudgetReader {
  /** `signal` ends a read in flight (the broker stopping). */
  read(signal?: AbortSignal): Promise<BudgetWindow[]>;
}

export const BUDGET_POLL = {
  /** How often the broker reads a platform's quota. */
  intervalMs: 30 * 60_000,
  /** Minimum gap after a successful quota read. */
  minGapMs: 5 * 60_000,
  /** Minimum gap after a failed quota read. */
  retryGapMs: 60_000,
  /** The shortest time between a read and one for a turn that ended after it began (#271). */
  turnEndGapMs: 60_000,
} as const;

/** A cooldown follows success. A missing reader returns not_polled.
 * A failed attempt or skipped retry gives the earliest retry time in UTC.
 * Stopping the broker can end a read without a retry time.
 */
export type RefreshOutcome =
  | 'refreshed'
  | 'cooldown'
  | 'failed'
  | 'not_polled'
  | { reason: 'failed' | 'retry_skipped'; retryAt: string };

/**
 * Reads one platform's quota every 30 minutes and on demand (a task for
 * that platform waits for approval, `list_quota` asks, or a session's turn
 * ends), and records it. A failed read, or one with no windows, is logged once
 * until a read works again, and leaves the last reading to go stale. Codex
 * (`codex-limits.ts`), Copilot (`copilot-billing.ts`), and Antigravity
 * (`agy-limits.ts`) each get one.
 */
export class BudgetPoller {
  private readonly platform: Platform;
  private readonly source: BudgetSource;
  /** What the log calls the reading, e.g. "Codex rate limits". */
  private readonly what: string;
  private readonly budget: Budget;
  private readonly reader: BudgetReader;
  private readonly log: Logger;
  private readonly now: () => Date;
  private timer: NodeJS.Timeout | undefined;
  /** The read owed to a turn that ended too soon after the last one (`turnEnded`). */
  private turnTimer: NodeJS.Timeout | undefined;
  private inFlight: Promise<boolean> | undefined;
  private lastAttempt = 0;
  private failing = false;
  private readonly stopping = new AbortController();

  constructor(options: {
    platform: Platform;
    source: BudgetSource;
    what: string;
    budget: Budget;
    reader: BudgetReader;
    log: Logger;
    now?: () => Date;
  }) {
    this.platform = options.platform;
    this.source = options.source;
    this.what = options.what;
    this.budget = options.budget;
    this.reader = options.reader;
    this.log = options.log;
    this.now = options.now ?? (() => new Date());
  }

  /** Reads now, then every `intervalMs`. */
  start(intervalMs: number = BUDGET_POLL.intervalMs): void {
    void this.read();
    this.timer = setInterval(() => void this.read(), intervalMs);
    this.timer.unref();
  }

  /** Stops the timers and ends a read in flight; no read starts after this. */
  stop(): void {
    clearInterval(this.timer);
    this.timer = undefined;
    clearTimeout(this.turnTimer);
    this.turnTimer = undefined;
    this.stopping.abort();
  }

  /**
   * Shares a pending read. Wait five minutes after success or one after failure.
   * Resolves true when a new reading was recorded; never rejects.
   */
  async refresh(): Promise<boolean> {
    return (await this.refreshOutcome()) === 'refreshed';
  }

  /** Reports whether this call shared or started a read, or skipped one. */
  async refreshOutcome(): Promise<RefreshOutcome> {
    if (this.stopping.signal.aborted) return 'failed';
    // A clock set back puts the last read in the future: that's no cooldown (#391).
    const sinceLastMs = this.now().getTime() - this.lastAttempt;
    const gapMs = this.failing ? BUDGET_POLL.retryGapMs : BUDGET_POLL.minGapMs;
    const skipped = !this.inFlight && sinceLastMs >= 0 && sinceLastMs < gapMs;
    if (!skipped && (await this.read())) return 'refreshed';
    if (this.stopping.signal.aborted) return 'failed';
    if (!this.failing) return 'cooldown';
    return {
      reason: skipped ? 'retry_skipped' : 'failed',
      retryAt: new Date(
        Math.max(this.now().getTime(), this.lastAttempt + BUDGET_POLL.retryGapMs),
      ).toISOString(),
    };
  }

  /**
   * A session's turn ended, so it used quota (#271): reads now, or once
   * `turnEndGapMs` has passed since the last read began. A read in flight may
   * have missed this turn, so it isn't shared. Turns that end while a read is
   * owed get that one read; a read for any other reason settles it early.
   */
  turnEnded(): void {
    if (this.stopping.signal.aborted) return;
    const { turnEndGapMs } = BUDGET_POLL;
    const waitMs = this.lastAttempt + turnEndGapMs - this.now().getTime();
    if (waitMs <= 0 && !this.inFlight) {
      void this.read();
      return;
    }
    if (this.turnTimer) return;
    this.turnTimer = setTimeout(
      () => {
        this.turnTimer = undefined;
        // A read can outlast the gap: follow it rather than share it.
        void (this.inFlight ?? Promise.resolve()).then(() => this.read());
      },
      // Capped, in case the clock was set back.
      Math.min(Math.max(waitMs, 0), turnEndGapMs),
    );
    this.turnTimer.unref();
  }

  /** Never rejects. */
  private read(): Promise<boolean> {
    if (this.inFlight) return this.inFlight;
    if (this.stopping.signal.aborted) return Promise.resolve(false);
    clearTimeout(this.turnTimer);
    this.turnTimer = undefined;
    const began = this.now();
    this.lastAttempt = began.getTime();
    this.inFlight = this.reader
      .read(this.stopping.signal)
      .then((windows) => {
        // Recording nothing would delete the last good reading.
        if (windows.length === 0) throw new Error('the answer had no quota windows');
        this.budget.record(this.platform, this.source, windows, undefined, began.toISOString());
        if (this.failing) this.log('info', `reading ${this.what} works again`);
        this.failing = false;
        return true;
      })
      .catch((error: unknown) => {
        if (this.stopping.signal.aborted) return false;
        if (!this.failing) {
          this.log('warn', `could not read ${this.what}`, { error: errorMessage(error) });
        }
        this.failing = true;
        return false;
      })
      .finally(() => {
        this.inFlight = undefined;
      });
    return this.inFlight;
  }
}
