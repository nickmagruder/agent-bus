import type { WorkerPlatform } from '../../../src/shared/platform.ts';
import {
  WorkerFailure,
  type CliWorkerAdapter,
  type ResumeOptions,
  type WorkerBrief,
  type WorkerInput,
  type WorkerStartOptions,
  type WorkerTurnResult,
  type WorkerUpdate,
} from '../../../src/broker/workers/types.ts';

/**
 * One scripted step: a value to return, an error to throw, a promise the
 * test settles, or `'hang'` to wait until `cancel()` (a prompt ends
 * `cancelled`) or `close()` (anything pending rejects as `exited`), as the
 * real adapter does.
 */
export type Step<T> = T | Error | Promise<T> | 'hang';

export interface FakeScript {
  start?: Step<{ sessionId: string; model?: string }>;
  prompt?: Step<WorkerTurnResult>;
  /** Runs when the prompt arrives, before its step: what the worker does in its turn. */
  onPrompt?: (brief: WorkerBrief, update: (u: WorkerUpdate) => void) => void;
  /** Each resumed turn's step, in order (default: end_turn). */
  resume?: Step<WorkerTurnResult>[];
  /** Runs when a resumed turn's inputs arrive, before its step. */
  onResume?: (inputs: readonly WorkerInput[], update: (u: WorkerUpdate) => void) => void;
  /** `close()` resolves only once this does (a slow teardown). */
  closeWhen?: Promise<void>;
  /** The exit code `close()` reports (default 0; null: the exit wasn't seen). */
  exitCode?: number | null;
}

const END_TURN: WorkerTurnResult = {
  stopReason: 'end_turn',
  text: 'done',
  truncated: false,
};

/**
 * A scripted `CliWorkerAdapter` for supervisor tests (#177): it records
 * every call and the start options, and never starts a process. The fake
 * ACP server stays for adapter-level tests.
 */
export class FakeAdapter implements CliWorkerAdapter {
  readonly platform: WorkerPlatform = 'claude';
  readonly calls: string[] = [];
  readonly briefs: WorkerBrief[] = [];
  readonly resumes: (readonly WorkerInput[])[] = [];
  readonly resumeOptions: (ResumeOptions | undefined)[] = [];
  startOptions: WorkerStartOptions | undefined;
  private readonly script: FakeScript;
  private pending:
    | { kind: 'start' | 'prompt'; resolve: (value: never) => void; reject: (error: Error) => void }
    | undefined;

  constructor(script: FakeScript = {}) {
    this.script = script;
  }

  async start(options: WorkerStartOptions): Promise<{ sessionId: string; model?: string }> {
    this.calls.push('start');
    this.startOptions = options;
    return this.step('start', this.script.start ?? { sessionId: 'cli-session-1' });
  }

  async prompt(
    brief: WorkerBrief,
    onUpdate?: (u: WorkerUpdate) => void,
  ): Promise<WorkerTurnResult> {
    this.calls.push('prompt');
    this.briefs.push(brief);
    this.script.onPrompt?.(brief, (u) => onUpdate?.(u));
    return this.step('prompt', this.script.prompt ?? END_TURN);
  }

  async resume(
    inputs: readonly WorkerInput[],
    onUpdate?: (u: WorkerUpdate) => void,
    options?: ResumeOptions,
  ): Promise<WorkerTurnResult> {
    this.calls.push('resume');
    this.resumes.push(inputs);
    this.resumeOptions.push(options);
    this.script.onResume?.(inputs, (u) => onUpdate?.(u));
    return this.step('prompt', this.script.resume?.shift() ?? END_TURN);
  }

  async cancel(): Promise<void> {
    this.calls.push('cancel');
    if (this.pending?.kind === 'prompt') {
      const { resolve } = this.pending;
      this.pending = undefined;
      resolve({ stopReason: 'cancelled', text: '', truncated: false } as never);
    }
  }

  async close(): Promise<{ code: number | null }> {
    this.calls.push('close');
    if (this.pending) {
      const { reject } = this.pending;
      this.pending = undefined;
      reject(new WorkerFailure('exited', 'The worker was closed.'));
    }
    await this.script.closeWhen;
    return { code: this.script.exitCode === undefined ? 0 : this.script.exitCode };
  }

  get closed(): boolean {
    return this.calls.includes('close');
  }

  private step<T>(kind: 'start' | 'prompt', step: Step<T>): Promise<T> {
    if (step instanceof Error) return Promise.reject(step);
    if (step instanceof Promise) return step;
    if (step !== 'hang') return Promise.resolve(step);
    return new Promise<T>((resolve, reject) => {
      this.pending = { kind, resolve: resolve as (value: never) => void, reject };
    });
  }
}
