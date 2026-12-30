import fs from 'node:fs';
import http from 'node:http';
import path from 'node:path';
import { spawn, spawnSync } from 'node:child_process';
import { RunInputParser } from '../pipeline/RunInputParser.ts';
import { StepSwitches } from '../pipeline/StepSwitches.ts';
import { INTERRUPT_MODES, toInterruptMode } from '../pipeline/InterruptMode.ts';
import { ConfigWatcher } from '../server/ConfigWatcher.ts';
import { Orchestrator } from '../pipeline/Orchestrator.ts';
import type { AddressInfo } from 'node:net';
import { Command, InvalidArgumentError } from 'commander';
import { SettingsCommand } from './SettingsCommand.ts';
import { ConfigLoader } from '../config/ConfigLoader.ts';
import { Builtins } from '../config/Builtins.ts';
import { AgentCatalog } from '../config/AgentCatalog.ts';
import { ConfigBundle } from '../config/ConfigBundle.ts';
import { KubernetesClient } from '../kubernetes/KubernetesClient.ts';
import { RunManager } from '../pipeline/RunManager.ts';
import { DashboardServer } from '../server/DashboardServer.ts';
import { McpController } from '../server/controllers/McpController.ts';
import { SettingsService } from '../settings/SettingsService.ts';
import { RunRepository } from '../storage/RunRepository.ts';
import { agentsDirOf, defaultConfigFile, DEFAULT_RUNS_DIR, HARNESS_HOME } from '../paths.ts';
import type { HarnessConfig, InterruptMode, RunEvent, RunInputs } from '../types.ts';

interface GlobalOptions { config?: string; runsDir?: string }
interface RunOptions {
  issue?: string; notes?: string; title?: string; input?: string[]; demo?: boolean; runner?: string; checkout?: string; disable?: string[]; enable?: string[];
  maxIterations?: number; interruptMode?: InterruptMode | boolean; dashboard?: boolean; port: number; verbose?: boolean;
}

const COLORS: Record<string, number> = {
  running:   36,
  done:      32,
  passed:    32,
  skipped:   90,
  failed:    31,
  cancelled: 33,
  loop:      35
};

/**
 * The `rancher-harness` command line, built on Commander: each subcommand declares its arguments and options
 * (help, validation and errors come from Commander) and calls a method. Services are created once per invocation.
 */
export class HarnessCli {
  readonly program: Command;
  readonly settings = new SettingsService();
  #catalog: AgentCatalog | null = null;
  #config: HarnessConfig | null = null;
  /** Config file expanded from RANCHER_HARNESS_CONFIG_BUNDLE (a mounted ConfigMap), see #expandBundle. */
  #bundleConfigFile: string | null = null;
  #runs: RunManager | null = null;

  constructor() {
    this.program = this.#buildProgram();
  }

  /** `--config`, else the expanded config bundle, else RANCHER_HARNESS_CONFIG or the config folder next to the harness. */
  get configFile(): string {
    const { config } = this.program.opts<GlobalOptions>();

    return config ? path.resolve(config) : this.#bundleConfigFile || defaultConfigFile();
  }

  /** The agents of the loaded configuration (the `agents` folder next to its config file). */
  get catalog(): AgentCatalog {
    this.#catalog ??= new AgentCatalog(agentsDirOf(this.configFile));

    return this.#catalog;
  }

  get config(): HarnessConfig {
    if (!this.#config) {
      if (!fs.existsSync(this.configFile)) {
        throw new Error(`no pipeline config at ${ this.configFile } – pass --config <file>, or set RANCHER_HARNESS_CONFIG (in the shell or in the harness's .env)`);
      }
      this.#config = new ConfigLoader(this.catalog).load(this.configFile);
    }

    return this.#config;
  }

  get runs(): RunManager {
    this.#runs ??= new RunManager({
      config:     this.config,
      repository: new RunRepository(this.program.opts<GlobalOptions>().runsDir || DEFAULT_RUNS_DIR),
      settings:   this.settings,
      catalog:    this.catalog
    });

    return this.#runs;
  }

  async main(argv: string[]): Promise<void> {
    try {
      await this.program.parseAsync(argv, { from: 'user' });
    } catch (err) {
      console.error(`✖ ${ (err as Error).message }`);
      process.exitCode = 1;
    }
  }

  #buildProgram(): Command {
    const program = new Command('rancher-harness')
      .description('Rancher Harness – AI agents for Rancher, orchestrated with LangGraph')
      .option('--config <file>', 'pipeline config; its folder holds agents/ and mcp/ (default: $RANCHER_HARNESS_CONFIG, else ./harness.config.json)')
      .option('--runs-dir <dir>', 'where runs are stored (default: .runs in the harness folder)')
      .showHelpAfterError('(add --help for additional information)')
      // Kubernetes settings (ConfigMap + Secret) are fetched once before any command; a no-op for the local file.
      .hook('preAction', () => {
        this.#expandBundle();

        return this.settings.ready();
      })
      .addHelpText('after', '\nDefaults for --runner, --checkout and --max-iterations come from harness.settings.json, then harness.config.json.');

    program
      .command('run')
      .description('run the pipeline (its run inputs: the config `inputs`)')
      .option('--issue <url>', 'the main input of the run (an issue, a pull request or another URL), same as --input issue=<url>')
      .option('--notes <text>', 'extra instructions for the agents')
      .option('--title <text>', 'run title')
      .option('--input <key=value...>', 'a run input declared in the config `inputs` (repeat it for lists)')
      .option('--demo', 'use the title and inputs of the config `demo` block')
      .option('--disable <step...>', 'turn steps off for this run (they are reported skipped)')
      .option('--enable <step...>', 'turn steps on for this run (over their <AGENT>_ENABLED setting)')
      .option('--runner <name>', 'agent runner (one of the config `runners`)')
      .option('--checkout <path>', 'checkout the agents work in')
      .option('--max-iterations <n>', 'implement ⇄ test iteration cap', HarnessCli.integer('--max-iterations', 1))
      .option('--interrupt-mode [agents|all]', 'whom the agents may ask while they run: only other harnesses (agents), or you too (all, when no value is given: in the dashboard\'s chat, or with `answer`)', (value: string) => {
        const mode = toInterruptMode(value);

        if (!mode) {
          throw new InvalidArgumentError(`One of ${ INTERRUPT_MODES.join(', ') }.`);
        }

        return mode;
      })
      .option('--no-interrupt-mode', 'the agents ask nobody (the default, unless the `interruptMode` setting says otherwise)')
      .option('--dashboard', 'also serve the dashboard while the run executes')
      .option('--port <n>', 'dashboard port', HarnessCli.integer('--port', 0), 4848)
      .option('-v, --verbose', 'print agent logs')
      .action((opts: RunOptions) => this.run(opts));

    program
      .command('dashboard')
      .description('serve the dashboard and its API')
      .option('--port <n>', 'port', HarnessCli.integer('--port', 0), 4848)
      .option('--host <address>', 'address to bind (0.0.0.0 in a container)', process.env.RANCHER_HARNESS_HOST || '127.0.0.1')
      .action(async(opts: { port: number; host: string }) => void await this.#startDashboard(opts.port, opts.host));

    program.command('runs').description('list runs').action(() => this.list());

    program
      .command('rerun')
      .description('restart a finished run from one of its steps, in the same run (earlier steps keep their result)')
      .argument('<run-id>')
      .requiredOption('--from <step>', 'step id to restart from (see the pipeline steps in harness.config.json)')
      .option('--prompt <text>', 'new run prompt: replaces the current one for every step that reruns')
      .option('-v, --verbose', 'print agent logs')
      .action((id: string, opts: { from: string; prompt?: string; verbose?: boolean }) => this.rerun(id, opts));

    program
      .command('answer')
      .description('answer a question an agent of a running run is waiting on')
      .argument('<run-id>')
      .argument('<question-id>', 'printed when the agent asks, and by `runs`')
      .argument('[answer...]')
      .option('--dismiss', 'do not answer: the agent decides by itself')
      .action((id: string, question: string, answer: string[], opts: { dismiss?: boolean }) => this.answer(id, question, answer.join(' ').trim(), opts));

    program.command('cancel').description('cancel a running run').argument('<run-id>').action((id: string) => this.cancel(id));

    program
      .command('delete')
      .description('delete runs')
      .argument('[run-ids...]', 'runs to delete')
      .option('--force', 'also delete runs still marked running (e.g. left by a crashed process)')
      .option('--finished', 'delete every passed/failed/cancelled run')
      .action((ids: string[], opts: { force?: boolean; finished?: boolean }, cmd: Command) => {
        if (!ids.length && !opts.finished) {
          cmd.error('error: pass <run-id>... or --finished');
        }
        this.delete(ids, opts);
      });

    const mcp = program.command('mcp').description('MCP servers of mcp/mcp.json and their OAuth sign-in');

    mcp.command('list').description('servers and sign-in status').action(() => this.mcpList());
    mcp.command('login').description('sign in to a remote MCP server (opens the browser once; tokens are kept and refreshed)').argument('<server>').action((name: string) => this.mcpLogin(name));
    mcp.command('logout').description('forget the tokens of a server').argument('<server>').action(async(name: string) => {
      await this.runs.oauth.disconnect(name);
      console.log(`✔ ${ name } disconnected`);
    });

    // The documents built-in steps keep across runs (builtins.json `state`).
    const state = program.command('state').description('documents the built-in steps keep across runs (a ConfigMap in-cluster, harness.state/ locally)');

    state.command('list').description('list the kept documents').action(async() => {
      const docs = await this.runs.stateStore.list();

      if (!docs.length) {
        return console.log(`No state yet (${ this.runs.stateStore.backend.location }).`);
      }
      for (const d of docs) {
        console.log(`${ d.step.padEnd(16) } ${ d.file.padEnd(20) } ${ `${ d.bytes } bytes`.padEnd(12) } ${ d.where }`);
      }
    });
    state.command('show').description('print the document of a built-in step').argument('<step>').action(async(step: string) => {
      const s = Builtins.default.steps.find((b) => b.id === step);

      if (!s?.state) {
        throw new Error(`built-in step "${ step }" keeps no state (see builtins/builtins.json)`);
      }
      console.log(await this.runs.stateStore.read(step, s.state) || `(${ s.state } is empty)`);
    });
    state.command('export').description('download every document, as one JSON file (to upload to another harness)').argument('[file]', 'default: print it').action(async(file?: string) => {
      const json = `${ JSON.stringify(await this.runs.stateStore.export(), null, 2) }\n`;

      if (!file) {
        return void process.stdout.write(json);
      }
      fs.writeFileSync(file, json);
      console.log(`✔ wrote ${ file }`);
    });
    state.command('import').description('upload a state file: replaces the documents it lists, keeps the others (previous versions as .prev)').argument('<file>').action(async(file: string) => {
      const imported = await this.runs.stateStore.import(JSON.parse(fs.readFileSync(file, 'utf8')), Builtins.default.stateDocuments());

      console.log(`✔ imported ${ imported.join(', ') } into ${ this.runs.stateStore.backend.location }`);
    });
    state.command('clear').description('remove the documents of a built-in step, or of all').argument('[step]').action(async(step?: string) => {
      const removed = await this.runs.stateStore.clear(step);

      console.log(`✔ removed ${ removed.length } document(s)`);
    });

    program.command('agents').alias('harnesses').description('list the agents and their skills').action(() => this.agents());

    program
      .command('install')
      .description('install the agent skills, the orchestrator agent and the MCP config into a repo (targets: config `install`)')
      .requiredOption('--target <repo-path>', 'repository to install into')
      .option('--force', 'overwrite existing files')
      .action((opts: { target: string; force?: boolean }) => this.install(opts));

    program
      .command('prepare')
      .description('clone the repository the agents work in (config `checkout.repo`) when its checkout is missing, then run `checkout.setup` in it (in each run\'s workspace instead with RANCHER_HARNESS_WORKSPACES)')
      .action(() => this.prepare());

    program
      .command('bundle')
      .description('print the files of a config folder the harness reads (config, MCP servers, agents) as a ConfigMap (keys: paths with "/" as "__") or as Helm values, in JSON')
      .argument('[dir]', 'config folder (default: the folder of the pipeline config)')
      .option('--configmap <name>', 'print a ConfigMap manifest with this name (default: Helm values `config.files`)')
      .option('--exclude <glob...>', 'paths to leave out, relative to the folder (e.g. "**/*.test.ts")')
      .option('--apply', 'with --configmap, in a pod: create or replace the ConfigMap through the Kubernetes API instead of printing it')
      .option('--settings <file>', 'Helm values: also put this settings file (harness.settings.json format) in `settingsFile`')
      .option('--out <file>', 'write to this file (mode 600) instead of printing')
      .action((dir: string | undefined, opts: { configmap?: string; exclude?: string[]; apply?: boolean; settings?: string; out?: string }) => this.bundle(dir, opts));

    SettingsCommand.register(program, () => new SettingsCommand(this.config, this.settings, this.runs.scope().fields()));

    return program;
  }

  /** Commander option parser for integers ≥ `min`. */
  static integer(name: string, min: number) {
    return (value: string): number => {
      const n = Number(value);

      if (!Number.isInteger(n) || n < min) {
        throw new InvalidArgumentError(`${ name } must be an integer ≥ ${ min }`);
      }

      return n;
    };
  }

  async run(opts: RunOptions): Promise<void> {
    const demo = opts.demo ? this.config.demo : undefined;

    if (opts.demo && !demo) {
      throw new Error('--demo needs a `demo` block in the config');
    }
    const inputs: RunInputs = {};
    const title = opts.title || demo?.title;

    if (opts.notes) {
      inputs.notes = opts.notes;
    }
    if (title) {
      inputs.title = title;
    }
    new RunInputParser(this.config).apply(inputs, {
      ...demo?.inputs,
      ...(opts.issue ? { issue: opts.issue } : {}),
      ...RunInputParser.pairs(opts.input)
    });

    const limits = opts.maxIterations ? { maxIterations: opts.maxIterations } : {};
    const server = opts.dashboard ? await this.#startDashboard(opts.port) : null;
    const enabled = StepSwitches.check(this.config, Object.fromEntries([...(opts.enable || []).map((s) => [s, true]), ...(opts.disable || []).map((s) => [s, false])]));
    const { orchestrator, store, done } = this.runs.start({
      inputs,
      runnerName:      opts.runner,
      checkoutPath:    opts.checkout,
      limits,
      enabled,
      interruptMode: toInterruptMode(opts.interruptMode)
    });
    const { runner, model } = orchestrator.state;

    console.log(`▶ run ${ store.runId } (runner: ${ runner }${ model ? `, model: ${ model }` : '' }, max ${ orchestrator.limits.maxIterations } iterations)`);
    console.log(`  works in: ${ orchestrator.state.checkout.path }`);
    if (server) {
      console.log(`  live: http://localhost:${ server.port }/#/runs/${ store.runId }`);
    }
    process.once('SIGINT', () => {
      console.log('\n⏹ cancelling…');
      orchestrator.cancel('cancelled (SIGINT)');
    });
    orchestrator.on('event', (e) => this.#printEvent(e, !!opts.verbose));

    const state = await done;

    console.log(`\n${ HarnessCli.paint(state.status, `■ ${ state.status.toUpperCase() }`) }${ state.error ? ` – ${ state.error }` : '' }`);
    console.log(`  summary: ${ store.path('SUMMARY.md') }`);
    if (server) {
      console.log('  dashboard still running – Ctrl+C to exit');
    } else {
      process.exitCode = state.status === 'passed' ? 0 : 1;
    }
  }

  async rerun(id: string, opts: { from: string; prompt?: string; verbose?: boolean }): Promise<void> {
    const started = await this.runs.rerun(id, opts.from, opts.prompt);

    if (!started) {
      throw new Error(`run ${ id } not found`);
    }
    if (started === 'restarted') {
      return;
    }
    const { orchestrator, store, done } = started;

    console.log(`↺ rerun ${ id } from ${ opts.from } (runner: ${ orchestrator.state.runner })`);
    process.once('SIGINT', () => orchestrator.cancel('cancelled (SIGINT)'));
    orchestrator.on('event', (e) => this.#printEvent(e, !!opts.verbose));
    const state = await done;

    console.log(`\n${ HarnessCli.paint(state.status, `■ ${ state.status.toUpperCase() }`) }${ state.error ? ` – ${ state.error }` : '' }`);
    console.log(`  summary: ${ store.path('SUMMARY.md') }`);
    process.exitCode = state.status === 'passed' ? 0 : 1;
  }

  list(): void {
    for (const r of this.runs.repository.list()) {
      console.log(`${ r.id }  ${ HarnessCli.paint(r.status, r.status.padEnd(9)) } it ${ r.iteration }/${ r.limits.maxIterations }  ${ r.runner.padEnd(8) } ${ r.inputs.title || r.inputs.issue || '' }`);
      for (const q of (r.questions || []).filter((o) => o.status === 'open')) {
        console.log(HarnessCli.paint('loop', `  ? ${ q.step } asks (${ q.id }): ${ q.question.split('\n')[0] }`));
      }
    }
  }

  answer(id: string, question: string, answer: string, { dismiss = false }: { dismiss?: boolean } = {}): void {
    if (!dismiss && !answer) {
      throw new Error('pass the answer, or --dismiss to let the agent decide');
    }
    const result = this.runs.answer(id, question, dismiss ? { dismissed: true } : { answer });

    if (result !== 'answered') {
      throw new Error(result === 'closed' ? `question ${ question } is not waiting for an answer any more` : `run ${ id } has no question ${ question }`);
    }
    console.log(dismiss ? `✔ ${ question } left to the agent` : `✔ answered ${ question }`);
  }

  cancel(id: string): void {
    console.log(this.runs.cancel(id) ? `cancel requested for ${ id }` : `run ${ id } not found`);
  }

  delete(runIds: string[], { force = false, finished = false } = {}): void {
    const ids = finished ? this.runs.repository.list().filter((r) => r.status !== 'running' && r.status !== 'pending').map((r) => r.id) : runIds;

    if (!ids.length) {
      console.log('no finished runs to delete');
    }
    for (const id of ids) {
      const result = this.runs.delete(id, { force });

      console.log(result === 'deleted' ? `✔ deleted ${ id }` : result === 'not-found' ? `✖ ${ id } not found` : `✖ ${ id } is marked running – cancel it first or use --force`);
      if (result !== 'deleted') {
        process.exitCode = 1;
      }
    }
  }

  mcpList(): void {
    for (const s of this.runs.oauth.list()) {
      const status = s.auth === 'not-applicable' ? 'local' : s.auth;

      console.log(`${ s.name.padEnd(12) } ${ HarnessCli.paint(s.auth === 'connected' ? 'done' : s.auth === 'not-applicable' ? 'skipped' : 'cancelled', status.padEnd(13)) } ${ s.url || s.type }`);
    }
  }

  /** OAuth sign-in from the terminal: a one-shot loopback callback server, like the dashboard's /api/mcp/oauth/callback. */
  async mcpLogin(name: string): Promise<void> {
    const { oauth } = this.runs;
    let finish: (ok: boolean) => void = () => {};
    const done = new Promise<boolean>((resolve) => (finish = resolve));
    const server = http.createServer(async(req, res) => {
      const url = new URL(req.url || '/', 'http://localhost');

      if (url.pathname !== McpController.CALLBACK_PATH) {
        return void res.writeHead(404).end();
      }
      const { code, state, error } = Object.fromEntries(url.searchParams);
      let ok = false;
      let message: string;

      try {
        if (error || !code || !state) {
          throw new Error(error || 'missing code or state');
        }
        message = `Connected to ${ await oauth.complete(state, code) }.`;
        ok = true;
      } catch (e) {
        message = `Sign-in failed: ${ (e as Error).message }`;
      }
      res.writeHead(ok ? 200 : 400, { 'content-type': 'text/html' }).end(McpController.page(ok, message));
      console.log(ok ? `✔ ${ message }` : `✖ ${ message }`);
      finish(ok);
    });

    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
    try {
      const url = await oauth.begin(name, `http://localhost:${ (server.address() as AddressInfo).port }${ McpController.CALLBACK_PATH }`);

      console.log(`Opening the browser to sign in to ${ name }. If it does not open, visit:\n\n  ${ url }\n`);
      spawn(process.platform === 'darwin' ? 'open' : 'xdg-open', [url], {
        stdio:    'ignore',
        detached: true
      }).on('error', () => {}).unref();
      const timeout = setTimeout(() => finish(false), 10 * 60 * 1000);

      process.exitCode = await done ? 0 : 1;
      clearTimeout(timeout);
    } finally {
      server.close();
    }
  }

  /** Expands a mounted config bundle (RANCHER_HARNESS_CONFIG_BUNDLE, set by the Helm chart) into a folder, once. */
  #expandBundle(): void {
    const bundle = process.env.RANCHER_HARNESS_CONFIG_BUNDLE;

    if (!bundle || this.#bundleConfigFile || this.program.opts<GlobalOptions>().config) {
      return;
    }
    this.#bundleConfigFile = path.join(ConfigBundle.expand(bundle), 'harness.config.json');
  }

  prepare(): void {
    const { checkout: configured } = SettingsService.effectiveDefaults(this.config, this.settings.load());

    if (!configured) {
      return console.log('✔ nothing to check out: the config has no `checkout`');
    }
    const checkout = path.resolve(this.config.dir || '.', configured);
    const repo = this.config.checkout?.repo;

    if (fs.existsSync(path.join(checkout, '.git'))) {
      return console.log(`✔ ${ checkout } is already a checkout`);
    }
    if (!repo) {
      throw new Error(`${ checkout } is missing and the config has no \`checkout.repo\` to clone`);
    }
    // `owner/name` is a GitHub repository; anything else (https://…, git@…, a path) is used as is.
    const url = /^[\w.-]+\/[\w.-]+$/.test(repo) ? `https://github.com/${ repo }.git` : repo;

    console.log(`cloning ${ repo } into ${ checkout }…`);
    fs.mkdirSync(path.dirname(checkout), { recursive: true });
    if (spawnSync('git', ['clone', url, checkout], { stdio: 'inherit' }).status !== 0) {
      throw new Error(`git clone of ${ repo } failed`);
    }
    const setup = this.config.checkout?.setup;

    // With one workspace per run, each run's workspace is set up instead (see Workspaces).
    if (setup && !process.env.RANCHER_HARNESS_WORKSPACES) {
      console.log(`setting up the checkout: ${ setup.join(' ') }`);
      if (spawnSync(setup[0], setup.slice(1), {
        cwd:   checkout,
        stdio: 'inherit'
      }).status !== 0) {
        fs.rmSync(checkout, {
          recursive: true,
          force:     true
        });
        throw new Error(`\`${ setup.join(' ') }\` failed in the fresh checkout of ${ repo } (removed, so the next start tries again)`);
      }
    }
  }

  async bundle(dir: string | undefined, {
    configmap, exclude = [], apply = false, settings, out: outFile
  }: {
    configmap?: string; exclude?: string[]; apply?: boolean; settings?: string; out?: string;
  }): Promise<void> {
    const folder = path.resolve(dir || path.dirname(this.configFile));
    const data = ConfigBundle.pack(folder, exclude);

    if (apply) {
      if (!configmap) {
        throw new Error('--apply needs --configmap <name>');
      }
      const client = new KubernetesClient();
      const result = await client.applyConfigMap(configmap, data, {
        'app.kubernetes.io/component':  'config',
        'app.kubernetes.io/managed-by': 'rancher-harness'
      });

      return console.log(`✔ ConfigMap ${ client.namespace }/${ configmap } ${ result } (${ Object.keys(data).length } files)`);
    }
    if (settings && configmap) {
      throw new Error('--settings goes with Helm values, not with --configmap');
    }
    const settingsFile = settings && fs.existsSync(settings) ? fs.readFileSync(settings, 'utf8') : '';
    const out = configmap ? {
      apiVersion: 'v1',
      kind:       'ConfigMap',
      metadata:   { name: configmap },
      data
    } : {
      config: { files: data },
      ...(settingsFile ? { settingsFile } : {})
    };
    const json = `${ JSON.stringify(out, null, 2) }\n`;

    if (!outFile) {
      return void process.stdout.write(json);
    }
    fs.writeFileSync(outFile, json, { mode: 0o600 });
    fs.chmodSync(outFile, 0o600);
    console.log(`✔ ${ outFile }: ${ Object.keys(data).length } config files from ${ folder }${ settingsFile ? `, settings from ${ settings }` : settings ? ` (no ${ settings }: no settings)` : '' }`);
  }

  agents(): void {
    void this.config; // a clear error when there is no config, before reading its agents
    for (const a of [...this.catalog.list(), ...Builtins.default.agents()]) {
      console.log(`${ a.icon } ${ a.name.padEnd(16) } ${ a.builtin ? '[builtin] ' : '' }${ a.description }\n   skill: ${ path.join(a.dir, 'SKILL.md') }  mcp: ${ a.mcp.join(', ') || '-' }`);
    }
  }

  /** Copies the skills, the orchestrator agent and the MCP config into a repo for interactive use. */
  install({ target: targetPath, force = false }: { target: string; force?: boolean }): void {
    const target = path.resolve(targetPath);

    if (!fs.existsSync(target)) {
      throw new Error(`target ${ target } does not exist`);
    }
    const report: string[] = [];
    const copy = (src: string, dest: string) => {
      if (fs.existsSync(dest) && !force) {
        report.push(`skip  ${ dest } (exists, use --force)`);

        return;
      }
      fs.mkdirSync(path.dirname(dest), { recursive: true });
      fs.copyFileSync(src, dest);
      report.push(`write ${ dest }`);
    };

    const install = this.config.install;

    if (!install) {
      throw new Error('the config has no `install` block');
    }
    // A skill folder gets the agent's SKILL.md and the bundled tools it lists, so `node <tool>` works next to it.
    for (const a of this.catalog.list()) {
      const skillName = a.skillMeta.name || a.name;
      const files = [{
        name: 'SKILL.md',
        path: path.join(a.dir, 'SKILL.md')
      }, ...Orchestrator.bundledTools(this.config, a.tools)];

      for (const root of install.skills || []) {
        for (const f of files) {
          copy(f.path, path.join(target, root, skillName, f.name));
        }
      }
    }
    if (install.orchestrator) {
      const agent = path.resolve(this.config.dir || HARNESS_HOME, install.orchestrator.source);

      for (const dest of install.orchestrator.targets) {
        copy(agent, path.join(target, dest));
      }
    }
    if (install.mcp && this.config.mcpConfig) {
      copy(path.resolve(this.config.dir || HARNESS_HOME, this.config.mcpConfig), path.join(target, install.mcp));
    }
    console.log(report.join('\n'));
    console.log(`\nDone.${ install.hint ? ` ${ install.hint }` : '' }`);
  }

  async #startDashboard(requestedPort: number, host?: string): Promise<DashboardServer> {
    const server = new DashboardServer({
      runs:    this.runs,
      catalog: this.catalog
    });
    const { port } = await server.listen(requestedPort, host);

    console.log(`🐮 Rancher Harness dashboard → http://localhost:${ port }`);
    // In Kubernetes (set by the Helm chart): edits to the config ConfigMaps restart the process to apply them.
    if (process.env.RANCHER_HARNESS_RESTART_ON_CHANGE === 'true') {
      const bundle = this.#bundleConfigFile ? process.env.RANCHER_HARNESS_CONFIG_BUNDLE : '';
      const mcp = this.config.mcpConfig ? path.resolve(this.config.dir || '.', this.config.mcpConfig) : '';
      const watcher = new ConfigWatcher(bundle ? [bundle] : [this.configFile, mcp, this.catalog.dir]);

      watcher.start(() => server.requestRestart('the configuration changed'));
    }

    return server;
  }

  #printEvent(e: RunEvent, verbose: boolean): void {
    const it = `[${ e.pass ? `r${ e.pass } ` : '' }it ${ e.iteration }]`;
    const paint = HarnessCli.paint;

    switch (e.type) {
    case 'run.rerun': return console.log(paint('loop', `↺ rerun ${ e.pass } from ${ e.step }: ${ (e.steps as string[]).join(', ') }`));
    case 'step.interrupted': return console.log(`${ it } ${ paint('cancelled', '⏸') } ${ e.step } interrupted by a rerun`);
    case 'step.started': return console.log(`${ it } ${ paint('running', '●') } ${ e.step } started`);
    case 'step.log': return void (verbose && console.log(paint('skipped', `    ${ e.step } │ ${ String(e.text).trimEnd() }`)));
    case 'step.question': return console.log(paint('loop', `${ it } ? ${ e.step } asks (${ e.id }): ${ e.question }\n    answer in the dashboard, or: node src/cli.ts answer <run-id> ${ e.id } "<answer>"`));
    case 'step.answer': return console.log(`${ it } ${ paint('done', '✔') } ${ e.step } got its answer: ${ e.answer }`);
    case 'step.completed': return console.log(`${ it } ${ !['fail', 'failed'].includes(String(e.result)) ? paint('done', '✔') : paint('cancelled', '✖') } ${ e.step } – ${ e.summary }`);
    case 'step.skipped': return console.log(`${ it } ${ paint('skipped', '↷') } ${ e.step } – ${ e.summary }`);
    case 'step.error': return console.log(`${ it } ${ paint('failed', '!') } ${ e.step } attempt ${ e.attempt }: ${ e.error }`);
    case 'subrun.cancelled': return console.log(`${ paint('cancelled', '✖') } ${ e.summary }`);
    case 'subrun.error': return console.log(`${ paint('failed', '!') } ${ e.summary }`);
    case 'step.failed': return console.log(`${ it } ${ paint('failed', '✖') } ${ e.step } – ${ e.error }`);
    case 'loop.iteration': {
      const fb = e.feedback as { items: unknown[] };

      return console.log(paint('loop', `↻ ${ e.from } → ${ e.to }: ${ fb.items.length } failure(s) fed back, starting iteration ${ e.iteration }`));
    }
    }
  }

  static paint(kind: string, text: string): string {
    return process.stdout.isTTY ? `\x1b[${ COLORS[kind] ?? 0 }m${ text }\x1b[0m` : text;
  }
}
