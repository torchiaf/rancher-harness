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

export class RunResult {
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
