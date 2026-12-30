import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import http from 'node:http';
import { startServer, tmpDir } from './helpers.ts';
import { ConfigWatcher } from '../src/server/ConfigWatcher.ts';
import type { Runner, RunState } from '../src/types.ts';
import {
  issueLabel, repoUrl, reposLabel, stepsOn, stepsSetting, subRunPage
} from '../dashboard/src/api.ts';
import type { HarnessStep } from '../src/types.ts';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StreamableHTTPClientTransport } from '@modelcontextprotocol/sdk/client/streamableHttp.js';

const instant: Runner = {
  async execute(ctx) {
    const pass = {
      status:      'pass',
      summary:     'ok',
      items:       [],
      changes:     [],
      checksAdded: ['a'],
      failures:    []
    };

    fs.writeFileSync(ctx.artifactPath, JSON.stringify(pass));
  }
};

test('dashboard API launches runs and guards host, content-type and file access', async(t) => {
  const { base } = await startServer(t, { runner: instant });
  const post = (body: unknown, type = 'application/json') => fetch(`${ base }/api/runs`, {
    method:  'POST',
    headers: { 'content-type': type },
    body:    JSON.stringify(body)
  });

  assert.equal((await post({ issue: 'x' }, 'text/plain')).status, 415);
  const issue = 'https://github.com/example/repo/issues/7';

  assert.match(await (await post({})).text(), /missing required run input\(s\): issue/);
  assert.equal((await post({ inputs: { issue: 'not a url' } })).status, 400);
  assert.equal((await post({
    issue,
    runner: 'nope'
  })).status, 400);
  assert.equal((await post({
    issue,
    inputs: { links: ['not a url'] }
  })).status, 400);
  assert.equal((await post({
    issue,
    inputs: { undeclared: 'v' }
  })).status, 400);

  const created = await post({
    issue:  'https://github.com/example/repo/issues/7',
    inputs: { links: 'https://example.com/a\nhttps://example.com/b' }
  });

  assert.equal(created.status, 202);
  const { id } = await created.json() as { id: string };

  const status = async() => ((await (await fetch(`${ base }/api/runs/${ id }`)).json()) as { status: string }).status;

  for (let i = 0; i < 50 && await status() !== 'passed'; i++) {
    await new Promise((r) => setTimeout(r, 20));
  }
  assert.equal(await status(), 'passed');
  assert.deepEqual(((await (await fetch(`${ base }/api/runs/${ id }`)).json()) as { inputs: { links: string[] } }).inputs.links, ['https://example.com/a', 'https://example.com/b']);

  const rerun = (body: unknown, run = id) => fetch(`${ base }/api/runs/${ run }/rerun`, {
    method:  'POST',
    headers: { 'content-type': 'application/json' },
    body:    JSON.stringify(body)
  });

  assert.equal((await rerun({})).status, 400);
  assert.equal((await rerun({ step: 'check' }, 'nope')).status, 404);
  assert.equal((await rerun({ step: 'nope' })).status, 409);
  assert.equal((await rerun({
    step:   'check',
    prompt: 'check a11y'
  })).status, 202);
  for (let i = 0; i < 50 && await status() !== 'passed'; i++) {
    await new Promise((r) => setTimeout(r, 20));
  }
  assert.equal(await status(), 'passed');
  assert.equal((await fetch(`${ base }/api/runs/${ id }/files/SUMMARY.md`)).status, 200);
  assert.equal((await fetch(`${ base }/api/runs/${ id }/files/..%2F..%2Fetc%2Fpasswd`)).status, 404);
  assert.equal((await fetch(`${ base }/api/runs/..%2F/files/x`)).status, 400);
  // fetch() cannot override Host, so simulate a DNS-rebinding request with node:http.
  const rebinding = await new Promise<number>((resolve, reject) => {
    http.get(`${ base }/api/config`, { headers: { host: 'evil.example.com' } }, (res) => resolve(res.statusCode || 0)).on('error', reject);
  });

  assert.equal(rebinding, 403);
});

test('settings API saves to the settings file and never returns secrets', async(t) => {
  const { base, settingsFile } = await startServer(t);
  const url = `${ base }/api/settings`;
  const put = (body: unknown, type = 'application/json') => fetch(url, {
    method:  'PUT',
    headers: { 'content-type': type },
    body:    JSON.stringify(body)
  });

  assert.equal((await put({ defaultRunner: 'cli-a' }, 'text/plain')).status, 415);
  assert.equal((await put({ defaultRunner: 'nope' })).status, 400);

  const saved = await put({
    defaultRunner: 'cli-a',
    runners:       { 'cli-a': { model: 'm1' } },
    env:           { A_API_KEY: 'sk-secret-9999' }
  });

  assert.equal(saved.status, 200);
  assert.ok(!(await saved.text()).includes('sk-secret-9999'));
  assert.equal(fs.statSync(settingsFile).mode & 0o777, 0o600);

  // Saving other fields without sending the secret keeps it.
  await put({ maxIterations: 2 });
  assert.deepEqual(JSON.parse(fs.readFileSync(settingsFile, 'utf8')), {
    defaultRunner: 'cli-a',
    maxIterations: 2,
    runners:       { 'cli-a': { model: 'm1' } },
    env:           { A_API_KEY: 'sk-secret-9999' }
  });

  const config = await (await fetch(url.replace('/settings', '/config'))).json() as { runner: string; limits: { maxIterations: number } };

  assert.equal(config.runner, 'cli-a');
  assert.equal(config.limits.maxIterations, 2);
});

test('DELETE /api/runs/:id removes finished runs, protects running ones unless forced', async(t) => {
  const { base: origin, dir: runsDir } = await startServer(t);
  const fakeRun = (id: string, status: string) => {
    fs.mkdirSync(path.join(runsDir, id, 'logs'), { recursive: true });
    fs.writeFileSync(path.join(runsDir, id, 'state.json'), JSON.stringify({
      id,
      status,
      createdAt: new Date().toISOString()
    }));
  };

  fakeRun('done-run', 'passed');
  fakeRun('stale-run', 'running');
  const base = `${ origin }/api/runs`;
  const del = (id: string) => fetch(`${ base }/${ id }`, { method: 'DELETE' });

  assert.equal((await del('done-run')).status, 200);
  assert.ok(!fs.existsSync(path.join(runsDir, 'done-run')));
  assert.equal((await del('done-run')).status, 404);
  assert.equal((await del('stale-run')).status, 409);
  assert.ok(fs.existsSync(path.join(runsDir, 'stale-run')));
  assert.equal((await del('stale-run?force=1')).status, 200);
  assert.ok(!fs.existsSync(path.join(runsDir, 'stale-run')));
  assert.equal((await del('..%2F..%2Ftmp')).status, 400);
  assert.ok(fs.existsSync(runsDir), 'runs dir itself is never deleted');
});

test('GET /api/v1/runs: summaries by default, filtered by status and limited; view=full for whole states', async(t) => {
  const { base, dir: runsDir } = await startServer(t);
  const fakeRun = (id: string, status: string, createdAt: string) => {
    fs.mkdirSync(path.join(runsDir, id, 'logs'), { recursive: true });
    fs.writeFileSync(path.join(runsDir, id, 'state.json'), JSON.stringify({
      id,
      status,
      createdAt,
      runner:    'cli-a',
      iteration: 1,
      inputs:    { issue: `https://github.com/example/repo/issues/${ id }` },
      steps:     {
        make: {
          id:      'make',
          title:   'Maker',
          status:  status === 'running' ? 'running' : 'done',
          history: []
        }
      }
    }));
    // A run being executed keeps its heartbeat fresh (else it reads as interrupted).
    fs.writeFileSync(path.join(runsDir, id, 'HEARTBEAT'), new Date().toISOString());
  };

  fakeRun('20200101-000001-aaaa', 'passed', '2020-01-01T00:00:01Z');
  fakeRun('20200101-000002-bbbb', 'running', '2020-01-01T00:00:02Z');
  fakeRun('20200101-000003-cccc', 'failed', '2020-01-01T00:00:03Z');
  const list = async(query = '') => (await fetch(`${ base }/api/v1/runs${ query }`)).json() as Promise<Record<string, unknown>[]>;
  const running = await list('?status=running');

  assert.deepEqual(running, [{
    id:        '20200101-000002-bbbb',
    status:    'running',
    issue:     'https://github.com/example/repo/issues/20200101-000002-bbbb',
    runner:    'cli-a',
    iteration: 1,
    createdAt: '2020-01-01T00:00:02Z',
    running:   ['Maker']
  }]);
  assert.deepEqual((await list('?status=passed,failed')).map((r) => r.status), ['failed', 'passed'], 'newest first');
  assert.equal((await list('?limit=1')).length, 1);
  assert.ok((await list('?view=full')).every((r) => 'steps' in r), 'view=full returns whole states');
});

test('a setting of type `steps` lists the steps of the harness its URL setting names, and is saved as what differs there', async(t) => {
  const { base } = await startServer(t);
  const other = await startServer(t);
  const save = (at: string, env: Record<string, string>) => fetch(`${ at }/api/settings`, {
    method:  'PUT',
    headers: { 'content-type': 'application/json' },
    body:    JSON.stringify({ env })
  });
  const ask = (key = 'OTHER_STEPS') => fetch(`${ base }/api/settings/${ key }/steps`);

  assert.equal((await ask('OTHER_URL')).status, 404);
  assert.equal((await ask()).status, 409, 'its URL is not set');
  await save(base, { OTHER_URL: 'http://127.0.0.1:1' });
  assert.equal((await ask()).status, 502, 'nobody answers there');

  await save(base, { OTHER_URL: `${ other.base }/` });
  await save(other.base, { SIDE_ENABLED: 'false' });
  const steps = await (await ask()).json() as HarnessStep[];
  const step = (id: string) => steps.find((s) => s.id === id);

  assert.deepEqual(step('start'), {
    id:      'start',
    title:   'Intake',
    enabled: false
  });
  assert.deepEqual([step('side')?.enabled, step('check')?.enabled], [false, true]);
  assert.equal(step('memory')?.title, 'Memory', 'the built-in steps too');

  const own = stepsOn(steps, '');

  assert.ok(!own.includes('side') && own.includes('check'));
  assert.equal(stepsSetting(steps, own), '');
  const changed = stepsOn(steps, 'side=on, check=off start=on');

  assert.ok(changed.includes('side') && !changed.includes('check') && changed.includes('start'), 'a choice wins over the defaults');
  assert.equal(stepsSetting(steps, changed), 'start=on,side=on,check=off');
});

test('a run does not start while an agent of the pipeline misses a required setting', async(t) => {
  const { base } = await startServer(t, { runner: instant });
  const post = (body: unknown) => fetch(`${ base }/api/runs`, {
    method:  'POST',
    headers: { 'content-type': 'application/json' },
    body:    JSON.stringify(body)
  });
  const refused = await post({
    issue:  'https://github.com/example/repo/issues/8',
    runner: 'cli-a'
  });

  assert.equal(refused.status, 400);
  assert.match(((await refused.json()) as { error: string }).error, /Required settings are not set: Reporter – REPORT_URL/);
  assert.equal((await post({
    issue:  'https://github.com/example/repo/issues/8',
    runner: 'simulate'
  })).status, 202, 'the simulate runner needs no settings');

  await fetch(`${ base }/api/settings`, {
    method:  'PUT',
    headers: { 'content-type': 'application/json' },
    body:    JSON.stringify({ env: { REPORT_URL: 'https://r' } })
  });
  assert.equal((await post({
    issue:  'https://github.com/example/repo/issues/8',
    runner: 'cli-a'
  })).status, 202);
});

test('/healthz answers Kubernetes probes, whatever their Host header', async(t) => {
  const { base } = await startServer(t);
  const status = await new Promise<number>((resolve, reject) => {
    http.get(`${ base }/healthz`, { headers: { host: '10.42.0.7:4848' } }, (res) => resolve(res.statusCode || 0)).on('error', reject);
  });

  assert.equal(status, 200);
});

test('a config change detected in a ConfigMap-style volume restarts the process once no run is executing', async(t) => {
  const vol = tmpDir('rh-cm-');
  const swap = (rev: string, content: string) => {
    fs.mkdirSync(path.join(vol, rev, 'make'), { recursive: true });
    fs.writeFileSync(path.join(vol, rev, 'make', 'agent.json'), content);
    fs.rmSync(path.join(vol, '..data.tmp'), { force: true });
    fs.symlinkSync(rev, path.join(vol, '..data.tmp'));
    fs.renameSync(path.join(vol, '..data.tmp'), path.join(vol, '..data'));
    if (!fs.existsSync(path.join(vol, 'make'))) {
      fs.symlinkSync('..data/make', path.join(vol, 'make'));
    }
  };

  swap('..rev1', '{"title":"Make"}');
  const watcher = new ConfigWatcher([vol]);

  assert.equal(watcher.changed(), false);
  swap('..rev2', '{"title":"Make v2"}');
  assert.equal(watcher.changed(), true, 'kubelet swapped ..data to a new revision');

  let release: () => void = () => {};
  const blocked = new Promise<void>((r) => (release = r));
  const runner: Runner = {
    async execute(ctx) {
      await blocked;
      fs.writeFileSync(ctx.artifactPath, JSON.stringify({
        status:      'pass',
        summary:     'ok',
        items:       [],
        changes:     [],
        checksAdded: ['a'],
        failures:    []
      }));
    }
  };
  const { base, server } = await startServer(t, { runner });
  const exited: number[] = [];

  await fetch(`${ base }/api/runs`, {
    method:  'POST',
    headers: { 'content-type': 'application/json' },
    body:    JSON.stringify({ issue: 'https://github.com/example/repo/issues/9' })
  });
  server.requestRestart('config changed', {
    exit:   (c) => exited.push(c),
    pollMs: 20
  });
  const status = await (await fetch(`${ base }/api/status`)).json() as { bootId: string; restart: { reason: string; waitingForRuns: number } };

  assert.equal(status.restart.reason, 'config changed');
  assert.equal(status.restart.waitingForRuns, 1);
  await new Promise((r) => setTimeout(r, 100));
  assert.deepEqual(exited, [], 'never while a run is executing');
  release();
  for (let i = 0; i < 100 && !exited.length; i++) {
    await new Promise((r) => setTimeout(r, 20));
  }
  assert.deepEqual(exited, [0]);
});

test('API v1: OpenAPI spec, 202 + Location, Idempotency-Key, result, wait and the completion callback', async(t) => {
  const callbacks: Record<string, unknown>[] = [];
  const hook = http.createServer((req, res) => {
    let body = '';

    req.on('data', (c) => (body += c));
    req.on('end', () => {
      callbacks.push(JSON.parse(body));
      res.end();
    });
  });

  await new Promise<void>((r) => hook.listen(0, '127.0.0.1', r));
  t.after(() => hook.close());
  const { base } = await startServer(t, { runner: instant });
  const spec = await (await fetch(`${ base }/api/v1/openapi.json`)).json() as { paths: Record<string, Record<string, { operationId: string }>> };

  assert.equal(spec.paths['/runs'].post.operationId, 'startRun');
  const start = () => fetch(`${ base }/api/v1/runs`, {
    method:  'POST',
    headers: {
      'content-type':    'application/json',
      'idempotency-key': 'job-1'
    },
    body:    JSON.stringify({
      issue:       'https://github.com/example/repo/issues/9',
      callbackUrl: `http://127.0.0.1:${ (hook.address() as { port: number }).port }/done`
    })
  });
  const first = await start();
  const created = await first.json() as { id: string; links: { result: string } };

  assert.equal(first.status, 202);
  assert.equal(first.headers.get('location'), `/api/v1/runs/${ created.id }`);
  const again = await start();

  assert.equal(again.status, 200, 'the same Idempotency-Key returns the run it started');
  assert.equal((await again.json() as { id: string }).id, created.id);
  // Follow the run with the cursor: each finished step is reported once, nothing is repeated.
  const reported: string[] = [];
  let progress = {
    status:  'running',
    cursor:  new Date(0).toISOString(),
    changes: [] as { step: string; iteration: number }[]
  };

  for (let i = 0; i < 30 && !['passed', 'failed'].includes(progress.status); i++) {
    progress = await (await fetch(`${ base }/api/v1/runs/${ created.id }/wait?since=${ progress.cursor }`)).json() as typeof progress;
    reported.push(...progress.changes.map((c) => `${ c.step }#${ c.iteration }`));
  }
  assert.equal(progress.status, 'passed');
  assert.equal(new Set(reported).size, reported.length, 'no change is reported twice');
  const result = await (await fetch(`${ base }${ created.links.result }`)).json() as { status: string; steps: Record<string, unknown>; outputs: Record<string, unknown> };

  assert.deepEqual(new Set(reported.map((r) => r.split('#')[0])), new Set(Object.keys(result.steps)), 'every step was reported');
  assert.equal((result.outputs.start as { summary: string }).summary, 'ok', 'outputs hold every step\'s artifact');
  for (let i = 0; i < 50 && !callbacks.length; i++) {
    await new Promise((r) => setTimeout(r, 100));
  }
  assert.equal((callbacks[0] as { id: string; status: string }).id, created.id);
  assert.equal((callbacks[0] as { status: string }).status, 'passed');
});

test('API v1 wait: a finished step is reported once, the next call waits for what comes next', async(t) => {
  let release: () => void = () => {};
  const blocked = new Promise<void>((r) => (release = r));
  let calls = 0;
  const runner: Runner = {
    async execute(ctx) {
      if (calls++) {
        await blocked;
      }
      fs.writeFileSync(ctx.artifactPath, JSON.stringify({
        status:      'pass',
        summary:     'ok',
        items:       [],
        changes:     [],
        checksAdded: ['a'],
        failures:    []
      }));
    }
  };
  const { base } = await startServer(t, { runner });

  t.after(() => release());
  const { id } = await (await fetch(`${ base }/api/v1/runs`, {
    method:  'POST',
    headers: { 'content-type': 'application/json' },
    body:    JSON.stringify({ issue: 'https://github.com/example/repo/issues/9' })
  })).json() as { id: string };

  type Progress = { cursor: string; changes: { step: string }[] };
  const wait = async(since?: string) => (await fetch(`${ base }/api/v1/runs/${ id }/wait${ since ? `?since=${ since }` : '' }`)).json() as Promise<Progress>;

  for (let i = 0; i < 50 && calls < 2; i++) {
    await new Promise((r) => setTimeout(r, 20));
  }
  const first = await wait();

  assert.equal(first.changes.length, 1, 'the first call, without a cursor, reports the step that finished before it');
  const startedAt = Date.now();

  setTimeout(release, 300);
  const next = await wait(first.cursor);

  assert.ok(Date.now() - startedAt >= 250, 'the call waited for the next step instead of returning at once');
  assert.ok(next.changes.length && !next.changes.some((c) => c.step === first.changes[0].step), 'only the new steps, not the first one again');
});

test('the MCP endpoint exposes the x-mcp-tool operations of openapi.yaml and calls the REST API', async(t) => {
  const { base } = await startServer(t, { runner: instant });
  const client = new Client({
    name:    'test-agent',
    version: '1'
  });

  await client.connect(new StreamableHTTPClientTransport(new URL(`${ base }/mcp`)));
  t.after(() => client.close());
  const { tools } = await client.listTools();
  const startRun = tools.find((tool) => tool.name === 'startRun');

  assert.deepEqual(tools.map((tool) => tool.name).sort(), ['answerQuestion', 'cancelRun', 'getPipeline', 'getRunFile', 'getRunResult', 'listMessages', 'listRuns', 'rerunRun', 'sendMessage', 'startRun', 'waitForReply', 'waitForRun']);
  const runInputs = startRun?.inputSchema.properties?.inputs as { properties: Record<string, { type: string }>; required: string[] };

  assert.deepEqual(startRun?.inputSchema.required, ['inputs'], 'the pipeline declares a required run input');
  assert.deepEqual(runInputs.required, ['issue']);
  assert.deepEqual(Object.keys(runInputs.properties), ['issue', 'links'], 'the run inputs of the config');
  assert.equal(runInputs.properties.links.type, 'array');
  assert.ok(!JSON.stringify(tools).includes('$ref'), 'the schemas are complete: a client cannot follow references into openapi.yaml');
  assert.ok(!('Idempotency-Key' in (startRun?.inputSchema.properties || {})), 'headers are not tool arguments');
  assert.ok(!('memory' in (startRun?.inputSchema.properties || {})), 'no option of a built-in agent in the API: it is switched by `enabled`');
  const text = (r: unknown) => ((r as { content: { text: string }[] }).content[0].text);
  const started = JSON.parse(text(await client.callTool({
    name:      'startRun',
    arguments: { inputs: { issue: 'https://github.com/example/repo/issues/10' } }
  }))) as { id: string };
  let progress = {
    status: 'running',
    cursor: new Date(0).toISOString()
  };

  for (let i = 0; i < 30 && progress.status === 'running'; i++) {
    progress = JSON.parse(text(await client.callTool({
      name:      'waitForRun',
      arguments: {
        id:    started.id,
        since: progress.cursor
      }
    })));
  }
  assert.equal(progress.status, 'passed');
  const missing = await client.callTool({
    name:      'getRunResult',
    arguments: { id: '20200101-000000-dead' }
  });

  assert.equal(missing.isError, true);
  assert.match(text(missing), /HTTP 404/);
});

test('the API refuses to rerun a run from a step that is disabled for it', async(t) => {
  const { base } = await startServer(t, { runner: instant });
  const issue = 'https://github.com/example/repo/issues/11';
  const { id } = await (await fetch(`${ base }/api/v1/runs`, {
    method:  'POST',
    headers: { 'content-type': 'application/json' },
    body:    JSON.stringify({
      issue,
      enabled: { side: false }
    })
  })).json() as { id: string };

  for (let i = 0; i < 50 && (await (await fetch(`${ base }/api/v1/runs/${ id }`)).json() as { status: string }).status === 'running'; i++) {
    await new Promise((r) => setTimeout(r, 50));
  }
  const res = await fetch(`${ base }/api/v1/runs/${ id }/rerun`, {
    method:  'POST',
    headers: { 'content-type': 'application/json' },
    body:    JSON.stringify({ step: 'side' })
  });

  assert.equal(res.status, 409);
  assert.match(await res.text(), /disabled for this run/);
});

test('getPipeline returns a summary of the agents unless view=full', async(t) => {
  const { base } = await startServer(t, { runner: instant });
  const slim = await (await fetch(`${ base }/api/v1/config`)).json() as { agents: Record<string, unknown>[]; steps: unknown[]; enabled: Record<string, boolean> };
  const full = await (await fetch(`${ base }/api/v1/config?view=full`)).json() as { agents: Record<string, unknown>[] };

  assert.deepEqual(Object.keys(slim.agents[0]).sort(), ['description', 'name', 'title']);
  assert.deepEqual(slim.agents.find((a) => a.name === 'memory'), {
    name:        'memory',
    title:       'Memory',
    description: slim.agents.find((a) => a.name === 'memory')?.description,
    builtin:     true
  }, 'built-in agents too, so callers can match them by title');
  assert.deepEqual((slim as unknown as { builtins: { id: string }[] }).builtins.map((b) => b.id), ['memory']);
  assert.equal(slim.enabled.memory, true, 'built-in steps have a default like any step');
  assert.equal((full.agents as { name: string; builtin?: boolean }[]).find((a) => a.name === 'memory')?.builtin, true, 'the full view has the built-in agents too');
  assert.ok(slim.steps.length && slim.enabled, 'steps and defaults stay');
  assert.ok('skill' in full.agents[0] && 'settings' in full.agents[0]);
  assert.equal((full.agents as { name: string; type?: string }[]).find((a) => a.name === 'shipper')?.type, 'harness', 'the dashboard shows which agents are another harness');
});

test('startRun with `from` starts a new run with the inputs and agents of an earlier run, overridable', async(t) => {
  const { base } = await startServer(t, { runner: instant });
  const post = async(body: unknown) => (await fetch(`${ base }/api/v1/runs`, {
    method:  'POST',
    headers: { 'content-type': 'application/json' },
    body:    JSON.stringify(body)
  })).json() as Promise<{ id: string }>;
  const get = async(id: string) => (await fetch(`${ base }/api/v1/runs/${ id }`)).json() as Promise<RunState>;
  const issue = 'https://github.com/example/repo/issues/12';
  const first = await post({
    inputs: {
      issue,
      links: ['https://example.com/a']
    },
    notes:   'be brief',
    enabled: { side: false }
  });
  const again = await get((await post({
    from:    first.id,
    enabled: { prep: false }
  })).id);

  assert.equal(again.inputs.issue, issue);
  assert.deepEqual(again.inputs.links, ['https://example.com/a']);
  assert.equal(again.inputs.notes, 'be brief');
  assert.ok(again.steps.side.disabled && again.steps.prep.disabled, 'its agent selection, plus the override');
  assert.equal((await fetch(`${ base }/api/v1/runs`, {
    method:  'POST',
    headers: { 'content-type': 'application/json' },
    body:    JSON.stringify({ from: 'nope' })
  })).status, 400);
});

test('built-in steps are turned on or off like any step: `enabled`, their agent\'s Enabled setting, kept by `from`', async(t) => {
  const { base, runs } = await startServer(t, { runner: instant });
  const post = (body: unknown) => fetch(`${ base }/api/v1/runs`, {
    method:  'POST',
    headers: { 'content-type': 'application/json' },
    body:    JSON.stringify(body)
  });
  const start = async(body: unknown) => (await (await post(body)).json() as { id: string }).id;
  const get = async(id: string) => (await fetch(`${ base }/api/v1/runs/${ id }`)).json() as Promise<RunState>;
  const defaults = async() => (await (await fetch(`${ base }/api/v1/config`)).json() as { enabled: Record<string, boolean> }).enabled;
  const issue = 'https://github.com/example/repo/issues/13';

  assert.equal((await post({
    issue,
    enabled: { nope: false }
  })).status, 400);
  const off = await start({
    issue,
    enabled: { memory: false }
  });

  assert.equal((await get(off)).builtins?.memory.disabled, true);
  assert.equal((await get(await start({ from: off }))).builtins?.memory.disabled, true, 'a rerun as a new run keeps it off');
  assert.equal((await get(await start({
    from:    off,
    enabled: { memory: true }
  }))).builtins?.memory.disabled, undefined, 'unless overridden');

  await fetch(`${ base }/api/settings`, {
    method:  'PUT',
    headers: { 'content-type': 'application/json' },
    body:    JSON.stringify({ env: { MEMORY_ENABLED: 'false' } })
  });
  assert.equal((await defaults()).memory, false);
  assert.equal((await get(await start({ issue }))).builtins?.memory.disabled, true, 'the setting is the default of new runs');
  while (runs.activeCount > 0) {
    await new Promise((r) => setTimeout(r, 10));
  }
});

test('POST /api/runs and /rerun save prompt attachments into the run folder and list them in agent prompts', async(t) => {
  const prompts: string[] = [];
  const runner: Runner = {
    async execute(ctx) {
      prompts.push(ctx.prompt);
      fs.writeFileSync(ctx.artifactPath, JSON.stringify({
        status:      ctx.step.id === 'check' ? 'pass' : 'done',
        summary:     'ok',
        items:       [],
        changes:     [],
        checksAdded: ['a'],
        failures:    []
      }));
    }
  };
  const { base, runs } = await startServer(t, { runner });
  const post = (url: string, body: unknown) => fetch(`${ base }${ url }`, {
    method:  'POST',
    headers: { 'content-type': 'application/json' },
    body:    JSON.stringify(body)
  });

  assert.equal((await post('/api/runs', {
    issue:       'https://github.com/example/repo/issues/1',
    attachments: 'bad'
  })).status, 400);

  const res = await post('/api/runs', {
    issue:       'https://github.com/example/repo/issues/1',
    notes:       'Follow the attached spec',
    attachments: [{
      name:    '../spec.md',
      type:    'text/markdown',
      content: Buffer.from('# Spec\nhello').toString('base64')
    }]
  });

  assert.equal(res.status, 202);
  const { id } = await res.json() as { id: string };

  while (runs.activeCount > 0) {
    await new Promise((r) => setTimeout(r, 10));
  }

  const state = await (await fetch(`${ base }/api/runs/${ id }`)).json() as RunState;

  assert.equal(state.attachments?.length, 1);
  assert.equal(state.attachments?.[0].path, 'attachments/spec.md', 'path traversal is stripped');
  assert.equal(await (await fetch(`${ base }/api/runs/${ id }/files/attachments/spec.md`)).text(), '# Spec\nhello');
  assert.ok(prompts.some((p) => p.includes('## Attached files') && p.includes('attachments/spec.md')));

  prompts.length = 0;
  const rerunRes = await post(`/api/runs/${ id }/rerun`, {
    step:        'make',
    prompt:      'Use the screenshot too',
    attachments: [{
      name:    'extra.txt',
      type:    'text/plain',
      content: Buffer.from('extra').toString('base64')
    }]
  });

  assert.equal(rerunRes.status, 202);
  while (runs.activeCount > 0) {
    await new Promise((r) => setTimeout(r, 10));
  }

  const afterRerun = await (await fetch(`${ base }/api/runs/${ id }`)).json() as RunState;

  assert.equal(afterRerun.attachments?.length, 2);
  assert.ok(prompts.some((p) => p.includes('attachments/extra.txt')));
});

test('issueLabel: a pull request commit URL shows the short commit', () => {
  assert.equal(issueLabel('https://github.com/rancher/dashboard/pull/20009'), 'dashboard#20009');
  assert.equal(issueLabel('https://github.com/rancher/dashboard/pull/20009/commits/079cbd32a341e72ea24803937a2ae2bcadd284a0'), 'dashboard#20009@079cbd3');
});

test('reposLabel and repoUrl: one repository in full, more by name, and only web pages as links', () => {
  assert.equal(reposLabel(['rancher/dashboard']), 'rancher/dashboard');
  assert.equal(reposLabel(['rancher/a', 'https://git.example.com/x/b.git']), 'a, b');
  assert.equal(reposLabel(['o/a', 'o/b', 'o/c', 'o/d', 'o/e']), 'a, b, c +2');
  assert.equal(repoUrl('rancher/dashboard'), 'https://github.com/rancher/dashboard');
  assert.equal(repoUrl('https://git.example.com/x/b.git'), 'https://git.example.com/x/b');
  assert.equal(repoUrl('git@github.com:rancher/dashboard.git'), '');
});

test('subRunPage: a run of another harness, through Rancher\'s proxy when its address is one of the cluster', () => {
  const run = (url: string) => ({
    url,
    id: '20261229-1'
  });
  const proxied = '/k8s/clusters/local/api/v1/namespaces/main/services/http:main:80/proxy/';

  assert.equal(subRunPage(run('http://ui.apps.svc.cluster.local'), proxied), '/k8s/clusters/local/api/v1/namespaces/apps/services/http:ui:80/proxy/#/runs/20261229-1');
  assert.equal(subRunPage(run('https://ui.apps.svc:8443/'), proxied), '/k8s/clusters/local/api/v1/namespaces/apps/services/https:ui:8443/proxy/#/runs/20261229-1');
  assert.equal(subRunPage(run('http://ui.apps.svc.cluster.local'), '/'), '', 'not reachable from outside the cluster');
  assert.equal(subRunPage(run('http://localhost:4850/'), '/'), 'http://localhost:4850/#/runs/20261229-1');
});
