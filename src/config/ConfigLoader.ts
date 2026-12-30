import fs from 'node:fs';
import path from 'node:path';
import { ConfigError } from '../errors.ts';
import { defaultConfigFile } from '../paths.ts';
import { directDependencies, downstream } from '../pipeline/dag.ts';
import { AgentCatalog } from './AgentCatalog.ts';
import { Builtins } from './Builtins.ts';
import { McpConfig } from './McpConfig.ts';
import { RunInputParser } from '../pipeline/RunInputParser.ts';
import { HarnessState, LOOP_GATE } from '../pipeline/HarnessGraphBuilder.ts';
import type { HarnessConfig } from '../types.ts';

/** Loads and validates the committed pipeline definition (harness.config.json). */
export class ConfigLoader {
  readonly catalog: AgentCatalog;
  readonly builtins: Builtins;

  constructor(catalog: AgentCatalog = new AgentCatalog(), builtins: Builtins = Builtins.default) {
    this.catalog = catalog;
    this.builtins = builtins;
  }

  load(file: string = defaultConfigFile()): HarnessConfig {
    const config = JSON.parse(fs.readFileSync(file, 'utf8')) as HarnessConfig;

    config.dir = path.dirname(path.resolve(file));

    return this.validate(config);
  }

  /** The repositories the pipeline works on: the one it checks out, and those of its steps. */
  static repos(config: HarnessConfig): string[] {
    return [...new Set([config.checkout?.repo, ...config.steps.map((s) => s.target)].filter((r) => !!r))] as string[];
  }

  /** Throws a ConfigError listing every problem; returns the config unchanged otherwise. */
  validate(config: HarnessConfig): HarnessConfig {
    const errors: string[] = [];
    const ids = new Set<string>();
    const steps = Array.isArray(config.steps) ? config.steps : [];

    if (!steps.length) {
      errors.push('"steps" must be a non-empty array');
    }
    if (config.url && !/^https?:\/\//.test(config.url)) {
      errors.push('"url" must be an http(s) address');
    }
    if ('target' in config) {
      errors.push('"target" is now "checkout" (the repository the agents work in); "target" is for steps');
    }
    const setup = config.checkout?.setup;

    if (setup !== undefined && (!Array.isArray(setup) || !setup.length || setup.some((a) => typeof a !== 'string'))) {
      errors.push('"checkout.setup" must be a non-empty array of strings (a command and its arguments)');
    }
    const reserved = this.builtins.reserved();
    // Step ids are LangGraph node names: they cannot be one of the graph's state fields or nodes.
    const graphNames = new Set([...Object.keys(HarnessState.spec), LOOP_GATE, '__start__', '__end__']);

    for (const s of steps) {
      if (graphNames.has(s.id)) {
        errors.push(`step id "${ s.id }" is reserved by the pipeline graph (${ [...graphNames].join(', ') }) – rename the step`);
      }
      if (reserved.steps.has(s.id)) {
        errors.push(`step id "${ s.id }" is used by a built-in step of the harness – rename the step`);
      }
      if (reserved.agents.has(s.agent)) {
        errors.push(`agent name "${ s.agent }" is used by a built-in agent of the harness – rename the agent`);
      }
      if (s.target !== undefined && (typeof s.target !== 'string' || !s.target)) {
        errors.push(`step "${ s.id }": "target" must be one repository (GitHub "owner/name", or a git URL)`);
      }
      if (!s.id || !s.agent) {
        errors.push(`step ${ JSON.stringify(s) } needs "id" and "agent"`);
      } else if (!this.catalog.has(s.agent)) {
        errors.push(`step "${ s.id }" uses unknown agent "${ s.agent }" (no agents/${ s.agent }/agent.json)`);
      }
      if (ids.has(s.id)) {
        errors.push(`duplicate step id "${ s.id }"`);
      }
      ids.add(s.id);
    }
    for (const s of steps) {
      for (const d of s.dependsOn || []) {
        if (!ids.has(d)) {
          errors.push(`step "${ s.id }" depends on unknown step "${ d }"`);
        }
      }
      for (const r of s.requires || []) {
        if (!ids.has(r) || r === s.id) {
          errors.push(`step "${ s.id }" requires unknown step "${ r }"`);
        }
      }
    }
    // An agent is only its agent.json and SKILL.md: tools live in the tools folder, nothing else belongs to an agent.
    for (const agent of new Set(steps.map((s) => s.agent).filter((a) => a && this.catalog.has(a)))) {
      const extra = fs.readdirSync(this.catalog.get(agent).dir).filter((f) => f !== 'agent.json' && f !== 'SKILL.md');

      if (extra.length) {
        errors.push(`agent "${ agent }" may only contain agent.json and SKILL.md, found: ${ extra.join(', ') }`);
      }
    }
    // Agents may only name MCP servers that mcp.json defines.
    const servers = McpConfig.read(config.mcpConfig ? path.resolve(config.dir || '.', config.mcpConfig) : '');

    for (const agent of new Set(steps.map((s) => s.agent).filter((a) => a && this.catalog.has(a)))) {
      for (const name of this.catalog.get(agent).mcp || []) {
        if (!servers[name]) {
          errors.push(`agent "${ agent }" uses MCP server "${ name }", which is not defined in ${ config.mcpConfig || 'mcp.json' }`);
        }
      }
    }
    errors.push(...ConfigLoader.cycles(config));
    if (config.loop && ids.has(config.loop.from)) {
      for (const s of steps) {
        const deps = directDependencies(steps, s);

        if (deps.includes(config.loop.from) && deps.length > 1) {
          errors.push(`step "${ s.id }" runs after the loop (it depends on "${ config.loop.from }"), so that must be its only direct dependency, not ${ deps.join(', ') }`);
        }
      }
    }
    if (!config.runners?.[config.runner]) {
      errors.push(`default runner "${ config.runner }" is not defined in "runners"`);
    }
    if (config.loop) {
      const { from, to } = config.loop;

      if (!ids.has(from) || !ids.has(to)) {
        errors.push(`loop references unknown steps (${ from } -> ${ to })`);
      } else if (!downstream(steps, to).has(from)) {
        errors.push(`loop.from "${ from }" must depend (transitively) on loop.to "${ to }"`);
      }
    }

    const inputKeys = new Set<string>();

    for (const d of config.inputs || []) {
      if (!d.key || !d.label) {
        errors.push(`input ${ JSON.stringify(d) } needs "key" and "label"`);
      } else if (RunInputParser.CORE.includes(d.key) || inputKeys.has(d.key)) {
        errors.push(`input "${ d.key }" is a core input or declared twice`);
      }
      if (!RunInputParser.TYPES.includes(d.type)) {
        errors.push(`input "${ d.key }" has unknown type "${ d.type }" (${ RunInputParser.TYPES.join(', ') })`);
      }
      if (d.required && d.form === false) {
        errors.push(`input "${ d.key }" is required, so it cannot have "form": false: no run could start from the dashboard`);
      }
      inputKeys.add(d.key);
    }
    if (errors.length) {
      throw new ConfigError(`Invalid harness config:\n  - ${ errors.join('\n  - ') }`);
    }

    return config;
  }

  /** The implement/test loop is modelled by `loop`, never as a dependency edge, so the graph must be acyclic. */
  static cycles(config: HarnessConfig): string[] {
    const errors: string[] = [];
    const byId = new Map((config.steps || []).map((s) => [s.id, s]));
    const visiting = new Set<string>();
    const visited = new Set<string>();
    const visit = (id: string, trail: string[]): void => {
      if (visited.has(id) || !byId.has(id)) {
        return;
      }
      if (visiting.has(id)) {
        errors.push(`dependency cycle: ${ [...trail, id].join(' -> ') }`);

        return;
      }
      visiting.add(id);
      for (const d of byId.get(id)?.dependsOn || []) {
        visit(d, [...trail, id]);
      }
      visiting.delete(id);
      visited.add(id);
    };

    for (const id of byId.keys()) {
      visit(id, []);
    }

    return errors;
  }
}
