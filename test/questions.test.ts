import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { spawn } from 'node:child_process';
import { PausableTimer } from '../src/pipeline/PausableTimer.ts';
import { Questions } from '../src/pipeline/Questions.ts';
import { toInterruptMode } from '../src/pipeline/InterruptMode.ts';
import { openQuestions } from '../dashboard/src/api.ts';
import { noticesBetween } from '../dashboard/src/notifications.ts';
import { runManager, startServer, tmpDir } from './helpers.ts';
import type { RunProgressView } from '../src/pipeline/RunResult.ts';
import type {
  Artifact, InterruptMode, Limits, Runner, RunnerContext, RunState
} from '../src/types.ts';

const inputs = { issue: 'https://github.com/example/repo/issues/1' };
const done: Artifact = {
  status:      'done',
  summary:     'ok',
  items:       [],
  changes:     [],
  checksAdded: ['a']
};
const passed: Artifact = {
  status:   'pass',
  summary:  'green',
  failures: []
};
const waitFor = async(cond: () => boolean | Promise<boolean>) => {
  for (const end = Date.now() + 10_000; !await cond();) {
    assert.ok(Date.now() < end, 'timed out');
    await new Promise((r) => setTimeout(r, 10));
  }
};

/** `make` asks a question when it can, and puts the answer in its summary; the other steps just pass. Keeps every prompt. */
function askingRunner(prompts: Record<string, string> = {}, asked: (RunnerContext['questions'])[] = []): Runner {
  return {
    async execute(ctx) {
      prompts[ctx.step.id] = ctx.prompt;
      let artifact = ctx.step.id === 'check' ? passed : done;

      if (ctx.step.id === 'make') {
        asked.push(ctx.questions);
        if (ctx.questions) {
          const questions = new Questions(ctx.questions.dir);
          const reply = await questions.wait(questions.ask(ctx.questions.asker, 'Red or blue?', ['Red', 'Blue']), { signal: ctx.signal });

          artifact = {
            ...done,
            summary: reply?.dismissed ? 'my choice' : `picked ${ reply?.answer }`
          };
        }
      }
      fs.writeFileSync(ctx.artifactPath, JSON.stringify(artifact));
    }
  };
}

function start(runner: Runner, limits: Partial<Limits> = {}, interruptMode: InterruptMode = 'all') {
  const manager = runManager({ runner });
  const { orchestrator, done: end } = manager.start({
    inputs,
    interruptMode,
    limits: {
      retries: 0,
      ...limits
    }
  });

  return {
    manager,
    end,
    state: orchestrator.state,
    id:    orchestrator.state.id
  };
}

test('an agent asks, its step waits, and the answer reaches it and the prompts of the next steps', async() => {
  const prompts: Record<string, string> = {};
  const {
    manager, state, id, end
  } = start(askingRunner(prompts));

  await waitFor(() => !!state.questions?.length);
  const [question] = state.questions!;

  assert.deepEqual([question.step, question.question, question.options, question.status], ['make', 'Red or blue?', ['Red', 'Blue'], 'open']);
  await new Promise((r) => setTimeout(r, 600));
  assert.equal(state.steps.make.status, 'running');
  assert.equal(state.steps.check.status, 'pending', 'nothing after it starts');

  assert.equal(manager.answer(id, 'q-000000', { answer: 'Red' }), 'not-found');
  assert.equal(manager.answer(id, question.id, { answer: 'Blue' }), 'answered');
  assert.equal(manager.answer(id, question.id, { answer: 'Red' }), 'closed', 'the first reply counts');
  const final = await end;

  assert.equal(final.status, 'passed');
  assert.equal(final.steps.make.summary, 'picked Blue');
  assert.deepEqual([final.questions?.[0].status, final.questions?.[0].answer], ['answered', 'Blue']);
  assert.match(prompts.make, /ask-user\.ts/);
  assert.match(prompts.make, /## Output contract[^]*ask about each point/, 'reminded before it writes its result');
  assert.match(prompts.check, /Red or blue\?[^]*Blue/);
  assert.match(prompts.memory, /Red or blue\?[^]*Blue/, 'the Memory agent gets the answers');
});

test('the time spent waiting for the user counts neither for the step timeout nor for the run timeout', async() => {
  const {
    manager, state, id, end
  } = start(askingRunner(), {
    stepTimeoutSec: 1.5,
    runTimeoutSec:  2.5
  });

  await waitFor(() => !!state.questions?.length);
  await new Promise((r) => setTimeout(r, 3000));
  assert.equal(state.steps.make.status, 'running');
  manager.answer(id, state.questions![0].id, { answer: 'Red' });
  assert.equal((await end).status, 'passed');
});

test('a cleared timer does not start again when the clocks go on, so it cannot keep the process alive', async() => {
  let expired = false;
  const timer = new PausableTimer(20, () => (expired = true));

  timer.set(true);
  timer.clear();
  timer.set(false);
  await new Promise((r) => setTimeout(r, 60));
  assert.equal(expired, false);
});

test('dismissing a question leaves the decision to the agent', async() => {
  const {
    manager, state, id, end
  } = start(askingRunner());

  await waitFor(() => !!state.questions?.length);
  manager.answer(id, state.questions![0].id, { dismissed: true });
  const final = await end;

  assert.equal(final.steps.make.summary, 'my choice');
  assert.equal(final.questions?.[0].status, 'dismissed');
});

test('cancelling a run that waits for an answer stops it and closes the question', async() => {
  const {
    manager, state, id, end
  } = start(askingRunner());

  await waitFor(() => !!state.questions?.length);
  manager.cancel(id);
  const final = await end;

  assert.equal(final.status, 'cancelled');
  assert.equal(final.questions?.[0].status, 'closed');
  assert.equal(manager.answer(id, final.questions![0].id, { answer: 'Red' }), 'closed');
});

test('interrupt mode is off by default: agents are not told how to ask, and cannot', async() => {
  const prompts: Record<string, string> = {};
  const asked: (RunnerContext['questions'])[] = [];
  const manager = runManager({ runner: askingRunner(prompts, asked) });
  const final = await manager.start({ inputs }).done;

  assert.equal(final.status, 'passed');
  assert.equal(final.interruptMode, 'off');
  assert.deepEqual(asked, [undefined]);
  assert.doesNotMatch(prompts.make, /ask-user|ask the user/i);

  await manager.settings.update({ interruptMode: 'all' }, manager.config);
  assert.equal(manager.settings.describe(manager.config).defaults.interruptMode, 'all');
});

test('the dashboard API starts runs in interrupt mode and takes the answers; the API for other agents only when asked to', async(t) => {
  const asked: (RunnerContext['questions'])[] = [];
  const { base, runs } = await startServer(t, { runner: askingRunner({}, asked) });
  const post = (url: string, body: unknown) => fetch(`${ base }${ url }`, {
    method:  'POST',
    headers: { 'content-type': 'application/json' },
    body:    JSON.stringify(body)
  });
  const get = async(id: string) => (await fetch(`${ base }/api/runs/${ id }`)).json() as Promise<RunState>;
  const finished = async(id: string) => {
    for (let i = 0; i < 100 && (await get(id)).status === 'running'; i++) {
      await new Promise((r) => setTimeout(r, 50));
    }

    return get(id);
  };
  const { id } = await (await post('/api/runs', {
    inputs,
    interruptMode: 'all'
  })).json() as { id: string };
  let question = '';

  while (!question) {
    await new Promise((r) => setTimeout(r, 50));
    question = (await get(id)).questions?.[0]?.id || '';
  }
  assert.equal((await post(`/api/runs/${ id }/questions/${ question }`, { answer: ' ' })).status, 400);
  assert.equal((await post(`/api/runs/${ id }/questions/q-000000`, { answer: 'Red' })).status, 404);
  assert.equal((await post(`/api/runs/${ id }/questions/${ question }`, { answer: 'Red' })).status, 200);
  assert.equal((await post(`/api/runs/${ id }/questions/${ question }`, { answer: 'Blue' })).status, 409);
  assert.equal((await finished(id)).steps.make.summary, 'picked Red');

  await runs.settings.update({ interruptMode: 'all' }, runs.config);
  asked.length = 0;
  for (const body of [{ inputs }, { from: id }]) {
    const started = await (await post('/api/v1/runs', body)).json() as { id: string };

    assert.equal((await finished(started.id)).interruptMode, 'off');
  }
  assert.equal((await post(`/api/v1/runs/${ id }/rerun`, { step: 'make' })).status, 202);
  await waitFor(() => asked.length === 3);
  assert.deepEqual(asked, [undefined, undefined, undefined], 'neither the setting nor the run it starts from makes it interactive');
  assert.equal((await finished(id)).interruptMode, 'off');

  const { id: asking } = await (await post('/api/v1/runs', {
    inputs,
    interruptMode: 'all'
  })).json() as { id: string };
  const wait = async(since = '') => (await fetch(`${ base }/api/v1/runs/${ asking }/wait?since=${ since }`)).json() as Promise<RunProgressView>;
  let progress = await wait();

  while (!progress.questions.length) {
    progress = await wait(progress.cursor);
  }
  const [open] = progress.questions;

  assert.deepEqual([open.step, open.question, open.options], ['make', 'Red or blue?', ['Red', 'Blue']]);
  assert.equal(Date.parse(open.answerBy!) - Date.parse(open.at), 30 * 60_000);
  const next = wait(progress.cursor);

  assert.equal(await Promise.race([next, new Promise((r) => setTimeout(r, 1500, 'waiting'))]), 'waiting', 'a question already returned does not end the next call at once');
  assert.equal((await post(`/api/v1/runs/${ asking }/questions/${ open.id }`, { answer: 'Blue' })).status, 200);
  assert.equal((await next).changes[0].summary, 'picked Blue');
  assert.deepEqual((await next).questions, []);
});

test('with a limit for the answers, an agent nobody answers decides by itself', async() => {
  const final = await runManager({ runner: askingRunner() }).start({
    inputs,
    interruptMode:    'all',
    answerTimeoutSec: 0.5
  }).done;

  assert.equal(final.status, 'passed');
  assert.equal(final.steps.make.summary, 'my choice');
  assert.deepEqual([final.questions?.[0].status, final.questions?.[0].expired], ['dismissed', true]);
});

test('in interrupt mode the simulate runner plays the user too: its questions get mock answers, shown like the user\'s', async() => {
  const final = await runManager().start({
    inputs,
    runnerName:      'simulate',
    interruptMode: 'all'
  }).done;

  assert.equal(final.status, 'passed');
  assert.deepEqual(final.questions?.map((q) => [q.step, q.iteration, q.status]), [['make', 1, 'answered'], ['make', 1, 'answered']]);
  const [first, second] = final.questions!;

  assert.ok(first.options?.includes(first.answer!));
  assert.match(second.question, new RegExp(first.answer!), 'the second question builds on the first answer');
  assert.ok(final.steps.make.history[0].summary?.includes(second.answer!));
});

test('questions asked within the same millisecond keep their order', () => {
  const questions = new Questions(path.join(tmpDir(), 'questions'));
  const ids = Array.from({ length: 10 }, (_, i) => questions.ask('make-1#1', `Question ${ i }?`));

  assert.deepEqual(questions.list().sort((a, b) => a.at.localeCompare(b.at)).map((q) => q.id), ids);
});

test('ask-user.ts waits for the answer, can be resumed with `wait`, and says to decide alone when interrupt mode is off', async() => {
  const dir = path.join(tmpDir(), 'questions');
  const ask = (args: string[], { stdin = '', env = {} }: { stdin?: string; env?: Record<string, string> } = {}) => new Promise<string>((resolve) => {
    const child = spawn(process.execPath, [path.join(import.meta.dirname, '../tools/ask-user.ts'), ...args], {
      env: {
        ...process.env,
        RANCHER_HARNESS_QUESTIONS: dir,
        RANCHER_HARNESS_ASKER:     'make-1#1',
        ...env
      }
    });
    let out = '';

    child.stdout.on('data', (d) => (out += d));
    child.on('close', () => resolve(out));
    child.stdin.end(stdin);
  });
  const first = await ask(['ask', '--option', 'Red'], {
    stdin: 'Use `rm $HOME`?\n',
    env:   { RANCHER_HARNESS_ASK_WAIT_SEC: '0' }
  });
  const [question] = new Questions(dir).list();

  assert.deepEqual([question.question, question.options, question.asker], ['Use `rm $HOME`?', ['Red'], 'make-1#1']);
  assert.match(first, new RegExp(`wait ${ question.id }`));
  const waiting = ask(['wait', question.id]);

  new Questions(dir).answer(question.id, { answer: 'No!' });
  assert.match(await waiting, /The answer:\nNo!/);
  assert.match(await ask(['ask', 'Anyone?'], { env: { RANCHER_HARNESS_QUESTIONS: '' } }), /Decide yourself/);
});

test('`agents`: the questions of a run go to the harness that started it, never to the user', async(t) => {
  const prompts: Record<string, string> = {};
  const asked: (RunnerContext['questions'])[] = [];
  const { base } = await startServer(t, { runner: askingRunner(prompts, asked) });
  const call = async(url: string, body?: unknown) => {
    const res = await fetch(`${ base }${ url }`, body ? {
      method:  'POST',
      headers: { 'content-type': 'application/json' },
      body:    JSON.stringify(body)
    } : {});

    return {
      status: res.status,
      body:   await res.json() as RunState
    };
  };
  const byUser = (await call('/api/runs', {
    inputs,
    interruptMode: 'agents'
  })).body.id;

  await waitFor(async() => (await call(`/api/runs/${ byUser }`)).body.status === 'passed');
  assert.deepEqual(asked, [undefined], 'the user started it: its own agents have nobody to ask');

  const { id } = (await call('/api/v1/runs', {
    inputs,
    interruptMode: 'agents'
  })).body;
  let run: RunState;

  do {
    await new Promise((r) => setTimeout(r, 50));
    run = (await call(`/api/runs/${ id }`)).body;
  } while (!run.questions?.length);
  assert.match(prompts.make, /You can ask the harness that started this run/);
  assert.deepEqual(openQuestions(run), [], 'the dashboard does not ask the user');
  assert.deepEqual(noticesBetween([], [{
    ...run,
    replies: []
  }]), []);
  const chat = await call(`/api/v1/runs/${ id }/chat`, { text: 'What will you send?' });

  assert.equal(chat.status, 202, 'its chat stays open: two harnesses may ask each other at the same time');
  assert.equal((await call(`/api/v1/runs/${ id }/questions/${ run.questions[0].id }`, { answer: 'Red' })).status, 200);
  await waitFor(async() => (await call(`/api/runs/${ id }`)).body.status === 'passed');
  assert.equal((await call('/api/runs', {
    inputs,
    interruptMode: 'sometimes'
  })).status, 400);
});

test('`agents`: a run the user reruns asks nobody, the harness that started it may not listen any more', async() => {
  const manager = runManager({ runner: askingRunner() });
  const rerun = async(options: { answerTimeoutSec?: number }) => {
    const { id } = await manager.start({
      inputs,
      interruptMode: 'agents',
      ...options
    }).done;
    const again = await manager.rerun(id, 'make');

    return (again as Exclude<typeof again, 'restarted' | null>).done;
  };
  const called = await rerun({ answerTimeoutSec: 0.2 });

  assert.deepEqual([called.status, called.interruptMode], ['passed', 'off']);
  assert.equal(called.questions?.length, 1, 'only the first pass asked');
  assert.equal((await rerun({})).interruptMode, 'agents', 'its own mode stays: it says whether the runs it starts may ask');
});

test('interrupt mode was true or false up to 2.0.1: requests, settings and runs of then still work', async() => {
  assert.deepEqual([true, false, 'agents', 'yes', undefined].map(toInterruptMode), ['all', 'off', 'agents', undefined, undefined]);
  const manager = runManager({ runner: askingRunner() });

  await manager.settings.update({ interruptMode: true as unknown as InterruptMode }, manager.config);
  assert.equal(manager.settings.describe(manager.config).defaults.interruptMode, 'all');
  const run = await manager.start({
    inputs,
    interruptMode: 'off'
  }).done;
  const file = path.join(manager.repository.dir, run.id, 'state.json');

  fs.writeFileSync(file, JSON.stringify({
    ...run,
    interruptMode: true
  }));
  assert.equal(manager.repository.get(run.id)?.interruptMode, 'all');
});
