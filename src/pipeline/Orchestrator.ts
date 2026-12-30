import fs from 'node:fs';
import path from 'node:path';
import { EventEmitter } from 'node:events';
import { MemorySaver, type BaseCheckpointSaver } from '@langchain/langgraph';
import { AgentCatalog } from '../config/AgentCatalog.ts';
import {
  AgentFailure, CancelledError, errorMessage, RerunInterrupt, RerunRejected, StepError, StepTimeout
} from '../errors.ts';
import { HarnessGraphBuilder, type GraphHooks, type HarnessGraphState } from './HarnessGraphBuilder.ts';
import { Builtins, type BuiltinStepConfig } from '../config/Builtins.ts';
import { ConfigLoader } from '../config/ConfigLoader.ts';
import { downstream } from './dag.ts';
import { PausableTimer } from './PausableTimer.ts';
import { Questions } from './Questions.ts';
import { SubRuns } from './SubRuns.ts';
import { answererOf } from './InterruptMode.ts';
import { ChatLog } from '../chat/ChatLog.ts';
import { MAX_STATE_BYTES, StateStore } from '../storage/StateStore.ts';
import { HARNESS_HOME } from '../paths.ts';
import type { RunStore } from '../storage/RunStore.ts';
import type {
  Agent, Artifact, Feedback, HarnessConfig, InterruptMode, Limits, RunAttachment, RunEvent, RunInputs, RunQuestion, RunState, Runner, StepConfig, StepState, UpstreamContext
} from '../types.ts';

export interface OrchestratorOptions {
  config: HarnessConfig;
  store: RunStore;
  runner: Runner;
  runnerName?: string;
  model?: string;
  inputs: RunInputs;
  checkoutPath: string;
  catalog?: AgentCatalog;
  limits?: Partial<Limits>;
  checkpointer?: BaseCheckpointSaver;
  /** Continue a stored run (used to rerun a finished run from one of its steps). */
  resume?: RunState;
  /** Steps turned off for this run: reported skipped without running their agent. */
  disabled?: string[];
  /** Called by run(): `beforeRun` once the run started (a failure fails the run), `afterRun` when it finished, built-in steps included. */
  lifecycle?: { beforeRun?: () => Promise<void>; afterRun?: (state: RunState) => Promise<void> };
  /** Where built-in steps keep their `state` documents across runs (default: StateStore.fromEnv()). */
  stateStore?: StateStore;
  /** The engine's built-in agents and steps (default: the harness's builtins/ folder). */
  builtins?: Builtins;
  /** Files already saved under `<runDir>/attachments/` for this run. */
  attachments?: RunAttachment[];
  /** Whom the agents may ask questions while they run (default `off`). */
  interruptMode?: InterruptMode;
  /** How long they wait for an answer before they decide by themselves (default: without limit). */
  answerTimeoutSec?: number;
}

/** What a rerun may change besides the prompt. */
export interface RerunOptions {
  /** Files to add to the run's attachments (already saved in the run folder). */
  attachments?: RunAttachment[];
  /** Changes the run's interrupt mode from this rerun on, with this limit for the answers. */
  interruptMode?: InterruptMode;
  answerTimeoutSec?: number;
}

interface PendingRerun extends RerunOptions { step: string; prompt?: string }

/**
 * Runs a harness pipeline as a LangGraph StateGraph (see HarnessGraphBuilder):
 *  - steps are graph nodes; independent steps run in parallel in the same superstep
 *  - LangGraph's retryPolicy handles per-step retries; each attempt has a `stepTimeoutSec` budget
 *  - optional steps that exhaust their retries are marked skipped (inside the node, so joins still fire)
 *  - the loop gate re-runs `loop.to` until `loop.from` satisfies `loop.until`, at most `maxIterations`
 *  - the run is bounded by `runTimeoutSec` and can be cancelled (cancel() or the CANCEL file)
 *  - every graph superstep is checkpointed (thread_id = run id, plus `:<n>` for the n-th rerun pass)
 *  - rerunFrom() restarts the pipeline from a step, in the same run: the steps before it keep their results
 *  - in interrupt mode, agents can ask questions (see InterruptMode): the step waits for the answer, and the
 *    step and run timeouts wait with it
 *
 * The Orchestrator implements the graph's side effects: it builds prompts, invokes the runner,
 * validates artifacts, and persists state + events to the RunStore for the CLI and the dashboard.
 */
export class Orchestrator extends EventEmitter<{ event: [RunEvent] }> implements GraphHooks {
  readonly state: RunState;
  readonly limits: Limits;
  readonly checkpointer: BaseCheckpointSaver;
  readonly graph: ReturnType<HarnessGraphBuilder['compile']>;
  readonly #builder: HarnessGraphBuilder;
  readonly #config: HarnessConfig;
  readonly #store: RunStore;
  readonly #runner: Runner;
  readonly #checkoutPath: string;
  readonly #agents: Record<string, Agent>;
  readonly #controller = new AbortController();
  #pass: AbortController | null = null;
  #pendingRerun: PendingRerun | null = null;
  readonly #questions: Questions;
  /** Stops the built-in steps. Not the run's own signal: a run timeout has already aborted that one when they start. */
  readonly #builtinsStop = new AbortController();
  /** The attempts running now, by the id their questions carry (`RunnerContext.questions.asker`). */
  readonly #askers = new Map<string, { step: string; pass?: number; iteration: number; timer: PausableTimer }>();
  #runTimer: PausableTimer | null = null;

  /** Artifact statuses meaning the agent could not do its job (see AgentFailure). */
  static readonly FAILURE_STATUSES = ['error', 'failed', 'blocked'];

  static readonly DEFAULT_LIMITS: Limits = {
    maxIterations:  3,
    stepTimeoutSec: 1800,
    runTimeoutSec:  7200,
    retries:        1
  };

  readonly #lifecycle: NonNullable<OrchestratorOptions['lifecycle']>;
  readonly #stateStore: StateStore;
  readonly #builtins: Builtins;
  /** The state documents the enabled built-in steps share with every step's prompt, read at the start of each pass. */
  #sharedContext = '';

  constructor({
    config, store, runner, runnerName = 'custom', model, inputs, checkoutPath, catalog = new AgentCatalog(), limits = {}, checkpointer, resume, disabled = [], lifecycle = {}, stateStore, attachments, builtins = Builtins.default, interruptMode = 'off', answerTimeoutSec
  }: OrchestratorOptions) {
    super();
    this.#lifecycle = lifecycle;
    this.#stateStore = stateStore || StateStore.fromEnv();
    this.#builtins = builtins;
    this.#config = config;
    this.#store = store;
    this.#questions = new Questions(store.path('questions'));
    this.#runner = runner;
    this.#checkoutPath = checkoutPath;
    this.limits = {
      ...Orchestrator.DEFAULT_LIMITS,
      ...config.limits,
      ...resume?.limits,
      ...limits
    };
    this.#agents = Object.fromEntries(config.steps.map((s) => [s.id, catalog.get(s.agent)]));
    this.checkpointer = checkpointer || new MemorySaver();
    this.#builder = new HarnessGraphBuilder(config, this.limits);
    this.graph = this.#builder.compile(this, this.checkpointer);

    const steps: Record<string, StepState> = {};

    for (const s of config.steps) {
      const a = this.#agents[s.id];

      steps[s.id] = {
        ...resume?.steps[s.id] || {
          status:    'pending',
          attempts:  0,
          iteration: 0,
          history:   []
        },
        id:           s.id,
        agent:        s.agent,
        title:        a.title || s.agent,
        icon:         a.icon || '•',
        description:  a.description,
        dependsOn:    s.dependsOn || [],
        optional:     !!s.optional,
        rerunEnabled: a.args?.rerunEnabled !== false,
        ...(resume ? {} : { disabled: disabled.includes(s.id) || undefined })
      };
    }

    const builtinStates = Object.fromEntries(this.#builtins.steps.map((b) => [b.id, resume?.builtins?.[b.id] || {
      ...Orchestrator.builtinState(b, this.#builtins.catalog.get(b.agent)),
      ...(disabled.includes(b.id) ? { disabled: true } : {})
    }]));

    this.state = resume ? {
      ...resume,
      checkout: {
        ...resume.checkout,
        path: checkoutPath
      },
      limits:   this.limits,
      steps,
      builtins: builtinStates
    } : {
      id:        store.runId,
      pipeline:  config.name,
      status:    'pending',
      createdAt: new Date().toISOString(),
      inputs,
      ...(attachments?.length ? { attachments } : {}),
      interruptMode,
      answerTimeoutSec,
      runner:    runnerName,
      model,
      checkout:  {
        repo: config.checkout?.repo,
        path: checkoutPath
      },
      repos:     ConfigLoader.repos(config),
      limits:    this.limits,
      iteration: 1,
      loop:      config.loop || null,
      steps,
      builtins:  builtinStates
    };
    this.#persist();
  }

  get signal(): AbortSignal {
    return this.#controller.signal;
  }

  /** Once the pipeline has ended, this only stops the built-in steps: the run keeps the result of its pipeline. */
  cancel(reason = 'cancelled by user'): void {
    if (this.state.outcome) {
      this.#builtinsStop.abort(new CancelledError(reason));
    } else if (!this.signal.aborted) {
      this.#controller.abort(new CancelledError(reason));
    }
  }

  /** Why the run cannot restart from `stepId` right now, or null if it can. */
  rerunBlocker(stepId: string): string | null {
    const st = this.state.steps[stepId];

    if (!st) {
      return `unknown step "${ stepId }"`;
    }
    if (st.rerunEnabled === false) {
      return `${ st.title } cannot be rerun (args.rerunEnabled is false in its agent.json)`;
    }
    if (st.disabled) {
      return `${ st.title } is disabled for this run`;
    }
    const busy = Object.values(this.state.steps).find((s) => s.status === 'running' && s.rerunEnabled === false);

    if (busy) {
      return `${ busy.title } is running and cannot be interrupted – rerun once it has finished`;
    }

    return null;
  }

  /**
   * Restarts the pipeline from `stepId` in this run: `stepId`, the steps after it and any step without a result run
   * again; the others keep their result. If the run is executing, the current pass is interrupted. `prompt` replaces
   * the run prompt (`inputs.notes`) for the steps that run from now on (`''` clears it, undefined keeps it).
   */
  rerunFrom(stepId: string, prompt?: string, { attachments, interruptMode, answerTimeoutSec }: RerunOptions = {}): void {
    const blocker = this.rerunBlocker(stepId);

    if (blocker) {
      throw new RerunRejected(blocker);
    }
    if (this.signal.aborted) {
      throw new RerunRejected('the run is being cancelled');
    }
    this.#pendingRerun = {
      step: stepId,
      prompt,
      attachments,
      interruptMode,
      answerTimeoutSec
    };
    this.#pass?.abort(new RerunInterrupt(`restarting from ${ stepId }`));
  }

  async run(): Promise<RunState> {
    const { runTimeoutSec, maxIterations } = this.limits;

    if (this.state.status === 'running') {
      throw new Error(`run ${ this.state.id } is already running`);
    }
    if (this.state.status !== 'pending' && !this.#pendingRerun) {
      throw new Error(`run ${ this.state.id } already ${ this.state.status }`);
    }
    this.begin();

    // Started right before the `try`, so its `finally` always clears them.
    const runTimer = new PausableTimer(runTimeoutSec * 1000, () => this.#controller.abort(new StepError(`run timeout after ${ runTimeoutSec }s`)));

    this.#runTimer = runTimer;
    let polls = 0;
    const cancelPoll = setInterval(() => {
      if (polls++ % 10 === 0) {
        this.#store.heartbeat();
      }
      if (this.#store.cancelRequested()) {
        this.cancel();
      }
      try {
        this.#syncQuestions();
      } catch {
        // Like heartbeat(): a failed write in a timer must not crash the harness; the next tick tries again.
      }
    }, 500);

    this.#store.heartbeat();
    try {
      await this.#lifecycle.beforeRun?.();
      let input: Partial<HarnessGraphState> = { inputs: this.state.inputs };
      let final: HarnessGraphState;

      // One graph invocation per pass; a rerun request aborts the pass and starts the next one.
      for (;;) {
        if (this.#pendingRerun) {
          input = this.#startRerun();
        }
        this.#sharedContext = await this.#sharedState();
        this.#pass = new AbortController();
        try {
          final = await this.graph.invoke(input, {
            signal:         AbortSignal.any([this.signal, this.#pass.signal]),
            recursionLimit: this.#builder.recursionLimit,
            configurable:   { thread_id: this.state.reruns?.length ? `${ this.state.id }:${ this.state.reruns.length }` : this.state.id }
          }) as HarnessGraphState;
        } catch (err) {
          if (this.#pendingRerun && !this.signal.aborted) {
            continue;
          }
          throw err;
        }
        if (this.#pendingRerun && !this.signal.aborted) {
          continue;
        }
        break;
      }
      this.#pass = null;

      if (this.signal.aborted) {
        throw this.signal.reason;
      }
      if (final.verdict === 'exhausted') {
        throw new StepError(`"${ this.#config.loop?.from }" still not passing after ${ maxIterations } iteration(s)`);
      }
      // Never report success for a graph that stopped early (e.g. a join that never fired).
      const notRun = Object.values(this.state.steps).filter((s) => s.status !== 'done' && s.status !== 'skipped').map((s) => s.id);

      if (notRun.length) {
        throw new StepError(`pipeline stopped before step(s) ${ notRun.join(', ') } ran`);
      }
      if (this.#config.loop && final.verdict !== 'pass') {
        throw new StepError(`pipeline ended without a "${ this.#config.loop.from }" verdict`);
      }
      this.#endPipeline();
    } catch (err) {
      this.#endPipeline(this.signal.aborted ? this.signal.reason : err);
    } finally {
      runTimer.clear();
    }
    if (this.state.outcome?.status === 'cancelled') {
      await this.#cancelSubRuns();
    }
    try {
      await this.#runBuiltins();
    } finally {
      clearInterval(cancelPoll);
      this.#finish();
    }
    await this.#lifecycle.afterRun?.(this.state).catch(() => {});

    return this.state;
  }

  /**
   * Runs the built-in steps (the harness's builtins/ folder) of the `after` phase once the pipeline has ended, while the
   * run is still `running` – before afterRun, which may remove the run's checkout. Each is an agent like a configuration's (SKILL.md, output contract),
   * run with the run's runner, given the run's material. A step with `state` gets its document from the state store in
   * its folder of the run, edits it in place, and the engine saves it when the agent succeeds (StateStore.check guards
   * the update). Built-in steps are shown on the run like steps, but never change its result.
   */
  async #runBuiltins(): Promise<void> {
    const pass = this.#passNo || undefined;
    const stop = this.#builtinsStop.signal;

    for (const step of this.#builtins.steps.filter((s) => s.phase === 'after')) {
      const agent = this.#builtins.catalog.get(step.agent);
      const base = Orchestrator.fileBase(step.id, pass, 1);
      const artifactPath = this.#store.path('artifacts', `${ base }.json`);
      const markdownPath = this.#store.path('artifacts', `${ base }.md`);
      const log = (text: string) => {
        this.#store.appendLog(`${ base }.log`, text.endsWith('\n') ? text : `${ text }\n`);
        this.#emit('step.log', {
          step:      step.id,
          iteration: 1,
          text:      text.slice(0, 4000)
        });
      };
      const finish = (status: 'done' | 'skipped' | 'failed' | 'cancelled', text: string) => {
        const ok = status === 'done' || status === 'skipped';
        const artifact = fs.existsSync(artifactPath) ? `artifacts/${ base }.json` : undefined;
        const st = this.state.builtins![step.id];

        st.history.push({
          pass,
          iteration: 1,
          status,
          ...(ok ? { summary: text } : { error: text }),
          artifact
        });
        Object.assign(st, {
          status,
          summary:    ok ? text : undefined,
          error:      ok ? undefined : text,
          artifact,
          finishedAt: new Date().toISOString()
        });
        this.#persist();
        this.#emit(status === 'done' ? 'step.completed' : status === 'skipped' ? 'step.skipped' : 'step.failed', {
          step:      step.id,
          iteration: 1,
          ...(ok ? { summary: text } : { error: text })
        });
      };
      // A disabled built-in is skipped like any step: its agent does not start, no LLM is called.
      const skip = this.state.builtins![step.id].disabled ? 'disabled for this run' : this.state.outcome?.status === 'cancelled' || stop.aborted ? 'the run was cancelled' : null;

      if (skip) {
        finish('skipped', skip);
        continue;
      }
      Object.assign(this.state.builtins![step.id], {
        status:     'running',
        pass,
        iteration:  1,
        attempts:   1,
        startedAt:  new Date().toISOString(),
        finishedAt: undefined,
        summary:    undefined,
        error:      undefined
      });
      this.#persist();
      this.#emit('step.started', {
        step:      step.id,
        agent:     step.agent,
        iteration: 1,
        builtin:   true
      });
      const lock = step.state ? this.#stateStore.lock(step.id, step.state) : Promise.resolve(() => {});

      try {
        // Another run may hold it for minutes: a cancel does not wait for that.
        await Promise.race([lock, new Promise((_, reject) => stop.addEventListener('abort', () => reject(stop.reason as Error), { once: true }))]);
        const statePath = step.state ? this.#store.path('builtins', step.id, step.state) : '';
        const previous = step.state ? await this.#stateStore.read(step.id, step.state) : '';

        if (statePath) {
          fs.mkdirSync(path.dirname(statePath), { recursive: true });
          fs.writeFileSync(statePath, previous);
        }
        const prompt = [
          `# Rancher Harness · ${ agent.title } (built-in step \`${ step.id }\`, run \`${ this.state.id }\`)`, '',
          'You are a built-in agent of the Rancher Harness engine, run after the pipeline. Work autonomously: nobody will answer questions.',
          this.#workingDirectory(),
          `- Run directory (artifacts, prompts, logs): \`${ this.#store.dir }\``, '',
          this.#runMaterial(),
          ...ChatLog.toldTo(this.#store.dir, step.agent, '##'),
          ...(statePath ? [
            '## Your state document', '',
            `\`${ statePath }\` – kept across runs: ${ previous.trim() ? 'it holds what you kept so far' : 'it is empty, this is the first time' }. Update it in place;`,
            `it is saved when you finish${ step.shares ? ', and every step of the next runs gets it in its prompt' : '' }. Keep it under ${ MAX_STATE_BYTES / 1024 } KB;`,
            'an existing document must never be emptied.', ''
          ] : []),
          '## Skill', '', agent.skill, '',
          '## Output contract (mandatory)', '',
          `1. Write valid JSON to \`${ artifactPath }\`. Required fields: ${ agent.output.required.map((f) => `\`${ f }\``).join(', ') }.`,
          `2. Write a short human-readable report to \`${ markdownPath }\`.`
        ].join('\n');
        const promptFile = this.#store.path('prompts', `${ base }.md`);

        fs.rmSync(artifactPath, { force: true });
        fs.writeFileSync(promptFile, prompt);
        await this.#runner.execute({
          step:      {
            id:    step.id,
            agent: step.agent
          },
          agent,
          prompt,
          promptFile,
          artifactPath,
          markdownPath,
          inputs:    this.state.inputs,
          context:   [],
          feedback:  null,
          iteration: 1,
          attempt:   1,
          cwd:       this.#checkoutPath,
          runDir:    this.#store.dir,
          toolsDir:  Orchestrator.toolsDir(this.#config),
          signal:    AbortSignal.any([stop, AbortSignal.timeout(Math.min(this.limits.stepTimeoutSec, 900) * 1000)]),
          log
        });
        stop.throwIfAborted();
        const artifact = Orchestrator.readArtifact(artifactPath);
        const missing = agent.output.required.filter((f) => !(f in artifact));

        if (missing.length) {
          throw new StepError(`artifact is missing required field(s): ${ missing.join(', ') }`);
        }
        if (artifact.status && Orchestrator.FAILURE_STATUSES.includes(artifact.status)) {
          throw new StepError(`${ agent.title } reported "${ artifact.status }": ${ artifact.reason || artifact.summary || '' }`);
        }
        let summary = artifact.summary || 'done';

        if (statePath) {
          const next = fs.readFileSync(statePath, 'utf8');

          if (next !== previous) {
            await this.#stateStore.write(step.id, step.state!, next);
            log(`Saved ${ step.state } (${ Buffer.byteLength(next) } bytes) to ${ this.#stateStore.backend.location }.`);
          } else {
            summary = `${ summary } (${ step.state } unchanged)`;
          }
        }
        finish('done', summary);
      } catch (err) {
        finish(stop.aborted ? 'cancelled' : 'failed', errorMessage(stop.aborted ? stop.reason : err));
      } finally {
        void lock.then((release) => release());
      }
    }
  }

  /** What an `after` built-in agent works on: the run – its inputs, the user's prompts, every step and its iterations. */
  #runMaterial(): string {
    const { state, store, config } = {
      state:  this.state,
      store:  this.#store,
      config: this.#config
    };
    const first = state.reruns?.length ? state.reruns[0].previousPrompt : state.inputs.notes;
    const prompts = [
      `- Initial prompt: ${ first?.trim() ? first.trim() : '(none)' }`,
      ...(state.reruns || []).map((r) => `- Rerun ${ r.pass }, from the \`${ r.from }\` step (${ r.steps.join(', ') } ran again): ${ r.prompt?.trim() || '(same prompt)' }`)
    ];
    const repo = config.checkout?.repo;
    const steps = Object.values(state.steps).map((st) => [
      `### ${ st.title } (\`${ st.id }\`): ${ st.status }${ st.disabled ? ' (turned off)' : '' }${ st.summary || st.error ? ` – ${ st.summary || st.error }` : '' }`,
      ...st.history.map((h) => `- ${ h.pass ? `rerun ${ h.pass }, ` : '' }iteration ${ h.iteration }: ${ h.result || h.status }${ h.summary ? ` – ${ h.summary }` : '' }${ h.artifact ? ` (\`${ store.path(h.artifact) }\`)` : '' }`)
    ].join('\n'));
    const loop = config.loop ? `The pipeline loops \`${ config.loop.to }\` ⇄ \`${ config.loop.from }\` until \`${ config.loop.from }\` reports \`${ config.loop.until.field }: ${ config.loop.until.equals }\` (or is skipped); its \`${ config.loop.feedbackField }\` go back to \`${ config.loop.to }\`.` : '';

    return [
      '## The run', '',
      `- Pipeline: \`${ config.name }\`${ repo ? `, working in a checkout of \`${ repo }\`` : '' }`,
      `- Status: **${ state.outcome?.status }**${ state.outcome?.error ? ` – ${ state.outcome.error }` : '' }`,
      ...(loop ? [`- ${ loop }`] : []), '',
      '### Task inputs', Orchestrator.fence(state.inputs), '',
      '### Prompts of the user', '', ...prompts, '',
      ...this.#answers('###'),
      '### Steps (artifacts are JSON files you can read)', '', ...steps, ''
    ].join('\n');
  }

  /** Moves the Markdown headings of a document one level down (`##` → `###`, outside code fences), to nest it in a prompt section. */
  static nestHeadings(doc: string): string {
    let fenced = false;

    return doc.split('\n').map((line) => {
      if (/^\s*(```|~~~)/.test(line)) {
        fenced = !fenced;
      }

      return !fenced && /^#{1,5} /.test(line) ? `#${ line }` : line;
    }).join('\n');
  }

  /** The state documents the enabled built-in steps share with the pipeline's steps (`shares: steps`). */
  async #sharedState(): Promise<string> {
    const parts: string[] = [];

    for (const step of this.#builtins.steps) {
      if (step.shares !== 'steps' || !step.state || this.state.builtins?.[step.id]?.disabled) {
        continue;
      }
      const doc = (await this.#stateStore.read(step.id, step.state).catch(() => '')).trim();

      if (doc) {
        parts.push(`## ${ this.#builtins.catalog.get(step.agent).title } (\`${ step.state }\`, shared by the built-in \`${ step.id }\` step)`, '');
        if (step.shareNote) {
          parts.push(step.shareNote, '');
        }
        parts.push(Orchestrator.nestHeadings(doc), '');
      }
    }

    return parts.join('\n');
  }

  /** The card of a built-in step on a new run (pending until the pipeline ends). */
  static builtinState(step: BuiltinStepConfig, agent: Agent): StepState {
    return {
      id:           step.id,
      agent:        agent.name,
      title:        agent.title,
      icon:         agent.rancherIcon || 'gear',
      description:  agent.description,
      dependsOn:    [],
      optional:     true,
      rerunEnabled: false,
      builtin:      true,
      status:       'pending',
      attempts:     0,
      iteration:    0,
      history:      []
    };
  }

  /** Marks the run as running. Called by run(), or by an external driver such as LangGraph Studio. */
  begin(): void {
    const resumed = this.state.status !== 'pending';

    Object.assign(this.state, {
      status:     'running',
      startedAt:  this.state.startedAt || new Date().toISOString(),
      finishedAt: undefined,
      error:      undefined
    });
    this.#persist();
    if (!resumed) {
      this.#emit('run.started', {
        inputs: this.state.inputs,
        runner: this.state.runner
      });
    }
  }

  /** Applies the pending rerun to the run state and returns the graph input of the new pass. */
  #startRerun(): Partial<HarnessGraphState> {
    const {
      step: from, prompt, attachments, interruptMode, answerTimeoutSec
    } = this.#pendingRerun!;
    const { steps, loop } = this.#config;
    const states = this.state.steps;
    const hasResult = (id: string) => (states[id].status === 'done' || states[id].status === 'skipped') && !!states[id].artifact;
    const rerun = new Set([...downstream(steps, from), ...steps.filter((s) => !hasResult(s.id)).map((s) => s.id)]);
    const keep = steps.map((s) => s.id).filter((id) => !rerun.has(id));
    const outputs: Record<string, Artifact> = {};
    const statuses: Record<string, 'done' | 'skipped'> = {};

    this.#pendingRerun = null;
    if (interruptMode !== undefined) {
      this.state.interruptMode = interruptMode;
      this.state.answerTimeoutSec = answerTimeoutSec;
    }
    for (const id of keep) {
      outputs[id] = Orchestrator.readArtifact(this.#store.path(states[id].artifact!));
      statuses[id] = states[id].status as 'done' | 'skipped';
    }
    const previousPrompt = this.state.inputs.notes;

    if (prompt !== undefined) {
      const { notes: _previous, ...rest } = this.state.inputs;

      this.state.inputs = prompt.trim() ? {
        ...rest,
        notes: prompt.trim()
      } : rest;
    }
    if (attachments?.length) {
      this.state.attachments = [...this.state.attachments || [], ...attachments];
    }
    for (const id of rerun) {
      Object.assign(states[id], {
        status:     'pending',
        attempts:   0,
        summary:    undefined,
        error:      undefined,
        warnings:   undefined,
        finishedAt: undefined
      });
    }
    // The built-in steps run again after this pass.
    for (const st of Object.values(this.state.builtins || {})) {
      Object.assign(st, {
        status:     'pending',
        summary:    undefined,
        error:      undefined,
        startedAt:  undefined,
        finishedAt: undefined
      });
    }

    // Restarting the loop target keeps the loop's last feedback for it.
    let feedback: Feedback | null = null;
    const last = loop && from === loop.to && states[loop.from].artifact ? Orchestrator.readArtifact(this.#store.path(states[loop.from].artifact!)) : null;

    if (loop && last && last[loop.until.field] !== loop.until.equals) {
      const items = last[loop.feedbackField];

      feedback = {
        fromStep:  loop.from,
        iteration: states[loop.from].iteration,
        summary:   last.summary,
        items:     Array.isArray(items) ? items : []
      };
    }

    // A rerun is a fresh pass: iterations restart at 1, and its files are told apart by the rerun number.
    this.state.reruns = [...this.state.reruns || [], {
      at:     new Date().toISOString(),
      from,
      pass:   (this.state.reruns?.length || 0) + 1,
      steps:  [...rerun],
      prompt: this.state.inputs.notes,
      previousPrompt
    }];
    this.state.iteration = 1;
    this.#persist();
    this.#emit('run.rerun', {
      step:   from,
      steps:  [...rerun],
      prompt: this.state.inputs.notes
    });

    return {
      inputs:    this.state.inputs,
      outputs,
      statuses,
      iteration: 1,
      reuse:     keep,
      feedback,
      verdict:   null
    };
  }

  /** Ends the run, for an external driver (LangGraph Studio): run() has the built-in steps in between. */
  end(error?: unknown): void {
    this.#endPipeline(error);
    this.#finish();
  }

  /** The pipeline has ended: passed without `error`, cancelled for CancelledError, failed otherwise. */
  #endPipeline(error?: unknown): void {
    this.#closeQuestions();
    if (error === undefined) {
      return this.#setOutcome({ status: 'passed' });
    }
    // Steps still running were stopped by the run ending; the step that failed it has already been marked failed.
    const reason = error instanceof CancelledError ? errorMessage(error) : `stopped because the run failed: ${ errorMessage(error) }`;

    for (const st of Object.values(this.state.steps)) {
      if (st.status === 'running') {
        Object.assign(st, {
          status:     'cancelled',
          error:      reason,
          finishedAt: new Date().toISOString()
        });
      }
    }
    this.#setOutcome({
      status: error instanceof CancelledError ? 'cancelled' : 'failed',
      error:  errorMessage(error)
    });
  }

  #workingDirectory(): string {
    const { repo } = this.#config.checkout || {};
    const what = !this.#config.checkout ? ', a folder of this run: what you clone goes there' : repo ? `, a checkout of \`${ repo }\`` : '';

    return `- Your working directory: \`${ this.#checkoutPath }\`${ what }`;
  }

  /** The run inputs without the texts: these may be long, and have a section of their own in the prompt. */
  #shortInputs(): Partial<RunInputs> {
    const texts = ['notes', ...(this.#config.inputs || []).filter((d) => d.type === 'text').map((d) => d.key)];

    return Object.fromEntries(Object.entries(this.state.inputs).filter(([k]) => !texts.includes(k)));
  }

  buildPrompt(step: StepConfig, ctx: { iteration: number; context: UpstreamContext[]; feedback: Feedback | null; artifactPath: string; markdownPath: string }): string {
    const a = this.#agents[step.id];
    const parts = [
      `# Rancher Harness · ${ a.title } (step \`${ step.id }\`, iteration ${ ctx.iteration }/${ this.limits.maxIterations })`, '',
      'You are one agent in a multi-agent pipeline coordinated by the Rancher Harness orchestrator.',
      this.#answerer ? `${ this.#answerer === 'user' ? 'The user follows this run' : 'The harness that started this run follows it' } and wants to be asked about what is not settled: see "Asking". Do the rest on your own.` : 'Work autonomously: nobody will answer questions. Record open questions in your output instead.', '',
      ...(a.type === 'harness' && ['agents', 'all'].includes(this.state.interruptMode || '') ? ['The agents of the run you start may ask questions, when your skill says how to answer them.', ''] : []),
      this.#workingDirectory(),
      `- Run directory: \`${ this.#store.dir }\``, '',
      '## Task inputs', Orchestrator.fence(this.#shortInputs()), ''
    ];
    const tools = Orchestrator.bundledTools(this.#config, a.tools);

    if (tools.length) {
      parts.push('## Bundled tools (run `.ts` and `.mjs` ones with `node <path>`, `.sh` ones with `bash <path>`)', '', ...tools.map((t) => `- \`${ t.name }\`: \`${ t.path }\``), '');
    }
    const { notes } = this.state.inputs;

    if (notes) {
      parts.push('## Developer prompt – follow it; it takes precedence over older instructions in upstream artifacts', '', notes, '');
    }
    if (this.state.attachments?.length) {
      const formatSize = (n: number) => (n >= 1024 * 1024 ? `${ (n / 1024 / 1024).toFixed(1) } MB` : n >= 1024 ? `${ Math.round(n / 1024) } KB` : `${ n } B`);

      parts.push(
        '## Attached files', '',
        'The developer attached these files to the prompt (stored in the run directory; read them as needed):', '',
        ...this.state.attachments.map((f) => `- \`${ f.name }\` (${ f.type ? `${ f.type }, ` : '' }${ formatSize(f.size) }): \`${ this.#store.path(f.path) }\``), ''
      );
    }
    parts.push(...this.#answers('##'), ...ChatLog.toldTo(this.#store.dir, step.agent, '##'));
    for (const d of this.#config.inputs || []) {
      const value = this.state.inputs[d.key];

      if (!value?.length) {
        continue;
      }
      parts.push(`## Run input: ${ d.label } (\`${ d.key }\`)`, '', ...(Array.isArray(value) ? value.map((v) => `- ${ v }`) : [value]), '');
    }

    if (this.#sharedContext) {
      parts.push(this.#sharedContext);
    }

    if (ctx.context.length) {
      parts.push('## Upstream artifacts', '');
      for (const c of ctx.context) {
        parts.push(`### ${ c.title } (\`${ c.step }\`, ${ c.status })`, Orchestrator.fence(c.artifact), '');
      }
    }
    if (ctx.feedback) {
      parts.push(`## Feedback from \`${ ctx.feedback.fromStep }\` (iteration ${ ctx.feedback.iteration }) – fix these first`, Orchestrator.fence(ctx.feedback), '');
    }

    parts.push(
      '## Skill', '', a.skill, '',
      ...(this.#answerer ? Orchestrator.asking(this.#answerer) : []),
      '## Output contract (mandatory)', '',
      ...(this.#answerer ? ['First go through what is still open or assumed in your work, and ask about each point that would change the result.', ''] : []),
      `1. Write valid JSON to \`${ ctx.artifactPath }\`. Required fields: ${ a.output.required.map((f) => `\`${ f }\``).join(', ') }.`,
      ...Object.entries(a.output.nonEmptyUnless || {}).map(([field, reason]) => `   \`${ field }\` must be a non-empty array, unless \`${ reason }\` explains why it is empty.`),
      '   Use `"status": "skipped"` with a `"reason"` when this step does not apply.',
      '   Use `"status": "blocked"` with a `"reason"` when it applies but you cannot do it (no access, missing credentials or tools,',
      '   missing input) – never report `done` with partial or invented results. A blocked step stops the run for a human to fix.',
      '   When you could still do it, but a source it needed could not be read (no access, an error, not found), report `done`',
      '   and list that source: `"unread": ["<what> – <why>"]`. The user sees it as a warning. Nothing to list: leave it out.',
      '   Only sources your own task needs count: links or resources your skill does not ask you to read are not yours',
      '   to open, and not a reason to report `blocked`, `unread` or a gap.',
      '   What the upstream artifacts already contain is your source for it: do not fetch it again (e.g. when the task',
      '   inputs name an issue that an upstream step read, read it through that artifact, not by fetching it).',
      `2. Write a short human-readable report to \`${ ctx.markdownPath }\`.`,
      'The orchestrator only reads these files. Your chat output is logged, not parsed.'
    );

    return parts.join('\n');
  }

  // ── questions to the user ─────────────────────────────────────────────────

  /** How an agent asks: told to every agent of a run in interrupt mode. */
  static asking(answerer: 'user' | 'caller'): string[] {
    const user = answerer === 'user';

    return [
      '## Asking', '',
      user ? 'You can ask the user.' : 'You can ask the harness that started this run: it knows the work this run is a part of, and can ask those who do the other parts. Where your skill says to ask the user, ask it.',
      'Ask when something is not settled and the answer would change your result or what the next steps do. Do not guess,',
      'leave it out, or only write it down – also where your skill says to flag it or to record an open question. For example:', '',
      '- the task can be read in more than one way, or does not say what should happen in a case you found;',
      '- you are about to leave something out, or to add something, that others may see differently;',
      '- there are real alternatives with different consequences, or work that overlaps (e.g. an open pull request);',
      '- an upstream artifact left a question open that your work depends on, and it is not answered above;',
      '- you would report `blocked` for something they can tell you.', '',
      'Ask as soon as you know enough to ask well, before you build on a guess:', '',
      '```bash',
      `node ${ path.join(HARNESS_HOME, 'tools', 'ask-user.ts') } ask --option "<answer>" --option "<other answer>" <<'EOF'`,
      '<the question>',
      'EOF',
      '```', '',
      '- It blocks until they answer – maybe for a long time, which does not count against your time limit – and prints the',
      '  answer. Run it in the foreground with the longest timeout your shell tool allows; when it ends or is cut off',
      '  without an answer, run the `wait` command it printed. Never go on without the answer.',
      '- They only see the question: say in a few sentences what you found, what you need and why it matters. One question',
      '  at a time; put doubts that belong together in one, and ask what matters most first. `--option` is for clear alternatives (they can always answer something else); leave it out otherwise.',
      '- Do not ask what your inputs, the code or your sources can tell you, what was already answered, or for',
      '  permission to do your task. Never ask for passwords or tokens: answers are stored with the run.',
      '- Say in your output what they decided. An open question belongs there only when its answer changes nothing in this run,',
      '  or when it was left to you: then say what you chose.', ''
    ];
  }

  get #answerer(): 'user' | 'caller' | null {
    return answererOf(this.state);
  }

  /** What was answered so far in this run, for the prompts: a decision taken once holds for every step. */
  #answers(heading: string): string[] {
    const answered = (this.state.questions || []).filter((q) => q.status === 'answered');

    return answered.length ? [
      `${ heading } What was answered during this run`, '',
      ...answered.flatMap((q) => [`- **${ this.state.steps[q.step]?.title || q.step } asked:** ${ q.question.replace(/\n/g, '\n  ') }`, `  **Answer:** ${ q.answer!.replace(/\n/g, '\n  ') }`, ...ChatLog.files(this.#store.dir, q).map((f) => `  - ${ f }`)]), ''
    ] : [];
  }

  /**
   * Takes the questions the running agents filed and the answers given to them into the run state, and stops the clocks
   * of whatever waits for an answer. Polled while the run executes: any process may write either file.
   */
  #syncQuestions(): void {
    if (!this.#answerer) {
      return;
    }
    const known = this.state.questions ||= [];
    const news = this.#questions.ids().filter((id) => !known.some((q) => q.id === id)).map((id) => this.#questions.get(id)).filter((q) => q !== null)
      .sort((a, b) => a.at.localeCompare(b.at));
    let changed = false;

    for (const {
      id, asker, question, options
    } of news) {
      const by = this.#askers.get(asker);

      if (!by) {
        continue;
      }
      changed = true;
      known.push({
        id,
        step:      by.step,
        pass:      by.pass,
        iteration: by.iteration,
        question,
        options,
        status:    'open',
        // Not the agent's own time: a caller following the run may already have news later than that (RunResult.progress).
        askedAt:   new Date(Math.max(Date.now(), ...known.map((q) => Date.parse(q.askedAt) + 1))).toISOString()
      });
      this.#emit('step.question', {
        step: by.step,
        question,
        id
      });
    }
    const { answerTimeoutSec } = this.state;

    for (const q of known.filter((k) => k.status === 'open')) {
      if (answerTimeoutSec && Date.now() - Date.parse(q.askedAt) > answerTimeoutSec * 1000) {
        this.#questions.answer(q.id, {
          dismissed: true,
          expired:   true
        });
      }
      const reply = this.#questions.reply(q.id);

      if (!reply) {
        continue;
      }
      changed = true;
      Object.assign(q, {
        status:     reply.dismissed ? 'dismissed' : 'answered',
        answer:     reply.answer,
        ...(reply.attachments ? { attachments: reply.attachments } : {}),
        ...(reply.expired ? { expired: true } : {}),
        answeredAt: reply.at
      });
      this.#emit('step.answer', {
        step:   q.step,
        id:     q.id,
        answer: reply.expired ? '(no answer in time: left to the agent)' : reply.dismissed ? '(left to the agent)' : reply.answer
      });
    }
    if (changed) {
      this.#persist();
      this.#pauseClocks();
    }
  }

  #pauseClocks(): void {
    const open = (this.state.questions || []).filter((q) => q.status === 'open');

    this.#runTimer?.set(open.length > 0);
    for (const {
      step, pass, iteration, timer
    } of this.#askers.values()) {
      timer.set(open.some((q) => q.step === step && q.pass === pass && q.iteration === iteration));
    }
  }

  /** Nobody waits for these answers any more. */
  #closeQuestions(which: (q: RunQuestion) => boolean = () => true): void {
    const open = (this.state.questions || []).filter((q) => q.status === 'open' && which(q));

    for (const q of open) {
      q.status = 'closed';
    }
    if (open.length) {
      this.#persist();
      this.#pauseClocks();
    }
  }

  // ── GraphHooks (called from LangGraph nodes) ──────────────────────────────

  async executeStep(step: StepConfig, graphState: HarnessGraphState, passSignal?: AbortSignal): Promise<Artifact> {
    const agent = this.#agents[step.id];
    const st = this.state.steps[step.id];
    const { iteration } = graphState;
    const pass = this.#passNo;
    const base = Orchestrator.fileBase(step.id, pass, iteration);
    const artifactPath = this.#store.path('artifacts', `${ base }.json`);
    const markdownPath = this.#store.path('artifacts', `${ base }.md`);
    const promptFile = this.#store.path('prompts', `${ base }.md`);
    const feedback = this.#config.loop?.to === step.id ? graphState.feedback : null;
    const context: UpstreamContext[] = (step.dependsOn || [])
      .filter((d) => graphState.outputs[d])
      .map((d) => ({
        step:     d,
        title:    this.state.steps[d].title,
        status:   graphState.statuses[d],
        artifact: graphState.outputs[d]
      }));

    if (st.disabled) {
      const artifact: Artifact = {
        status:   'skipped',
        disabled: true,
        summary:  `${ st.title } is disabled for this run`,
        reason:   'disabled for this run'
      };

      this.#completeStep(step, iteration, 'skipped', artifact, artifact.summary);

      return artifact;
    }
    // LangGraph's retryPolicy re-enters this method; a running step in the same iteration is a retry.
    const attempt = st.status === 'running' && st.iteration === iteration && (st.pass || 0) === pass ? st.attempts + 1 : 1;

    if (attempt === 1) {
      this.#setStep(step.id, {
        status:     'running',
        pass:       pass || undefined,
        iteration,
        attempts:   1,
        startedAt:  new Date().toISOString(),
        finishedAt: undefined,
        summary:    undefined,
        error:      undefined,
        warnings:   undefined
      });
      this.#emit('step.started', {
        step:  step.id,
        agent: step.agent
      });
    } else {
      this.#setStep(step.id, { attempts: attempt });
      this.#emit('step.retry', {
        step: step.id,
        attempt
      });
    }

    fs.rmSync(artifactPath, { force: true });
    const prompt = this.buildPrompt(step, {
      iteration,
      context,
      feedback,
      artifactPath,
      markdownPath
    });

    fs.writeFileSync(promptFile, prompt);

    const { stepTimeoutSec } = this.limits;
    const timeout = new AbortController();
    const timer = new PausableTimer(stepTimeoutSec * 1000, () => timeout.abort(new StepTimeout(`step timeout after ${ stepTimeoutSec }s`)));
    const signal = AbortSignal.any([...(passSignal ? [passSignal] : []), timeout.signal]);
    const asker = `${ base }#${ attempt }`;

    this.#askers.set(asker, {
      step: step.id,
      pass: pass || undefined,
      iteration,
      timer
    });
    try {
      const work = this.#runner.execute({
        step,
        agent,
        prompt,
        promptFile,
        artifactPath,
        markdownPath,
        inputs:   this.state.inputs,
        context,
        feedback,
        iteration,
        attempt,
        cwd:      this.#checkoutPath,
        runDir:   this.#store.dir,
        toolsDir: Orchestrator.toolsDir(this.#config),
        ...(this.#answerer ? {
          questions: {
            dir: this.#questions.dir,
            asker
          }
        } : {}),
        signal,
        log:      (text) => {
          this.#store.appendLog(`${ base }.log`, text.endsWith('\n') ? text : `${ text }\n`);
          // Tagged with this attempt's pass/iteration: an interrupted agent may still print while the next attempt runs.
          this.#emit('step.log', {
            step: step.id,
            pass: pass || undefined,
            iteration,
            text: text.slice(0, 4000)
          });
        }
      });

      // An agent that ignores the abort does not hold the step back.
      await Promise.race([work, new Promise((_, reject) => {
        if (signal.aborted) {
          reject(signal.reason);
        }
        signal.addEventListener('abort', () => reject(signal.reason), { once: true });
      })]);
      this.#syncQuestions();
      if (signal.aborted) {
        throw signal.reason;
      }

      const artifact = Orchestrator.readArtifact(artifactPath);

      if (artifact.status && Orchestrator.FAILURE_STATUSES.includes(artifact.status)) {
        const why = [artifact.summary, artifact.reason].filter(Boolean).join(' – ');

        throw new AgentFailure(artifact.status, `${ agent.title } reported "${ artifact.status }"${ why ? `: ${ why }` : '' }`);
      }
      if (artifact.status !== 'skipped') {
        const missing = agent.output.required.filter((f) => !(f in artifact));

        if (missing.length) {
          throw new StepError(`artifact is missing required field(s): ${ missing.join(', ') }`);
        }
        for (const [field, reason] of Object.entries(agent.output.nonEmptyUnless || {})) {
          const value = artifact[field];
          const justified = typeof artifact[reason] === 'string' && artifact[reason].trim() !== '';

          if (!(Array.isArray(value) && value.length) && !justified) {
            throw new StepError(`artifact field "${ field }" must be a non-empty array, or "${ reason }" must explain why it is empty`);
          }
        }
      }

      const warnings = artifact.status === 'skipped' ? [] : Orchestrator.unread(artifact);

      this.#completeStep(step, iteration, artifact.status === 'skipped' ? 'skipped' : 'done', artifact, artifact.summary || artifact.reason, warnings);

      return artifact;
    } catch (err) {
      const error = this.signal.aborted ? this.signal.reason : signal.aborted ? signal.reason : err;
      const message = errorMessage(error);

      // The rerun already reset this step and may have started its next attempt; this late exit must not touch its state.
      if (error instanceof RerunInterrupt) {
        this.#emit('step.interrupted', {
          step:   step.id,
          pass:   pass || undefined,
          iteration,
          reason: message
        });
        throw error;
      }

      this.#emit('step.error', {
        step:  step.id,
        attempt,
        error: message
      });
      const final = attempt > this.limits.retries || error instanceof CancelledError || (error instanceof AgentFailure && !error.retryable);

      if (final) {
        const status = error instanceof CancelledError ? 'cancelled' : 'failed';

        this.state.steps[step.id].history.push({
          pass:   pass || undefined,
          iteration,
          status,
          error:  message,
          result: error instanceof AgentFailure ? error.status : undefined
        });
        this.#setStep(step.id, {
          status,
          error:      message,
          finishedAt: new Date().toISOString()
        });
        if (status === 'failed' && (!step.optional || error instanceof AgentFailure)) {
          this.#emit('step.failed', {
            step:  step.id,
            error: message
          });
        }
      }
      throw error;
    } finally {
      timer.clear();
      this.#syncQuestions();
      this.#askers.delete(asker);
      this.#closeQuestions((q) => q.step === step.id && q.pass === (pass || undefined) && q.iteration === iteration);
    }
  }

  skipStep(step: StepConfig, error: Error): Artifact {
    const artifact: Artifact = {
      status:  'skipped',
      crashed: true,
      reason:  `optional step failed: ${ error.message }`
    };
    const iteration = this.state.steps[step.id].iteration || this.state.iteration;

    this.#completeStep(step, iteration, 'skipped', artifact, `skipped (optional): ${ error.message }`);

    return artifact;
  }

  startIteration(iteration: number, feedback: Feedback, resetSteps: string[]): void {
    this.state.iteration = iteration;
    for (const id of resetSteps) {
      this.#setStep(id, {
        status: 'pending',
        error:  undefined
      });
    }
    this.#emit('loop.iteration', {
      from: feedback.fromStep,
      to:   this.#config.loop?.to,
      feedback
    });
  }

  // ── persistence ───────────────────────────────────────────────────────────

  #persist(): void {
    this.#store.writeState(this.state);
  }

  #emit(type: string, data: Record<string, unknown> = {}): void {
    const event: RunEvent = {
      ts:        new Date().toISOString(),
      type,
      ...(this.#passNo ? { pass: this.#passNo } : {}),
      iteration: this.state.iteration,
      ...data
    };

    this.#store.appendEvent(event);
    this.emit('event', event);
  }

  #setStep(id: string, patch: Partial<StepState>): void {
    Object.assign(this.state.steps[id], patch);
    this.#persist();
  }

  async #cancelSubRuns(): Promise<void> {
    for (const { id, url, error } of await SubRuns.cancel(this.#store.dir)) {
      this.#emit(error ? 'subrun.error' : 'subrun.cancelled', { summary: error ? `run ${ id } of ${ url } was not cancelled and may still be running: ${ error }` : `asked ${ url } to cancel run ${ id }` });
    }
  }

  #setOutcome(outcome: RunState['outcome']): void {
    this.state.outcome = outcome;
    this.#persist();
  }

  /** The run has ended, with the outcome of its pipeline. */
  #finish(): void {
    const { status, error } = this.state.outcome!;

    Object.assign(this.state, {
      status,
      error,
      outcome:    undefined,
      finishedAt: new Date().toISOString()
    });
    this.state.summary = this.#summary();
    this.#persist();
    fs.writeFileSync(this.#store.path('SUMMARY.md'), this.state.summary);
    this.#emit('run.finished', {
      status,
      error
    });
  }

  #summary(): string {
    const s = this.state;
    const cell = (t = '') => t.replace(/\|/g, '\\|');
    const lines = [
      `# Rancher Harness run ${ s.id }`, '',
      `- Status: **${ s.status }**${ s.error ? ` – ${ s.error }` : '' }`,
      `- Iterations: ${ s.iteration } / ${ this.limits.maxIterations }${ s.reruns?.length ? ` (rerun ${ s.reruns.length }, from \`${ s.reruns.at(-1)!.from }\`)` : '' }`,
      `- Runner: ${ s.runner }${ s.model ? ` (model ${ s.model })` : '' }`,
      `- Inputs: ${ Object.entries(this.state.inputs).map(([k, v]) => `${ k }=${ v }`).join(', ') }`, '',
      '| Step | Agent | Status | Iteration | Summary |', '|---|---|---|---|---|',
      ...Object.values(s.steps).map((st) => `| ${ st.id } | ${ st.title } | ${ st.status } | ${ st.iteration } | ${ cell(st.summary || st.error) } |`)
    ];

    return `${ lines.join('\n') }\n`;
  }

  #completeStep(step: StepConfig, iteration: number, status: 'done' | 'skipped', artifact: Artifact, summary?: string, warnings: string[] = []): void {
    const pass = this.#passNo;
    const artifactRel = `artifacts/${ Orchestrator.fileBase(step.id, pass, iteration) }.json`;

    if (!fs.existsSync(this.#store.path(artifactRel))) {
      fs.writeFileSync(this.#store.path(artifactRel), JSON.stringify(artifact, null, 2));
    }
    const w = warnings.length ? warnings : undefined;
    // The step did its work, so the run goes on: it is the run of the other harness that failed.
    const result = this.#agents[step.id].type === 'harness' && artifact.result === 'failed' ? 'failed' : artifact.status;

    this.state.steps[step.id].history.push({
      pass:     pass || undefined,
      iteration,
      status,
      summary,
      artifact: artifactRel,
      result,
      warnings: w
    });
    this.#setStep(step.id, {
      status,
      summary,
      error:      undefined,
      artifact:   artifactRel,
      warnings:   w,
      finishedAt: new Date().toISOString()
    });
    if (w) {
      this.#emit('step.warning', {
        step:     step.id,
        warnings: w
      });
    }
    this.#emit(status === 'done' ? 'step.completed' : 'step.skipped', {
      step: step.id,
      summary,
      result
    });
  }

  /** What a `done` agent says it could not read (`unread`), shown as a warning on its card. */
  static unread({ unread }: Artifact): string[] {
    const list = Array.isArray(unread) ? unread : unread ? [unread] : [];

    return list.map((u) => (u && typeof u === 'object' ? Object.values(u).join(' – ') : String(u ?? '')).trim()).filter(Boolean);
  }

  /** The harness's bundled tools (`tools/`), shared by every configuration; a config may point `toolsDir` elsewhere. */
  static toolsDir(config: HarnessConfig): string {
    return config.toolsDir ? path.resolve(config.dir || process.cwd(), config.toolsDir) : path.join(HARNESS_HOME, 'tools');
  }

  /**
   * The entries of agent.json `tools` that are files of the config's tools folder or, failing that, of the harness's
   * `tools/` – a config adds its own tools to the harness's. Other entries are CLIs on the PATH (e.g. `git`).
   */
  static bundledTools(config: HarnessConfig, names: string[] = []): { name: string; path: string }[] {
    const dirs = [...new Set([Orchestrator.toolsDir(config), path.join(HARNESS_HOME, 'tools')])];
    const isFile = (p: string) => fs.existsSync(p) && fs.statSync(p).isFile();

    return names.flatMap((name) => {
      const found = dirs.map((dir) => path.join(dir, name)).find(isFile);

      return found ? [{
        name,
        path: found
      }] : [];
    });
  }

  /** Current rerun number (0 = original run). */
  get #passNo(): number {
    return this.state.reruns?.length || 0;
  }

  /** `<step>-<iteration>` for the original run, `<step>-r<pass>-<iteration>` for reruns (prompts, logs, artifacts). */
  static fileBase(step: string, pass: number | undefined, iteration: number): string {
    return pass ? `${ step }-r${ pass }-${ iteration }` : `${ step }-${ iteration }`;
  }

  static readArtifact(file: string): Artifact {
    if (!fs.existsSync(file)) {
      throw new StepError(`agent did not write its artifact ${ file }`);
    }
    try {
      return JSON.parse(fs.readFileSync(file, 'utf8')) as Artifact;
    } catch (e) {
      throw new StepError(`artifact ${ file } is not valid JSON: ${ (e as Error).message }`);
    }
  }

  #readOptionalArtifact(rel: string): Artifact | null {
    try {
      const file = this.#store.path(rel);

      return fs.existsSync(file) ? JSON.parse(fs.readFileSync(file, 'utf8')) as Artifact : null;
    } catch {
      return null;
    }
  }

  static fence(obj: unknown): string {
    return `\`\`\`json\n${ JSON.stringify(obj, null, 2) }\n\`\`\``;
  }
}
