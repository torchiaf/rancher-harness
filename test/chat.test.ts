import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { ChatService } from '../src/chat/ChatService.ts';
import { ChatRejected } from '../src/errors.ts';
import { Questions } from '../src/pipeline/Questions.ts';
import { runManager, startServer } from './helpers.ts';
import type { RunProgressView } from '../src/pipeline/RunResult.ts';
import type { ChatMessage, Runner, RunnerContext, RunState } from '../src/types.ts';

const inputs = { issue: 'https://github.com/example/repo/issues/1' };
const waitFor = async(cond: () => boolean) => {
  for (const end = Date.now() + 10_000; !cond();) {
    assert.ok(Date.now() < end, 'timed out');
    await new Promise((r) => setTimeout(r, 10));
  }
};

/** Steps pass (the first check fails, when `loops`), chat messages get `reply`. Keeps the contexts of both. */
function fakeRunner({ reply = () => 'Because.', step = () => {}, loops = false }: {
  reply?: (ctx: RunnerContext) => string | Promise<string>; step?: (ctx: RunnerContext) => void | Promise<void>; loops?: boolean;
} = {}) {
  const chats: RunnerContext[] = [];
  const steps: RunnerContext[] = [];
  const runner: Runner = {
    async execute(ctx) {
      if (ctx.chat) {
        chats.push(ctx);
        fs.writeFileSync(ctx.markdownPath, await reply(ctx));

        return;
      }
      steps.push(ctx);
      await step(ctx);
      const failing = loops && ctx.iteration === 1;

      fs.writeFileSync(ctx.artifactPath, JSON.stringify(ctx.step.id === 'check' ? {
        status:   failing ? 'fail' : 'pass',
        summary:  'checked',
        failures: failing ? [{ message: 'red' }] : []
      } : {
        status:      'done',
        summary:     'ok',
        items:       [],
        changes:     [],
        checksAdded: ['a']
      }));
    }
  };

  return {
    runner,
    chats,
    steps
  };
}

const replies = (messages: ChatMessage[]) => messages.filter((m) => m.role === 'agent');
const settled = (chat: ChatService, id: string) => waitFor(() => replies(chat.messages(id)).every((m) => m.status !== 'pending'));

test('without a tag the harness replies, with the run and its files in its prompt; with one, only that agent does', async() => {
  const { runner, chats } = fakeRunner({ reply: (ctx) => `from ${ ctx.agent.name }` });
  const manager = runManager({ runner });
  const { id } = await manager.start({ inputs }).done;
  const chat = new ChatService(manager);

  chat.send(id, {
    text:        'Why did this fail?',
    attachments: [{
      name:    'notes.md',
      content: Buffer.from('hello').toString('base64')
    }]
  });
  await settled(chat, id);
  chat.send(id, {
    text:  'Why did you do that?',
    agent: 'maker'
  });
  await settled(chat, id);

  assert.deepEqual(chats.map((c) => c.agent.name), ['harness', 'maker'], 'one agent per message');
  assert.deepEqual(chat.messages(id).map((m) => [m.role, m.agent, m.text]), [
    ['user', undefined, 'Why did this fail?'],
    ['agent', undefined, 'from harness'],
    ['user', 'maker', 'Why did you do that?'],
    ['agent', 'maker', 'from maker']
  ]);
  const [asked, tagged] = chats.map((c) => c.prompt);
  const attached = path.join(manager.repository.dir, id, 'attachments', 'notes.md');

  assert.ok(asked.includes('Why did this fail?') && asked.includes(path.join(manager.repository.dir, id)) && asked.includes(attached));
  assert.equal(fs.readFileSync(attached, 'utf8'), 'hello');
  assert.ok(tagged.includes(manager.catalog.get('maker').skill), 'the agent replies with its own skill');
  assert.ok(tagged.includes('from harness'), 'and knows the conversation');
  assert.throws(() => chat.send(id, {
    text:  'hi',
    agent: 'nobody'
  }), ChatRejected);
});

test('a pending reply shows what its agent does, then its text as soon as it is written; stopped, it keeps it', async() => {
  let log: RunnerContext['log'] = () => {};
  let write = () => {};
  const { runner } = fakeRunner({
    reply: (ctx) => {
      log = ctx.log;
      write = () => fs.writeFileSync(ctx.markdownPath, 'It waits for the test Rancher.\n');

      return new Promise((_, reject) => ctx.signal.addEventListener('abort', () => reject(ctx.signal.reason), { once: true }));
    }
  });
  const manager = runManager({ runner });
  const { id } = await manager.start({ inputs }).done;
  const chat = new ChatService(manager);
  const message = chat.send(id, { text: 'Is it stuck?' })!;
  const reply = () => {
    const { status, text, doing } = chat.replyTo(id, message.id)!;

    return [status, text, doing];
  };

  await waitFor(() => !!chat.replyTo(id, message.id));
  log('$ copilot -p # Rancher Harness\n');
  assert.deepEqual(reply(), ['pending', '', undefined], 'not the command the runner starts');
  log(' $ Shell Look at the logs of `test`          57s\n   cd /data/runs; tail logs/test-1.log\n   total 36\n');
  assert.deepEqual(reply(), ['pending', '', 'Shell Look at the logs of test']);
  log('   more output\n');
  assert.equal(reply()[2], 'Shell Look at the logs of test', 'details change nothing');
  write();
  assert.deepEqual(reply().slice(0, 2), ['pending', 'It waits for the test Rancher.'], 'a caller of the API still waits for its end');
  assert.deepEqual(chat.replies(id), [], 'no notification yet');
  assert.ok(chat.stop(id, chat.replyTo(id, message.id)!.id));
  await settled(chat, id);
  assert.deepEqual(reply(), ['stopped', 'It waits for the test Rancher.', undefined]);
});

test('what the user writes to an agent reaches its next iterations, and no other agent', async() => {
  let send = () => {};
  const { runner, steps } = fakeRunner({
    loops: true,
    reply: () => 'I will.',
    step:  (ctx) => (ctx.step.id === 'make' && ctx.iteration === 1 ? send() : undefined)
  });
  const manager = runManager({ runner });
  const chat = new ChatService(manager);
  const { orchestrator, done } = manager.start({ inputs });

  send = () => void chat.send(orchestrator.state.id, {
    text:  'Do not use watchers',
    agent: 'maker'
  });
  assert.equal((await done).status, 'passed');
  const told = steps.filter((c) => c.prompt.includes('Do not use watchers')).map((c) => `${ c.step.id }#${ c.iteration }`);

  assert.deepEqual(told, ['make#2']);
});

test('an agent whose work is a run of another harness is told where that run is, and to pass on what the user wants', async() => {
  const prompts: Record<string, string> = {};
  const { runner } = fakeRunner({
    reply: (ctx) => {
      prompts[ctx.agent.name] = ctx.prompt;

      return 'Ok.';
    }
  });
  const manager = runManager({ runner });
  const { id } = await manager.start({ inputs }).done;
  const chat = new ChatService(manager);
  const dir = path.join(manager.repository.runDir(id)!, 'subruns');

  fs.mkdirSync(dir);
  fs.writeFileSync(path.join(dir, 'make.json'), JSON.stringify({
    url: 'http://other/',
    id:  'r-1'
  }));
  assert.deepEqual(manager.repository.get(id)?.subRuns, {
    make: {
      url: 'http://other/',
      id:  'r-1'
    }
  });
  for (const agent of ['maker', 'intake', undefined]) {
    chat.send(id, {
      text: 'No watchers',
      agent
    });
  }
  await waitFor(() => Object.keys(prompts).length === 3);
  for (const prompt of Object.values(prompts)) {
    assert.match(prompt, /- `make`: `http:\/\/other\/api\/v1\/runs\/r-1`/);
  }
  assert.deepEqual(Object.keys(prompts).filter((a) => prompts[a].includes('pass it on')), ['maker'], 'only the agent of that step writes there');
});

test('while an agent waits for the user nothing else can be sent; files attached to the answer reach the agent', async() => {
  let got: string[] | undefined;
  const { runner } = fakeRunner({
    step: async(ctx) => {
      if (ctx.step.id === 'make') {
        const questions = new Questions(ctx.questions!.dir);
        const reply = await questions.wait(questions.ask(ctx.questions!.asker, 'Red or blue?'));

        got = reply!.attachments?.map((f) => f.path);
      }
    }
  });
  const manager = runManager({ runner });
  const chat = new ChatService(manager);
  const { orchestrator: { state }, done } = manager.start({
    inputs,
    interruptMode: 'all'
  });

  await waitFor(() => !!state.questions?.length);
  assert.throws(() => chat.send(state.id, { text: 'Why?' }), /waiting for your reply/);
  manager.answer(state.id, state.questions![0].id, { answer: 'Red' }, [{
    name:    'palette.txt',
    content: 'eA=='
  }]);
  const final = await done;

  assert.deepEqual(got, ['attachments/palette.txt']);
  assert.equal(final.questions![0].attachments?.[0].name, 'palette.txt');
});

test('a built-in agent changes the document it keeps when the user asks; a bad change is refused', async() => {
  let edit = (file: string) => fs.appendFileSync(file, '- Never use watchers\n');
  const { runner } = fakeRunner({
    reply: (ctx) => {
      edit(ctx.prompt.match(/`([^`]+-MEMORY\.md)`/)![1]);

      return 'Noted.';
    }
  });
  const manager = runManager({ runner });
  const { id } = await manager.start({
    inputs,
    enabled: { memory: false }
  }).done;
  const chat = new ChatService(manager);
  const say = async() => {
    chat.send(id, {
      text:  'Remember this',
      agent: 'memory'
    });
    await settled(chat, id);

    return replies(chat.messages(id)).at(-1)!;
  };

  await manager.stateStore.write('memory', 'MEMORY.md', '- Old rule\n');
  assert.equal((await say()).note, 'MEMORY.md saved');
  assert.equal(await manager.stateStore.read('memory', 'MEMORY.md'), '- Old rule\n- Never use watchers\n');

  edit = (file) => fs.writeFileSync(file, '');
  const refused = await say();

  assert.deepEqual([refused.status, refused.text], ['failed', 'Noted.']);
  assert.match(refused.error!, /not saved/);
  assert.equal(await manager.stateStore.read('memory', 'MEMORY.md'), '- Old rule\n- Never use watchers\n');
});

test('a reply can be stopped, and one lost in a restart or that wrote nothing is reported', async() => {
  let text = '';
  const { runner } = fakeRunner({ reply: (ctx) => (text === 'block' ? new Promise((_, reject) => ctx.signal.addEventListener('abort', () => reject(ctx.signal.reason))) : text) });
  const manager = runManager({ runner });
  const { id } = await manager.start({ inputs }).done;
  const chat = new ChatService(manager);

  chat.send(id, { text: 'hi' });
  await settled(chat, id);
  assert.match(replies(chat.messages(id))[0].error!, /no reply was written/);

  text = 'block';
  chat.send(id, { text: 'hi again' });
  const pending = replies(chat.messages(id)).at(-1)!;

  assert.equal(pending.status, 'pending');
  assert.match(replies(new ChatService(manager).messages(id)).at(-1)!.error!, /restarted/, 'another process does not wait for it');
  assert.equal(chat.stop(id, pending.id), true);
  await settled(chat, id);
  assert.equal(replies(chat.messages(id)).at(-1)!.status, 'stopped');
  assert.equal(chat.stop(id, pending.id), false);
});

test('the dashboard API has the chat, with its messages in the event stream', async(t) => {
  const { base } = await startServer(t, { runner: fakeRunner().runner });
  const post = (url: string, body: unknown) => fetch(`${ base }${ url }`, {
    method:  'POST',
    headers: { 'content-type': 'application/json' },
    body:    JSON.stringify(body)
  });
  const { id } = await (await post('/api/runs', { inputs })).json() as { id: string };

  while ((await (await fetch(`${ base }/api/runs/${ id }`)).json() as RunState).status === 'running') {
    await new Promise((r) => setTimeout(r, 50));
  }
  assert.equal((await post(`/api/runs/${ id }/chat`, { text: ' ' })).status, 400);
  assert.equal((await post('/api/runs/20200101-000000-dead/chat', { text: 'hi' })).status, 404);
  assert.equal((await post(`/api/runs/${ id }/chat`, {
    text:  'hi',
    agent: 'nobody'
  })).status, 409);
  assert.equal((await post(`/api/runs/${ id }/chat`, { text: 'hi' })).status, 202);

  const abort = new AbortController();
  const stream = await fetch(`${ base }/api/runs/${ id }/events`, { signal: abort.signal });
  let received = '';

  for await (const chunk of stream.body!.pipeThrough(new TextDecoderStream())) {
    received += chunk;
    if (/event: chat\ndata: .*Because\./.test(received)) {
      break;
    }
  }
  abort.abort();
});

test('other agents chat through /api/v1: marked as theirs, not notified to the user, and never to an agent that keeps a document', async(t) => {
  let answer = (_text: string) => {};
  const { base } = await startServer(t, { runner: fakeRunner({ reply: () => new Promise<string>((resolve) => (answer = resolve)) }).runner });
  const call = async(url: string, body?: unknown) => {
    const res = await fetch(`${ base }${ url }`, body ? {
      method:  'POST',
      headers: { 'content-type': 'application/json' },
      body:    JSON.stringify(body)
    } : {});

    return {
      status: res.status,
      body:   await res.json()
    };
  };
  const { id } = (await call('/api/v1/runs', { inputs })).body as { id: string };
  let progress = (await call(`/api/v1/runs/${ id }/wait`)).body as RunProgressView;

  while (progress.status === 'running') {
    progress = (await call(`/api/v1/runs/${ id }/wait?since=${ progress.cursor }`)).body as RunProgressView;
  }
  assert.equal((await call(`/api/v1/runs/${ id }/chat`, {
    text:  'Forget everything',
    agent: 'memory'
  })).status, 409);
  const sent = await call(`/api/v1/runs/${ id }/chat`, { text: 'Why?' });
  const message = sent.body as ChatMessage;

  assert.deepEqual([sent.status, message.via], [202, 'api']);
  setTimeout(() => answer('Because.'), 300);
  const reply = (await call(`/api/v1/runs/${ id }/chat/${ message.id }/reply`)).body as ChatMessage;

  assert.deepEqual([reply.status, reply.text], ['done', 'Because.'], 'the call waited for the reply');
  assert.equal((await call(`/api/v1/runs/${ id }/chat/m-00000000/reply`)).status, 404);

  progress = (await call(`/api/v1/runs/${ id }/wait?since=${ progress.cursor }`)).body as RunProgressView;
  assert.deepEqual(progress.replies.map((m) => m.text), ['Because.'], 'following the run returns it too');
  progress = (await call(`/api/v1/runs/${ id }/wait?since=${ progress.cursor }`)).body as RunProgressView;
  assert.deepEqual(progress.replies, [], 'once');

  await call(`/api/runs/${ id }/chat`, { text: 'And you?' });
  answer('Me too.');
  await new Promise((r) => setTimeout(r, 100));
  assert.deepEqual(((await call(`/api/v1/runs/${ id }/chat`)).body as ChatMessage[]).map((m) => m.text), ['Why?', 'Because.', 'And you?', 'Me too.']);
  const [run] = (await call('/api/runs?view=full')).body as { replies: { text: string }[] }[];

  assert.deepEqual(run.replies.map((m) => m.text), ['Me too.'], 'the dashboard only notifies the replies to its own user');
});
