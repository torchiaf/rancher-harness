import fs from 'node:fs';
import path from 'node:path';
import { KubernetesClient } from '../kubernetes/KubernetesClient.ts';
import { DEFAULT_SETTINGS_FILE } from '../paths.ts';

/** The largest state document a built-in agent may keep (it goes into every prompt it is shared with). */
export const MAX_STATE_BYTES = 64 * 1024;

/** A downloaded state: every document, by `<step>/<file>` (e.g. `<step>/NOTES.md`). */
export interface StateExport {
  version: 1;
  exportedAt: string;
  documents: Record<string, string>;
}

/** `key → document` storage: a folder locally, a ConfigMap in Kubernetes. A null value removes the key. */
export interface StateBackend {
  readonly location: string;
  /** Where one key is kept, for people: a file path, or the ConfigMap and its key. */
  where(key: string): string;
  get(key: string): Promise<string | null>;
  set(key: string, value: string | null): Promise<void>;
  keys(): Promise<string[]>;
}

/** One file per key in a folder (created on the first write). */
export class FileStateBackend implements StateBackend {
  readonly location: string;

  constructor(dir: string) {
    this.location = dir;
  }

  where(key: string): string {
    return path.resolve(this.location, key);
  }

  async get(key: string): Promise<string | null> {
    const file = path.join(this.location, key);

    return fs.existsSync(file) ? fs.readFileSync(file, 'utf8') : null;
  }

  async set(key: string, value: string | null): Promise<void> {
    const file = path.join(this.location, key);

    if (value === null) {
      fs.rmSync(file, { force: true });

      return;
    }
    fs.mkdirSync(this.location, { recursive: true });
    fs.writeFileSync(`${ file }.tmp`, value);
    fs.renameSync(`${ file }.tmp`, file);
  }

  async keys(): Promise<string[]> {
    return fs.existsSync(this.location) ? fs.readdirSync(this.location).filter((f) => !f.endsWith('.tmp')) : [];
  }
}

/** The keys of a ConfigMap, read and patched through the Kubernetes API. */
export class KubernetesStateBackend implements StateBackend {
  readonly configMap: string;
  readonly client: KubernetesClient;

  constructor(configMap: string, client: KubernetesClient = new KubernetesClient()) {
    this.configMap = configMap;
    this.client = client;
  }

  get location(): string {
    return `ConfigMap ${ this.client.namespace }/${ this.configMap }`;
  }

  where(key: string): string {
    return `${ this.location }, key ${ key }`;
  }

  async get(key: string): Promise<string | null> {
    return (await this.client.getData('configmaps', this.configMap))?.[key] ?? null;
  }

  async set(key: string, value: string | null): Promise<void> {
    await this.client.patchData('configmaps', this.configMap, { [key]: value });
  }

  async keys(): Promise<string[]> {
    return Object.keys(await this.client.getData('configmaps', this.configMap) || {});
  }
}

/**
 * The documents built-in steps keep across runs (`state` in builtins.json), by step id and file name. Each write keeps
 * the previous version (`<key>.prev`), so a bad update can be undone by hand.
 */
export class StateStore {
  static readonly KEY = /^[-._a-zA-Z0-9]+$/;
  readonly backend: StateBackend;
  readonly #locks = new Map<string, Promise<void>>();

  constructor(backend: StateBackend) {
    this.backend = backend;
  }

  /**
   * Waits until nobody else in this process edits the document (two runs ending together, the chat), so no update is
   * lost between a read and its write. Returns the function that lets the next one in.
   */
  async lock(step: string, file: string): Promise<() => void> {
    const key = StateStore.key(step, file);
    const before = this.#locks.get(key);
    let release = () => {};

    this.#locks.set(key, new Promise((resolve) => (release = resolve)));
    await before;

    return release;
  }

  /** The ConfigMap of the Helm chart (RANCHER_HARNESS_STATE_CONFIGMAP), else a folder (RANCHER_HARNESS_STATE_DIR, or `harness.state/` in `fallbackDir`). */
  static fromEnv(fallbackDir: string = path.dirname(DEFAULT_SETTINGS_FILE), env: NodeJS.ProcessEnv = process.env): StateStore {
    if (env.RANCHER_HARNESS_STATE_CONFIGMAP) {
      return new StateStore(new KubernetesStateBackend(env.RANCHER_HARNESS_STATE_CONFIGMAP));
    }

    return new StateStore(new FileStateBackend(env.RANCHER_HARNESS_STATE_DIR || path.join(fallbackDir, 'harness.state')));
  }

  static key(step: string, file: string): string {
    const key = `${ step }__${ file }`;

    if (!StateStore.KEY.test(key)) {
      throw new Error(`invalid state "${ step }/${ file }": use letters, digits, ".", "-" and "_"`);
    }

    return key;
  }

  /** The document, or '' when there is none yet. */
  async read(step: string, file: string): Promise<string> {
    return await this.backend.get(StateStore.key(step, file)) ?? '';
  }

  /** Replaces the document, after checking it (StateStore.check); the old one is kept as `<key>.prev`. */
  async write(step: string, file: string, content: string): Promise<void> {
    const key = StateStore.key(step, file);
    const previous = await this.backend.get(key) ?? '';

    StateStore.check(previous, content);
    if (previous) {
      await this.backend.set(`${ key }.prev`, previous);
    }
    await this.backend.set(key, content);
  }

  /** Removes the documents of a step (or of every step). */
  async clear(step?: string): Promise<string[]> {
    const keys = (await this.backend.keys()).filter((k) => !step || k.startsWith(`${ step }__`));

    for (const k of keys) {
      await this.backend.set(k, null);
    }

    return keys;
  }

  /** The documents kept, as `{ step, file, bytes, where }` (previous versions left out). */
  async list(): Promise<{ step: string; file: string; bytes: number; where: string }[]> {
    const keys = (await this.backend.keys()).filter((k) => k.includes('__') && !k.endsWith('.prev'));

    return Promise.all(keys.map(async(k) => {
      const [step, file] = [k.slice(0, k.indexOf('__')), k.slice(k.indexOf('__') + 2)];

      return {
        step,
        file,
        bytes: Buffer.byteLength(await this.backend.get(k) ?? ''),
        where: this.backend.where(k)
      };
    }));
  }

  /** Every document (previous versions left out), to download and upload to another harness (StateStore.import). */
  async export(): Promise<StateExport> {
    const documents: Record<string, string> = {};

    for (const d of await this.list()) {
      documents[`${ d.step }/${ d.file }`] = await this.read(d.step, d.file);
    }

    return {
      version:    1,
      exportedAt: new Date().toISOString(),
      documents
    };
  }

  /**
   * Replaces the documents of an export, keeping the others (each previous version as `.prev`). Only the documents the
   * built-in steps declare (`declared`, `{ step, file }`) are accepted; the whole file is checked before anything is written.
   */
  async import(data: unknown, declared: { step: string; file: string }[]): Promise<string[]> {
    const docs = (data as Partial<StateExport> | null)?.documents;

    if ((data as Partial<StateExport> | null)?.version !== 1 || !docs || typeof docs !== 'object' || Array.isArray(docs)) {
      throw new Error('not a harness state file: expected { "version": 1, "documents": { "<step>/<file>": "…" } }');
    }
    const entries = Object.entries(docs);

    if (!entries.length) {
      throw new Error('the state file has no documents');
    }
    const known = new Set(declared.map((d) => `${ d.step }/${ d.file }`));
    const writes: { step: string; file: string; content: string; previous: string }[] = [];

    for (const [name, content] of entries) {
      if (!known.has(name)) {
        throw new Error(`"${ name }" is not a state document of this harness (${ [...known].join(', ') || 'none' })`);
      }
      if (typeof content !== 'string') {
        throw new Error(`"${ name }" must be text`);
      }
      const [step, file] = name.split('/');
      const previous = await this.read(step, file);

      try {
        StateStore.check(previous, content);
      } catch (e) {
        throw new Error(`"${ name }": ${ (e as Error).message.replace(/ – kept the previous version$/, '') }`);
      }
      writes.push({
        step,
        file,
        content,
        previous
      });
    }
    for (const w of writes) {
      if (w.content !== w.previous) {
        await this.write(w.step, w.file, w.content);
      }
    }

    return writes.map((w) => `${ w.step }/${ w.file }`);
  }

  /** Safeguards against a bad update: an existing document is never emptied, and none may exceed MAX_STATE_BYTES. */
  static check(previous: string, next: string): void {
    if (previous.trim() && !next.trim()) {
      throw new Error('the update empties the state document – kept the previous version');
    }
    if (Buffer.byteLength(next) > MAX_STATE_BYTES) {
      throw new Error(`the state document is ${ Math.round(Buffer.byteLength(next) / 1024) } KB, over the ${ MAX_STATE_BYTES / 1024 } KB limit – kept the previous version`);
    }
  }
}
