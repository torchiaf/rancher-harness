import fs from 'node:fs';
import { Orchestrator } from './Orchestrator.ts';
import type { RunRepository } from '../storage/RunRepository.ts';
import type { Artifact, RunState } from '../types.ts';

/** What a caller (another agent, an API client) gets for a run: its outcome and every step's latest artifact. */
export interface RunResultView {
  id: string;
  status: RunState['status'];
  error?: string;
  summary?: string;
  inputs: RunState['inputs'];
  createdAt: string;
  startedAt?: string;
  finishedAt?: string;
  iteration: number;
  steps: Record<string, { status: string; iteration: number; summary?: string; error?: string }>;
  /** The latest artifact of each step that produced one: the agents' structured output (e.g. a pull request URL). */
  outputs: Record<string, Artifact>;
}

/** What changed in a run since a moment: the steps that finished since then, for a caller following the run. */
export interface RunProgressView {
  id: string;
  status: RunState['status'];
  error?: string;
  /** Pass it back as `since` to get only what happens next. */
  cursor: string;
  changes: { step: string; title: string; status: string; iteration: number; summary?: string; error?: string; at: string }[];
  /** The steps running now, with their latest activity (the agent's log lines since the previous call). */
  running: { step: string; title: string; iteration: number; log: string[] }[];
}

/** Where a caller following a run is: a moment (steps finished after it are new) and how far each step log was read. */
export interface ProgressCursor {
  at: string;
  logs: Record<string, number>;
}

/** Reads a run file (relative to the run folder) from a byte offset – or later, see `from`; null when it does not exist. */
export type ReadFrom = (rel: string, offset: number) => { from: number; data: Buffer } | null;

const FINISHED = ['done', 'skipped', 'failed', 'cancelled'];

export class RunResult {
  /** Most log lines reported per running step and call. */
  static readonly LOG_LINES = 8;

  /** `<ISO time>` or `<ISO time>~<log>:<offset>,…`; anything else (or nothing) means now. */
  static parseCursor(value: unknown, now = new Date().toISOString()): ProgressCursor {
    const [at, logs = ''] = typeof value === 'string' ? value.split('~') : [];

    if (!at || Number.isNaN(Date.parse(at))) return { at: now, logs: {} };

    return {
      at:   new Date(at).toISOString(),
      logs: Object.fromEntries(logs.split(',').map((e) => e.split(':')).filter(([k, v]) => k && /^\d+$/.test(v)).map(([k, v]) => [k, Number(v)]))
    };
  }

  static formatCursor({ at, logs }: ProgressCursor): string {
    const entries = Object.entries(logs).map(([k, v]) => `${ k }:${ v }`);

    return entries.length ? `${ at }~${ entries.join(',') }` : at;
  }

  /**
   * The activity in a chunk of agent output: its complete, non-indented lines (what the agent says and the tools it
   * calls), without the harness's own command lines (`$ …`) – indented lines are command bodies and tool output.
   */
  static activity(text: string): string[] {
    return text.split('\n')
      .filter((line) => line.trim() && !/^\s{2}/.test(line) && !line.startsWith('$ '))
      .map((line) => line.trim().replace(/\s+/g, ' '))
      .map((line) => (line.length > 200 ? `${ line.slice(0, 199) }…` : line));
  }

  /**
   * The steps that finished after `since.at` (oldest first), and the steps running now with the log lines written
   * after `since.logs`. `at` is the moment of the state read; the returned cursor continues from there.
   */
  static progress(state: RunState, since: ProgressCursor, at: string, readFrom?: ReadFrom): RunProgressView {
    const logs: Record<string, number> = {};
    const running = Object.values(state.steps).filter((s) => s.status === 'running').map((s) => {
      const base = Orchestrator.fileBase(s.id, s.pass, s.iteration);
      const offset = since.logs[base] || 0;
      const chunk = readFrom?.(`logs/${ base }.log`, offset);
      // Only complete lines: a line being written is reported by the next call.
      const complete = chunk ? chunk.data.subarray(0, chunk.data.lastIndexOf(10) + 1) : Buffer.alloc(0);

      logs[base] = (chunk?.from ?? offset) + complete.length;

      return { step: s.id, title: s.title, iteration: s.iteration, log: RunResult.activity(complete.toString('utf8')).slice(-RunResult.LOG_LINES) };
    });

    const changes = Object.values(state.steps)
      .filter((s) => FINISHED.includes(s.status) && s.finishedAt && s.finishedAt > since.at)
      .sort((a, b) => a.finishedAt!.localeCompare(b.finishedAt!))
      .map((s) => ({
        step: s.id, title: s.title, status: s.status, iteration: s.iteration, at: s.finishedAt!,
        ...(s.summary ? { summary: s.summary } : {}), ...(s.error ? { error: s.error } : {})
      }));

    return {
      id:      state.id,
      status:  state.status,
      ...(state.error ? { error: state.error } : {}),
      cursor: RunResult.formatCursor({ at, logs }),
      changes,
      running
    };
  }

  static build(state: RunState, repository: RunRepository): RunResultView {
    const outputs: Record<string, Artifact> = {};

    for (const step of Object.values(state.steps)) {
      const file = step.artifact ? repository.file(state.id, step.artifact) : null;

      if (!file) continue;
      try {
        outputs[step.id] = JSON.parse(fs.readFileSync(file, 'utf8')) as Artifact;
      } catch {
        // An unreadable artifact shows in the step's status and error.
      }
    }

    return {
      id:         state.id,
      status:     state.status,
      ...(state.error ? { error: state.error } : {}),
      ...(state.summary ? { summary: state.summary } : {}),
      inputs:     state.inputs,
      createdAt:  state.createdAt,
      startedAt:  state.startedAt,
      finishedAt: state.finishedAt,
      iteration:  state.iteration,
      steps:      Object.fromEntries(Object.values(state.steps).map((s) => [s.id, {
        status: s.status, iteration: s.iteration, ...(s.summary ? { summary: s.summary } : {}), ...(s.error ? { error: s.error } : {})
      }])),
      outputs
    };
  }
}
