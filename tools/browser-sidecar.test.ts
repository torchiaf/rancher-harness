import { test } from 'node:test';
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { runInSidecar } from './browser-sidecar.ts';

const SERVER = path.join(import.meta.dirname, '..', 'chart', 'rancher-harness', 'sidecar', 'browser-sidecar.mjs');

test('commands run in the browser sidecar stream their output, keep their exit code and see the caller\'s variables', async(t) => {
  const port = 7900 + Math.floor(Math.random() * 1000);
  const server = spawn(process.execPath, [SERVER], {
    env: {
      ...process.env,
      SIDECAR_PORT:   String(port),
      SIDECAR_CHROME: '0'
    },
    stdio: 'pipe'
  });

  t.after(() => server.kill());
  await new Promise<void>((resolve) => server.stdout.once('data', () => resolve()));

  let out = '';
  const code = await runInSidecar([process.execPath, '-e', 'console.log("api=" + process.env.API + " path-kept=" + (process.env.PATH !== "/evil") + " tmpdir=" + process.env.TMPDIR); process.exit(3)'], {
    url: `http://127.0.0.1:${ port }`,
    env: {
      API:    'https://rancher.example',
      PATH:   '/evil',
      TMPDIR: '/agent-only/tmp'
    },
    out: (text) => (out += text)
  });

  assert.equal(code, 3);
  assert.match(out, /api=https:\/\/rancher\.example path-kept=true tmpdir=(?!\/agent-only)/);
  assert.doesNotMatch(out, /__EXIT__/);
});

test('commands run in the browser sidecar find the tools installed in the shared $HOME/.local/bin', async(t) => {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'sidecar-home-'));
  const port = 7900 + Math.floor(Math.random() * 1000);

  fs.mkdirSync(path.join(home, '.local', 'bin'), { recursive: true });
  fs.writeFileSync(path.join(home, '.local', 'bin', 'fake-helm'), '#!/bin/sh\necho fake-helm ran\n', { mode: 0o755 });
  const server = spawn(process.execPath, [SERVER], {
    env: {
      ...process.env,
      HOME:           home,
      SIDECAR_PORT:   String(port),
      SIDECAR_CHROME: '0'
    },
    stdio: 'pipe'
  });

  t.after(() => {
    server.kill();
    fs.rmSync(home, {
      recursive: true,
      force:     true
    });
  });
  await new Promise<void>((resolve) => server.stdout.once('data', () => resolve()));

  let out = '';
  const code = await runInSidecar(['fake-helm'], {
    url: `http://127.0.0.1:${ port }`,
    env: {},
    out: (text) => (out += text)
  });

  assert.equal(code, 0);
  assert.match(out, /fake-helm ran/);
});
