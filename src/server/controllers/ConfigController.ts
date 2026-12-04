import { Router } from 'express';
import { SettingsService } from '../../settings/SettingsService.ts';
import { StepSwitches } from '../../pipeline/StepSwitches.ts';
import { Workspaces } from '../../pipeline/Workspaces.ts';
import type { AgentCatalog } from '../../config/AgentCatalog.ts';
import type { HarnessConfig } from '../../types.ts';

/** GET /api/config – the pipeline, agents and run defaults (settings applied) for the dashboard. */
export class ConfigController {
  readonly router = Router();
  readonly #config: HarnessConfig;
  readonly #settings: SettingsService;
  readonly #catalog: AgentCatalog;

  constructor(config: HarnessConfig, settings: SettingsService, catalog: AgentCatalog) {
    this.#config = config;
    this.#settings = settings;
    this.#catalog = catalog;
    this.router.get('/', (_req, res) => {
      res.json(this.describe());
    });
  }

  describe() {
    const config = this.#config;
    // Re-read on every request so edits from the CLI or the settings page apply without a restart.
    const saved = this.#settings.load();
    const defaults = SettingsService.effectiveDefaults(config, saved);

    return {
      name:      config.name,
      target:    { ...config.target, path: defaults.target },
      runner:    defaults.runner,
      runners:   Object.keys(config.runners),
      limits:    { ...config.limits, maxIterations: defaults.maxIterations },
      steps:     config.steps,
      loop:      config.loop,
      inputs:    config.inputs || [],
      // Whether each step runs by default; a run overrides it with `enabled`.
      enabled:   StepSwitches.defaults(config, this.#catalog, SettingsService.agentEnv(saved)),
      // Each run gets its own checkout (no target path to choose).
      workspaces: !!Workspaces.fromEnv(),
      agents:    this.#catalog.list().map(({ name, title, icon, rancherIcon, description, args, settings, mcp, tools, output, skill }) => ({
        name, title, icon, rancherIcon, description, args, settings, mcp, tools, output, skill
      }))
    };
  }
}
