import readline from 'node:readline/promises';
import { stdin, stdout } from 'node:process';
import type { Command } from 'commander';
import { INTERRUPT_MODES, toInterruptMode } from '../pipeline/InterruptMode.ts';
import { ConnectionTester } from '../runners/ConnectionTester.ts';
import { SettingsService } from '../settings/SettingsService.ts';
import type {
  ConnectionResult, EnvField, HarnessConfig, Settings, SettingsUpdate
} from '../types.ts';

/** `rancher-harness settings …`: show, interactive setup, set/unset and connection test. */
export class SettingsCommand {
  readonly #config: HarnessConfig;
  readonly #settings: SettingsService;
  readonly #fields: EnvField[];

  /** `fields`: settings declared by agents and MCP servers (AgentScope.fields). */
  constructor(config: HarnessConfig, settings: SettingsService, fields: EnvField[] = []) {
    this.#config = config;
    this.#settings = settings;
    this.#fields = fields;
  }

  /** Declares `settings` and its subcommands on the program; `create` builds the command after global options are parsed. */
  static register(program: Command, create: () => SettingsCommand): void {
    const settings = program
      .command('settings')
      .description('LLM connection settings (harness.settings.json)')
      .addHelpText('after', `
Keys for "set" / "unset":
  defaultRunner <name>               a runner of the config, e.g. settings set defaultRunner simulate
  checkout <path>                    checkout the agents work in, e.g. settings set checkout ../my-repo
  maxIterations <n>
  interruptMode <off|agents|all>     whom the agents may ask while they run: nobody (default), other harnesses, you too
  runners.<runner>.model <model>     model passed to the runner CLI
  runners.<runner>.extraArgs <args>  e.g. settings set runners.<runner>.extraArgs "--foo --bar"
  env.<NAME> <value>                 e.g. settings set env.MY_TOKEN <value>`)
      .action(() => create().show());

    settings.command('show').description('show current settings (secrets hidden)').action(() => create().show());
    settings.command('init').description('interactive setup: runner, model, tokens').action(() => create().init());
    settings
      .command('set')
      .description('set a value (see "settings --help" for keys)')
      .argument('<key>')
      .argument('<value...>', 'value; several words are joined with spaces')
      .action((key: string, value: string[]) => create().set(key, value.join(' ')));
    settings.command('unset').description('remove a value').argument('<key>').action((key: string) => create().unset(key));
    settings
      .command('test')
      .description('check the agent CLI and credentials')
      .argument('[runner]', 'runner to test (default: the default runner)')
      .option('--live', 'also send a one-line prompt to the model')
      .action((runner: string | undefined, opts: { live?: boolean }) => create().test(runner, !!opts.live));
  }

  async set(key: string, value: string): Promise<void> {
    await this.#settings.update(this.#parseSet(key, value), this.#config, this.#fields);
    console.log(`✔ ${ key } = ${ key.startsWith('env.') && SettingsService.isSecret(key.slice(4), [...SettingsService.runnerFields(this.#config), ...this.#fields]) ? '••••' : value }`);
  }

  async unset(key: string): Promise<void> {
    await this.#settings.update(this.#parseUnset(key), this.#config, this.#fields);
    console.log(`✔ ${ key } removed`);
  }

  show(settings: Settings = this.#settings.load()): void {
    const view = this.#settings.describe(this.#config, settings, this.#fields);

    console.log(`file: ${ view.file }${ view.exists ? '' : ' (not created yet – run `npm run setup`)' }\n`);
    console.log(`default runner  ${ view.defaults.runner }`);
    console.log(`checkout        ${ view.defaults.checkout || '(none: each run has its own folder)' }`);
    console.log(`max iterations  ${ view.defaults.maxIterations }`);
    console.log(`interrupt mode  ${ view.defaults.interruptMode }\n`);
    for (const r of view.runners) {
      const offline = !this.#config.runners[r.name].command;

      console.log(`runner ${ r.name.padEnd(9) } ${ offline ? '' : `model: ${ view.settings.runners[r.name]?.model || '(CLI default)' }` }`);
      console.log(`  $ ${ r.command }`);
    }
    console.log('\nenvironment');
    for (const e of view.env) {
      const value = e.set ? (e.secret ? e.hint : e.value) : '–';

      const owners = e.runner ? `runner ${ e.runner }` : [...e.agents || [], ...(e.mcpServers || []).map((m) => `MCP ${ m }`)].join(', ') || 'all agents';

      console.log(`  ${ e.key.padEnd(20) } ${ String(value).padEnd(28) } ${ owners }${ e.fromEnvironment ? ' (overridden by shell environment)' : '' }`);
    }
  }

  async test(runnerName: string | undefined, live: boolean): Promise<void> {
    const settings = this.#settings.load();
    const runner = runnerName || SettingsService.effectiveDefaults(this.#config, settings).runner;

    if (live) {
      console.log(`Sending a test prompt through ${ runner }…`);
    }
    const result = await new ConnectionTester(this.#config).test(runner, settings, { live });

    SettingsCommand.printConnection(result);
    process.exitCode = result.ok ? 0 : 1;
  }

  async init(): Promise<void> {
    const config = this.#config;
    const current = this.#settings.load();
    const rl = readline.createInterface({
      input:    stdin,
      output:   stdout,
      terminal: true
    });
    const ask = async(q: string, def = '') => (await rl.question(`${ q }${ def ? ` [${ def }]` : '' }: `)).trim() || def;
    const change: SettingsUpdate = {
      runners: {},
      env:     {}
    };
    const runners = Object.keys(config.runners);

    try {
      console.log(`Rancher Harness – LLM setup. Values are saved to ${ this.#settings.file } (gitignored, mode 600).`);
      console.log('Press Enter to keep the value in [brackets]; secrets are typed without echo, Enter keeps the saved one.\n');

      let runner = '';

      while (!config.runners[runner]) {
        runner = await ask(`Default runner (${ runners.join(' / ') })`, current.defaultRunner || config.runner);
      }
      change.defaultRunner = runner;

      if (runner !== 'simulate') {
        const model = await ask(`Model for ${ runner } (empty = CLI default)`, current.runners?.[runner]?.model || '');

        change.runners = { [runner]: { model } };
        const used = new Set(config.steps.map((s) => s.agent));
        const agentFields = this.#fields.filter((f) => f.agents?.some((a) => used.has(a)) || f.mcpServers?.length);

        for (const f of [...SettingsService.runnerFields(config).filter((x) => x.runner === runner), ...agentFields]) {
          const owners = [...f.agents || [], ...(f.mcpServers || []).map((m) => `MCP ${ m }`)];

          console.log(`\n${ f.label } (${ f.key })${ owners.length ? ` – for ${ owners.join(', ') }` : '' }${ f.help ? `\n  ${ f.help }` : '' }`);
          const saved = current.env?.[f.key];
          const value = f.secret ? await SettingsCommand.askSecret(rl, `${ f.key }${ saved ? ' [saved]' : '' }: `) : await ask(f.key, saved || '');

          if (value) {
 change.env![f.key] = value;
          }
        }
      }

      if (config.checkout) {
        change.checkout = await ask(`\nCheckout the agents work in (${ config.checkout?.repo || 'a repository' })`, current.checkout || config.checkout?.path || '');
      }
      change.maxIterations = Number(await ask('Max implement/test iterations', String(current.maxIterations ?? config.limits?.maxIterations ?? 3)));
    } finally {
      rl.close();
    }

    const next = await this.#settings.update(change, config, this.#fields);

    console.log(`\nSaved ${ this.#settings.file }\n`);
    this.show(next);
    console.log('\nNext: `npm run settings:test` (or `npm run settings:test -- --live` to send a test prompt).');
  }

  #parseSet(key: string, value: string): SettingsUpdate {
    if (key === 'defaultRunner' || key === 'checkout') {
      return { [key]: value };
    }
    if (key === 'maxIterations') {
      return { maxIterations: Number(value) };
    }
    if (key === 'interruptMode') {
      const mode = toInterruptMode(/^(true|false)$/.test(value) ? value === 'true' : value);

      if (!mode) {
        throw new Error(`interruptMode must be one of ${ INTERRUPT_MODES.join(', ') }`);
      }

      return { interruptMode: mode };
    }
    const runner = key.match(/^runners\.([\w-]+)\.(model|extraArgs)$/);

    if (runner) {
      return { runners: { [runner[1]]: runner[2] === 'model' ? { model: value } : { extraArgs: value.split(/\s+/).filter(Boolean) } } };
    }
    const env = key.match(/^env\.(\w+)$/);

    if (env) {
      return { env: { [env[1]]: value } };
    }
    throw new Error(`unknown setting "${ key }" (see "settings --help" for the keys)`);
  }

  #parseUnset(key: string): SettingsUpdate {
    if (['defaultRunner', 'checkout', 'maxIterations', 'interruptMode'].includes(key)) {
      return { [key]: null };
    }
    const runner = key.match(/^runners\.([\w-]+)\.(model|extraArgs)$/);

    if (runner) {
      return { runners: { [runner[1]]: runner[2] === 'model' ? { model: '' } : { extraArgs: [] } } };
    }
    const env = key.match(/^env\.(\w+)$/);

    if (env) {
      return { env: { [env[1]]: null } };
    }
    throw new Error(`unknown setting "${ key }"`);
  }

  static printConnection(result: ConnectionResult): void {
    for (const c of result.checks) {
      console.log(`${ c.ok ? '✔' : '✖' } ${ c.name.padEnd(18) } ${ c.detail }`);
    }
    if (result.output) {
      console.log(`\n--- model output ---\n${ result.output.trim() }\n---`);
    }
    console.log(result.ok ? `\n✔ ${ result.runner } is ready` : `\n✖ ${ result.runner } is not ready`);
  }

  /** Reads a line without echoing it (for tokens). */
  static async askSecret(rl: readline.Interface, question: string): Promise<string> {
    const out = rl as unknown as { _writeToOutput: (s: string) => void };
    const write = out._writeToOutput.bind(rl);
    let prompted = false;

    out._writeToOutput = (s: string) => {
      if (!prompted) {
        write(s);
        prompted = true;
      } else if (s.includes('\n')) {
        write('\n');
      }
    };
    try {
      return (await rl.question(question)).trim();
    } finally {
      out._writeToOutput = write;
    }
  }
}
