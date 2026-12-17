import fs from 'node:fs';
import path from 'node:path';
import { KubernetesClient } from '../kubernetes/KubernetesClient.ts';
import type { Settings } from '../types.ts';

/**
 * Where a JSON document (the settings, the MCP OAuth tokens) is kept. Reads are synchronous from the last known state;
 * writes persist and resolve once stored. `ready()` loads the initial state.
 */
export interface JsonStore<T> {
  /** Shown to the user (a file path, or the Kubernetes objects). */
  readonly location: string;
  ready(): Promise<void>;
  exists(): boolean;
  read(): T | undefined;
  write(value: T): Promise<void>;
}

/** A local JSON file, mode 600. The default: what a developer uses on their machine. */
export class FileJsonStore<T> implements JsonStore<T> {
  readonly location: string;

  constructor(file: string) {
    this.location = file;
  }

  ready(): Promise<void> {
    return Promise.resolve();
  }

  exists(): boolean {
    return fs.existsSync(this.location);
  }

  /** Throws on invalid JSON; undefined when the file does not exist. */
  read(): T | undefined {
    return this.exists() ? JSON.parse(fs.readFileSync(this.location, 'utf8')) as T : undefined;
  }

  write(value: T): Promise<void> {
    fs.mkdirSync(path.dirname(this.location), { recursive: true });
    fs.writeFileSync(this.location, `${ JSON.stringify(value, null, 2) }\n`, { mode: 0o600 });
    fs.chmodSync(this.location, 0o600);

    return Promise.resolve();
  }
}

const SETTINGS_KEY = 'settings.json';
const OAUTH_KEY = 'oauth.json';
const REFRESH_MS = 15_000;

/** Objects of the Kubernetes backend: a ConfigMap (non-sensitive) and a Secret (sensitive), refreshed periodically. */
export class KubernetesBackend {
  readonly client: KubernetesClient;
  readonly configMap: string;
  readonly secret: string;
  cm: Record<string, string> = {};
  sec: Record<string, string> = {};
  #found = false;
  #loaded: Promise<void> | null = null;
  #timer: NodeJS.Timeout | null = null;

  constructor({ client = new KubernetesClient(), configMap, secret }: { client?: KubernetesClient; configMap: string; secret: string }) {
    this.client = client;
    this.configMap = configMap;
    this.secret = secret;
  }

  /** From RANCHER_HARNESS_SETTINGS_BACKEND=kubernetes (set by the Helm chart); null for the local file backend. */
  static fromEnv(): KubernetesBackend | null {
    const env = process.env;

    if (env.RANCHER_HARNESS_SETTINGS_BACKEND !== 'kubernetes') {
      return null;
    }
    if (!env.RANCHER_HARNESS_SETTINGS_CONFIGMAP || !env.RANCHER_HARNESS_SETTINGS_SECRET) {
      throw new Error('the kubernetes settings backend needs RANCHER_HARNESS_SETTINGS_CONFIGMAP and RANCHER_HARNESS_SETTINGS_SECRET');
    }

    return new KubernetesBackend({
      configMap: env.RANCHER_HARNESS_SETTINGS_CONFIGMAP,
      secret:    env.RANCHER_HARNESS_SETTINGS_SECRET
    });
  }

  get location(): string {
    return `ConfigMap ${ this.client.namespace }/${ this.configMap } + Secret ${ this.client.namespace }/${ this.secret }`;
  }

  get found(): boolean {
    return this.#found;
  }

  /** Loads once, then refreshes in the background so edits made in Rancher reach new runs without a restart. */
  ready(): Promise<void> {
    this.#loaded ??= this.refresh().then(() => {
      // eslint-disable-next-line no-console -- server log
      this.#timer = setInterval(() => void this.refresh().catch((e) => console.error(`settings refresh failed: ${ (e as Error).message }`)), REFRESH_MS);
      this.#timer.unref();
    });

    return this.#loaded;
  }

  async refresh(): Promise<void> {
    const [cm, sec] = await Promise.all([this.client.getData('configmaps', this.configMap), this.client.getData('secrets', this.secret)]);

    this.#found = cm !== null || sec !== null;
    this.cm = cm || {};
    this.sec = sec || {};
  }

  /** Merge-patches both objects to the given data (keys missing from it are removed), then updates the cache. */
  async replace(cm: Record<string, string>, sec: Record<string, string>, { configMap = true, secret = true } = {}): Promise<void> {
    const diff = (current: Record<string, string>, next: Record<string, string>) => Object.fromEntries([
      ...Object.entries(next).filter(([k, v]) => current[k] !== v),
      ...Object.keys(current).filter((k) => !(k in next)).map((k) => [k, null])
    ]) as Record<string, string | null>;
    const cmPatch = configMap ? diff(this.cm, cm) : {};
    const secPatch = secret ? diff(this.sec, sec) : {};

    if (Object.keys(cmPatch).length) {
      await this.client.patchData('configmaps', this.configMap, cmPatch);
    }
    if (Object.keys(secPatch).length) {
      await this.client.patchData('secrets', this.secret, secPatch);
    }
    if (configMap) {
      this.cm = { ...cm };
    }
    if (secret) {
      this.sec = { ...sec };
    }
    this.#found = true;
  }

  stop(): void {
    if (this.#timer) {
      clearInterval(this.#timer);
    }
  }
}

/**
 * Settings in Kubernetes: the ConfigMap holds `settings.json` (runner defaults) and every non-sensitive variable as its own
 * key; the Secret holds every sensitive variable as its own key. `isSecret` decides where a variable goes.
 */
export class KubernetesSettingsStore implements JsonStore<Settings> {
  readonly backend: KubernetesBackend;
  isSecret: (key: string) => boolean = () => false;

  constructor(backend: KubernetesBackend) {
    this.backend = backend;
  }

  get location(): string {
    return this.backend.location;
  }

  ready(): Promise<void> {
    return this.backend.ready();
  }

  exists(): boolean {
    return this.backend.found;
  }

  read(): Settings {
    const { cm, sec } = this.backend;
    const base = cm[SETTINGS_KEY] ? JSON.parse(cm[SETTINGS_KEY]) as Settings : {};
    const env = {
      ...Object.fromEntries(Object.entries(cm).filter(([k]) => k !== SETTINGS_KEY)),
      ...Object.fromEntries(Object.entries(sec).filter(([k]) => k !== OAUTH_KEY))
    };

    return {
      ...base,
      ...(Object.keys(env).length ? { env } : {})
    };
  }

  write(value: Settings): Promise<void> {
    const { env = {}, ...rest } = value;
    const cm: Record<string, string> = { [SETTINGS_KEY]: JSON.stringify(rest, null, 2) };
    const sec: Record<string, string> = this.backend.sec[OAUTH_KEY] ? { [OAUTH_KEY]: this.backend.sec[OAUTH_KEY] } : {};

    for (const [k, v] of Object.entries(env)) {
      (this.isSecret(k) ? sec : cm)[k] = v;
    }

    return this.backend.replace(cm, sec);
  }
}

/** The MCP OAuth tokens, as the `oauth.json` key of the settings Secret. */
export class KubernetesOAuthStore<T> implements JsonStore<T> {
  readonly backend: KubernetesBackend;

  constructor(backend: KubernetesBackend) {
    this.backend = backend;
  }

  get location(): string {
    return `Secret ${ this.backend.client.namespace }/${ this.backend.secret } (${ OAUTH_KEY })`;
  }

  ready(): Promise<void> {
    return this.backend.ready();
  }

  exists(): boolean {
    return OAUTH_KEY in this.backend.sec;
  }

  read(): T | undefined {
    const raw = this.backend.sec[OAUTH_KEY];

    return raw ? JSON.parse(raw) as T : undefined;
  }

  write(value: T): Promise<void> {
    return this.backend.replace({}, {
      ...this.backend.sec,
      [OAUTH_KEY]: JSON.stringify(value)
    }, { configMap: false });
  }
}
