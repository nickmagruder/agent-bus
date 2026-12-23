import type { Budget } from './budget.ts';
import type { Store } from './store.ts';
import type { TaskAttempt, TaskAttempts } from './task-attempts.ts';
import {
  ATTRIBUTION,
  awaitsAfterReading,
  pairReadings,
  type UnknownReason,
} from './task-attribution.ts';

/** What an attempt did to one quota window (#273). `window` is null with no reading at all. */
export type WindowUsage =
  | { window: string | null; status: 'unknown'; reason: UnknownReason }
  /** Nothing else was seen using the platform. */
  | { window: string; status: 'observed'; percentPoints: number; selfReported: boolean }
  /** Everyone's total, never split between them. */
  | {
      window: string;
      status: 'shared';
      totalPercentPoints: number;
      selfReported: boolean;
      otherTasks: number;
      /** Sessions seen active that held none of those tasks. */
      otherSessions: number;
    };

/**
 * Works out a task attempt's quota use when asked, from the readings and
 * activity already in the audit log (docs/task-usage.md "Attribution").
 */
export class TaskUsage {
  private readonly store: Store;
  private readonly budget: Budget;
  private readonly attempts: TaskAttempts;
  private readonly now: () => Date;

  constructor(deps: { store: Store; budget: Budget; attempts: TaskAttempts; now: () => Date }) {
    this.store = deps.store;
    this.budget = deps.budget;
    this.attempts = deps.attempts;
    this.now = deps.now;
  }

  windowsFor(attempt: TaskAttempt): WindowUsage[] {
    const now = this.now();
    const end = attempt.endedAt === null ? now : new Date(attempt.endedAt);
    const readings = this.budget.readingsBetween(
      attempt.platform,
      new Date(new Date(attempt.startedAt).getTime() - ATTRIBUTION.beforeMs),
      new Date(end.getTime() + ATTRIBUTION.afterMs),
    );
    const pairs = pairReadings(attempt, readings, now);
    if (pairs.length === 0) {
      const reason = awaitsAfterReading(attempt, now) ? 'open' : 'no_before';
      return [{ window: null, status: 'unknown', reason }];
    }
    return pairs.map((pair): WindowUsage => {
      if ('reason' in pair) return { window: pair.window, status: 'unknown', reason: pair.reason };
      const { window, percentPoints, selfReported } = pair;
      const others = this.othersBetween(attempt, pair.before, pair.after);
      return others.otherTasks + others.otherSessions === 0
        ? { window, status: 'observed', percentPoints, selfReported }
        : { window, status: 'shared', totalPercentPoints: percentPoints, selfReported, ...others };
    });
  }

  /** What else used the attempt's platform between its two readings. */
  private othersBetween(attempt: TaskAttempt, from: string, to: string) {
    const { platform, sessionId, taskId } = attempt;
    // Another attempt at the same task counts too: it was a different claim.
    const tasks = this.attempts
      .overlapping(platform, from, to)
      .filter((other) => other.taskId !== taskId || other.attempt !== attempt.attempt);
    const counted = new Set([sessionId, ...tasks.map((other) => other.sessionId)]);
    const sessions = this.store
      .activeSessions(platform, from, to, ATTRIBUTION.openTurnMs)
      .filter((id) => !counted.has(id));
    return {
      otherTasks: new Set(tasks.map((other) => other.taskId)).size,
      otherSessions: sessions.length,
    };
  }
}
