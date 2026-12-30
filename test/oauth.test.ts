import { test } from 'node:test';
import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import fs from 'node:fs';
import http from 'node:http';
import path from 'node:path';
import type { AddressInfo } from 'node:net';
import { McpOAuth, OAuthError } from '../src/oauth/McpOAuth.ts';
import { CommandRunner } from '../src/runners/CommandRunner.ts';
import { startServer, tmpDir } from './helpers.ts';

/** A remote MCP server protected by its own OAuth authorization server, as the MCP authorization spec describes. */
async function fakeAuthServer(t: { after: (fn: () => unknown) => void }, { registration = 'open' as 'open' | 'forbidden' } = {}) {
  const calls: string[] = [];
  let challenge = '';
  const server = http.createServer(async(req, res) => {
    const base = `http://127.0.0.1:${ (server.address() as AddressInfo).port }`;
    const url = new URL(req.url!, base);
    let body = '';

    for await (const chunk of req) {
      body += chunk;
    }
    calls.push(`${ req.method } ${ url.pathname }`);
    const json = (status: number, data: unknown) => res.writeHead(status, { 'content-type': 'application/json' }).end(JSON.stringify(data));

    if (url.pathname === '/mcp') {
      return res.writeHead(401, { 'www-authenticate': `Bearer resource_metadata="${ base }/.well-known/oauth-protected-resource/mcp"` }).end();
    }
    if (url.pathname === '/.well-known/oauth-protected-resource/mcp') {
      return json(200, {
        resource:              `${ base }/mcp`,
        authorization_servers: [base],
        scopes_supported:      ['mcp:connect']
      });
    }
    if (url.pathname === '/.well-known/oauth-authorization-server') {
      return json(200, {
        issuer:                 base,
        authorization_endpoint: `${ base }/authorize`,
        token_endpoint:         `${ base }/token`,
        registration_endpoint:  `${ base }/register`
      });
    }
    if (url.pathname === '/register') {
      return registration === 'open' ? json(201, { client_id: 'client-1' }) : res.writeHead(403).end('Forbidden');
    }
    if (url.pathname === '/token') {
      const form = new URLSearchParams(body);

      if (form.get('grant_type') === 'authorization_code') {
        const verified = crypto.createHash('sha256').update(form.get('code_verifier') || '').digest('base64url') === challenge;

        if (form.get('code') !== 'code-1' || !verified || form.get('client_id') !== 'client-1') {
          return json(400, { error: 'invalid_grant' });
        }

        return json(200, {
          access_token:  'access-1',
          refresh_token: 'refresh-1',
          expires_in:    1
        });
      }
      if (form.get('grant_type') === 'refresh_token' && form.get('refresh_token') === 'refresh-1') {
        return json(200, {
          access_token: 'access-2',
          expires_in:   3600
        });
      }

      return json(400, { error: 'invalid_grant' });
    }
    json(404, {});
  });

  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  t.after(() => server.close());
  const base = `http://127.0.0.1:${ (server.address() as AddressInfo).port }`;
  const dir = tmpDir('rh-oauth-');
  const mcpConfigFile = path.join(dir, 'mcp.json');

  fs.writeFileSync(mcpConfigFile, JSON.stringify({
    mcpServers: {
      remote: {
        type: 'http',
        url:  `${ base }/mcp`
      },
      local: {
        type:    'stdio',
        command: 'npx'
      }
    }
  }));

  return {
    calls,
    base,
    oauth: new McpOAuth({
      file: path.join(dir, 'oauth.json'),
      mcpConfigFile
    }),
    setChallenge: (c: string) => (challenge = c)
  };
}

test('MCP OAuth: discovery, dynamic registration, PKCE code flow, single-use state, refresh and disconnect', async(t) => {
  const {
    oauth, base, calls, setChallenge
  } = await fakeAuthServer(t);

  assert.deepEqual(oauth.list().map((s) => [s.name, s.auth, s.env]), [['remote', 'disconnected', []], ['local', 'not-applicable', []]]);
  const authUrl = new URL(await oauth.begin('remote', 'http://localhost:4848/api/mcp/oauth/callback'));

  assert.equal(`${ authUrl.origin }${ authUrl.pathname }`, `${ base }/authorize`);
  assert.equal(authUrl.searchParams.get('client_id'), 'client-1');
  assert.equal(authUrl.searchParams.get('code_challenge_method'), 'S256');
  assert.equal(authUrl.searchParams.get('resource'), `${ base }/mcp`);
  assert.equal(authUrl.searchParams.get('scope'), 'mcp:connect');
  setChallenge(authUrl.searchParams.get('code_challenge')!);

  assert.equal(await oauth.complete(authUrl.searchParams.get('state')!, 'code-1'), 'remote');
  await assert.rejects(oauth.complete(authUrl.searchParams.get('state')!, 'code-1'), OAuthError, 'the state is single-use');
  assert.equal(oauth.list()[0].auth, 'connected');
  assert.equal(fs.statSync(oauth.file).mode & 0o777, 0o600);

  // expires_in 1s is inside the refresh window, so the refresh token is used.
  assert.equal(await oauth.accessToken('remote'), 'access-2');
  assert.ok(calls.includes('POST /register') && calls.filter((c) => c === 'POST /token').length === 2);

  oauth.disconnect('remote');
  assert.equal(await oauth.accessToken('remote'), null);
  await assert.rejects(oauth.begin('local', 'http://localhost/cb'), /local server/);
});

test('MCP OAuth: a server that rejects dynamic registration gets an actionable error', async(t) => {
  const { oauth } = await fakeAuthServer(t, { registration: 'forbidden' });

  await assert.rejects(oauth.begin('remote', 'http://localhost/cb'), (e) => e instanceof OAuthError && /approved clients.*"oauth": \{ "clientId"/.test(e.message));
});

test('per-run MCP config: OAuth tokens become bearer headers, servers missing a variable are skipped, ${VAR:-default} is filled in, oauth is stripped', async() => {
  const dir = tmpDir('rh-mcpcfg-');
  const file = path.join(dir, 'mcp.json');
  const logs: string[] = [];

  fs.writeFileSync(file, JSON.stringify({
    mcpServers: {
      remote:     {
        type:    'http',
        url:     'https://remote/mcp',
        headers: { Authorization: 'Bearer ${REMOTE_TOKEN}' }
      },
      signedIn:   {
        type:    'http',
        url:     'https://x/mcp',
        headers: { Authorization: 'Bearer ${X_TOKEN}' },
        oauth:   { clientId: 'abc' }
      },
      local:      {
        type:    'stdio',
        command: 'npx',
        env:     {
          ENDPOINT: '${CDP_URL:-}',
          MODE:     '${MODE_X:-headless}',
          SET:      '${SET_X:-no}'
        }
      }
    }
  }));
  const out = await CommandRunner.resolveMcpConfig(file, { SET_X: 'yes' }, dir, {
    log:      (l) => logs.push(l),
    tokenFor: async(s) => (s === 'signedIn' ? 'tok' : null)
  });
  const resolved = JSON.parse(fs.readFileSync(out, 'utf8')).mcpServers;

  assert.deepEqual(Object.keys(resolved), ['signedIn', 'local']);
  assert.equal(resolved.signedIn.headers.Authorization, 'Bearer tok');
  assert.equal(resolved.signedIn.oauth, undefined);
  assert.deepEqual(resolved.local.env, {
    ENDPOINT: '',
    MODE:     'headless',
    SET:      'yes'
  });
  assert.equal(fs.statSync(out).mode & 0o777, 0o600);
  assert.deepEqual(logs, ['MCP servers signed in with OAuth: signedIn', 'MCP servers skipped: remote (REMOTE_TOKEN not set)']);
});

test('MCP API: lists servers, starts sign-in with a localhost callback, and the callback completes it', async(t) => {
  const { oauth, setChallenge } = await fakeAuthServer(t);
  const { base } = await startServer(t, { oauth });
  const post = (p: string) => fetch(`${ base }${ p }`, {
    method:  'POST',
    headers: { 'content-type': 'application/json' },
    body:    '{}'
  });

  assert.deepEqual(((await (await fetch(`${ base }/api/mcp`)).json()) as { name: string; auth: string }[]).map((s) => s.auth), ['disconnected', 'not-applicable']);
  assert.equal((await post('/api/mcp/local/connect')).status, 400);
  const { url } = await (await post('/api/mcp/remote/connect')).json() as { url: string };
  const auth = new URL(url);

  assert.equal(auth.searchParams.get('redirect_uri'), `${ base }/api/mcp/oauth/callback`);
  setChallenge(auth.searchParams.get('code_challenge')!);
  assert.equal((await fetch(`${ base }/api/mcp/oauth/callback?code=code-1&state=bad`)).status, 400);
  const done = await fetch(`${ base }/api/mcp/oauth/callback?code=code-1&state=${ auth.searchParams.get('state') }`);

  assert.equal(done.status, 200);
  assert.match(await done.text(), /Connected to remote/);
  assert.equal(((await (await fetch(`${ base }/api/mcp`)).json()) as { auth: string }[])[0].auth, 'connected');
});

test('MCP OAuth: a server URL with ${VAR:-default} and a client id are filled from the settings before sign-in, not from the environment under them; else the default', async(t) => {
  const { base } = await fakeAuthServer(t);
  const dir = tmpDir('rh-oauth-');
  const mcpConfigFile = path.join(dir, 'mcp.json');

  fs.writeFileSync(mcpConfigFile, JSON.stringify({
    mcpServers: {
      remote: {
        type:  'http',
        url:   '${REMOTE_URL:-http://localhost:1}/mcp',
        oauth: { clientId: '${REMOTE_CLIENT}' }
      }
    }
  }));
  const env: Record<string, string> = {
    REMOTE_URL:    base,
    REMOTE_CLIENT: 'from-settings'
  };

  process.env.REMOTE_URL = 'http://localhost:2';
  t.after(() => delete process.env.REMOTE_URL);
  const oauth = new McpOAuth({
    file: path.join(dir, 'oauth.json'),
    mcpConfigFile,
    env:  () => env
  });
  const authUrl = new URL(await oauth.begin('remote', 'http://localhost:4848/api/mcp/oauth/callback'));

  assert.equal(authUrl.searchParams.get('resource'), `${ base }/mcp`);
  assert.equal(authUrl.searchParams.get('client_id'), 'from-settings');
  assert.equal(oauth.url(oauth.entries().remote, {}), 'http://localhost:1/mcp');
});
