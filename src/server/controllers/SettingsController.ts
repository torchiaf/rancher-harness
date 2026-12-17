import { Router } from 'express';
import { SettingsService } from '../../settings/SettingsService.ts';
import { HttpError } from '../HttpError.ts';
import type { ConnectionTester } from '../../runners/ConnectionTester.ts';
import type { EnvField, HarnessConfig, SettingsUpdate } from '../../types.ts';

/**
 * GET  /api/settings        secret-safe view of harness.settings.json
 * PUT  /api/settings        merge an update (secrets: string = set, null = remove, absent = keep)
 * POST /api/settings/test   { runner, live } – check the agent CLI, credentials and model
 */
export class SettingsController {
  readonly router = Router();
  readonly #config: HarnessConfig;
  readonly #settings: SettingsService;
  readonly #connections: ConnectionTester;
  readonly #fields: () => EnvField[];

  /** `fields`: settings declared by agents and MCP servers (AgentScope.fields), re-read on every request. */
  constructor(config: HarnessConfig, settings: SettingsService, connections: ConnectionTester, fields: () => EnvField[] = () => []) {
    this.#config = config;
    this.#settings = settings;
    this.#connections = connections;
    this.#fields = fields;

    this.router.get('/', (_req, res) => {
      res.json(this.#settings.describe(this.#config, undefined, this.#fields()));
    });
    this.router.put('/', async(req, res) => {
      const saved = await this.#settings.update((req.body || {}) as SettingsUpdate, this.#config, this.#fields());

      res.json(this.#settings.describe(this.#config, saved, this.#fields()));
    });
    this.router.post('/test', async(req, res) => {
      const settings = this.#settings.load();
      const runner = String(req.body?.runner || SettingsService.effectiveDefaults(this.#config, settings).runner);

      if (!this.#config.runners[runner]) {
        throw HttpError.badRequest(`unknown runner "${ runner }"`);
      }
      res.json(await this.#connections.test(runner, settings, { live: req.body?.live === true }));
    });
  }
}
