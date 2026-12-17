import fs from 'node:fs';
import path from 'node:path';
import { agentsDirOf, defaultConfigFile } from '../paths.ts';
import { StepSwitches } from '../pipeline/StepSwitches.ts';
import type { Agent, AgentManifest } from '../types.ts';

/** The agents available on disk: `agents/<name>/{agent.json,SKILL.md,…}`. Loaded lazily and cached. */
export class AgentCatalog {
  readonly dir: string;
  /** The engine's own agents (builtins/), flagged `builtin`. */
  readonly builtin: boolean;
  readonly #cache = new Map<string, Agent>();

  constructor(dir: string = agentsDirOf(defaultConfigFile()), { builtin = false }: { builtin?: boolean } = {}) {
    this.dir = dir;
    this.builtin = builtin;
  }

  has(name: string): boolean {
    return fs.existsSync(path.join(this.dir, name, 'agent.json'));
  }

  get(name: string): Agent {
    let agent = this.#cache.get(name);

    if (!agent) {
      agent = this.#load(name);
      this.#cache.set(name, agent);
    }

    return agent;
  }

  list(): Agent[] {
    return fs.readdirSync(this.dir).filter((d) => this.has(d)).map((d) => this.get(d));
  }

  #load(name: string): Agent {
    const dir = path.join(this.dir, name);
    const manifestFile = path.join(dir, 'agent.json');
    const skillFile = path.join(dir, 'SKILL.md');

    if (!fs.existsSync(manifestFile)) {
      throw new Error(`Agent "${ name }" not found (${ manifestFile })`);
    }
    const manifest = JSON.parse(fs.readFileSync(manifestFile, 'utf8')) as AgentManifest;
    const skill = fs.existsSync(skillFile) ? AgentCatalog.parseSkill(fs.readFileSync(skillFile, 'utf8')) : {
      meta: {},
      body: ''
    };

    // Every agent – a configuration's or a built-in one – gets the harness's on/off switch, first among its settings.
    const enabled = StepSwitches.setting({
      ...manifest,
      name
    });

    return {
      ...manifest,
      name,
      dir,
      skill:     skill.body.trim(),
      skillMeta: skill.meta,
      ...(this.builtin ? { builtin: true } : {}),
      settings:  [enabled, ...(manifest.settings || []).filter((s) => s.key !== enabled.key)]
    };
  }

  /** Splits a SKILL.md into its YAML-ish frontmatter (flat `key: value`) and body. */
  static parseSkill(md: string): { meta: Record<string, string>; body: string } {
    const m = md.match(/^---\n([\s\S]*?)\n---\n?/);

    if (!m) {
      return {
        meta: {},
        body: md
      };
    }
    const meta: Record<string, string> = {};

    for (const line of m[1].split('\n')) {
      const kv = line.match(/^(\w[\w-]*):\s*(.*)$/);

      if (kv) {
        meta[kv[1]] = kv[2].trim();
      }
    }

    return {
      meta,
      body: md.slice(m[0].length)
    };
  }
}
