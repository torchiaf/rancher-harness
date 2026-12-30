import path from 'node:path';
import { answererOf } from './InterruptMode.ts';
import { Orchestrator } from './Orchestrator.ts';
import { Workspaces } from './Workspaces.ts';
import { RunResult } from './RunResult.ts';
import fs from 'node:fs';
import { AgentCatalog } from '../config/AgentCatalog.ts';
import { RunnerFactory } from '../runners/RunnerFactory.ts';
import { SettingsService } from '../settings/SettingsService.ts';
import { KubernetesOAuthStore, KubernetesSettingsStore } from '../settings/SettingsStore.ts';
import { RerunRejected, SettingsError } from '../errors.ts';
import { McpOAuth } from '../oauth/McpOAuth.ts';
import type { AgentScope } from '../settings/AgentScope.ts';
import type { DeleteResult, RunRepository } from '../storage/RunRepository.ts';
import { StepSwitches } from './StepSwitches.ts';
import { Questions, type QuestionReply } from './Questions.ts';
import { StateStore } from '../storage/StateStore.ts';
import type { RunStore } from '../storage/RunStore.ts';
import type {
  AttachmentInput, HarnessConfig, InterruptMode, Limits, RunInputs, RunState, Runner, Settings
} from '../types.ts';

export interface StartOptions {
  inputs: RunInputs;
  /** Explicit choices (CLI flags, New-run form) win over settings and harness.config.json. */
  runnerName?: string;
  checkoutPath?: string;
  limits?: Partial<Limits>;
  /** Called with the run's result (POST, JSON) whenever the run ends – also after a rerun. */
  callbackUrl?: string;
  /** A caller's key for this request: starting again with the same key returns the same run. */
  idempotencyKey?: string;
  /** Steps turned on or off for this run (`{ <step id>: boolean }`), over their `<AGENT>_ENABLED` setting. */
  enabled?: Record<string, boolean>;
  /** Files attached to the run prompt/notes (base64-encoded). */
  attachments?: AttachmentInput[];
  /** Whom the agents may ask questions while they run. Default: the `interruptMode` setting, else `off`. */
  interruptMode?: InterruptMode;
  /** How long they wait for an answer before they decide by themselves (default: without limit). */
  answerTimeoutSec?: number;
}

/** What a rerun may change besides the prompt. */
export interface RerunRequest {
  /** Files to attach to the run prompt (base64-encoded). */
  attachments?: AttachmentInput[];
  /** Changes the run's interrupt mode from this rerun on, with this limit for the answers. */
  interruptMode?: InterruptMode;
  answerTimeoutSec?: number;
}

/** What the caller asked besides the inputs, kept in the run folder (`request.json`). */
export interface RunRequest { callbackUrl?: string; idempotencyKey?: string }

export interface StartedRun {
  orchestrator: Orchestrator;
  store: RunStore;
  done: Promise<RunState>;
}

export interface RunManagerOptions {
  config: HarnessConfig;
  repository: RunRepository;
  settings?: SettingsService;
  catalog?: AgentCatalog;
  /** Overrides runner creation (tests, custom embeddings). */
  runnerFor?: (name: string, settings: Settings) => Runner;
  /** MCP OAuth sign-ins; default: `harness.oauth.json` next to the settings file. */
  oauth?: McpOAuth;
  /** Where built-in steps keep their `state` documents (default: a ConfigMap in Kubernetes, harness.state/ beside the settings locally). */
  stateStore?: StateStore;
}

/** Starts pipeline runs with the current settings and tracks the ones executing in this process. */
export class RunManager {
  readonly config: HarnessConfig;
  readonly repository: RunRepository;
  readonly settings: SettingsService;
  readonly catalog: AgentCatalog;
  readonly oauth: McpOAuth;
  readonly stateStore: StateStore;
  readonly #runners: RunnerFactory;
  readonly #runnerFor?: (name: string, settings: Settings) => Runner;
  readonly #active = new Map<string, StartedRun>();
  /** One checkout per run (RANCHER_HARNESS_WORKSPACES), else every run works in the same checkout. */
  readonly workspaces: Workspaces | null;

  constructor({
    config, repository, settings = new SettingsService(), catalog = new AgentCatalog(), runnerFor, oauth, stateStore
  }: RunManagerOptions) {
    this.config = config;
    this.repository = repository;
    this.settings = settings;
    this.catalog = catalog;
    const mcpConfigFile = config.mcpConfig ? path.resolve(config.dir || '.', config.mcpConfig) : '';

    // A server's URL may use settings variables, like the agents' mcp.json: shell-exported ones take precedence.
    const oauthEnv = () => ({
      ...process.env,
      ...SettingsService.agentEnv(settings.load())
    });

    // Next to the settings: the settings Secret in Kubernetes, harness.oauth.json beside the settings file locally.
    this.oauth = oauth || new McpOAuth(settings.store instanceof KubernetesSettingsStore ? {
      store: new KubernetesOAuthStore(settings.store.backend),
      mcpConfigFile,
      env:   oauthEnv
    } : {
      file: path.join(path.dirname(settings.file), 'harness.oauth.json'),
      mcpConfigFile,
      env:  oauthEnv
    });
    this.stateStore = stateStore || StateStore.fromEnv(path.dirname(settings.file));
    this.#runners = new RunnerFactory(config, this.oauth, catalog);
    this.#runnerFor = runnerFor;
    this.workspaces = Workspaces.fromEnv(config.checkout?.setup);
  }

  start({
    inputs, runnerName, checkoutPath, limits = {}, callbackUrl, idempotencyKey, enabled, attachments, interruptMode, answerTimeoutSec
  }: StartOptions): StartedRun {
    const settings = this.settings.load();
    const defaults = SettingsService.effectiveDefaults(this.config, settings);
    const name = runnerName || defaults.runner;

    if (!this.#runners.has(name)) {
      throw new Error(`Unknown runner "${ name }". Configured: ${ this.#runners.names.join(', ') }`);
    }
    const disabled = StepSwitches.disabled(this.config, this.catalog, SettingsService.agentEnv(settings), enabled);

    this.#checkRequired(name, settings, disabled);
    const store = this.repository.create();
    const savedAttachments = attachments?.length ? store.saveAttachments(attachments) : [];

    if (callbackUrl || idempotencyKey) {
      store.writeFile(RunManager.REQUEST_FILE, JSON.stringify({
        callbackUrl,
        idempotencyKey
      } satisfies RunRequest));
    }
    const base = path.resolve(this.config.dir || process.cwd(), checkoutPath || defaults.checkout || '.');
    // An explicit checkout (CLI --checkout) is used as is; otherwise each run may get its own workspace.
    let checkout = base;

    if (!checkoutPath && !this.config.checkout) {
      checkout = Workspaces.emptyDir(store.dir);
    } else if (!checkoutPath && this.workspaces) {
      checkout = this.workspaces.dirFor(store.runId);
    }
    const orchestrator = new Orchestrator({
      config:      this.config,
      store,
      runner:      this.#runnerFor ? this.#runnerFor(name, settings) : this.#runners.create(name, settings),
      runnerName:  name,
      model:       settings.runners?.[name]?.model,
      inputs,
      catalog:     this.catalog,
      limits:      {
        ...(settings.maxIterations ? { maxIterations: settings.maxIterations } : {}),
        ...limits
      },
      checkoutPath:      checkout,
      disabled,
      lifecycle:       this.#workspaceLifecycle(store, base, checkout),
      stateStore:      this.stateStore,
      attachments:     savedAttachments,
      interruptMode: interruptMode ?? defaults.interruptMode,
      answerTimeoutSec
    });

    return this.#launch(orchestrator, store);
  }

  /** The runner of a run, with the current settings (the default one when it is no longer configured). */
  runnerOf(state: RunState): Runner {
    const settings = this.settings.load();
    const name = this.#runners.has(state.runner) ? state.runner : SettingsService.effectiveDefaults(this.config, settings).runner;

    return this.#runnerFor ? this.#runnerFor(name, settings) : this.#runners.create(name, settings);
  }

  /** Whether each step runs by default (its agent's `<AGENT>_ENABLED` setting, else agent.json `args.enabled`). */
  enabledSteps(settings: Settings = this.settings.load()): Record<string, boolean> {
    return StepSwitches.defaults(this.config, this.catalog, SettingsService.agentEnv(settings));
  }

  /**
   * Restarts run `id` from `step` (see Orchestrator.rerunFrom). A run executing here is interrupted and continues in
   * the same process; a finished run is resumed with its runner and current settings. Returns the started run when a
   * finished run was resumed, null when the run is unknown. Throws RerunRejected when the rerun is not allowed.
   */
  async rerun(id: string, step: string, prompt?: string, { attachments, interruptMode: asked, answerTimeoutSec }: RerunRequest = {}): Promise<StartedRun | 'restarted' | null> {
    const active = this.#active.get(id);
    const before = active?.orchestrator.state || this.repository.get(id);
    // A caller always says which mode it wants. Without one the user reruns it, and the harness that answered may not listen any more.
    const interruptMode = asked ?? (before && answererOf(before) === 'caller' ? 'off' : undefined);

    if (active?.orchestrator.state.outcome) {
      const blocker = active.orchestrator.rerunBlocker(step);

      if (blocker) {
        throw new RerunRejected(blocker);
      }
      // Only the built-in steps are left: they stop here, and run again after the rerun.
      active.orchestrator.cancel(`restarting from ${ step }`);
    } else if (active?.orchestrator.state.status === 'running') {
      const saved = attachments?.length ? active.store.saveAttachments(attachments) : undefined;

      active.orchestrator.rerunFrom(step, prompt, {
        attachments: saved,
        interruptMode,
        answerTimeoutSec
      });

      return 'restarted';
    }
    if (active) {
      await active.done;
    }

    const state = this.repository.get(id);
    const store = this.repository.open(id);

    if (!state || !store) {
      return null;
    }
    if (state.status === 'running' || state.status === 'pending') {
      throw new RerunRejected('the run is executing in another process (CLI or LangGraph Studio) – rerun it from there, or cancel it first');
    }
    if (!this.#runners.has(state.runner)) {
      throw new RerunRejected(`runner "${ state.runner }" is no longer configured`);
    }
    const settings = this.settings.load();

    // A rerun keeps the steps the run turned off.
    this.#checkRequired(state.runner, settings, Object.values(state.steps).filter((st) => st.disabled).map((st) => st.id));
    // The cancellation of the previous pass would otherwise stop the resumed run at once.
    store.clearCancel();
    const base = path.resolve(this.config.dir || process.cwd(), SettingsService.effectiveDefaults(this.config, settings).checkout || '.');
    // The configuration had a checkout when the run started, and has none any more.
    const checkout = this.config.checkout || fs.existsSync(state.checkout.path) ? state.checkout.path : Workspaces.emptyDir(store.dir);
    const orchestrator = new Orchestrator({
      config:       this.config,
      store,
      runner:       this.#runnerFor ? this.#runnerFor(state.runner, settings) : this.#runners.create(state.runner, settings),
      runnerName:   state.runner,
      model:        state.model,
      inputs:       state.inputs,
      catalog:      this.catalog,
      checkoutPath: checkout,
      resume:       state,
      lifecycle:    this.#workspaceLifecycle(store, base, checkout),
      stateStore:   this.stateStore
    });

    const saved = attachments?.length ? store.saveAttachments(attachments) : undefined;

    orchestrator.rerunFrom(step, prompt, {
      attachments: saved,
      interruptMode,
      answerTimeoutSec
    });

    return this.#launch(orchestrator, store);
  }

  /** Required settings (agent.json `required`) that the pipeline's agents would not receive. */
  missingSettings(settings: Settings = this.settings.load(), disabled: string[] = []): { agent: string; title: string; keys: string[] }[] {
    const scope = this.scope();
    const env = SettingsService.agentEnv(settings);
    const agents = [...new Set(this.config.steps.filter((s) => !disabled.includes(s.id)).map((s) => s.agent))].filter((a) => this.catalog.has(a)).map((a) => this.catalog.get(a));

    return agents.map((agent) => {
      const { env: scoped, drop } = scope.envFor(agent, env);
      const has = (key: string) => !!scoped[key] || (!drop.includes(key) && !!process.env[key]);

      return {
        agent: agent.name,
        title: agent.title,
        keys:  (agent.settings || []).filter((s) => s.required && !has(s.key)).map((s) => s.key)
      };
    }).filter((m) => m.keys.length);
  }

  /** A run must not start while an agent misses a required setting (the built-in simulate runner needs none). */
  #checkRequired(runner: string, settings: Settings, disabled: string[]): void {
    if (!this.config.runners[runner]?.command) {
      return;
    }
    const missing = this.missingSettings(settings, disabled);

    if (missing.length) {
      throw new SettingsError(`Required settings are not set: ${ missing.map((m) => `${ m.title } – ${ m.keys.join(', ') }`).join('; ') }. Set them on the Agents page (or \`npm run settings -- set env.<KEY> <value>\`).`);
    }
  }

  /** For a run in a folder of its own: create it when the run starts (again for a rerun), remove it once the run passed. */
  #workspaceLifecycle(store: RunStore, base: string, checkout: string) {
    if (checkout === Workspaces.emptyDir(store.dir)) {
      return {
        beforeRun: () => Workspaces.createEmpty(checkout),
        afterRun:  async(state: RunState) => {
          if (state.status === 'passed') {
            fs.rmSync(checkout, {
              recursive: true,
              force:     true
            });
          }
        }
      };
    }
    const ws = this.workspaces;

    if (!ws || path.dirname(checkout) !== ws.root) {
      return {};
    }

    return {
      beforeRun: () => ws.ensure(base, checkout),
      afterRun:  async(state: RunState) => {
        if (state.status === 'passed') {
          await ws.remove(base, checkout);
        }
      }
    };
  }

  static readonly REQUEST_FILE = 'request.json';

  /** The caller's request details of a run (callback, idempotency key), if any. */
  request(id: string): RunRequest {
    const file = this.repository.file(id, RunManager.REQUEST_FILE);

    try {
      return file ? JSON.parse(fs.readFileSync(file, 'utf8')) as RunRequest : {};
    } catch {
      return {};
    }
  }

  /** The run started with this idempotency key, if any. */
  findByIdempotencyKey(key: string): RunState | null {
    return this.repository.list().find((r) => this.request(r.id).idempotencyKey === key) || null;
  }

  /** POSTs the run's result to its callbackUrl (3 attempts); a failed callback never affects the run. */
  async #notify(state: RunState): Promise<void> {
    const { callbackUrl } = this.request(state.id);

    if (!callbackUrl) {
      return;
    }
    const body = JSON.stringify(RunResult.build(state, this.repository));

    for (const delay of [0, 2000, 10_000]) {
      await new Promise((r) => setTimeout(r, delay));
      try {
        const res = await fetch(callbackUrl, {
          method:  'POST',
          headers: { 'content-type': 'application/json' },
          body,
          signal:  AbortSignal.timeout(10_000)
        });

        if (res.ok) {
          return;
        }
      } catch {
        // retried below
      }
    }
    // eslint-disable-next-line no-console -- server log
    console.warn(`run ${ state.id }: callback ${ callbackUrl } failed`);
  }

  #launch(orchestrator: Orchestrator, store: RunStore): StartedRun {
    // Start on the next tick so callers can attach event listeners before the first event fires.
    const done = new Promise<void>((resolve) => setImmediate(resolve)).then(() => orchestrator.run());

    done.then((state) => this.#notify(state)).catch(() => {});
    const run: StartedRun = {
      orchestrator,
      store,
      done
    };

    this.#active.set(store.runId, run);
    done.finally(() => this.#active.delete(store.runId)).catch(() => {});

    return run;
  }

  /** Which variables and MCP servers each agent receives (agent.json + mcp.json); also drives the Settings page. */
  scope(): AgentScope {
    return this.#runners.scope()!;
  }

  /** Runs executing in this process. */
  get activeCount(): number {
    return this.#active.size;
  }

  isActive(id: string): boolean {
    return this.#active.has(id);
  }

  /** Cancels a run executing here immediately (see Orchestrator.cancel), and signals any other process through the CANCEL file. */
  cancel(id: string): boolean {
    this.#active.get(id)?.orchestrator.cancel();

    return this.repository.requestCancel(id);
  }

  /** Replies to a question an agent of the run is waiting on (the run may execute in any process). */
  answer(id: string, questionId: string, reply: Omit<QuestionReply, 'at' | 'attachments'>, files: AttachmentInput[] = []): 'answered' | 'not-found' | 'closed' {
    const question = this.repository.get(id)?.questions?.find((q) => q.id === questionId);
    const dir = this.repository.runDir(id);

    if (!question || !dir) {
      return 'not-found';
    }

    if (question.status !== 'open') {
      return 'closed';
    }
    const attachments = files.length ? this.repository.open(id)!.saveAttachments(files) : undefined;

    return new Questions(path.join(dir, 'questions')).answer(questionId, {
      ...reply,
      attachments
    }) ? 'answered' : 'closed';
  }

  /** A run executing in this process must be cancelled first ('active'); see RunRepository.delete for `force`. */
  delete(id: string, { force = false } = {}): DeleteResult | 'active' {
    if (this.isActive(id)) {
      return 'active';
    }

    return this.repository.delete(id, { force });
  }
}
