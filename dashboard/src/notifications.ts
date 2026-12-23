import { agentOf, runLabel, type RunListItem } from './api.ts';

export interface RunNotice {
  /** The same thing seen by two tabs is one notification. */
  tag: string;
  run: string;
  title: string;
  body: string;
  source: 'run' | 'chat';
}

const plain = (markdown: string) => markdown.replace(/[*`]+/g, '').trim();

/**
 * What happened between two readings of the runs that the user wants to know: a run that passed or failed (not a
 * cancelled one: the user did that), an agent that asks something, a reply in a chat.
 */
export function noticesBetween(before: RunListItem[], after: RunListItem[]): RunNotice[] {
  const earlier = new Map(before.map((r) => [r.id, r]));

  return after.flatMap((run) => {
    const old = earlier.get(run.id);
    const label = runLabel(run);
    const titleOf = (agent?: string) => (agent ? [...Object.values(run.steps), ...Object.values(run.builtins || {})].find((s) => agentOf(s) === agent)?.title || agent : 'Harness');
    const notices: RunNotice[] = [];

    for (const q of run.questions || []) {
      if (q.status === 'open' && !old?.questions?.some((o) => o.id === q.id)) {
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
