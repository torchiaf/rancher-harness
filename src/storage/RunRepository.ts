import fs from 'node:fs';
import path from 'node:path';
import { toInterruptMode } from '../pipeline/InterruptMode.ts';
import { SubRuns } from '../pipeline/SubRuns.ts';
import { RunStore } from './RunStore.ts';
import type { RunState } from '../types.ts';

export type DeleteResult = 'deleted' | 'not-found' | 'running';

/** Read/manage access to every run in a runs folder. All methods refuse ids that could escape the folder. */
export class RunRepository {
  static readonly ID = /^[\w-]+$/;
  readonly dir: string;

  constructor(dir: string) {
    this.dir = path.resolve(dir);
  }

  static isValidId(id: string): boolean {
    return RunRepository.ID.test(id);
  }

  ensureDir(): void {
    fs.mkdirSync(this.dir, { recursive: true });
  }

  create(): RunStore {
    return new RunStore(this.dir);
  }

  /** The store of an existing run, or null. */
  open(id: string): RunStore | null {
    const dir = this.runDir(id);

    return dir && fs.existsSync(path.join(dir, 'state.json')) ? new RunStore(this.dir, id) : null;
  }

  /** Path of a run folder, or null for invalid ids. */
  runDir(id: string): string | null {
    return RunRepository.isValidId(id) ? path.join(this.dir, id) : null;
  }

  get(id: string): RunState | null {
    const dir = this.runDir(id);

    if (!dir) {
      return null;
    }
    try {
      const state = JSON.parse(fs.readFileSync(path.join(dir, 'state.json'), 'utf8')) as RunState & { target?: RunState['checkout'] };

      // Runs of versions up to 1.4.1 have it as `target`.
      state.checkout ??= state.target!;
      delete state.target;
      // Up to 2.0.1: true or false.
      state.interruptMode = toInterruptMode(state.interruptMode);

      state.subRuns = SubRuns.byName(dir);

      return RunRepository.interrupted(dir, state);
    } catch {
      return null;
    }
  }

  /** A run is dead once its HEARTBEAT is this old: no process executes it any more. */
  static readonly STALE_MS = 60_000;

  /**
   * A run still marked running whose process stopped (the harness restarted, ran out of memory or was killed): its
   * HEARTBEAT is stale. It is marked failed, its running steps interrupted, so it can be rerun from a step.
   * When only its built-in steps were left, it keeps the result of its pipeline.
   */
  static interrupted(dir: string, state: RunState): RunState {
    if (state.status !== 'running') {
      return state;
    }
    const beat = path.join(dir, 'HEARTBEAT');
    const last = fs.existsSync(beat) ? fs.statSync(beat).mtimeMs : Date.parse(state.startedAt || state.createdAt);

    if (Date.now() - last < RunRepository.STALE_MS) {
      return state;
    }
    const at = new Date().toISOString();
    const stopped = 'interrupted: the process executing the run stopped (the harness restarted, ran out of memory or was killed)';
    const reason = state.outcome ? stopped : `${ stopped } – rerun it from a step`;

    for (const st of [...Object.values(state.steps), ...Object.values(state.builtins || {})]) {
      if (st.status === 'running') {
        Object.assign(st, {
          status:     'cancelled',
          error:      reason,
          finishedAt: at
        });
      }
    }
    for (const q of (state.questions || []).filter((o) => o.status === 'open')) {
      q.status = 'closed';
    }
    Object.assign(state, {
      status:     state.outcome?.status || 'failed',
      error:      state.outcome ? state.outcome.error : reason,
      outcome:    undefined,
      finishedAt: at
    });
    fs.writeFileSync(path.join(dir, 'state.json.tmp'), JSON.stringify(state, null, 2));
    fs.renameSync(path.join(dir, 'state.json.tmp'), path.join(dir, 'state.json'));

    return state;
  }

  /** Newest first. */
  list(): RunState[] {
    if (!fs.existsSync(this.dir)) {
      return [];
    }

    return fs.readdirSync(this.dir)
      .map((id) => this.get(id))
      .filter((s): s is RunState => s !== null)
      .sort((a, b) => b.createdAt.localeCompare(a.createdAt));
  }

  /** Asks the process executing the run (any process) to stop, via the CANCEL file it polls. */
  requestCancel(id: string): boolean {
    const dir = this.runDir(id);

    if (!dir || !fs.existsSync(dir)) {
      return false;
    }
    fs.writeFileSync(path.join(dir, 'CANCEL'), new Date().toISOString());

    return true;
  }

  /** Resolves a file inside a run folder, refusing path traversal. */
  file(id: string, rel: string): string | null {
    const dir = this.runDir(id);

    if (!dir) {
      return null;
    }
    const full = path.resolve(dir, rel);

    if (!full.startsWith(dir + path.sep) || !fs.existsSync(full) || !fs.statSync(full).isFile()) {
      return null;
    }

    return full;
  }

  /**
   * Deletes a run folder. Runs still marked running/pending are kept unless `force` is set: a run started
   * by another process may still be writing to it, but a crashed process leaves it "running" forever.
   */
  delete(id: string, { force = false } = {}): DeleteResult {
    const dir = this.runDir(id);

    if (!dir || path.dirname(dir) !== this.dir || !fs.existsSync(dir)) {
      return 'not-found';
    }
    const status = this.get(id)?.status;

    if (!force && (status === 'running' || status === 'pending')) {
      return 'running';
    }
    fs.rmSync(dir, {
      recursive: true,
      force:     true
    });

    return 'deleted';
  }
}
