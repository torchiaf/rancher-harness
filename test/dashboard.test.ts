import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import http from 'node:http';
import { startServer, tmpDir } from './helpers.ts';
import { ConfigWatcher } from '../src/server/ConfigWatcher.ts';
import type { Runner } from '../src/types.ts';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StreamableHTTPClientTransport } from '@modelcontextprotocol/sdk/client/streamableHttp.js';

const instant: Runner = {
  async execute(ctx) {
    const pass = { status: 'pass', summary: 'ok', items: [], changes: [], checksAdded: ['a'], failures: [] };

    fs.writeFileSync(ctx.artifactPath, JSON.stringify(pass));
  }
};

test('dashboard API launches runs and guards host, content-type and file access', async(t) => {
  const { base } = await startServer(t, { runner: instant });
  const post = (body: unknown, type = 'application/json') => fetch(`${ base }/api/runs`, { method: 'POST', headers: { 'content-type': type }, body: JSON.stringify(body) });

  assert.equal((await post({ issue: 'x' }, 'text/plain')).status, 415);
  assert.equal((await post({})).status, 400);
  assert.equal((await post({ issue: 'x', runner: 'nope' })).status, 400);
  assert.equal((await post({ issue: 'x', inputs: { links: ['not a url'] } })).status, 400);
  assert.equal((await post({ issue: 'x', inputs: { undeclared: 'v' } })).status, 400);

  const created = await post({ issue: 'https://github.com/example/repo/issues/7', inputs: { links: 'https://example.com/a\nhttps://example.com/b' } });

  assert.equal(created.status, 202);
  const { id } = await created.json() as { id: string };

  const status = async() => ((await (await fetch(`${ base }/api/runs/${ id }`)).json()) as { status: string }).status;

  for (let i = 0; i < 50 && await status() !== 'passed'; i++) await new Promise((r) => setTimeout(r, 20));
  assert.equal(await status(), 'passed');
  assert.deepEqual(((await (await fetch(`${ base }/api/runs/${ id }`)).json()) as { inputs: { links: string[] } }).inputs.links, ['https://example.com/a', 'https://example.com/b']);

  const rerun = (body: unknown, run = id) => fetch(`${ base }/api/runs/${ run }/rerun`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(body) });

  assert.equal((await rerun({})).status, 400);
  assert.equal((await rerun({ step: 'check' }, 'nope')).status, 404);
  assert.equal((await rerun({ step: 'nope' })).status, 409);
  assert.equal((await rerun({ step: 'check', prompt: 'check a11y' })).status, 202);
  for (let i = 0; i < 50 && await status() !== 'passed'; i++) await new Promise((r) => setTimeout(r, 20));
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
  const put = (body: unknown, type = 'application/json') => fetch(url, { method: 'PUT', headers: { 'content-type': type }, body: JSON.stringify(body) });

  assert.equal((await put({ defaultRunner: 'cli-a' }, 'text/plain')).status, 415);
  assert.equal((await put({ defaultRunner: 'nope' })).status, 400);

  const saved = await put({ defaultRunner: 'cli-a', runners: { 'cli-a': { model: 'm1' } }, env: { A_API_KEY: 'sk-secret-9999' } });

  assert.equal(saved.status, 200);
  assert.ok(!(await saved.text()).includes('sk-secret-9999'));
  assert.equal(fs.statSync(settingsFile).mode & 0o777, 0o600);

  // Saving other fields without sending the secret keeps it.
  await put({ maxIterations: 2 });
  assert.deepEqual(JSON.parse(fs.readFileSync(settingsFile, 'utf8')), { defaultRunner: 'cli-a', maxIterations: 2, runners: { 'cli-a': { model: 'm1' } }, env: { A_API_KEY: 'sk-secret-9999' } });

  const config = await (await fetch(url.replace('/settings', '/config'))).json() as { runner: string; limits: { maxIterations: number } };

  assert.equal(config.runner, 'cli-a');
  assert.equal(config.limits.maxIterations, 2);
});

test('DELETE /api/runs/:id removes finished runs, protects running ones unless forced', async(t) => {
  const { base: origin, dir: runsDir } = await startServer(t);
  const fakeRun = (id: string, status: string) => {
    fs.mkdirSync(path.join(runsDir, id, 'logs'), { recursive: true });
    fs.writeFileSync(path.join(runsDir, id, 'state.json'), JSON.stringify({ id, status, createdAt: new Date().toISOString() }));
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

test('a run does not start while an agent of the pipeline misses a required setting', async(t) => {
  const { base } = await startServer(t, { runner: instant });
  const post = (body: unknown) => fetch(`${ base }/api/runs`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(body) });
  const refused = await post({ issue: 'https://github.com/example/repo/issues/8', runner: 'cli-a' });

  assert.equal(refused.status, 400);
  assert.match(((await refused.json()) as { error: string }).error, /Required settings are not set: Reporter – REPORT_URL/);
  assert.equal((await post({ issue: 'https://github.com/example/repo/issues/8', runner: 'simulate' })).status, 202, 'the simulate runner needs no settings');

  await fetch(`${ base }/api/settings`, { method: 'PUT', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ env: { REPORT_URL: 'https://r' } }) });
  assert.equal((await post({ issue: 'https://github.com/example/repo/issues/8', runner: 'cli-a' })).status, 202);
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
    if (!fs.existsSync(path.join(vol, 'make'))) fs.symlinkSync('..data/make', path.join(vol, 'make'));
  };

  swap('..rev1', '{"title":"Make"}');
  const watcher = new ConfigWatcher([vol]);

  assert.equal(watcher.changed(), false);
  swap('..rev2', '{"title":"Make v2"}');
  assert.equal(watcher.changed(), true, 'kubelet swapped ..data to a new revision');

  let release: () => void = () => {};
  const blocked = new Promise<void>((r) => (release = r));
  const runner: Runner = { async execute(ctx) {
    await blocked;
    fs.writeFileSync(ctx.artifactPath, JSON.stringify({ status: 'pass', summary: 'ok', items: [], changes: [], checksAdded: ['a'], failures: [] }));
  } };
  const { base, server } = await startServer(t, { runner });
  const exited: number[] = [];

  await fetch(`${ base }/api/runs`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ issue: 'https://github.com/example/repo/issues/9' }) });
  server.requestRestart('config changed', { exit: (c) => exited.push(c), pollMs: 20 });
  const status = await (await fetch(`${ base }/api/status`)).json() as { bootId: string; restart: { reason: string; waitingForRuns: number } };

  assert.equal(status.restart.reason, 'config changed');
  assert.equal(status.restart.waitingForRuns, 1);
  await new Promise((r) => setTimeout(r, 100));
  assert.deepEqual(exited, [], 'never while a run is executing');
  release();
  for (let i = 0; i < 100 && !exited.length; i++) await new Promise((r) => setTimeout(r, 20));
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
    headers: { 'content-type': 'application/json', 'idempotency-key': 'job-1' },
    body:    JSON.stringify({ issue: 'https://github.com/example/repo/issues/9', callbackUrl: `http://127.0.0.1:${ (hook.address() as { port: number }).port }/done` })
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
  let progress = { status: 'running', cursor: new Date(0).toISOString(), changes: [] as { step: string; iteration: number }[] };

  for (let i = 0; i < 30 && !['passed', 'failed'].includes(progress.status); i++) {
    progress = await (await fetch(`${ base }/api/v1/runs/${ created.id }/wait?seconds=5&since=${ progress.cursor }`)).json() as typeof progress;
    reported.push(...progress.changes.map((c) => `${ c.step }#${ c.iteration }`));
  }
  assert.equal(progress.status, 'passed');
  assert.equal(new Set(reported).size, reported.length, 'no change is reported twice');
  const result = await (await fetch(`${ base }${ created.links.result }`)).json() as { status: string; steps: Record<string, unknown>; outputs: Record<string, unknown> };

  assert.deepEqual(new Set(reported.map((r) => r.split('#')[0])), new Set(Object.keys(result.steps)), 'every step was reported');
  assert.equal((result.outputs.start as { summary: string }).summary, 'ok', 'outputs hold every step\'s artifact');
  for (let i = 0; i < 50 && !callbacks.length; i++) await new Promise((r) => setTimeout(r, 100));
  assert.equal((callbacks[0] as { id: string; status: string }).id, created.id);
  assert.equal((callbacks[0] as { status: string }).status, 'passed');
});

test('API v1 wait: the running steps\' latest activity, each log line reported once', async(t) => {
  let release: () => void = () => {};
  const blocked = new Promise<void>((r) => (release = r));
  let logged = (_text: string) => {};
  let calls = 0;
  const runner: Runner = { async execute(ctx) {
    if (!calls++) {
      logged = ctx.log;
      ctx.log('$ agent -p prompt\nReading the issue.\n   cd repo && git status\n $ Shell Inspect branch  3 lines…   2s');
      await blocked;
    }
    fs.writeFileSync(ctx.artifactPath, JSON.stringify({ status: 'pass', summary: 'ok', items: [], changes: [], checksAdded: ['a'], failures: [] }));
  } };
  const { base } = await startServer(t, { runner });

  t.after(() => release());
  const { id } = await (await fetch(`${ base }/api/v1/runs`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ issue: 'https://github.com/example/repo/issues/9' }) })).json() as { id: string };
  type Progress = { cursor: string; running: { step: string; log: string[] }[] };
  const wait = async(since: string) => (await fetch(`${ base }/api/v1/runs/${ id }/wait?seconds=1&since=${ encodeURIComponent(since) }`)).json() as Promise<Progress>;

  for (let i = 0; i < 50 && !calls; i++) await new Promise((r) => setTimeout(r, 20));
  const first = await wait(new Date(0).toISOString());

  assert.deepEqual(first.running[0].log, ['Reading the issue.', '$ Shell Inspect branch 3 lines… 2s'], 'only what the agent says and runs');
  assert.deepEqual((await wait(first.cursor)).running[0].log, [], 'nothing is repeated');
  logged('Writing the fix.');
  assert.deepEqual((await wait(first.cursor)).running[0].log, ['Writing the fix.'], 'only the new lines');
});

test('the MCP endpoint exposes the x-mcp-tool operations of openapi.yaml and calls the REST API', async(t) => {
  const { base } = await startServer(t, { runner: instant });
  const client = new Client({ name: 'test-agent', version: '1' });

  await client.connect(new StreamableHTTPClientTransport(new URL(`${ base }/mcp`)));
  t.after(() => client.close());
  const { tools } = await client.listTools();
  const startRun = tools.find((tool) => tool.name === 'startRun');

  assert.deepEqual(tools.map((tool) => tool.name).sort(), ['cancelRun', 'getPipeline', 'getRunFile', 'getRunResult', 'listRuns', 'rerunRun', 'startRun', 'waitForRun']);
  assert.deepEqual(startRun?.inputSchema.required, ['issue']);
  assert.ok(!('Idempotency-Key' in (startRun?.inputSchema.properties || {})), 'headers are not tool arguments');
  const text = (r: unknown) => ((r as { content: { text: string }[] }).content[0].text);
  const started = JSON.parse(text(await client.callTool({ name: 'startRun', arguments: { issue: 'https://github.com/example/repo/issues/10' } }))) as { id: string };
  let progress = { status: 'running', cursor: new Date(0).toISOString() };

  for (let i = 0; i < 30 && progress.status === 'running'; i++) {
    progress = JSON.parse(text(await client.callTool({ name: 'waitForRun', arguments: { id: started.id, since: progress.cursor, seconds: 5 } })));
  }
  assert.equal(progress.status, 'passed');
  const missing = await client.callTool({ name: 'getRunResult', arguments: { id: '20200101-000000-dead' } });

  assert.equal(missing.isError, true);
  assert.match(text(missing), /HTTP 404/);
});
