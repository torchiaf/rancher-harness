import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { FileStateBackend, KubernetesStateBackend, MAX_STATE_BYTES, StateStore } from '../src/storage/StateStore.ts';
import { Builtins } from '../src/config/Builtins.ts';
import { Orchestrator } from '../src/pipeline/Orchestrator.ts';
import { ConfigLoader } from '../src/config/ConfigLoader.ts';
import { KubernetesClient } from '../src/kubernetes/KubernetesClient.ts';
import { catalog, config, runManager, tmpDir } from './helpers.ts';
import type { Runner, RunnerContext } from '../src/types.ts';

const issue = 'https://github.com/example/repo/issues/1';
const pipelineArtifact = (ctx: RunnerContext) => (ctx.step.id === 'check' ?
  (ctx.iteration === 1 ? { status: 'fail', summary: 'red', failures: [{ message: 'selector lost after navigation' }] } : { status: 'pass', summary: 'green', failures: [] }) :
  { status: 'done', summary: 'ok', items: [], changes: [], checksAdded: ['a'] });

/** A runner whose `memory` agent runs `edit` on its state document. */
function fakeRunner(edit: (doc: string, ctx: RunnerContext) => string | null, seen: RunnerContext[] = []): Runner {
  return {
    async execute(ctx: RunnerContext) {
      seen.push(ctx);
      if (ctx.step.id !== 'memory') return fs.writeFileSync(ctx.artifactPath, JSON.stringify(pipelineArtifact(ctx)));
      const file = path.join(ctx.runDir, 'builtins', 'memory', 'MEMORY.md');
      const next = edit(fs.readFileSync(file, 'utf8'), ctx);

      if (next === null) throw new Error('LLM unavailable');
      fs.writeFileSync(file, next);
      fs.writeFileSync(ctx.artifactPath, JSON.stringify({ status: 'done', summary: '1 lesson added' }));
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
  assert.deepEqual(await store.list(), [{ step: 'memory', file: 'MEMORY.md', bytes: 2, where: path.join(dir, 'memory__MEMORY.md') }]);
  await assert.rejects(store.write('memory', 'MEMORY.md', '  '), /emptied/);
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
      if (method === 'PATCH') Object.assign(data, (JSON.parse(String(init?.body)) as { data: Record<string, string> }).data);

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
  const first = await manager.start({ inputs: { issue, notes: 'No watchers' }, runnerName: 'cli-a', limits: { retries: 0 } }).done;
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
  await manager.start({ inputs: { issue }, runnerName: 'cli-a', limits: { retries: 0 } }).done;
  for (const c of seen.filter((c) => c.step.id !== 'memory')) {
    assert.match(c.prompt, /## Memory \(`MEMORY.md`, shared by the built-in `memory` step\)\n\nLessons kept from earlier runs/, 'below its shareNote');
    assert.match(c.prompt, /\n### Fixes\n- Read the tools ConfigMap reactively\./, 'its headings nested in the section');
  }
  assert.match(seen.find((c) => c.step.id === 'memory')!.prompt, /it holds what you kept so far/);
});

test('a failed built-in or a refused update leaves the document untouched and the run\'s result unchanged', async() => {
  const store = new StateStore(new FileStateBackend(tmpDir()));

  await store.write('memory', 'MEMORY.md', '- Keep me');
  for (const [edit, error] of [[() => null, /LLM unavailable/], [() => '', /emptied/]] as const) {
    const manager = runManager({ runner: fakeRunner(edit), stateStore: store });

    await manager.settings.update({ env: { REPORT_URL: 'https://r' } }, manager.config);
    const state = await manager.start({ inputs: { issue }, runnerName: 'cli-a', limits: { retries: 0 } }).done;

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
  const off = await manager.start({ inputs: { issue }, runnerName: 'cli-a', enabled: { memory: false }, limits: { retries: 0 } }).done;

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
  const state = await manager.start({ inputs: { issue, notes: 'x' }, runnerName: 'simulate', limits: { retries: 0 } }).done;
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
  assert.deepEqual(memory, { id: 'memory', agent: 'memory', phase: 'after', state: 'MEMORY.md', shares: 'steps' });
  assert.match(shareNote!, /applies only to that issue/);
  const agent = builtins.catalog.get('memory');

  assert.equal(agent.builtin, true);
  assert.deepEqual(agent.output.required, ['status', 'summary']);
  assert.equal(agent.settings?.[0].key, 'MEMORY_ENABLED', 'switched like any agent');
});

test('a configuration may not reuse the step ids or agent names of the built-ins', () => {
  const steps = [...config.steps, { id: 'memory', agent: 'intake' }];

  assert.throws(() => new ConfigLoader(catalog).validate({ ...config, steps }), /step id "memory" is used by a built-in step/);
});

test('a shared document is nested in its prompt section: headings one level down, code fences untouched', () => {
  assert.equal(Orchestrator.nestHeadings('# A\n## B\n```sh\n# comment\n```\n###### deep\n#no-space'), '## A\n### B\n```sh\n# comment\n```\n###### deep\n#no-space');
});
