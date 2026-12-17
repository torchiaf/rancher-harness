import os from 'node:os';
import path from 'node:path';
import { CommandRunner } from './CommandRunner.ts';
import { RunnerFactory } from './RunnerFactory.ts';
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
      detail: version.ok ? `${ bin } ${ version.output.replace(/^\$.*\n/, '').trim().split('\n')[0] }` : version.output.split('\n').at(-1) || 'failed'
    });

    for (const f of SettingsService.runnerFields(this.config).filter((x) => x.runner === name && x.secret)) {
      const source = process.env[f.key] !== undefined ? 'set in the environment' : settings.env?.[f.key] ? 'set in settings' : 'not set – relies on the CLI login';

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
      const tmp = os.tmpdir();
      const [, ...args] = CommandRunner.expand([...opts.command, ...SettingsService.runnerArgs(this.config, name, settings)], {
        prompt:     `Reply with exactly ${ LIVE_TOKEN } and nothing else. Do not use any tools.`,
        mcpConfig:  this.#runners.mcpConfigPath,
        runDir:     tmp,
        agentDir:   path.join(this.config.dir || '.', 'agents'),
        toolsDir:   Orchestrator.toolsDir(this.config),
        cwd:        tmp
      });
      const res = await ConnectionTester.capture(bin, args, env, 180_000);
      const ok = res.ok && res.output.includes(LIVE_TOKEN);

      output = res.output.replace(/^\$.*\n/, '').slice(-2000);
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
    let output = '';

    try {
      await CommandRunner.spawn(bin, args, {
        cwd:    os.tmpdir(),
        env,
        signal: AbortSignal.timeout(timeoutMs),
        log:    (t) => (output += t)
      });

      return {
        ok: true,
        output
      };
    } catch (e) {
      return {
        ok:     false,
        output: `${ output }\n${ (e as Error).message }`.trim()
      };
    }
  }
}
