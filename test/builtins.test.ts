import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { FileStateBackend, KubernetesStateBackend, MAX_STATE_BYTES, StateStore } from '../src/storage/StateStore.ts';
import { Builtins } from '../src/config/Builtins.ts';
import { Orchestrator } from '../src/pipeline/Orchestrator.ts';
import { ConfigLoader } from '../src/config/ConfigLoader.ts';
import { KubernetesClient } from '../src/kubernetes/KubernetesClient.ts';
import {
  catalog, config, runManager, startServer, tmpDir
} from './helpers.ts';
import type { Runner, RunnerContext } from '../src/types.ts';

const issue = 'https://github.com/example/repo/issues/1';
const pipelineArtifact = (ctx: RunnerContext) => (ctx.step.id === 'check' ? (ctx.iteration === 1 ? {
  status:   'fail',
  summary:  'red',
  failures: [{ message: 'selector lost after navigation' }]
} : {
  status:   'pass',
  summary:  'green',
  failures: []
}) : {
  status:      'done',
  summary:     'ok',
  items:       [],
  changes:     [],
  checksAdded: ['a']
});

/** A runner whose `memory` agent runs `edit` on its state document. */
function fakeRunner(edit: (doc: string, ctx: RunnerContext) => string | null, seen: RunnerContext[] = []): Runner {
  return {
    async execute(ctx: RunnerContext) {
      seen.push(ctx);
      if (ctx.step.id !== 'memory') {
        return fs.writeFileSync(ctx.artifactPath, JSON.stringify(pipelineArtifact(ctx)));
      }
      const file = path.join(ctx.runDir, 'builtins', 'memory', 'MEMORY.md');
      const next = edit(fs.readFileSync(file, 'utf8'), ctx);

      if (next === null) {
        throw new Error('LLM unavailable');
      }
      fs.writeFileSync(file, next);
      fs.writeFileSync(ctx.artifactPath, JSON.stringify({
        status:  'done',
        summary: '1 lesson added'
      }));
    }
  };
}

test('StateStore keeps documents by step and file, the previous version as .prev, and guards updates', async() => {
  const dir = tmpDir();
  const store = new StateStore(new FileStateBackend(dir));

  assert.equal(await store.read('memory', 'MEMORY.md'), '');
  await store.write('memory', 'MEMORY.md', 'v1');
  await store.write('memory', 'MEMORY.md', 'v2');
  assert.equal(await store.read('memory', 'MEMORY.md'), 'v2');
  assert.equal(fs.readFileSync(path.join(dir, 'memory__MEMORY.md.prev'), 'utf8'), 'v1');
  assert.deepEqual(await store.list(), [{
    step:  'memory',
    file:  'MEMORY.md',
    bytes: 2,
    where: path.join(dir, 'memory__MEMORY.md')
  }]);
  await assert.rejects(store.write('memory', 'MEMORY.md', '  '), /empties/);
  await assert.rejects(store.write('memory', 'MEMORY.md', 'x'.repeat(MAX_STATE_BYTES + 1)), /over the 64 KB limit/);
  assert.equal(await store.read('memory', 'MEMORY.md'), 'v2');
  assert.throws(() => StateStore.key('memory', '../x'), /invalid state/);
  assert.equal((await store.clear('memory')).length, 2);
  assert.deepEqual(await store.list(), []);
});

test('KubernetesStateBackend reads and patches the keys of the ConfigMap', async() => {
  const data: Record<string, string> = {};
  const calls: string[] = [];
  const client = new KubernetesClient({
    namespace: 'rancher-harness',
    base:      'https://k8s.local',
    token:     () => 'sa-token',
    fetch:     (async(url: string | URL | Request, init?: RequestInit) => {
      const method = init?.method || 'GET';

      calls.push(`${ method } ${ String(url) }`);
      if (method === 'PATCH') {
        Object.assign(data, (JSON.parse(String(init?.body)) as { data: Record<string, string> }).data);
      }

      return new Response(JSON.stringify({ data }), { status: 200 });
    }) as typeof fetch
  });
  const store = new StateStore(new KubernetesStateBackend('rancher-harness-state', client));

  await store.write('memory', 'MEMORY.md', '- Prefer RcButton over raw button');
  assert.equal(await store.read('memory', 'MEMORY.md'), '- Prefer RcButton over raw button');
  assert.ok(calls.includes('PATCH https://k8s.local/api/v1/namespaces/rancher-harness/configmaps/rancher-harness-state'));
});

test('a built-in with `state` edits its document after the run; with `shares: steps` the next runs\' steps get it', async() => {
  const seen: RunnerContext[] = [];
  const manager = runManager({ runner: fakeRunner((doc) => `${ doc }## Fixes\n- Read the tools ConfigMap reactively.\n`, seen) });

  await manager.settings.update({ env: { REPORT_URL: 'https://r' } }, manager.config);
  const first = await manager.start({
    inputs: {
      issue,
      notes: 'No watchers'
    },
    runnerName: 'cli-a',
    limits:     { retries: 0 }
  }).done;
  const curator = seen.find((c) => c.step.id === 'memory')!;

  assert.match(curator.prompt, /Initial prompt: No watchers/);
  assert.match(curator.prompt, /iteration 1: fail – red/, 'the failed iteration is shown, so the fix can be found');
  assert.match(curator.prompt, /## Your state document/);
  assert.match(curator.prompt, /What made a failing check pass/, 'its instructions are its SKILL.md');
  assert.equal(first.builtins!.memory.status, 'done');
  assert.equal(first.builtins!.memory.summary, '1 lesson added');
  assert.equal(await manager.stateStore.read('memory', 'MEMORY.md'), '## Fixes\n- Read the tools ConfigMap reactively.\n');
  assert.ok(seen.filter((c) => c.step.id !== 'memory').every((c) => !c.prompt.includes('Read the tools ConfigMap')), 'nothing to share yet');

  seen.length = 0;
  await manager.start({
    inputs:     { issue },
    runnerName: 'cli-a',
    limits:     { retries: 0 }
  }).done;
  for (const c of seen.filter((c) => c.step.id !== 'memory')) {
    assert.match(c.prompt, /## Memory \(`MEMORY.md`, shared by the built-in `memory` step\)\n\nLessons kept from earlier runs/, 'below its shareNote');
    assert.match(c.prompt, /\n### Fixes\n- Read the tools ConfigMap reactively\./, 'its headings nested in the section');
  }
  assert.match(seen.find((c) => c.step.id === 'memory')!.prompt, /it holds what you kept so far/);
});

test('a failed built-in or a refused update leaves the document untouched and the run\'s result unchanged', async() => {
  const store = new StateStore(new FileStateBackend(tmpDir()));

  await store.write('memory', 'MEMORY.md', '- Keep me');
  for (const [edit, error] of [[() => null, /LLM unavailable/], [() => '', /empties/]] as const) {
    const manager = runManager({
      runner:     fakeRunner(edit),
      stateStore: store
    });

    await manager.settings.update({ env: { REPORT_URL: 'https://r' } }, manager.config);
    const state = await manager.start({
      inputs:     { issue },
      runnerName: 'cli-a',
      limits:     { retries: 0 }
    }).done;

    assert.equal(state.status, 'passed');
    assert.equal(state.builtins!.memory.status, 'failed');
    assert.match(state.builtins!.memory.error!, error);
    assert.equal(await store.read('memory', 'MEMORY.md'), '- Keep me');
  }
});

test('built-ins are switched like any agent: off (setting or run), they neither run nor share, and no LLM is called', async() => {
  const seen: RunnerContext[] = [];
  const manager = runManager({ runner: fakeRunner((doc) => `${ doc }- new\n`, seen) });

  await manager.settings.update({ env: { REPORT_URL: 'https://r' } }, manager.config);
  await manager.stateStore.write('memory', 'MEMORY.md', '- Prefer RcButton\n');
  const off = await manager.start({
    inputs:     { issue },
    runnerName: 'cli-a',
    enabled:    { memory: false },
    limits:     { retries: 0 }
  }).done;

  assert.equal(off.builtins!.memory.status, 'skipped');
  assert.ok(!seen.some((c) => c.step.id === 'memory'), 'its agent did not start');
  assert.ok(seen.every((c) => !c.prompt.includes('Prefer RcButton')), 'nothing shared');
  assert.equal(await manager.stateStore.read('memory', 'MEMORY.md'), '- Prefer RcButton\n');

  await manager.settings.update({ env: { MEMORY_ENABLED: 'false' } }, manager.config);
  assert.equal(manager.enabledSteps().memory, false, 'the setting is the default of new runs');
});

test('with the simulate runner the built-in step plays like a simulated agent and leaves its document unchanged', async() => {
  const manager = runManager();

  await manager.stateStore.write('memory', 'MEMORY.md', '- Prefer composables\n');
  const state = await manager.start({
    inputs: {
      issue,
      notes: 'x'
    },
    runnerName: 'simulate',
    limits:     { retries: 0 }
  }).done;
  const card = state.builtins!.memory;

  assert.equal(card.status, 'done');
  assert.match(card.summary!, /MEMORY\.md unchanged/);
  assert.match(fs.readFileSync(path.join(manager.repository.dir, state.id, 'logs', 'memory-1.log'), 'utf8'), /\[simulate]/);
  assert.equal(await manager.stateStore.read('memory', 'MEMORY.md'), '- Prefer composables\n');
});

test('the built-ins are a config-shaped folder of the harness: memory runs after the pipeline, keeps MEMORY.md and shares it', () => {
  const builtins = Builtins.default;

  const { shareNote, ...memory } = builtins.steps[0];

  assert.equal(builtins.steps.length, 1);
  assert.deepEqual(memory, {
    id:     'memory',
    agent:  'memory',
    phase:  'after',
    state:  'MEMORY.md',
    shares: 'steps'
  });
  assert.match(shareNote!, /applies only to that issue/);
  const agent = builtins.catalog.get('memory');

  assert.equal(agent.builtin, true);
  assert.deepEqual(agent.output.required, ['status', 'summary']);
  assert.equal(agent.settings?.[0].key, 'MEMORY_ENABLED', 'switched like any agent');
});

test('a configuration may not use the step ids or agent names of the built-ins, nor the names of the pipeline graph', () => {
  const steps = [...config.steps, {
    id:    'memory',
    agent: 'intake'
  }];

  assert.throws(() => new ConfigLoader(catalog).validate({
    ...config,
    steps
  }), /step id "memory" is used by a built-in step/);
  assert.throws(() => new ConfigLoader(catalog).validate({
    ...config,
    steps: [...config.steps, {
      id:    'reuse',
      agent: 'intake'
    }]
  }), /step id "reuse" is reserved by the pipeline graph/, 'a LangGraph state field, rejected before a run fails on it');
});

test('a shared document is nested in its prompt section: headings one level down, code fences untouched', () => {
  assert.equal(Orchestrator.nestHeadings('# A\n## B\n```sh\n# comment\n```\n###### deep\n#no-space'), '## A\n### B\n```sh\n# comment\n```\n###### deep\n#no-space');
});

test('a state downloaded from one harness uploads to another: listed documents replaced, others kept, nothing written when the file is wrong', async() => {
  const declared = [{
    step: 'memory',
    file: 'MEMORY.md'
  }, {
    step: 'notes',
    file: 'NOTES.md'
  }];
  const from = new StateStore(new FileStateBackend(tmpDir()));
  const dir = tmpDir();
  const to = new StateStore(new FileStateBackend(dir));

  await from.write('memory', 'MEMORY.md', '- Prefer composables\n');
  await to.write('memory', 'MEMORY.md', '- old\n');
  await to.write('notes', 'NOTES.md', '- kept\n');
  const exported = await from.export();

  assert.deepEqual(exported.documents, { 'memory/MEMORY.md': '- Prefer composables\n' });
  assert.deepEqual(await to.import(JSON.parse(JSON.stringify(exported)), declared), ['memory/MEMORY.md']);
  assert.equal(await to.read('memory', 'MEMORY.md'), '- Prefer composables\n');
  assert.equal(fs.readFileSync(path.join(dir, 'memory__MEMORY.md.prev'), 'utf8'), '- old\n');
  assert.equal(await to.read('notes', 'NOTES.md'), '- kept\n', 'documents missing from the file are kept');

  for (const [data, error] of [
    [{ documents: {} }, /not a harness state file/],
    [{
      version:   1,
      documents: {}
    }, /no documents/],
    [{
      version:   1,
      documents: {
        'memory/MEMORY.md': 'new',
        'other/X.md':       'x'
      }
    }, /"other\/X.md" is not a state document of this harness/],
    [{
      version:   1,
      documents: {
        'memory/MEMORY.md': 'new',
        'notes/NOTES.md':   ''
      }
    }, /"notes\/NOTES.md": the update empties/]
  ] as const) {
    await assert.rejects(to.import(data, declared), error);
  }
  assert.equal(await to.read('memory', 'MEMORY.md'), '- Prefer composables\n', 'a wrong file writes nothing');
});

test('the dashboard downloads the state as a file and uploads one', async(t) => {
  const { base, runs } = await startServer(t);

  await runs.stateStore.write('memory', 'MEMORY.md', '- a\n');
  const download = await fetch(`${ base }/api/state?download=1`);

  assert.match(download.headers.get('content-disposition')!, /attachment; filename="?harness-state-\d{4}-\d{2}-\d{2}\.json/);
  const state = await download.json() as { documents: Record<string, string> };

  assert.deepEqual(state.documents, { 'memory/MEMORY.md': '- a\n' });
  const put = (body: unknown) => fetch(`${ base }/api/state`, {
    method:  'PUT',
    headers: { 'content-type': 'application/json' },
    body:    JSON.stringify(body)
  });

  assert.deepEqual(await (await put({
    ...state,
    documents: { 'memory/MEMORY.md': '- b\n' }
  })).json(), { imported: ['memory/MEMORY.md'] });
  assert.equal(await runs.stateStore.read('memory', 'MEMORY.md'), '- b\n');
  const bad = await put({
    version:   1,
    documents: { 'x/Y.md': 'y' }
  });

  assert.equal(bad.status, 400);
  assert.match((await bad.json() as { error: string }).error, /not a state document/);
});

/** A run whose Memory agent works until `release`, or until it is stopped. */
function heldRun({ fails = false } = {}) {
  let release = () => {};
  const memory: RunnerContext[] = [];
  const manager = runManager({
    runner: {
      async execute(ctx) {
        if (ctx.step.id === 'memory') {
          memory.push(ctx);
          await new Promise<void>((resolve, reject) => {
            release = resolve;
            ctx.signal.addEventListener('abort', () => reject(ctx.signal.reason as Error));
          });
        }
        if (fails && ctx.step.id === 'make') {
          throw new Error('make broke');
        }
        fs.writeFileSync(ctx.artifactPath, JSON.stringify(pipelineArtifact(ctx)));
      }
    }
  });
  const { orchestrator: { state }, done } = manager.start({
    inputs: { issue },
    limits: { retries: 0 }
  });
  const atMemory = async(times = 1) => {
    for (const end = Date.now() + 10_000; memory.length < times;) {
      assert.ok(Date.now() < end, 'timed out');
      await new Promise((r) => setTimeout(r, 10));
    }
  };

  return {
    manager,
    state,
    done,
    memory,
    atMemory,
    release: () => release()
  };
}

test('a run is still running while the built-ins work; then it gets the result of its pipeline', async() => {
  for (const [fails, outcome] of [[false, 'passed'], [true, 'failed']] as const) {
    const run = heldRun({ fails });

    await run.atMemory();
    const { status, finishedAt, error } = run.manager.repository.get(run.state.id)!;

    assert.deepEqual([status, finishedAt, error], ['running', undefined, undefined]);
    assert.ok(run.memory[0].prompt.includes(`- Status: **${ outcome }**`), 'the agent knows how the pipeline ended');
    assert.equal(run.manager.repository.delete(run.state.id), 'running', 'it is still being written to');
    run.release();
    const final = await run.done;

    assert.deepEqual([final.status, !!final.error, final.outcome, final.builtins!.memory.status], [outcome, fails, undefined, 'done']);
    assert.ok(final.finishedAt! >= final.builtins!.memory.finishedAt!);
  }
});

test('cancelling a run while the built-ins work only stops them', async() => {
  const run = heldRun();

  await run.atMemory();
  run.manager.cancel(run.state.id);
  const final = await run.done;

  assert.deepEqual([final.status, final.error, final.builtins!.memory.status], ['passed', undefined, 'cancelled']);
});

test('a rerun while the built-ins work stops them, and they run again after it', async() => {
  const run = heldRun();

  await run.atMemory();
  await assert.rejects(run.manager.rerun(run.state.id, 'nothing'), /unknown step/);
  assert.equal(run.state.builtins!.memory.status, 'running', 'a refused rerun stops nothing');
  const again = await run.manager.rerun(run.state.id, 'make');

  assert.ok(again && again !== 'restarted');
  await run.atMemory(2);
  run.release();
  const final = await again.done;

  assert.deepEqual([final.status, final.reruns?.length, final.builtins!.memory.status], ['passed', 1, 'done']);
});

test('a run whose process died while the built-ins worked keeps the result of its pipeline', async() => {
  const run = heldRun();

  await run.atMemory();
  const { repository } = run.manager;
  const dir = repository.runDir(run.state.id)!;
  const dead = path.join(repository.dir, '20200101-000000-dead');

  fs.cpSync(dir, dead, { recursive: true });
  fs.utimesSync(path.join(dead, 'HEARTBEAT'), 0, 0);
  const { status, error, builtins } = repository.get('20200101-000000-dead')!;

  assert.deepEqual([status, error, builtins!.memory.status], ['passed', undefined, 'cancelled']);
  run.release();
  await run.done;
});
