import { randomBytes } from 'node:crypto';
import { statSync } from 'node:fs';
import { homedir } from 'node:os';
import { join } from 'node:path';

import { killTree, killTreeSync, removeScratchFiles, spawnClaude } from './cli';

import type { ChildProcessWithoutNullStreams } from 'node:child_process';

/**
 * `claude` processes, one per turn and never reused, so no state carries
 * between turns. Starting one takes 2.5–3 s (docs/claude-plan-relay.md, step
 * 1), so one per model is started ahead and waits on stdin for its message.
 * A warm process idle for 10 minutes is ended; at most 3 are kept.
 */

const IDLE_MS = 10 * 60 * 1000;

/**
 * When Claude Code's login last changed: the time of its credentials file,
 * never its contents. Daemon's Account switch (Zeron's `activate`) rewrites
 * it, and so does a token refresh. A process started before that holds the
 * old login, so it isn't handed a turn (deviation 225).
 */
function loginStamp(): number {
  const dir = process.env.CLAUDE_CONFIG_DIR?.trim() || join(homedir(), '.claude');
  try {
    return statSync(join(dir, '.credentials.json')).mtimeMs;
  } catch {
    return 0;
  }
}
const MAX_WARM = 3;
const TAIL = 2000;

export interface WorkerExit {
  code: number | null;
  /** Spawn failure (ENOENT, EACCES, …). */
  error?: string;
}

export class Worker {
  readonly turnId = randomBytes(16).toString('hex');

  readonly exited: Promise<WorkerExit>;

  private stdoutTail = '';

  private stderrTail = '';

  private readonly child: ChildProcessWithoutNullStreams;

  private finished = false;

  constructor(
    readonly model: string,
    executable: string,
    baseUrlFor: (turnId: string) => string
  ) {
    this.child = spawnClaude({
      executable,
      model,
      baseUrl: baseUrlFor(this.turnId),
    });
    this.child.stdout.on('data', (chunk: Buffer) => {
      this.stdoutTail = (this.stdoutTail + chunk.toString('utf8')).slice(-TAIL);
    });
    this.child.stderr.on('data', (chunk: Buffer) => {
      this.stderrTail = (this.stderrTail + chunk.toString('utf8')).slice(-TAIL);
    });
    this.child.stdin.on('error', () => {});
    // A waiting process must not keep `droid exec` alive; during a turn the
    // open request to Droid does.
    this.child.unref();
    for (const stream of [this.child.stdin, this.child.stdout, this.child.stderr]) {
      (stream as unknown as { unref?: () => void }).unref?.();
    }
    this.exited = new Promise((resolve) => {
      this.child.on('exit', (code) => {
        this.finished = true;
        resolve({ code });
      });
      this.child.on('error', (error: NodeJS.ErrnoException) => {
        this.finished = true;
        resolve({ code: null, error: error.code ?? error.message });
      });
    });
  }

  get alive(): boolean {
    return !this.finished && this.child.exitCode === null;
  }

  /** Gives `claude` its one user message and closes its input. */
  feed(text: string): void {
    const frame = {
      type: 'user',
      message: { role: 'user', content: [{ type: 'text', text }] },
    };
    this.child.stdin.end(`${JSON.stringify(frame)}\n`);
  }

  /** What `claude` printed last, for a failure message. */
  output(): string {
    return `${this.stderrTail}\n${this.stdoutTail}`.trim();
  }

  kill(): void {
    killTree(this.child);
  }

  /** Synchronous, for process exit. */
  killNow(): void {
    if (this.alive) killTreeSync(this.child);
  }
}

interface Warm {
  worker: Worker;
  idle: ReturnType<typeof setTimeout>;
  /** `loginStamp()` as it started. */
  login: number;
}

export class WorkerPool {
  private readonly warm = new Map<string, Warm>();

  private readonly running = new Set<Worker>();

  constructor(
    private readonly executable: string,
    private readonly baseUrlFor: (turnId: string) => string
  ) {
    process.once('exit', () => this.shutdown());
  }

  /** A started `claude` for this turn; starts the next one for the model behind it. */
  take(model: string): Worker {
    const warm = this.warm.get(model);
    this.warm.delete(model);
    let worker: Worker;
    if (warm && warm.worker.alive && warm.login === loginStamp()) {
      clearTimeout(warm.idle);
      worker = warm.worker;
    } else {
      if (warm) {
        clearTimeout(warm.idle);
        warm.worker.kill();
      }
      worker = this.start(model);
    }
    this.running.add(worker);
    void worker.exited.then(() => this.running.delete(worker));
    this.prestart(model);
    return worker;
  }

  /** True for a turn id of a process nobody has taken yet. */
  isWarm(turnId: string): boolean {
    for (const { worker } of this.warm.values()) {
      if (worker.turnId === turnId) return true;
    }
    return false;
  }

  prestart(model: string): void {
    if (this.warm.has(model)) return;
    while (this.warm.size >= MAX_WARM) {
      const [oldest] = this.warm.keys();
      this.discard(oldest!);
    }
    const login = loginStamp();
    const worker = this.start(model);
    const idle = setTimeout(() => this.discard(model), IDLE_MS);
    idle.unref?.();
    this.warm.set(model, { worker, idle, login });
    // A warm process that dies (a crash, an update replacing the binary) is
    // dropped; the next turn starts a fresh one.
    void worker.exited.then(() => {
      if (this.warm.get(model)?.worker === worker) {
        clearTimeout(this.warm.get(model)!.idle);
        this.warm.delete(model);
      }
    });
  }

  dispose(): void {
    for (const model of [...this.warm.keys()]) {
      this.warm.get(model)!.worker.killNow();
      clearTimeout(this.warm.get(model)!.idle);
    }
    this.warm.clear();
    for (const worker of this.running) worker.killNow();
    this.running.clear();
  }

  shutdown(): void {
    this.dispose();
    removeScratchFiles();
  }

  private start(model: string): Worker {
    return new Worker(model, this.executable, this.baseUrlFor);
  }

  private discard(model: string): void {
    const warm = this.warm.get(model);
    if (!warm) return;
    clearTimeout(warm.idle);
    this.warm.delete(model);
    warm.worker.kill();
  }
}
