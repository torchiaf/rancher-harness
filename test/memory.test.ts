import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { FileMemoryBackend, KubernetesMemoryBackend, MAX_MEMORY_ENTRIES, MemoryStore } from '../src/storage/MemoryStore.ts';
import { MemoryExtractor } from '../src/pipeline/MemoryExtractor.ts';
import { KubernetesClient } from '../src/kubernetes/KubernetesClient.ts';
import { runManager, tmpDir } from './helpers.ts';
import type { Artifact, Runner, RunnerContext, RunState } from '../src/types.ts';

test('FileMemoryBackend persists, deduplicates by id, caps entries, and removes/clears', async() => {
  const file = path.join(tmpDir('mem-'), 'harness.memory.json');
  const store = new MemoryStore(new FileMemoryBackend(file));

  assert.deepEqual(await store.read(), []);

  await store.record([
    { id: 'a', category: 'decision', summary: 'Use CSS variables for colors' },
    { id: 'b', category: 'pitfall', summary: 'Run yarn lint-l10n after editing en-us.yaml' }
  ]);
  await store.record([{ id: 'a', category: 'decision', summary: 'Always use Rancher CSS variables' }]);

  const after = await store.read();

  assert.equal(after.length, 2);
  assert.equal(after.find((e) => e.id === 'a')?.summary, 'Always use Rancher CSS variables');

  // Capped to MAX_MEMORY_ENTRIES (newest kept)
  const many = Array.from({ length: MAX_MEMORY_ENTRIES + 5 }, (_, i) => ({
    id:        `m-${ i }`,
    category:  'outcome',
    summary:   `entry ${ i }`,
    updatedAt: new Date(1_700_000_000_000 + i * 1000).toISOString()
  }));

  await store.save(many);
  const capped = await store.read();

  assert.equal(capped.length, MAX_MEMORY_ENTRIES);
  assert.equal(capped[0].id, 'm-5');
  assert.equal(capped.at(-1)?.id, `m-${ MAX_MEMORY_ENTRIES + 4 }`);

  assert.equal(await store.remove('m-5'), true);
  assert.equal(await store.remove('missing'), false);
  await store.clear();
  assert.deepEqual(await store.read(), []);
});

test('KubernetesMemoryBackend reads and patches entries.json on the ConfigMap', async() => {
  const data: Record<string, string> = {};
  const calls: string[] = [];
  const client = new KubernetesClient({
    namespace: 'rancher-harness',
    base:      'https://k8s.local',
    token:     () => 'sa-token',
    fetch:     (async(url: string | URL | Request, init?: RequestInit) => {
      const method = init?.method || 'GET';

      calls.push(`${ method } ${ String(url) }`);
      if (method === 'GET') {
        return new Response(JSON.stringify({ data }), { status: 200 });
      }
      if (method === 'PATCH') {
        const patch = JSON.parse(String(init?.body)) as { data: Record<string, string> };

        Object.assign(data, patch.data);

        return new Response(JSON.stringify({ data }), { status: 200 });
      }

      return new Response('unexpected', { status: 500 });
    }) as typeof fetch
  });
  const store = new MemoryStore(new KubernetesMemoryBackend('rancher-harness-memory', client));

  assert.deepEqual(await store.read(), []);
  await store.add({ id: 'k1', category: 'user-decision', summary: 'Prefer RcButton over raw button' });

  const entries = await store.read();

  assert.equal(entries.length, 1);
  assert.equal(entries[0].summary, 'Prefer RcButton over raw button');
  assert.ok(calls.some((c) => c === 'PATCH https://k8s.local/api/v1/namespaces/rancher-harness/configmaps/rancher-harness-memory'));
});

test('MemoryExtractor skips cancelled runs and captures prompts, decisions, pitfalls, and outcomes', () => {
  const cancelled = { id: 'r0', status: 'cancelled', pipeline: 'p', inputs: {}, steps: {} } as unknown as RunState;

  assert.deepEqual(MemoryExtractor.extract(cancelled, () => null), []);

  const artifacts: Record<string, Artifact> = {
    'artifacts/make-1.json':  { status: 'done', summary: 'Added badge', decisions: ['Use RcCounterBadge'], changedFiles: ['src/Badge.vue'] },
    'artifacts/check-1.json': { status: 'fail', summary: 'lint failed', failures: [{ message: 'Unsorted l10n keys' }] },
    'artifacts/check-2.json': { status: 'pass', summary: 'all green', failures: [] }
  };
  const state = {
    id:       'run-1',
    pipeline: 'rancher-ai-ui',
    status:   'passed',
    inputs:   { issue: 'https://github.com/rancher/rancher-ai-ui/issues/42', notes: 'Make the badge red' },
    reruns:   [{ at: '2026-12-16T00:00:00Z', from: 'make', pass: 1, steps: ['make', 'check'], prompt: 'Make the badge red', previousPrompt: 'Keep it subtle' }],
    steps:    {
      make:  { id: 'make', title: 'Implementer', status: 'done', summary: 'Added badge', artifact: 'artifacts/make-1.json', history: [] },
      check: {
        id:       'check',
        title:    'Tester',
        status:   'done',
        summary:  'all green',
        artifact: 'artifacts/check-2.json',
        history:  [
          { iteration: 1, status: 'done', result: 'fail', summary: 'lint failed', artifact: 'artifacts/check-1.json' },
          { iteration: 2, status: 'done', result: 'pass', summary: 'all green', artifact: 'artifacts/check-2.json' }
        ]
      }
    }
  } as unknown as RunState;

  const extracted = MemoryExtractor.extract(state, (rel) => artifacts[rel] || null);

  assert.ok(extracted.some((e) => e.category === 'user-decision' && e.summary.includes('Keep it subtle')));
  assert.ok(extracted.some((e) => e.category === 'user-decision' && e.summary.includes('Make the badge red')));
  assert.ok(extracted.some((e) => e.category === 'decision' && e.summary.includes('RcCounterBadge')));
  assert.ok(extracted.some((e) => e.category === 'pitfall' && e.summary.includes('Unsorted l10n keys')));
  assert.ok(extracted.some((e) => e.category === 'outcome' && e.detail?.includes('src/Badge.vue')));
});

test('runs record memory when finished and subsequent runs inject it into agent prompts', async() => {
  const promptsByRun: string[][] = [];
  let currentPrompts: string[] = [];
  const runner: Runner = {
    async execute(ctx: RunnerContext) {
      currentPrompts.push(ctx.prompt);
      const artifact: Artifact = ctx.step.id === 'check' ?
        (ctx.iteration === 1 ? { status: 'fail', summary: 'red', failures: [{ message: 'missing data-testid' }] } : { status: 'pass', summary: 'green', failures: [] }) :
        ctx.step.id === 'make' ?
          { status: 'done', summary: 'implemented fix', decisions: ['Reuse existing store action'], changes: ['a.ts'], checksAdded: ['a'] } :
          { status: 'done', summary: 'ok', items: [], changes: [], checksAdded: ['a'] };

      fs.writeFileSync(ctx.artifactPath, JSON.stringify(artifact));
    }
  };
  const manager = runManager({ runner });

  // Run 1: no memory yet, records user prompt + decision + pitfall + outcome
  currentPrompts = [];
  promptsByRun.push(currentPrompts);
  const first = await manager.start({ inputs: { issue: 'https://github.com/example/repo/issues/1', notes: 'Avoid inline styles' }, limits: { retries: 0 } }).done;

  assert.equal(first.status, 'passed');
  assert.ok(promptsByRun[0].every((p) => !p.includes('## Pipeline memory')));

  const stored = await manager.memory.read();

  assert.ok(stored.some((e) => e.summary.includes('Avoid inline styles')));
  assert.ok(stored.some((e) => e.summary.includes('Reuse existing store action')));
  assert.ok(stored.some((e) => e.summary.includes('missing data-testid')));

  // Run 2: automatically sees memory from Run 1 in its prompts
  currentPrompts = [];
  promptsByRun.push(currentPrompts);
  const second = await manager.start({ inputs: { issue: 'https://github.com/example/repo/issues/2' }, limits: { retries: 0 } }).done;

  assert.equal(second.status, 'passed');
  assert.ok(promptsByRun[1].length > 0);
  for (const p of promptsByRun[1]) {
    assert.match(p, /## Pipeline memory \(from previous runs\)/);
    assert.match(p, /Avoid inline styles/);
    assert.match(p, /Reuse existing store action/);
    assert.match(p, /missing data-testid/);
  }
});

test('a run with the memory off neither gets nor adds entries, also when rerun from a step; the setting is the default', async() => {
  const prompts: string[] = [];
  const runner: Runner = {
    async execute(ctx: RunnerContext) {
      prompts.push(ctx.prompt);
      fs.writeFileSync(ctx.artifactPath, JSON.stringify(ctx.step.id === 'check' ?
        { status: 'pass', summary: 'green', failures: [] } :
        { status: 'done', summary: 'ok', items: [], changes: [], checksAdded: ['a'] }));
    }
  };
  const manager = runManager({ runner });
  const issue = 'https://github.com/example/repo/issues/1';

  await manager.memory.record([{ id: 'old', category: 'decision', summary: 'Prefer RcButton' }]);

  // Per run: off.
  const off = await manager.start({ inputs: { issue, notes: 'Use plan A' }, memory: false, limits: { retries: 0 } }).done;

  assert.equal(off.memory, false);
  assert.ok(prompts.every((p) => !p.includes('Prefer RcButton')), 'no entries in the prompts');
  assert.deepEqual((await manager.memory.read()).map((e) => e.id), ['old'], 'no entries added');

  // Setting off: the default for new runs.
  await manager.settings.update({ memory: false }, manager.config);
  prompts.length = 0;
  const byDefault = await manager.start({ inputs: { issue }, limits: { retries: 0 } }).done;

  assert.equal(byDefault.memory, false);
  assert.ok(prompts.every((p) => !p.includes('Prefer RcButton')));

  // A rerun from a step keeps the run's choice, even with the setting turned back on.
  await manager.settings.update({ memory: null }, manager.config);
  prompts.length = 0;
  const rerun = await manager.rerun(off.id, 'make', 'Use plan B');

  assert.ok(rerun && rerun !== 'restarted');
  const after = await rerun.done;

  assert.equal(after.memory, false);
  assert.ok(prompts.length && prompts.every((p) => !p.includes('Prefer RcButton')));
  assert.deepEqual((await manager.memory.read()).map((e) => e.id), ['old']);
});
