import path from 'node:path';
import { SettingsError } from '../errors.ts';
import { INTERRUPT_MODES, toInterruptMode } from '../pipeline/InterruptMode.ts';
import { DEFAULT_SETTINGS_FILE } from '../paths.ts';
import { shellVariable } from './Environment.ts';
import { FileJsonStore, KubernetesBackend, KubernetesSettingsStore, type JsonStore } from './SettingsStore.ts';
import type {
  EnvField, EnvView, HarnessConfig, InterruptMode, RunnerSettings, Settings, SettingsUpdate, SettingsView
} from '../types.ts';

const ENV_KEY = /^[A-Z_][A-Z0-9_]*$/;
// Variables that would change how the agent binary itself is loaded or executed.
const DENIED_ENV = /^(PATH|NODE_OPTIONS|LD_.*|DYLD_.*|HOME)$/;
const MODEL = /^[\w.:/@-]{0,128}$/;

export interface RunDefaults {
  runner: string;
  checkout?: string;
  maxIterations: number;
  interruptMode: InterruptMode;
}

/**
 * LLM and agent settings: locally `harness.settings.json` (gitignored, mode 0600) next to the committed pipeline config;
 * in Kubernetes a ConfigMap and a Secret (see SettingsStore.ts). Precedence: CLI flags > settings file > harness.config.json; for `env`,
 * variables already exported in the shell win over the file, and the file over those of the harness's `.env`.
 *
 * Instance methods own the store; static methods are the pure rules shared with the runners.
 */
export class SettingsService {
  /** Logins of the agent CLIs (runners). Agent and MCP server settings are declared in agent.json / mcp.json (AgentScope). */
  /** The settings each runner declares in harness.config.json (`runners.<name>.settings`), e.g. its login token. */
  static runnerFields(config: HarnessConfig): EnvField[] {
    return Object.entries(config.runners).flatMap(([runner, r]) => (r.settings || [])
      .map((d) => ({
        key:    d.key,
        label:  d.label,
        help:   d.help || '',
        secret: !!d.secret,
        runner
      })));
  }

  readonly store: JsonStore<Settings>;

  /**
   * `harness.settings.json` by default (local use). With RANCHER_HARNESS_SETTINGS_BACKEND=kubernetes (the Helm chart), a
   * ConfigMap and a Secret read and written through the Kubernetes API. A string is a settings file path.
   */
  constructor(store: JsonStore<Settings> | string = SettingsService.defaultStore()) {
    this.store = typeof store === 'string' ? new FileJsonStore<Settings>(store) : store;
  }

  static defaultStore(): JsonStore<Settings> {
    const k8s = KubernetesBackend.fromEnv();

    return k8s ? new KubernetesSettingsStore(k8s) : new FileJsonStore<Settings>(DEFAULT_SETTINGS_FILE);
  }

  /** Where the settings are kept, shown to the user. */
  get file(): string {
    return this.store.location;
  }

  /** Loads the initial settings (Kubernetes); a no-op for the file. Call once before load(). */
  ready(): Promise<void> {
    return this.store.ready();
  }

  exists(): boolean {
    return this.store.exists();
  }

  load(): Settings {
    try {
      // Versions up to 1.4.1 have `checkout` as `target`.
      const { target, ...settings } = (this.store.read() || {}) as Settings & { target?: string };

      return target && !settings.checkout ? {
        ...settings,
        checkout: target
      } : settings;
    } catch (e) {
      throw new SettingsError(`Invalid settings in ${ this.file }: ${ (e as Error).message }`);
    }
  }

  save(settings: Settings): Promise<void> {
    return this.store.write(settings);
  }

  /**
   * Load → merge → validate → save. Returns the saved settings. `declared` (agent and MCP fields) decides which variables
   * are secret, for stores that keep secrets apart (a Kubernetes Secret).
   */
  async update(change: SettingsUpdate, config: HarnessConfig, declared: EnvField[] = []): Promise<Settings> {
    const next = SettingsService.validate(SettingsService.apply(this.load(), change), config);

    if (this.store instanceof KubernetesSettingsStore) {
      const fields = [...SettingsService.runnerFields(config), ...declared];

      this.store.isSecret = (key) => SettingsService.isSecret(key, fields);
    }
    await this.save(next);

    return next;
  }

  /**
   * A view that is safe to print or send to the browser: secret values are replaced by a hint. `declared` are the
   * fields of agents and MCP servers (AgentScope.fields); runner fields come from the config; anything else is custom/shared.
   */
  describe(config: HarnessConfig, settings: Settings = this.load(), declared: EnvField[] = []): SettingsView {
    const env = settings.env || {};
    const known = [...SettingsService.runnerFields(config), ...declared];
    const fields: EnvView[] = [
      ...known.map((f) => ({
        ...f,
        custom: false
      })),
      ...Object.keys(env).filter((k) => !known.some((f) => f.key === k))
        .map((k) => ({
          key:    k,
          label:  k,
          help:   'Custom variable',
          secret: SettingsService.isSecret(k),
          custom: true
        }))
    ].map((f) => {
      const saved = env[f.key];
      const shell = shellVariable(f.key);
      const unlessShell = saved || (shell === undefined ? process.env[f.key] : undefined);
      // What is used. Of a secret of the shell, nothing is told.
      const value = (f.secret ? unlessShell : shell ?? unlessShell) || undefined;

      return {
        ...f,
        set:             !!value,
        value:           f.secret ? undefined : value,
        hint:            f.secret && value ? SettingsService.hint(value) : undefined,
        fromEnvironment: shell !== undefined
      };
    });
    const mcpConfig = config.mcpConfig ? path.resolve(config.dir || '.', config.mcpConfig) : '';
    const shown = (a: string) => (a === '{prompt}' ? '<prompt>' : a.replace('{mcpConfig}', mcpConfig).replace('{runDir}', '<run dir>').replace('{agentDir}', '<agent dir>').replace('{toolsDir}', '<tools dir>'));

    return {
      file:           this.file,
      exists:         this.exists(),
      defaults:       SettingsService.effectiveDefaults(config, settings),
      pipelineRunner: config.runner,
      settings:       {
        defaultRunner:   settings.defaultRunner,
        checkout:        settings.checkout,
        maxIterations:   settings.maxIterations,
        interruptMode:    toInterruptMode(settings.interruptMode),
        runners:         settings.runners || {}
      },
      env:            fields,
      runners:        Object.entries(config.runners).map(([name, r]) => ({
        name,
        command:  r.command ? [...r.command, ...SettingsService.runnerArgs(config, name, settings)].map(shown).join(' ') : '(built in, offline)',
        agentCli: !!r.command,
        title:    r.title || name,
        icon:     r.icon || 'icon-terminal',
        login:    r.login
      }))
    };
  }

  // ── pure rules ────────────────────────────────────────────────────────────

  static isSecret(key: string, declared: EnvField[] = []): boolean {
    return declared.find((f) => f.key === key)?.secret ?? /TOKEN|KEY|PASSWORD|SECRET/i.test(key);
  }

  static hint(value: string): string {
    return value.length > 8 ? `••••${ value.slice(-4) }` : '••••';
  }

  /** Merges an update: string = set, null/'' = remove, absent = keep (so secrets never need to round-trip). */
  static apply(current: Settings, update: SettingsUpdate): Settings {
    const next: Settings = structuredClone(current);
    const scalar = <K extends 'defaultRunner' | 'checkout' | 'maxIterations' | 'interruptMode'>(key: K) => {
      if (!(key in update)) {
        return;
      }
      const v = update[key];

      if (v === null || v === '') {
        delete next[key];
      } else {
        next[key] = v as Settings[K];
      }
    };

    scalar('defaultRunner');
    scalar('checkout');
    scalar('maxIterations');
    scalar('interruptMode');
    for (const [name, r] of Object.entries(update.runners || {})) {
      const merged: RunnerSettings = {
        ...next.runners?.[name],
        ...r
      };

      if (!merged.model) {
        delete merged.model;
      }
      if (!merged.extraArgs?.length) {
        delete merged.extraArgs;
      }
      next.runners = {
        ...next.runners,
        [name]: merged
      };
      if (!Object.keys(merged).length) {
        delete next.runners[name];
      }
    }
    if (next.runners && !Object.keys(next.runners).length) {
      delete next.runners;
    }
    for (const [key, value] of Object.entries(update.env || {})) {
      next.env ||= {};
      if (value === null || value === '') {
        delete next.env[key];
      } else {
        next.env[key] = value;
      }
    }
    if (next.env && !Object.keys(next.env).length) {
      delete next.env;
    }

    return next;
  }

  /** Throws a SettingsError listing every problem; returns the settings unchanged otherwise. */
  static validate(settings: Settings, config: HarnessConfig): Settings {
    const errors: string[] = [];

    if (settings.defaultRunner && !config.runners[settings.defaultRunner]) {
      errors.push(`unknown runner "${ settings.defaultRunner }"`);
    }
    if (settings.maxIterations !== undefined && !(Number.isInteger(settings.maxIterations) && settings.maxIterations >= 1 && settings.maxIterations <= 10)) {
      errors.push('maxIterations must be an integer between 1 and 10');
    }
    if (settings.interruptMode !== undefined && !toInterruptMode(settings.interruptMode)) {
      errors.push(`interruptMode must be one of ${ INTERRUPT_MODES.join(', ') }`);
    }
    if (settings.checkout !== undefined && typeof settings.checkout !== 'string') {
      errors.push('checkout must be a string');
    }
    for (const [name, r] of Object.entries(settings.runners || {})) {
      if (!config.runners[name]) {
        errors.push(`unknown runner "${ name }"`);
      }
      if (r.model && !MODEL.test(r.model)) {
        errors.push(`invalid model name for ${ name }`);
      }
      if (r.extraArgs && !(Array.isArray(r.extraArgs) && r.extraArgs.every((a) => typeof a === 'string'))) {
        errors.push(`extraArgs for ${ name } must be strings`);
      }
    }
    for (const [key, value] of Object.entries(settings.env || {})) {
      if (!ENV_KEY.test(key)) {
        errors.push(`invalid variable name "${ key }"`);
      } else if (DENIED_ENV.test(key)) {
        errors.push(`variable "${ key }" cannot be set from settings`);
      }
      if (typeof value !== 'string' || value.length > 8192) {
        errors.push(`invalid value for ${ key }`);
      }
    }
    if (errors.length) {
      throw new SettingsError(`Invalid settings: ${ errors.join('; ') }`);
    }

    return settings;
  }

  /** Run defaults after applying settings on top of harness.config.json. */
  static effectiveDefaults(config: HarnessConfig, settings: Settings): RunDefaults {
    return {
      runner:          settings.defaultRunner && config.runners[settings.defaultRunner] ? settings.defaultRunner : config.runner,
      checkout:        config.checkout && (settings.checkout || process.env.RANCHER_HARNESS_CHECKOUT || config.checkout.path || '.'),
      maxIterations:   settings.maxIterations ?? config.limits?.maxIterations ?? 3,
      interruptMode:    toInterruptMode(settings.interruptMode) ?? 'off'
    };
  }

  /** Settings env vars to inject into the agent process; shell-exported variables take precedence. */
  static agentEnv(settings: Settings): Record<string, string> {
    return Object.fromEntries(Object.entries(settings.env || {}).filter(([k, v]) => v && shellVariable(k) === undefined));
  }

  /** The argv appended to a runner's command for the configured model and extra args. */
  static runnerArgs(config: HarnessConfig, name: string, settings: Settings): string[] {
    const r = settings.runners?.[name] || {};
    const modelArgs = r.model ? (config.runners[name]?.modelArgs || ['--model', '{model}']).map((a) => a.replace('{model}', r.model as string)) : [];

    return [...modelArgs, ...(r.extraArgs || [])];
  }
}
