// LangGraph Studio / LangGraph API server entry point (see ../langgraph.json):
//   npx @langchain/langgraph-cli dev
// Studio invokes the graph itself; each Studio thread gets its own Orchestrator session, so its runs
// are persisted under .runs/studio-<thread> and show up in the Rancher Harness dashboard as well.
import './env.ts';
import fs from 'node:fs';
import path from 'node:path';
import type { LangGraphRunnableConfig } from '@langchain/langgraph';
import { ConfigLoader } from './config/ConfigLoader.ts';
import { AgentCatalog } from './config/AgentCatalog.ts';
import { HarnessGraphBuilder, type GraphHooks } from './pipeline/HarnessGraphBuilder.ts';
import { Orchestrator } from './pipeline/Orchestrator.ts';
import { Workspaces } from './pipeline/Workspaces.ts';
import { RunnerFactory } from './runners/RunnerFactory.ts';
import { SettingsService } from './settings/SettingsService.ts';
import { RunStore } from './storage/RunStore.ts';
import { DEFAULT_RUNS_DIR } from './paths.ts';
import type { HarnessConfig, RunInputs, Settings } from './types.ts';

/** Maps LangGraph threads to Orchestrator sessions and exposes them as graph hooks. */
export class StudioSessions {
  readonly config: HarnessConfig;
  readonly #catalog: AgentCatalog;
  readonly #settings: Settings;
  readonly #runnerName: string;
  readonly #runners: RunnerFactory;
  readonly #sessions = new Map<string, Orchestrator>();

  constructor(config: HarnessConfig, catalog: AgentCatalog, settings: Settings) {
    this.config = config;
    this.#catalog = catalog;
    this.#settings = settings;
    this.#runnerName = process.env.RANCHER_HARNESS_RUNNER || settings.defaultRunner || config.runner;
    this.#runners = new RunnerFactory(config);
  }

  /** Hooks for one invocation; LangGraph passes the thread in `cfg.configurable.thread_id`. */
  hooks(cfg: LangGraphRunnableConfig): GraphHooks {
    const { config } = this;

    return {
      executeStep: async(step, state, signal) => {
        const s = this.#session(cfg, step.id === config.steps[0].id ? state.inputs : undefined);

        try {
          return await s.executeStep(step, state, signal);
        } catch (err) {
          if (!step.optional && s.state.steps[step.id].status === 'failed') {
            s.end(err);
          }
          throw err;
        }
      },
      skipStep:       (step, error) => this.#session(cfg).skipStep(step, error),
      startIteration: (iteration, feedback, reset) => this.#session(cfg).startIteration(iteration, feedback, reset),
      onVerdict:      (verdict) => {
        const s = this.#session(cfg);

        s.end(verdict === 'pass' ? undefined : new Error(`"${ config.loop?.from }" still not passing after ${ s.limits.maxIterations } iteration(s)`));
      }
    };
  }

  static threadId(cfg: LangGraphRunnableConfig): string {
    return String(cfg.configurable?.thread_id || 'default').replace(/[^\w-]/g, '').slice(0, 64) || 'default';
  }

  #session(cfg: LangGraphRunnableConfig, inputs?: RunInputs): Orchestrator {
    const id = StudioSessions.threadId(cfg);
    let s = this.#sessions.get(id);

    // A finished session means Studio started a new run on the same thread.
    if (!s || (inputs && s.state.status !== 'running')) {
      const settings = this.#settings;

      const store = new RunStore(DEFAULT_RUNS_DIR, `studio-${ id }-${ Date.now().toString(36) }`);
      const { checkout } = SettingsService.effectiveDefaults(this.config, settings);
      const checkoutPath = checkout ? path.resolve(this.config.dir || '.', process.env.RANCHER_HARNESS_CHECKOUT || checkout) : Workspaces.emptyDir(store.dir);

      fs.mkdirSync(checkoutPath, { recursive: true });
      s = new Orchestrator({
        config:       this.config,
        store,
        runner:       this.#runners.create(this.#runnerName, settings),
        runnerName:   this.#runnerName,
        model:        settings.runners?.[this.#runnerName]?.model,
        inputs:       inputs || {},
        catalog:      this.#catalog,
        checkoutPath
      });
      s.begin();
      this.#sessions.set(id, s);
    }

    return s;
  }
}

const catalog = new AgentCatalog();
const config = new ConfigLoader(catalog).load();
const sessions = new StudioSessions(config, catalog, new SettingsService().load());
const limits = {
  ...Orchestrator.DEFAULT_LIMITS,
  ...config.limits
};

export const graph = new HarnessGraphBuilder(config, limits).build((cfg) => sessions.hooks(cfg)).compile({ name: 'rancher-harness' });
