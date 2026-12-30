import { test } from 'node:test';
import assert from 'node:assert/strict';
import type { RunListItem } from '../dashboard/src/api.ts';
import { noticesBetween } from '../dashboard/src/notifications.ts';

const run = (patch: Partial<RunListItem> = {}) => ({
  id:     'r1',
  status: 'running',
  inputs: { issue: 'https://github.com/example/repo/issues/7' },
  steps:  {
    make: {
      id:    'make',
      agent: 'maker',
      title: 'Maker'
    }
  },
  ...patch
}) as RunListItem;
const question = (status: string) => ({
  questions: [{
    id:       'q1',
    step:     'make',
    question: '**Red** or `blue`?',
    status
  }]
}) as Partial<RunListItem>;
const titles = (before: RunListItem[], after: RunListItem[]) => noticesBetween(before, after).map((n) => n.title);

test('a run that passes or fails is notified once, also one started and ended between two readings; a cancelled one is not', () => {
  assert.deepEqual(titles([run()], [run({ status: 'passed' })]), ['repo#7 passed']);
  assert.deepEqual(noticesBetween([run()], [run({
    status: 'failed',
    error:  'make failed'
  })]).map((n) => [n.title, n.body, n.source]), [['repo#7 failed', 'make failed', 'run']]);
  assert.deepEqual(titles([], [run({ status: 'passed' })]), ['repo#7 passed']);
  assert.deepEqual(titles([run({ status: 'passed' })], [run({ status: 'passed' })]), []);
  assert.deepEqual(titles([run()], [run({ status: 'cancelled' })]), []);
});

test('a failed run of another harness is notified each time, while the run that started it goes on', () => {
  const shipped = (...results: string[]) => run({
    steps: {
      ship: {
        id:      'ship',
        agent:   'shipper',
        title:   'Shipper',
        history: results.map((result, i) => ({
          iteration: i + 1,
          status:    'done',
          summary:   `Run ${ i + 1 }`,
          result
        }))
      }
    } as unknown as RunListItem['steps']
  });

  assert.deepEqual(noticesBetween([shipped()], [shipped('failed')]).map((n) => [n.title, n.body, n.source]), [['Shipper failed', 'repo#7: Run 1', 'run']]);
  assert.deepEqual(titles([shipped('failed')], [shipped('failed')]), []);
  assert.deepEqual(titles([shipped('failed')], [shipped('failed', 'done')]), []);
  assert.deepEqual(titles([shipped('failed')], [shipped('failed', 'failed')]), ['Shipper failed']);
});

test('a new question and every new chat reply are notified, with who wrote them', () => {
  const [asked] = noticesBetween([run()], [run(question('open'))]);

  assert.deepEqual([asked.title, asked.body, asked.source], ['Maker is waiting for your reply', 'repo#7: Red or blue?', 'chat']);
  assert.deepEqual(titles([run(question('open'))], [run(question('open'))]), []);
  assert.deepEqual(titles([run()], [run(question('answered'))]), [], 'answered meanwhile, e.g. in the terminal');

  const first = {
    id:   'm1',
    text: 'Because.'
  };

  assert.deepEqual(titles([run({ replies: [first] })], [run({
    replies: [first, {
      id:    'm2',
      agent: 'maker',
      text:  'I will.'
    }, {
      id:     'm3',
      text:   'no reply within 15 minutes',
      failed: true
    }]
  })]), ['Maker replied', 'Harness could not reply']);
});
