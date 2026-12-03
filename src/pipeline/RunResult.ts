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
  /** The steps running now, with the last lines of their agent's log, raw. */
  running: { step: string; title: string; iteration: number; log: string }[];
}

const FINISHED = ['done', 'skipped', 'failed', 'cancelled'];

export class RunResult {
  /**
   * The steps that finished after `since` (oldest first), and the steps running now with the last `logLines` lines of
   * their log, raw. The returned cursor is the latest finish time in `state`: the state is saved as soon as a step
   * finishes, so a step finishing later always gets a later time – nothing is lost or repeated.
   */
  static progress(state: RunState, since: string, readLog?: (rel: string) => string | null, logLines = 0): RunProgressView {
    const running = Object.values(state.steps).filter((s) => s.status === 'running').map((s) => {
      const log = logLines ? readLog?.(`logs/${ Orchestrator.fileBase(s.id, s.pass, s.iteration) }.log`) || '' : '';

      return { step: s.id, title: s.title, iteration: s.iteration, log: log.trimEnd().split('\n').slice(-logLines).join('\n') };
    });
    const changes = Object.values(state.steps)
      .filter((s) => FINISHED.includes(s.status) && s.finishedAt && s.finishedAt > since)
      .sort((a, b) => a.finishedAt!.localeCompare(b.finishedAt!))
      .map((s) => ({
        step: s.id, title: s.title, status: s.status, iteration: s.iteration, at: s.finishedAt!,
        ...(s.summary ? { summary: s.summary } : {}), ...(s.error ? { error: s.error } : {})
      }));

    return {
      id:      state.id,
      status:  state.status,
      ...(state.error ? { error: state.error } : {}),
      cursor:  Object.values(state.steps).reduce((t, s) => (s.finishedAt && s.finishedAt > t ? s.finishedAt : t), since),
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
