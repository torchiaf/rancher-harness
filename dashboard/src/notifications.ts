import {
  agentOf, openQuestions, runLabel, type RunListItem, type StepState
} from './api.ts';

export interface RunNotice {
  /** The same thing seen by two tabs is one notification. */
  tag: string;
  run: string;
  title: string;
  body: string;
  source: 'run' | 'chat';
}

/** The iterations of a step whose run in another harness failed (see subRunFailed). */
const failedSubRuns = (step?: StepState) => (step?.history || []).filter((h) => h.status === 'done' && h.result === 'failed');

const plain = (markdown: string) => markdown.replace(/[*`]+/g, '').trim();

/**
 * What happened between two readings of the runs that the user wants to know: a run that passed or failed (not a
 * cancelled one: the user did that), a run of another harness that failed for one of its steps, an agent that asks something,
 * a reply in a chat.
 */
export function noticesBetween(before: RunListItem[], after: RunListItem[]): RunNotice[] {
  const earlier = new Map(before.map((r) => [r.id, r]));

  return after.flatMap((run) => {
    const old = earlier.get(run.id);
    const label = runLabel(run);
    const titleOf = (agent?: string) => (agent ? [...Object.values(run.steps), ...Object.values(run.builtins || {})].find((s) => agentOf(s) === agent)?.title || agent : 'Harness');
    const notices: RunNotice[] = [];

    for (const q of openQuestions(run)) {
      if (!old?.questions?.some((o) => o.id === q.id)) {
        notices.push({
          tag:    q.id,
          run:    run.id,
          title:  `${ run.steps[q.step]?.title || q.step } is waiting for your reply`,
          body:   `${ label }: ${ plain(q.question) }`,
          source: 'chat'
        });
      }
    }
    for (const m of run.replies || []) {
      if (!old?.replies?.some((o) => o.id === m.id)) {
        notices.push({
          tag:    m.id,
          run:    run.id,
          title:  `${ titleOf(m.agent) } ${ m.failed ? 'could not reply' : 'replied' }`,
          body:   `${ label }: ${ plain(m.text) }`,
          source: 'chat'
        });
      }
    }
    for (const step of Object.values(run.steps)) {
      const failed = failedSubRuns(step);

      if (failed.length > failedSubRuns(old?.steps[step.id]).length) {
        notices.push({
          tag:    `${ run.id }-${ step.id }-${ failed.length }`,
          run:    run.id,
          title:  `${ step.title } failed`,
          body:   `${ label }: ${ plain(failed.at(-1)!.summary || 'its run in the other harness failed') }`,
          source: 'run'
        });
      }
    }
    if (run.status !== old?.status && (run.status === 'passed' || run.status === 'failed')) {
      notices.push({
        tag:    `${ run.id }-${ run.status }`,
        run:    run.id,
        title:  `${ label } ${ run.status }`,
        body:   run.error || 'The run is done',
        source: 'run'
      });
    }

    return notices;
  });
}
