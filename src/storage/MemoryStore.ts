import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { KubernetesClient } from '../kubernetes/KubernetesClient.ts';
import { DEFAULT_SETTINGS_FILE } from '../paths.ts';

const MEMORY_KEY = 'entries.json';

export const MAX_MEMORY_ENTRIES = 60;

/** One short, reusable lesson persisted across runs. */
export interface MemoryEntry {
  id: string;
  category: string;
  summary: string;
  detail?: string;
  sourceRun?: string;
  issue?: string;
  updatedAt: string;
}

export type MemoryEntryInput = Omit<MemoryEntry, 'id' | 'updatedAt'> & { id?: string; updatedAt?: string };

export interface MemoryBackend {
  read(): Promise<MemoryEntry[]>;
  write(entries: MemoryEntry[]): Promise<void>;
}

/** Local file backend: stores entries as JSON next to harness.settings.json (or $RANCHER_HARNESS_MEMORY_FILE). */
export class FileMemoryBackend implements MemoryBackend {
  readonly file: string;

  constructor(file: string) {
    this.file = file;
  }

  async read(): Promise<MemoryEntry[]> {
    if (!fs.existsSync(this.file)) return [];
    const raw = fs.readFileSync(this.file, 'utf8').trim();

    return raw ? MemoryStore.parse(raw) : [];
  }

  async write(entries: MemoryEntry[]): Promise<void> {
    fs.mkdirSync(path.dirname(this.file), { recursive: true });
    const tmp = `${ this.file }.${ process.pid }.tmp`;

    fs.writeFileSync(tmp, `${ JSON.stringify(entries, null, 2) }\n`, 'utf8');
    fs.renameSync(tmp, this.file);
  }
}

/** In-cluster backend: reads and patches the `entries.json` key of the harness's memory ConfigMap. */
export class KubernetesMemoryBackend implements MemoryBackend {
  readonly configMap: string;
  readonly client: KubernetesClient;

  constructor(configMap: string, client: KubernetesClient = new KubernetesClient()) {
    this.configMap = configMap;
    this.client = client;
  }

  async read(): Promise<MemoryEntry[]> {
    const data = await this.client.getData('configmaps', this.configMap);
    const raw = data?.[MEMORY_KEY]?.trim();

    return raw ? MemoryStore.parse(raw) : [];
  }

  async write(entries: MemoryEntry[]): Promise<void> {
    await this.client.patchData('configmaps', this.configMap, { [MEMORY_KEY]: JSON.stringify(entries, null, 2) });
  }
}

/** Persistent cross-run memory: ConfigMap in Kubernetes, JSON file locally. */
export class MemoryStore {
  readonly backend: MemoryBackend;

  constructor(backend: MemoryBackend) {
    this.backend = backend;
  }

  /**
   * Picks the Kubernetes ConfigMap backend when `RANCHER_HARNESS_MEMORY_CONFIGMAP` is set (the Helm chart sets it),
   * otherwise a local JSON file (`RANCHER_HARNESS_MEMORY_FILE`, or `harness.memory.json` in `fallbackDir`).
   */
  static fromEnv(fallbackDir: string = path.dirname(DEFAULT_SETTINGS_FILE), env: NodeJS.ProcessEnv = process.env): MemoryStore {
    if (env.RANCHER_HARNESS_MEMORY_CONFIGMAP) {
      return new MemoryStore(new KubernetesMemoryBackend(env.RANCHER_HARNESS_MEMORY_CONFIGMAP));
    }
    const file = env.RANCHER_HARNESS_MEMORY_FILE || path.join(fallbackDir, 'harness.memory.json');

    return new MemoryStore(new FileMemoryBackend(file));
  }

  async read(): Promise<MemoryEntry[]> {
    return this.backend.read();
  }

  /** Replaces the stored entries with a normalized, bounded list. */
  async save(inputs: MemoryEntryInput[]): Promise<MemoryEntry[]> {
    const entries = MemoryStore.normalize(inputs);

    await this.backend.write(entries);

    return entries;
  }

  /** Adds an entry, or updates the existing entry with the same `id`. */
  async add(input: MemoryEntryInput): Promise<MemoryEntry> {
    const current = await this.read();
    const entry = MemoryStore.toEntry(input);
    const next = MemoryStore.normalize([...current.filter((e) => e.id !== entry.id), entry]);

    await this.backend.write(next);

    return entry;
  }

  /** Merges entries into the store (matching `id`s are replaced) and writes back; no-op when empty. */
  async record(inputs: MemoryEntryInput[]): Promise<MemoryEntry[]> {
    if (!inputs.length) return this.read();
    const current = await this.read();
    const next = MemoryStore.normalize([...current, ...inputs]);

    await this.backend.write(next);

    return next;
  }

  /** Deletes the entry with `id`; returns true when it existed. */
  async remove(id: string): Promise<boolean> {
    const current = await this.read();
    const next = current.filter((e) => e.id !== id);

    if (next.length === current.length) return false;
    await this.backend.write(next);

    return true;
  }

  async clear(): Promise<void> {
    await this.backend.write([]);
  }

  static parse(raw: string): MemoryEntry[] {
    const parsed = JSON.parse(raw) as unknown;

    if (!Array.isArray(parsed)) throw new Error('memory data must be a JSON array');

    return MemoryStore.normalize(parsed as MemoryEntryInput[]);
  }

  static toEntry(input: MemoryEntryInput): MemoryEntry {
    const summary = String(input.summary || '').trim();

    if (!summary) throw new Error('memory entry needs a non-empty "summary"');
    const category = String(input.category || 'general').trim() || 'general';
    const detail = input.detail ? String(input.detail).trim() : undefined;
    const id = (input.id ? String(input.id).trim() : '') || crypto.randomBytes(4).toString('hex');
    const updatedAt = input.updatedAt || new Date().toISOString();

    return {
      id,
      category,
      summary,
      ...(detail ? { detail } : {}),
      ...(input.sourceRun ? { sourceRun: String(input.sourceRun).trim() } : {}),
      ...(input.issue ? { issue: String(input.issue).trim() } : {}),
      updatedAt
    };
  }

  static normalize(inputs: MemoryEntryInput[]): MemoryEntry[] {
    const byId = new Map<string, MemoryEntry>();

    for (const raw of inputs) {
      if (!raw || typeof raw !== 'object') continue;
      const entry = MemoryStore.toEntry(raw);

      byId.set(entry.id, entry);
    }
    const list = [...byId.values()];

    if (list.length <= MAX_MEMORY_ENTRIES) return list;

    return list.sort((a, b) => a.updatedAt.localeCompare(b.updatedAt)).slice(-MAX_MEMORY_ENTRIES);
  }

  /** Compact Markdown bullet list for agent prompts, or empty string when there are no entries. */
  static formatForPrompt(entries: MemoryEntry[]): string {
    if (!entries.length) return '';

    return entries
      .map((e) => `- **[${ e.category }]** ${ e.summary }${ e.detail ? ` — ${ e.detail }` : '' }`)
      .join('\n');
  }
}
