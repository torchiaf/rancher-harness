import { Router } from 'express';
import { SettingsService } from '../../settings/SettingsService.ts';
import { StepSwitches } from '../../pipeline/StepSwitches.ts';
import { Workspaces } from '../../pipeline/Workspaces.ts';
import type { AgentCatalog } from '../../config/AgentCatalog.ts';
import { Builtins } from '../../config/Builtins.ts';
import { ConfigLoader } from '../../config/ConfigLoader.ts';
import type { HarnessConfig } from '../../types.ts';

/** GET /api/config – the pipeline, agents and run defaults (settings applied) for the dashboard. */
export class ConfigController {
  readonly router = Router();
  readonly #config: HarnessConfig;
  readonly #settings: SettingsService;
  readonly #catalog: AgentCatalog;
  readonly #builtins: Builtins;

  constructor(config: HarnessConfig, settings: SettingsService, catalog: AgentCatalog, builtins: Builtins = Builtins.default) {
    this.#config = config;
    this.#settings = settings;
    this.#catalog = catalog;
    this.#builtins = builtins;
    // A caller (e.g. an agent through MCP) gets a summary; the dashboard asks for view=full (skills, settings, tools…).
    this.router.get('/', (req, res) => {
      res.json(req.query.view === 'full' ? this.describe() : this.summary());
    });
  }

  /** What a caller needs to start a run: the steps, what each agent does, the run inputs and the defaults. */
  summary() {
    const {
      agents, workspaces: _w, interruptMode: _i, ...rest
    } = this.describe();

    return {
      ...rest,
      agents: agents.map(({
        name, title, description, builtin
      }) => ({
        name,
        title,
        description,
        ...(builtin ? { builtin } : {})
      }))
    };
  }

  describe() {
    const config = this.#config;
    // Re-read on every request so edits from the CLI or the settings page apply without a restart.
    const saved = this.#settings.load();
    const defaults = SettingsService.effectiveDefaults(config, saved);

    return {
      name:       config.name,
      url:        config.url || undefined,
      checkout:   config.checkout && {
        ...config.checkout,
        path: defaults.checkout
      },
      repos:      ConfigLoader.repos(config),
      runner:     defaults.runner,
      runners:    Object.keys(config.runners),
      limits:     {
        ...config.limits,
        maxIterations: defaults.maxIterations
      },
      // Whether agents may ask the user questions while they run; a run overrides it with `interruptMode`.
      interruptMode: defaults.interruptMode,
      steps:           config.steps,
      loop:            config.loop,
      inputs:          config.inputs || [],
      // Whether each step – the configuration's and the built-in ones – runs by default; a run overrides it with `enabled`.
      enabled:         StepSwitches.defaults(config, this.#catalog, SettingsService.agentEnv(saved)),
      // Each run gets its own checkout (no path to choose).
      workspaces:      !!Workspaces.fromEnv(),
      // The engine's built-in steps (builtins/), run by every pipeline; their agents are in `agents`, flagged `builtin`.
      builtins:        this.#builtins.steps,
      agents:          [...this.#catalog.list(), ...this.#builtins.agents()].map(({
        name, title, icon, rancherIcon, type, description, args, settings, mcp, tools, output, skill, builtin
      }) => ({
        name,
        title,
        icon,
        rancherIcon,
        type,
        description,
        args,
        settings,
        mcp,
        tools,
        output,
        skill,
        ...(builtin ? { builtin } : {})
      }))
    };
  }
}
