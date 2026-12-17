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

    if (parts.some((p) => p.includes(ConfigBundle.SEPARATOR))) {
      throw new Error(`"${ rel }": names may not contain "${ ConfigBundle.SEPARATOR }"`);
    }
    const key = parts.join(ConfigBundle.SEPARATOR);

    if (!ConfigBundle.KEY.test(key) || key.length > 253) {
      throw new Error(`"${ rel }": use letters, digits, ".", "-" and "_" only (ConfigMap keys)`);
    }

    return key;
  }

  static pathOf(key: string): string {
    const parts = key.split(ConfigBundle.SEPARATOR);

    if (!ConfigBundle.KEY.test(key) || parts.some((p) => !p || p === '.' || p === '..')) {
      throw new Error(`invalid config bundle key "${ key }"`);
    }

    return parts.join('/');
  }

  /**
   * The files of a config folder the harness reads: harness.config.json, its `mcpConfig`, every agent's agent.json and
   * SKILL.md, and the files of a config-local `toolsDir`. Anything else in the folder (README, LICENSE, CI files, …) is
   * left out, as are paths matching `exclude` globs.
   */
  static files(dir: string, exclude: string[] = []): string[] {
    const configFile = path.join(dir, 'harness.config.json');

    if (!fs.existsSync(configFile)) {
      throw new Error(`${ dir } has no harness.config.json`);
    }
    const config = JSON.parse(fs.readFileSync(configFile, 'utf8')) as { mcpConfig?: string; toolsDir?: string };
    const inside = (rel: string): string => {
      const clean = path.posix.normalize(rel.replace(/\\/g, '/'));

      if (clean.startsWith('../') || path.isAbsolute(clean)) {
        throw new Error(`"${ rel }" is outside ${ dir }: a bundle only holds the config folder`);
      }

      return clean;
    };
    const walk = (rel: string): string[] => fs.readdirSync(path.join(dir, rel), { withFileTypes: true })
      .filter((e) => !e.name.startsWith('.') && e.name !== 'node_modules')
      .flatMap((e) => (e.isDirectory() ? walk(`${ rel }/${ e.name }`) : e.isFile() ? [`${ rel }/${ e.name }`] : []));
    const agentsDir = path.join(dir, 'agents');
    const files = [
      'harness.config.json',
      ...(config.mcpConfig ? [inside(config.mcpConfig)] : []),
      ...(fs.existsSync(agentsDir) ? fs.readdirSync(agentsDir).flatMap((a) => [`agents/${ a }/agent.json`, `agents/${ a }/SKILL.md`]) : []),
      ...(config.toolsDir && fs.existsSync(path.join(dir, config.toolsDir)) ? walk(inside(config.toolsDir)) : [])
    ];

    return [...new Set(files)].filter((f) => fs.existsSync(path.join(dir, f)) && !exclude.some((g) => path.matchesGlob(f, g))).sort();
  }

  /** The bundle of a config folder (see `files`): `key → content`. */
  static pack(dir: string, exclude: string[] = []): Record<string, string> {
    return Object.fromEntries(ConfigBundle.files(dir, exclude).map((f) => [ConfigBundle.keyOf(f), fs.readFileSync(path.join(dir, f), 'utf8')]));
  }

  /**
   * Writes the files of a mounted bundle (a folder of flat keys, e.g. ConfigMap volumes; kubelet's `..` entries are
   * skipped) into a new folder and returns it. `dest` defaults to a fresh temporary folder.
   */
  static expand(bundleDir: string, dest: string = fs.mkdtempSync(path.join(os.tmpdir(), 'rancher-harness-config-'))): string {
    for (const key of fs.readdirSync(bundleDir).filter((k) => !k.startsWith('..')).sort()) {
      const source = path.join(bundleDir, key);

      if (!fs.statSync(source).isFile()) {
        continue;
      }
      const file = path.join(dest, ConfigBundle.pathOf(key));

      fs.mkdirSync(path.dirname(file), { recursive: true });
      fs.copyFileSync(source, file);
    }

    return dest;
  }
}
