import fs from 'node:fs';
import type { RunRepository } from '../storage/RunRepository.ts';
import type { Artifact, ChatMessage, RunState, StepState } from '../types.ts';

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
  steps: Record<string, { status: string; result?: string; iteration: number; summary?: string; error?: string }>;
  /** The latest artifact of each step that produced one: the agents' structured output (e.g. a pull request URL). */
  outputs: Record<string, Artifact>;
}

/** What happened in a run since a moment, for a caller following the run. */
export interface RunProgressView {
  id: string;
  status: RunState['status'];
  error?: string;
  /** Pass it back as `since` to get only what happens next. */
  cursor: string;
  changes: { step: string; title: string; status: string; result?: string; iteration: number; summary?: string; error?: string; at: string }[];
  /** What the agents are waiting for now, also when an earlier call returned it. `answerBy`: then the agent decides by itself. */
  questions: { id: string; step: string; title: string; question: string; options?: string[]; at: string; answerBy?: string }[];
  /** The replies to the messages sent through the API that ended since then. */
  replies: ChatMessage[];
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
  /** What a finished step reported, when its status does not say it: a `done` check may be a `fail` (see StepHistoryEntry). */
  static #reported({ status, history }: StepState): { result?: string } {
    const result = FINISHED.includes(status) ? history.at(-1)?.result : undefined;

    return result && result !== status ? { result } : {};
  }

  /**
   * The steps that finished and the chat replies that ended after `since` (oldest first), and the open questions. The
   * returned cursor is the latest time of all of them: each is saved as soon as it happens, so what happens later
   * always gets a later time – nothing is lost or repeated.
   */
  static progress(state: RunState, since: string, messages: ChatMessage[] = []): RunProgressView {
    const sent = new Set(messages.filter((m) => m.via).map((m) => m.id));
    const ended = messages.filter((m) => sent.has(m.replyTo!) && m.status !== 'pending');
    const open = (state.questions || []).filter((q) => q.status === 'open');
    const steps = [...Object.values(state.steps), ...Object.values(state.builtins || {})];
    const changes = steps
      .filter((s) => FINISHED.includes(s.status) && s.finishedAt && s.finishedAt > since)
      .sort((a, b) => a.finishedAt!.localeCompare(b.finishedAt!))
      .map((s) => ({
        step:      s.id,
        title:     s.title,
        status:    s.status,
        ...RunResult.#reported(s),
        iteration: s.iteration,
        at:        s.finishedAt!,
        ...(s.summary ? { summary: s.summary } : {}),
        ...(s.error ? { error: s.error } : {})
      }));

    return {
      id:        state.id,
      status:    state.status,
      ...(state.error ? { error: state.error } : {}),
      cursor:    [...steps.map((s) => s.finishedAt || ''), ...open.map((q) => q.askedAt), ...ended.map((m) => m.at)].reduce((t, at) => (at > t ? at : t), since),
      changes,
      questions: open.map((q) => ({
        id:       q.id,
        step:     q.step,
        title:    state.steps[q.step]?.title || q.step,
        question: q.question,
        ...(q.options ? { options: q.options } : {}),
        at:       q.askedAt,
        ...(state.answerTimeoutSec ? { answerBy: new Date(Date.parse(q.askedAt) + state.answerTimeoutSec * 1000).toISOString() } : {})
      })),
      replies: ended.filter((m) => m.at > since)
    };
  }

  /** Whether `progress` has something its caller did not know at `since`. */
  static hasNews({ changes, questions, replies }: RunProgressView, since: string): boolean {
    return changes.length > 0 || replies.length > 0 || questions.some((q) => q.at > since);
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
      running:    [...Object.values(state.steps || {}), ...Object.values(state.builtins || {})].filter((s) => s.status === 'running').map((s) => s.title),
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
      steps:      Object.fromEntries([...Object.values(state.steps), ...Object.values(state.builtins || {})].map((s) => [s.id, {
        status:    s.status,
        ...RunResult.#reported(s),
        iteration: s.iteration,
        ...(s.summary ? { summary: s.summary } : {}),
        ...(s.error ? { error: s.error } : {})
      }])),
      outputs
    };
  }
}
