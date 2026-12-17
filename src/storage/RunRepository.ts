import fs from 'node:fs';
import path from 'node:path';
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
      return JSON.parse(fs.readFileSync(path.join(dir, 'state.json'), 'utf8')) as RunState;
    } catch {
      return null;
    }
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
