import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { CommandRunner } from './CommandRunner.ts';
import { RunnerFactory } from './RunnerFactory.ts';
import { shellVariable } from '../settings/Environment.ts';
import { SettingsService } from '../settings/SettingsService.ts';
import { Orchestrator } from '../pipeline/Orchestrator.ts';
import type { ConnectionCheck, ConnectionResult, HarnessConfig, Settings } from '../types.ts';

const LIVE_TOKEN = 'RANCHER_HARNESS_OK';

/**
 * Checks that a runner can reach its LLM: the CLI is installed (`--version`), which credentials are set,
 * and – with `live` – that a one-line prompt round-trips through the configured model (uses tokens).
 */
export class ConnectionTester {
  readonly config: HarnessConfig;
  readonly #runners: RunnerFactory;

  constructor(config: HarnessConfig) {
    this.config = config;
    this.#runners = new RunnerFactory(config);
  }

  async test(name: string, settings: Settings, { live = false } = {}): Promise<ConnectionResult> {
    const opts = this.config.runners[name];

    if (!opts) {
      throw new Error(`Unknown runner "${ name }"`);
    }
    if (name === 'simulate' || !opts.command) {
      return {
        runner: name,
        ok:     true,
        checks: [{
          name:   'runner',
          ok:     true,
          detail: 'built-in offline simulator, no LLM needed'
        }]
      };
    }

    const env = {
      ...opts.env,
      ...SettingsService.agentEnv(settings)
    };
    const [bin] = opts.command;
    const checks: ConnectionCheck[] = [];
    const version = await ConnectionTester.capture(bin, ['--version'], env, 20_000);

    checks.push({
      name:   'cli',
      ok:     version.ok,
      detail: version.ok ? `${ bin } ${ version.output.trim().split('\n')[0] }` : version.output.split('\n').at(-1) || 'failed'
    });

    for (const f of SettingsService.runnerFields(this.config).filter((x) => x.runner === name && x.secret)) {
      const source = shellVariable(f.key) !== undefined ? 'set in the shell' : settings.env?.[f.key] ? 'set in settings' : process.env[f.key] ? 'set in .env' : 'not set – relies on the CLI login';

      checks.push({
        name:   f.key,
        ok:     true,
        detail: source
      });
    }
    checks.push({
      name:   'model',
      ok:     true,
      detail: settings.runners?.[name]?.model || 'CLI default'
    });

    let output: string | undefined;

    if (live && version.ok) {
      let ok = false;
      const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'rh-connection-'));

      try {
        // The MCP config as a run's agents get it: variables filled in, harness-only fields removed.
        const mcpConfig = this.#runners.mcpConfigPath ? await CommandRunner.resolveMcpConfig(this.#runners.mcpConfigPath, {
          ...process.env,
          ...env
        }, tmp) : '';
        const [, ...args] = CommandRunner.expand([...opts.command, ...SettingsService.runnerArgs(this.config, name, settings)], {
          prompt:   `Reply with exactly ${ LIVE_TOKEN } and nothing else. Do not use any tools.`,
          mcpConfig,
          runDir:   tmp,
          agentDir: path.join(this.config.dir || '.', 'agents'),
          toolsDir: Orchestrator.toolsDir(this.config),
          cwd:      tmp
        });
        const res = await ConnectionTester.capture(bin, args, env, 180_000);

        ok = res.ok && res.output.includes(LIVE_TOKEN);
        output = res.output.slice(-2000);
      } finally {
        fs.rmSync(tmp, {
          recursive: true,
          force:     true
        });
      }
      checks.push({
        name:   'prompt',
        ok,
        detail: ok ? 'model answered' : 'no valid answer – see output'
      });
    }

    return {
      runner: name,
      ok:     checks.every((c) => c.ok),
      checks,
      output
    };
  }

  static async capture(bin: string, args: string[], env: Record<string, string>, timeoutMs: number): Promise<{ ok: boolean; output: string }> {
    const logged: string[] = [];
    // The first entry is the command line itself, not something the CLI printed.
    const printed = () => logged.slice(1).join('');

    try {
      await CommandRunner.spawn(bin, args, {
        cwd:    os.tmpdir(),
        env,
        signal: AbortSignal.timeout(timeoutMs),
        log:    (t) => logged.push(t)
      });

      return {
        ok:     true,
        output: printed()
      };
    } catch (e) {
      return {
        ok:     false,
        output: `${ printed() }\n${ (e as Error).message }`.trim()
      };
    }
  }
}
