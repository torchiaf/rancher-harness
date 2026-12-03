import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

/**
 * A configuration folder (pipeline config, MCP servers, agents, tools) as flat `key → content` entries, the shape of a
 * Kubernetes ConfigMap: each key is the file's relative path with `/` written as `__` (`agents/a/SKILL.md` →
 * `agents__a__SKILL.md`). The harness packs a folder into a bundle, and expands a mounted bundle back into a folder.
 */
export class ConfigBundle {
  static readonly SEPARATOR = '__';
  static readonly KEY = /^[-._a-zA-Z0-9]+$/;

  static keyOf(rel: string): string {
    const parts = rel.split(/[\\/]/);

    if (parts.some((p) => p.includes(ConfigBundle.SEPARATOR))) throw new Error(`"${ rel }": names may not contain "${ ConfigBundle.SEPARATOR }"`);
    const key = parts.join(ConfigBundle.SEPARATOR);

    if (!ConfigBundle.KEY.test(key) || key.length > 253) throw new Error(`"${ rel }": use letters, digits, ".", "-" and "_" only (ConfigMap keys)`);

    return key;
  }

  static pathOf(key: string): string {
    const parts = key.split(ConfigBundle.SEPARATOR);

    if (!ConfigBundle.KEY.test(key) || parts.some((p) => !p || p === '.' || p === '..')) throw new Error(`invalid config bundle key "${ key }"`);

    return parts.join('/');
  }

  /** The files of a config folder; dot entries, `node_modules` and paths matching `exclude` globs are left out. */
  static pack(dir: string, exclude: string[] = []): Record<string, string> {
    const out: Record<string, string> = {};
    const walk = (rel: string): void => {
      for (const entry of fs.readdirSync(path.join(dir, rel), { withFileTypes: true })) {
        const child = rel ? `${ rel }/${ entry.name }` : entry.name;

        if (entry.name.startsWith('.') || entry.name === 'node_modules' || exclude.some((g) => path.matchesGlob(child, g))) continue;
        if (entry.isDirectory()) walk(child);
        else if (entry.isFile()) out[ConfigBundle.keyOf(child)] = fs.readFileSync(path.join(dir, child), 'utf8');
      }
    };

    walk('');
    if (!Object.keys(out).some((k) => k.endsWith('.json'))) throw new Error(`${ dir } has no config files`);

    return Object.fromEntries(Object.entries(out).sort(([a], [b]) => a.localeCompare(b)));
  }

  /**
   * Writes the files of a mounted bundle (a folder of flat keys, e.g. ConfigMap volumes; kubelet's `..` entries are
   * skipped) into a new folder and returns it. `dest` defaults to a fresh temporary folder.
   */
  static expand(bundleDir: string, dest: string = fs.mkdtempSync(path.join(os.tmpdir(), 'rancher-harness-config-'))): string {
    for (const key of fs.readdirSync(bundleDir).filter((k) => !k.startsWith('..')).sort()) {
      const source = path.join(bundleDir, key);

      if (!fs.statSync(source).isFile()) continue;
      const file = path.join(dest, ConfigBundle.pathOf(key));

      fs.mkdirSync(path.dirname(file), { recursive: true });
      fs.copyFileSync(source, file);
    }

    return dest;
  }
}
