import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import { execFileSync, spawnSync } from 'node:child_process';
import path from 'node:path';
import { RunnerFactory } from '../src/runners/RunnerFactory.ts';
import { CommandRunner } from '../src/runners/CommandRunner.ts';
import { ConnectionTester } from '../src/runners/ConnectionTester.ts';
import { AgentScope } from '../src/settings/AgentScope.ts';
import { addFromFile } from '../src/settings/Environment.ts';
import { KubernetesBackend, KubernetesOAuthStore, KubernetesSettingsStore } from '../src/settings/SettingsStore.ts';
import { KubernetesClient } from '../src/kubernetes/KubernetesClient.ts';
import { hostGuard } from '../src/server/middleware.ts';
import { SettingsService } from '../src/settings/SettingsService.ts';
import { ConfigLoader } from '../src/config/ConfigLoader.ts';
import { RunInputParser } from '../src/pipeline/RunInputParser.ts';
import { StepSwitches } from '../src/pipeline/StepSwitches.ts';
import { AgentCatalog } from '../src/config/AgentCatalog.ts';
import { ConfigBundle } from '../src/config/ConfigBundle.ts';
import { RunRepository } from '../src/storage/RunRepository.ts';
import { catalog, config, tmpDir } from './helpers.ts';
import type { HarnessConfig, RunnerContext, Settings } from '../src/types.ts';

const describe = (settings: Settings) => new SettingsService(path.join(tmpDir(), 'none.json')).describe(config, settings);
const SECRET = 'sk-ant-super-secret-1234';

test('SettingsService.describe never exposes secret values, only a hint', () => {
  const view = describe({
    env: {
      A_API_KEY: SECRET,
      PLAIN_URL: 'https://localhost',
      MY_TOKEN:  'tok-123456789'
    }
  });
  const json = JSON.stringify(view);

  assert.ok(!json.includes(SECRET) && !json.includes('tok-123456789'));
  assert.equal(view.env.find((e) => e.key === 'A_API_KEY')?.hint, '••••1234');
  assert.equal(view.env.find((e) => e.key === 'PLAIN_URL')?.value, 'https://localhost');
  assert.ok(view.env.find((e) => e.key === 'MY_TOKEN')?.custom, 'unknown variables are listed as custom (and treated as secret by name)');
});

test('SettingsService.describe shows the value of the environment when it wins, but never a secret one', () => {
  Object.assign(process.env, {
    RH_TEST_ENABLED: 'false',
    RH_TEST_TOKEN:   SECRET
  });
  try {
    const { env } = describe({
      env: {
        RH_TEST_ENABLED: 'true',
        RH_TEST_TOKEN:   'saved-5678'
      }
    });
    const field = (key: string) => {
      const { value, hint, fromEnvironment } = env.find((e) => e.key === key)!;

      return [value, hint, fromEnvironment];
    };

    assert.deepEqual(field('RH_TEST_ENABLED'), ['false', undefined, true]);
    assert.deepEqual(field('RH_TEST_TOKEN'), [undefined, '••••5678', true]);
  } finally {
    delete process.env.RH_TEST_ENABLED;
    delete process.env.RH_TEST_TOKEN;
  }
});

test('a shell variable wins over the settings, and the settings over the `.env`', () => {
  const key = 'SIDE_ENABLED';
  const used = (saved?: string) => {
    const settings: Settings = { env: saved ? { [key]: saved } : {} };
    const field = new SettingsService(path.join(tmpDir(), 'none.json')).describe(config, settings, new AgentScope(catalog.list(), {}).fields()).env.find((e) => e.key === key)!;

    return [
      StepSwitches.defaults(config, catalog, SettingsService.agentEnv(settings)).side,
      {
        ...process.env,
        ...SettingsService.agentEnv(settings)
      }[key],
      field.value,
      field.fromEnvironment
    ];
  };

  process.env[key] = 'false';
  try {
    assert.deepEqual(used('true'), [false, 'false', 'false', true], 'exported in the shell');
    addFromFile([key]);
    assert.deepEqual(used('true'), [true, 'true', 'true', false], 'in the .env, and saved');
    assert.deepEqual(used(), [false, 'false', 'false', false], 'only in the .env');
  } finally {
    delete process.env[key];
  }
});

test('SettingsService.apply keeps omitted secrets, removes nulls and empty runner entries', () => {
  const current = {
    defaultRunner: 'cli-a',
    runners:       { 'cli-a': { model: 'a' } },
    env:           {
      A_API_KEY:   SECRET,
      OTHER_TOKEN: 'o'
    }
  };
  const next = SettingsService.apply(current, {
    defaultRunner: null,
    runners:       { 'cli-a': { model: '' } },
    env:           {
      OTHER_TOKEN: null,
      PLAIN_URL:   'https://x'
    }
  });

  assert.deepEqual(next, {
    env: {
      A_API_KEY: SECRET,
      PLAIN_URL: 'https://x'
    }
  });
  assert.throws(() => SettingsService.validate({ env: { NODE_OPTIONS: '--require x' } }, config), /cannot be set/);
  assert.throws(() => SettingsService.validate({ defaultRunner: 'nope' }, config), /unknown runner/);
});

test('command runner expands placeholders and passes the settings model/extra args and env; shell env wins', async() => {
  const dir = tmpDir('rh-agent-');
  const agent = path.join(dir, 'agent.ts');

  // Fake agent CLI: records its argv and env into the artifact path it receives.
  fs.writeFileSync(agent, `import fs from 'node:fs';
fs.writeFileSync(process.argv[2], JSON.stringify({ argv: process.argv.slice(3), key: process.env.FAKE_API_KEY, url: process.env.FAKE_BASE_URL }));\n`);
  const cfg: HarnessConfig = {
    ...config,
    runners: {
      ...config.runners,
      fake: {
        command:   [process.execPath, agent, '{artifact}', '--add-dir', '{agentDir}'],
        modelArgs: ['-m', '{model}']
      }
    }
  };
  const artifactPath = path.join(dir, 'out.json');

  process.env.FAKE_BASE_URL = 'from-shell';
  try {
    const runner = new RunnerFactory(cfg).create('fake', {
      runners: {
        fake: {
          model:     'my-model',
          extraArgs: ['--x']
        }
      },
      env: {
        FAKE_API_KEY:  'k1',
        FAKE_BASE_URL: 'from-file'
      }
    });

    await runner.execute({
      prompt:       'Do it',
      promptFile:   '/run/prompt.md',
      artifactPath,
      cwd:        dir,
      runDir:     dir,
      agent:      { dir: '/skills/x' },
      signal:     new AbortController().signal,
      log:        () => {}
    } as unknown as RunnerContext);
  } finally {
    delete process.env.FAKE_BASE_URL;
  }

  assert.deepEqual(JSON.parse(fs.readFileSync(artifactPath, 'utf8')), {
    argv: ['--add-dir', '/skills/x', '-m', 'my-model', '--x'],
    key:  'k1',
    url:  'from-shell'
  });
});

test('command runner logs whole lines even when the agent output arrives in split chunks', async() => {
  const dir = tmpDir('rh-agent-');
  const agent = path.join(dir, 'agent.ts');

  // Writes one sentence in pieces that split words and a multi-byte character, with no trailing newline.
  fs.writeFileSync(agent, `const parts = ['The report is\\n in \`artifacts/test', '-2.json\` and \`art', 'ifacts/test-2.md\` ✔\\nno newline at', ' end'];
for (const p of parts) { process.stdout.write(p); await new Promise((r) => setTimeout(r, 20)); }\n`);
  const logged: string[] = [];

  await CommandRunner.spawn(process.execPath, [agent], {
    cwd:    dir,
    signal: new AbortController().signal,
    log:    (t) => logged.push(t)
  });

  assert.deepEqual(logged.slice(1), ['The report is\n', ' in `artifacts/test-2.json` and `artifacts/test-2.md` ✔\n', 'no newline at end']);
});

test('stopping an agent stops everything it started, not only the agent CLI', { skip: process.platform === 'win32' }, async() => {
  const dir = tmpDir('rh-tree-');
  const agent = path.join(dir, 'agent.ts');
  const alive = (pid: number) => {
    try {
      process.kill(pid, 0);

      return true;
    } catch {
      return false;
    }
  };

  // Fake agent CLI: starts a long-running child (as a server or a test run would be) and waits.
  fs.writeFileSync(agent, `import { spawn } from 'node:child_process';
import fs from 'node:fs';
const child = spawn(process.execPath, ['-e', 'setInterval(() => {}, 1000)'], { stdio: 'ignore' });
fs.writeFileSync(${ JSON.stringify(path.join(dir, 'child.pid')) }, String(child.pid));
setInterval(() => {}, 1000);\n`);
  const controller = new AbortController();
  const done = CommandRunner.spawn(process.execPath, [agent], {
    cwd:    dir,
    signal: controller.signal,
    log:    () => {}
  }).catch(() => {});

  for (let i = 0; i < 50 && !fs.existsSync(path.join(dir, 'child.pid')); i++) {
    await new Promise((r) => setTimeout(r, 100));
  }
  const childPid = Number(fs.readFileSync(path.join(dir, 'child.pid'), 'utf8'));

  assert.ok(alive(childPid));
  controller.abort(new Error('cancelled'));
  await done;
  for (let i = 0; i < 30 && alive(childPid); i++) {
    await new Promise((r) => setTimeout(r, 100));
  }
  assert.ok(!alive(childPid), 'the child the agent started is stopped with it');
});

test('each agent only receives its own declared variables and MCP servers, even when they are exported in the shell', async() => {
  const dir = tmpDir('rh-scope-');
  const agentCli = path.join(dir, 'agent.ts');
  const mcpFile = path.join(dir, 'mcp.json');

  // Fake agent CLI: records the variables it sees and the MCP servers it was given.
  fs.writeFileSync(agentCli, `import fs from 'node:fs';
const mcp = JSON.parse(fs.readFileSync(process.argv[3].slice(1), 'utf8')).mcpServers;
fs.writeFileSync(process.argv[2], JSON.stringify({ alpha: process.env.ALPHA_TOKEN ?? null, beta: process.env.BETA_PASSWORD ?? null, remote: process.env.REMOTE_TOKEN ?? null, shared: process.env.SHARED_VAR ?? null, servers: Object.keys(mcp), stripped: Object.values(mcp).every((m) => !m.settings) }));\n`);
  fs.writeFileSync(mcpFile, JSON.stringify({
    mcpServers: {
      remote: {
        type:     'http',
        url:      'https://mcp.example.com/',
        headers:  { Authorization: 'Bearer ${REMOTE_TOKEN}' },
        settings: [{
          key:   'REMOTE_TOKEN',
          label: 'Remote token'
        }]
      },
      local:  {
        type:    'stdio',
        command: 'npx'
      }
    }
  }));
  const alpha = {
    name:     'alpha',
    dir,
    settings: [{
      key:    'ALPHA_TOKEN',
      label:  'Alpha token',
      secret: true
    }],
    mcp: []
  };
  const beta = {
    name:     'beta',
    dir,
    settings: [{
      key:    'BETA_PASSWORD',
      label:  'Beta password',
      secret: true
    }],
    mcp: ['local']
  };
  const gamma = {
    name:     'gamma',
    dir,
    settings: [],
    mcp:      ['remote']
  };
  const scope = new AgentScope([alpha, beta, gamma], JSON.parse(fs.readFileSync(mcpFile, 'utf8')).mcpServers);
  const runner = new CommandRunner({
    command:   [process.execPath, agentCli, '{artifact}', '@{mcpConfig}'],
    env:       {
      ALPHA_TOKEN:  'a1',
      REMOTE_TOKEN: 'r1',
      SHARED_VAR:   's1'
    },
    mcpConfig: mcpFile,
    scope
  });
  const seen = async(agent: object) => {
    const artifactPath = path.join(dir, `${ (agent as { name: string }).name }.json`);

    await runner.execute({
      prompt:       'Do it',
      promptFile:   '/run/prompt.md',
      artifactPath,
      cwd:        dir,
      runDir:     dir,
      agent,
      signal:     new AbortController().signal,
      log:        () => {}
    } as unknown as RunnerContext);

    return JSON.parse(fs.readFileSync(artifactPath, 'utf8'));
  };

  process.env.BETA_PASSWORD = 'from-shell';
  try {
    assert.deepEqual(await seen(alpha), {
      alpha:    'a1',
      beta:     null,
      remote:   null,
      shared:   's1',
      servers:  [],
      stripped: true
    });
    assert.deepEqual(await seen(beta), {
      alpha:    null,
      beta:     'from-shell',
      remote:   null,
      shared:   's1',
      servers:  ['local'],
      stripped: true
    });
    assert.deepEqual(await seen(gamma), {
      alpha:    null,
      beta:     null,
      remote:   'r1',
      shared:   's1',
      servers:  ['remote'],
      stripped: true
    });
  } finally {
    delete process.env.BETA_PASSWORD;
  }

  const fields = Object.fromEntries(scope.fields().map((f) => [f.key, [f.agents, f.mcpServers, f.label, f.secret]]));

  assert.deepEqual(fields, {
    ALPHA_TOKEN:   [['alpha'], undefined, 'Alpha token', true],
    BETA_PASSWORD: [['beta'], undefined, 'Beta password', true],
    REMOTE_TOKEN:  [undefined, ['remote'], 'Remote token', true]
  });
});

test('config validation rejects an agent that uses an MCP server missing from mcp.json', () => {
  const dir = tmpDir('rh-mcp-');

  fs.writeFileSync(path.join(dir, 'mcp.json'), JSON.stringify({ mcpServers: { local: { command: 'npx' } } }));

  assert.throws(
    () => new ConfigLoader(catalog).validate({
      ...config,
      dir,
      mcpConfig: 'mcp.json'
    }),
    /agent "intake" uses MCP server "remote", which is not defined in mcp.json/
  );
});

test('config validation rejects an agent folder with files other than agent.json and SKILL.md', () => {
  const dir = tmpDir('rh-agents-');

  fs.cpSync(catalog.dir, dir, { recursive: true });
  fs.writeFileSync(path.join(dir, 'intake', 'helper.ts'), '');

  assert.throws(() => new ConfigLoader(new AgentCatalog(dir)).validate({ ...config }), /agent "intake" may only contain agent\.json and SKILL\.md, found: helper\.ts/);
});

test('config validation rejects a step that joins the loop source with another direct dependency', () => {
  // `lone` is not upstream of the loop source, so `report` would join it with `check`.
  const steps = [...config.steps.filter((s) => s.id !== 'report'), {
    id:        'lone',
    agent:     'side',
    dependsOn: ['start']
  }, {
    id:        'report',
    agent:     'reporter',
    dependsOn: ['check', 'lone']
  }];

  assert.throws(() => new ConfigLoader(catalog).validate({
    ...config,
    steps
  }), /step "report" runs after the loop .*must be its only direct dependency/);
});

test('config validation rejects a required input that is not in the form', () => {
  const withInput = (required: boolean) => new ConfigLoader(catalog).validate({
    ...config,
    inputs: [{
      key:   'brief',
      label: 'Brief',
      type:  'text',
      form:  false,
      required
    }]
  });

  assert.throws(() => withInput(true), /input "brief" is required, so it cannot have "form": false/);
  const [brief] = withInput(false).inputs || [];

  assert.match(String(RunInputParser.fieldSchema(brief).description), /^Only for a harness that starts this run .* – Brief$/, 'callers are told');
});

test('an agent whose required setting is not set is blocked before it starts', async() => {
  const dir = tmpDir('rh-required-');
  const ran = path.join(dir, 'ran');
  const agentCli = path.join(dir, 'agent.ts');

  fs.writeFileSync(agentCli, `import fs from 'node:fs';\nfs.writeFileSync(${ JSON.stringify(ran) }, 'yes');\n`);
  const agent = {
    name:     'alpha',
    title:    'Alpha',
    dir,
    settings: [{
      key:      'ALPHA_URL',
      label:    'Alpha URL',
      required: true
    }],
    mcp: []
  };
  const run = (env: Record<string, string>) => new CommandRunner({
    command: [process.execPath, agentCli],
    env,
    scope:   new AgentScope([agent], {})
  })
    .execute({
      prompt:       'Do it',
      promptFile:   path.join(dir, 'p.md'),
      artifactPath: path.join(dir, 'a.json'),
      cwd:          dir,
      runDir:       dir,
      agent,
      signal:       new AbortController().signal,
      log:          () => {}
    } as unknown as RunnerContext);

  await assert.rejects(run({}), (e: Error & { status?: string }) => e.status === 'blocked' && /Alpha needs Alpha URL \(ALPHA_URL\)/.test(e.message));
  assert.ok(!fs.existsSync(ran), 'the agent CLI is not started');
  await run({ ALPHA_URL: 'https://x' });
  assert.ok(fs.existsSync(ran));
});

test('a prompt too long for the command line is read from its file instead', async() => {
  const dir = tmpDir();
  const cli = path.join(dir, 'cli.mjs');
  const promptFile = path.join(dir, 'p.md');

  fs.writeFileSync(cli, 'import fs from "node:fs"; fs.writeFileSync("got", process.argv[2]);');
  const got = async(prompt: string) => {
    fs.writeFileSync(promptFile, prompt);
    await new CommandRunner({ command: [process.execPath, cli, '{prompt}'] }).execute({
      prompt,
      promptFile,
      artifactPath: path.join(dir, 'a.json'),
      cwd:          dir,
      runDir:       dir,
      agent:        {},
      signal:       new AbortController().signal,
      log:          () => {}
    } as unknown as RunnerContext);

    return fs.readFileSync(path.join(dir, 'got'), 'utf8');
  };

  assert.equal(await got('Do it'), 'Do it');
  const long = await got('é'.repeat(100_000));

  assert.ok(long.length < 1000 && long.includes(promptFile), 'its size is counted in bytes');
});

test('in Kubernetes, settings live in a ConfigMap (non-sensitive) and a Secret (sensitive), read and written through the API', async() => {
  const objects: Record<string, Record<string, string>> = {
    'configmaps/h-settings': {
      [ 'settings.json' ]: '{"defaultRunner":"cli-a"}',
      PLAIN_URL:           'https://a'
    },
    'secrets/h-secrets': { A_API_KEY: Buffer.from('k1').toString('base64') }
  };
  const calls: string[] = [];
  const fakeFetch = (async(url: string, init: RequestInit) => {
    const key = url.replace(/^.*\/namespaces\/ns\//, '');

    calls.push(`${ init.method } ${ key }`);
    if (init.method === 'PATCH') {
      const data = JSON.parse(init.body as string).data as Record<string, string | null>;

      for (const [k, v] of Object.entries(data)) {
        if (v === null) {
          delete objects[key][k];
        } else {
          objects[key][k] = v;
        }
      }
    }

    return new Response(JSON.stringify({ data: objects[key] }), { status: objects[key] ? 200 : 404 });
  }) as typeof fetch;
  const backend = new KubernetesBackend({
    client: new KubernetesClient({
      namespace: 'ns',
      base:      'https://k8s',
      token:     () => 't',
      fetch:     fakeFetch
    }),
    configMap: 'h-settings',
    secret:    'h-secrets'
  });
  const settings = new SettingsService(new KubernetesSettingsStore(backend));
  const oauth = new KubernetesOAuthStore<Record<string, unknown>>(backend);

  await settings.ready();
  backend.stop();
  assert.deepEqual(settings.load(), {
    defaultRunner: 'cli-a',
    env:           {
      PLAIN_URL: 'https://a',
      A_API_KEY: 'k1'
    }
  });

  await oauth.write({ remote: { token: 'o1' } });
  await settings.update({
    env: {
      PLAIN_URL:  null,
      NEW_TOKEN:  'n1',
      PLAIN_NOTE: 'x'
    }
  }, config);

  assert.deepEqual(objects['configmaps/h-settings'], {
    'settings.json': '{\n  "defaultRunner": "cli-a"\n}',
    PLAIN_NOTE:      'x'
  }, 'removed keys are deleted');
  const secret = Object.fromEntries(Object.entries(objects['secrets/h-secrets']).map(([k, v]) => [k, Buffer.from(v, 'base64').toString()]));

  assert.deepEqual(secret, {
    A_API_KEY:    'k1',
    NEW_TOKEN:    'n1',
    'oauth.json': '{"remote":{"token":"o1"}}'
  }, 'secrets (declared or by name) go to the Secret; OAuth tokens are kept');
  assert.ok(calls.every((c) => /^(GET|PATCH) (configmaps\/h-settings|secrets\/h-secrets)$/.test(c)));
});

test('the dashboard accepts only local and configured Host headers; /healthz answers probes', async() => {
  const guard = hostGuard(['harness.example.com']);
  const status = (host: string) => {
    let code = 200;

    guard({ headers: { host } } as never, { status: (c: number) => ({ json: () => (code = c) }) } as never, () => {});

    return code;
  };

  assert.equal(status('localhost:4848'), 200);
  assert.equal(status('harness.example.com'), 200);
  assert.equal(status('evil.example.com'), 403);
  assert.equal(hostGuard(['*'])({ headers: { host: 'anything' } } as never, {} as never, () => {}), undefined, '`*` allows any host');
});

test('a config folder packs only what the harness reads into flat ConfigMap keys, and expands back into the same folder', () => {
  const dir = tmpDir();

  fs.cpSync(path.resolve(import.meta.dirname, 'fixtures', 'pipeline'), dir, { recursive: true });
  fs.writeFileSync(path.join(dir, 'README.md'), '# not config');
  fs.mkdirSync(path.join(dir, 'docs'));
  fs.writeFileSync(path.join(dir, 'docs', 'notes.md'), 'not config');
  const data = ConfigBundle.pack(dir, ['tools/**']);

  assert.ok(data['harness.config.json'] && data['mcp.json'] && data['agents__maker__SKILL.md'] && data['agents__maker__agent.json']);
  assert.ok(!Object.keys(data).some((k) => /README|docs|tools/.test(k)), 'files the harness does not read are left out');
  assert.ok(Object.keys(ConfigBundle.pack(dir)).includes('tools__sample.ts'), 'a config-local toolsDir is bundled');
  assert.ok(Object.keys(data).every((k) => /^[-._a-zA-Z0-9]+$/.test(k)));
  const bundle = tmpDir();

  for (const [k, v] of Object.entries(data)) {
    fs.writeFileSync(path.join(bundle, k), v);
  }
  fs.mkdirSync(path.join(bundle, '..2026_rev'));
  const out = ConfigBundle.expand(bundle, tmpDir());

  assert.deepEqual(ConfigBundle.pack(out), data);
  assert.equal(new ConfigLoader(new AgentCatalog(path.join(out, 'agents'))).load(path.join(out, 'harness.config.json')).steps.length, config.steps.length);
  assert.throws(() => ConfigBundle.pathOf('agents____x'), /invalid/);
  assert.throws(() => ConfigBundle.keyOf('agents/my__agent/SKILL.md'), /may not contain/);
});

test('a config bundle is applied as a ConfigMap: created when missing, replaced (with its resourceVersion) after', async() => {
  const stored: Record<string, { metadata: Record<string, unknown>; data: Record<string, string> }> = {};
  const calls: string[] = [];
  const fakeFetch = (async(url: string, init: RequestInit) => {
    const name = url.replace(/^.*\/configmaps\/?/, '');

    calls.push(`${ init.method } ${ name || '(collection)' }`);
    if (init.method === 'GET') {
      return new Response(JSON.stringify(stored[name] || {}), { status: stored[name] ? 200 : 404 });
    }
    const body = JSON.parse(init.body as string);

    if (init.method === 'PUT' && body.metadata.resourceVersion !== stored[name].metadata.resourceVersion) {
      return new Response('{}', { status: 409 });
    }
    stored[body.metadata.name] = {
      metadata: {
        ...body.metadata,
        resourceVersion: String(calls.length)
      },
      data: body.data
    };

    return new Response(JSON.stringify(stored[body.metadata.name]), { status: init.method === 'POST' ? 201 : 200 });
  }) as typeof fetch;
  const client = new KubernetesClient({
    namespace: 'ns',
    base:      'https://k8s',
    token:     () => 't',
    fetch:     fakeFetch
  });

  assert.equal(await client.applyConfigMap('cfg', { a: '1' }), 'created');
  assert.equal(await client.applyConfigMap('cfg', { b: '2' }, { team: 'x' }), 'replaced');
  assert.deepEqual(stored.cfg.data, { b: '2' });
  assert.equal(stored.cfg.metadata.labels && (stored.cfg.metadata.labels as Record<string, string>).team, 'x');
  assert.deepEqual(calls, ['GET cfg', 'POST (collection)', 'GET cfg', 'PUT cfg']);
});

test('prepare clones the repository and runs checkout.setup in the fresh checkout; a failed setup removes it', () => {
  const dir = tmpDir();
  const source = path.join(dir, 'source');
  const git = (...args: string[]) => execFileSync('git', ['-c', 'user.name=t', '-c', 'user.email=t@t', ...args], {
    cwd:   source,
    stdio: 'pipe'
  });

  fs.mkdirSync(source);
  fs.writeFileSync(path.join(source, 'package.json'), '{}');
  git('init', '-q');
  git('add', '.');
  git('commit', '-qm', 'init');
  const prepare = (setup: string[]) => {
    const config = path.join(dir, `cfg-${ setup.length }-${ Date.now() }`);

    fs.cpSync(path.resolve(import.meta.dirname, 'fixtures', 'pipeline'), config, { recursive: true });
    const file = path.join(config, 'harness.config.json');

    fs.writeFileSync(file, JSON.stringify({
      ...JSON.parse(fs.readFileSync(file, 'utf8')),
      checkout: {
        repo: source,
        setup
      }
    }));
    const target = path.join(dir, `target-${ setup.length }`);
    const run = spawnSync(process.execPath, [path.resolve(import.meta.dirname, '..', 'src', 'cli.ts'), '--config', file, 'prepare'], {
      env: {
        ...process.env,
        RANCHER_HARNESS_CHECKOUT: target,
        RANCHER_HARNESS_SETTINGS: path.join(dir, 'none.json')
      },
      encoding: 'utf8'
    });

    return {
      target,
      status: run.status,
      output: run.stdout + run.stderr
    };
  };

  const ok = prepare(['sh', '-c', 'touch setup-ran']);

  assert.equal(ok.status, 0, ok.output);
  assert.ok(fs.existsSync(path.join(ok.target, 'package.json')) && fs.existsSync(path.join(ok.target, 'setup-ran')));
  const failed = prepare(['sh', '-c', 'exit 3', 'x']);

  assert.notEqual(failed.status, 0);
  assert.match(failed.output, /failed in the fresh checkout/);
  assert.ok(!fs.existsSync(failed.target), 'the half-prepared checkout is removed, so the next start tries again');
  assert.throws(() => new ConfigLoader(catalog).validate({
    ...config,
    checkout: { setup: [] }
  }), /"checkout.setup" must be a non-empty array/);
});

test('repos: the checkout and the repositories the steps change, each once; a step has one at most', () => {
  const withTargets = (repo: string | undefined, ...targets: unknown[]) => ({
    ...config,
    checkout: { repo },
    steps:    config.steps.map((s, i) => (targets[i] === undefined ? s : {
      ...s,
      target: targets[i] as string
    }))
  });
  const loader = new ConfigLoader(catalog);

  assert.deepEqual(ConfigLoader.repos(withTargets(undefined)), []);
  assert.deepEqual(ConfigLoader.repos(withTargets('rancher/a')), ['rancher/a']);
  assert.deepEqual(ConfigLoader.repos(loader.validate(withTargets('rancher/a', 'rancher/b', 'rancher/a'))), ['rancher/a', 'rancher/b']);
  for (const target of ['', ['rancher/a', 'rancher/b']]) {
    assert.throws(() => loader.validate(withTargets('rancher/a', target)), /"target" must be one repository/);
  }
});

test('`checkout` was `target` up to 1.4.1: a config says so, settings files and runs of then still work', () => {
  assert.throws(() => new ConfigLoader(catalog).validate({
    ...config,
    target: { repo: 'rancher/a' }
  } as HarnessConfig), /"target" is now "checkout"/);

  const dir = tmpDir('rh-test-');
  const file = path.join(dir, 'settings.json');
  const load = (settings: object) => {
    fs.writeFileSync(file, JSON.stringify(settings));

    return new SettingsService(file).load();
  };

  assert.deepEqual(load({ target: '../old' }), { checkout: '../old' });
  assert.deepEqual(load({
    target:   '../old',
    checkout: '../new'
  }), { checkout: '../new' });

  fs.mkdirSync(path.join(dir, 'old-run'));
  fs.writeFileSync(path.join(dir, 'old-run', 'state.json'), JSON.stringify({
    id:     'old-run',
    status: 'passed',
    target: { path: '/work' }
  }));
  const run = new RunRepository(dir).get('old-run');

  assert.deepEqual(run?.checkout, { path: '/work' });
  assert.ok(run && !('target' in run));
});

test('url: an http(s) address, or nothing', () => {
  const withUrl = (url: string | null) => () => new ConfigLoader(catalog).validate({
    ...config,
    url
  });

  for (const url of [null, '', 'https://github.com/owner/configs/tree/main/one']) {
    assert.doesNotThrow(withUrl(url));
  }
  assert.throws(withUrl('javascript:alert(1)'), /"url" must be an http/);
});

test('the connection test gives the CLI the MCP config a run would, and shows what the CLI printed', async() => {
  const dir = tmpDir('rh-connection-');
  const cli = path.join(dir, 'cli.ts');

  // Fake agent CLI: like a real one, it refuses an MCP server whose URL is not valid, on its first line of output.
  fs.writeFileSync(cli, `#!/usr/bin/env node
import fs from 'node:fs';
if (process.argv.includes('--version')) {
  console.log('Fake CLI 1.2.3\\nRun update to check for updates.');
} else {
  const { mcpServers } = JSON.parse(fs.readFileSync(process.argv[3], 'utf8'));
  for (const [name, s] of Object.entries(mcpServers)) {
    if (!URL.canParse(s.url)) {
      console.error('mcpServers.' + name + '.url: Invalid url');
      process.exit(1);
    }
  }
  console.log(process.argv[2].match(/RANCHER_HARNESS_OK/)[0]);
}
`, { mode: 0o755 });
  const check = async(url: string) => {
    fs.writeFileSync(path.join(dir, 'mcp.json'), JSON.stringify({
      mcpServers: {
        api: {
          type: 'http',
          url
        }
      }
    }));

    return new ConnectionTester({
      ...config,
      dir,
      mcpConfig: 'mcp.json',
      runners:   { fake: { command: [cli, '{prompt}', '{mcpConfig}'] } }
    } as HarnessConfig).test('fake', {}, { live: true });
  };
  const valid = await check('${RH_TEST_UNSET_URL:-http://localhost:4850}/mcp');

  assert.equal(valid.ok, true, valid.output);
  assert.match(valid.checks.find((c) => c.name === 'cli')?.detail || '', /Fake CLI 1\.2\.3$/);

  const invalid = await check('not a url');

  assert.equal(invalid.ok, false);
  assert.match(invalid.output || '', /mcpServers\.api\.url: Invalid url/);
});
