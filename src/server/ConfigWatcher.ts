import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';

/**
 * Notices when the configuration the process loaded at start changes on disk: the pipeline config, the MCP servers and
 * the agents. In Kubernetes these are ConfigMap volumes, which kubelet updates in place (through `..data` symlinks).
 */
export class ConfigWatcher {
  readonly paths: string[];
  readonly #initial: string;
  #timer: NodeJS.Timeout | null = null;

  constructor(paths: string[]) {
    this.paths = paths.filter(Boolean);
    this.#initial = this.hash();
  }

  /** Content hash of every file under the watched paths (symlinks followed, kubelet's `..` entries skipped). */
  hash(): string {
    const h = crypto.createHash('sha256');
    const walk = (p: string): void => {
      let stat: fs.Stats;

      try {
        stat = fs.statSync(p);
      } catch {
        h.update(`missing:${ p }\n`);

        return;
      }
      if (stat.isDirectory()) {
        for (const name of fs.readdirSync(p).filter((n) => !n.startsWith('..')).sort()) {
          walk(path.join(p, name));
        }
      } else {
        h.update(`${ p }\n`);
        h.update(fs.readFileSync(p));
      }
    };

    for (const p of this.paths) {
      walk(p);
    }

    return h.digest('hex');
  }

  changed(): boolean {
    return this.hash() !== this.#initial;
  }

  /** Calls `onChange` once, the first time the content differs from the one loaded at start. */
  start(onChange: () => void, intervalMs = 10_000): void {
    this.#timer = setInterval(() => {
      if (!this.changed()) {
        return;
      }
      this.stop();
      onChange();
    }, intervalMs);
    this.#timer.unref();
  }

  stop(): void {
    if (this.#timer) {
      clearInterval(this.#timer);
    }
    this.#timer = null;
  }
}
