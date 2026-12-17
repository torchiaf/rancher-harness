import fs from 'node:fs';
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
}

/** A run in a list, for a caller (an agent) that only needs to know what it is and where it is. */
export interface RunSummaryView {
  id: string;
  status: RunState['status'];
  issue?: string;
  title?: string;
  runner: string;
  iteration: number;
  createdAt: string;
  finishedAt?: string;
  /** Titles of the steps running now. */
  running: string[];
  summary?: string;
  error?: string;
}

const FINISHED = ['done', 'skipped', 'failed', 'cancelled'];

export class RunResult {
  /**
   * The steps that finished after `since` (oldest first). The returned cursor is the latest
   * finish time in `state`: the state is saved as soon as a step finishes, so a step finishing later always gets a later
   * time – nothing is lost or repeated.
   */
  static progress(state: RunState, since: string): RunProgressView {
    const changes = Object.values(state.steps)
      .filter((s) => FINISHED.includes(s.status) && s.finishedAt && s.finishedAt > since)
      .sort((a, b) => a.finishedAt!.localeCompare(b.finishedAt!))
      .map((s) => ({
        step:      s.id,
        title:     s.title,
        status:    s.status,
        iteration: s.iteration,
        at:        s.finishedAt!,
        ...(s.summary ? { summary: s.summary } : {}),
        ...(s.error ? { error: s.error } : {})
      }));

    return {
      id:      state.id,
      status:  state.status,
      ...(state.error ? { error: state.error } : {}),
      cursor:  Object.values(state.steps).reduce((t, s) => (s.finishedAt && s.finishedAt > t ? s.finishedAt : t), since),
      changes
    };
  }

  static summary(state: RunState): RunSummaryView {
    return {
      id:         state.id,
      status:     state.status,
      issue:      state.inputs?.issue,
      ...(state.inputs?.title ? { title: state.inputs.title } : {}),
      runner:     state.runner,
      iteration:  state.iteration,
      createdAt:  state.createdAt,
      ...(state.finishedAt ? { finishedAt: state.finishedAt } : {}),
      running:    Object.values(state.steps || {}).filter((s) => s.status === 'running').map((s) => s.title),
      ...(state.summary ? { summary: state.summary } : {}),
      ...(state.error ? { error: state.error } : {})
    };
  }

  static build(state: RunState, repository: RunRepository): RunResultView {
    const outputs: Record<string, Artifact> = {};

    for (const step of Object.values(state.steps)) {
      const file = step.artifact ? repository.file(state.id, step.artifact) : null;

      if (!file) {
        continue;
      }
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
        status:    s.status,
        iteration: s.iteration,
        ...(s.summary ? { summary: s.summary } : {}),
        ...(s.error ? { error: s.error } : {})
      }])),
      outputs
    };
  }
}
