import { Router } from 'express';
import { SettingsService } from '../../settings/SettingsService.ts';
import { HttpError } from '../HttpError.ts';
import type { ConnectionTester } from '../../runners/ConnectionTester.ts';
import { errorMessage } from '../../errors.ts';
import type { EnvField, HarnessConfig, HarnessStep, SettingsUpdate } from '../../types.ts';

/** How long another harness may take to say its steps. */
const STEPS_TIMEOUT_MS = 5000;

/**
 * GET  /api/settings        secret-safe view of harness.settings.json
 * PUT  /api/settings        merge an update (secrets: string = set, null = remove, absent = keep)
 * GET  /api/settings/:key/steps  the steps to choose from, for a setting of type `steps`: asked to that harness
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
    this.router.get('/:key/steps', async(req, res) => {
      res.json(await this.#steps(req.params.key));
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

  async #steps(key: string): Promise<HarnessStep[]> {
    const field = this.#fields().find((f) => f.key === key && f.type === 'steps');

    if (!field?.harness) {
      throw HttpError.notFound(`no setting "${ key }" of type "steps"`);
    }
    const url = SettingsService.agentEnv(this.#settings.load())[field.harness] || process.env[field.harness];

    if (!url) {
      throw HttpError.conflict(`${ field.harness } is not set`);
    }
    try {
      const res = await fetch(`${ url.replace(/\/+$/, '') }/api/v1/config`, { signal: AbortSignal.timeout(STEPS_TIMEOUT_MS) });

      if (!res.ok) {
        throw new Error(`HTTP ${ res.status }`);
      }
      const {
        steps, builtins = [], agents, enabled = {}
      } = await res.json() as {
        steps: { id: string; agent: string }[]; builtins?: { id: string; agent: string }[]; agents: { name: string; title: string }[]; enabled?: Record<string, boolean>;
      };

      return [...steps, ...builtins].map((s) => ({
        id:      s.id,
        title:   agents.find((a) => a.name === s.agent)?.title || s.agent,
        enabled: field.defaults?.[s.id] ?? enabled[s.id] !== false
      }));
    } catch (e) {
      throw new HttpError(502, `${ url } does not answer (${ errorMessage(e) })`);
    }
  }
}
