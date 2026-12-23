import fs from 'node:fs';
import path from 'node:path';
import { ConfigError } from '../errors.ts';
import { HARNESS_HOME } from '../paths.ts';
import { AgentCatalog } from './AgentCatalog.ts';
import type { Agent } from '../types.ts';

/** A built-in step: an agent of the engine, attached to a phase of every run. */
export interface BuiltinStepConfig {
  id: string;
  agent: string;
  /** `after`: once the pipeline has ended (passed or failed; again after each rerun pass). */
  phase: 'after';
  /**
   * A document the step keeps across runs (a file name, e.g. `NOTES.md`): its agent gets it, edits it in place, and
   * the engine saves it when the agent succeeds (a file locally, a ConfigMap key in Kubernetes).
   */
  state?: string;
  /** `steps`: its state document is added to the prompt of every step of the pipeline. */
  shares?: 'steps';
  /** How the steps should read the shared document: put above it in their prompt. */
  shareNote?: string;
}

/**
 * The engine's built-in agents and steps, in the harness's `builtins/` folder – the same shape as a configuration:
 * `builtins.json` (the steps: when they run, the document each keeps across runs and who it is shared with) and
 * `agents/<name>/{agent.json,SKILL.md}`. Every pipeline runs them; the engine knows nothing else about any of them.
 */
export class Builtins {
  static readonly DIR = path.join(HARNESS_HOME, 'builtins');
  static readonly PHASES = ['after'];
  static readonly SHARES = ['steps'];
  static readonly FILE = /^[-._a-zA-Z0-9]+$/;
  static #default: Builtins | null = null;

  readonly dir: string;
  readonly catalog: AgentCatalog;
  readonly steps: BuiltinStepConfig[];
  /** The agent that replies in the chat of a run when the user tags none. */
  readonly chatAgent: Agent;

  constructor(dir: string = Builtins.DIR) {
    this.dir = dir;
    this.catalog = new AgentCatalog(path.join(dir, 'agents'), { builtin: true });
    const file = path.join(dir, 'builtins.json');

    const declared = fs.existsSync(file) ? JSON.parse(fs.readFileSync(file, 'utf8')) as { steps?: BuiltinStepConfig[]; chat?: string } : {};
    const errors: string[] = [];

    this.steps = declared.steps || [];
    if (!declared.chat || !this.catalog.has(declared.chat)) {
      errors.push(`"chat" must name the built-in agent that replies in the chat (got "${ declared.chat || '' }")`);
    }
    const ids = new Set<string>();

    for (const s of this.steps) {
      if (!s.id || !s.agent) {
        errors.push(`built-in step ${ JSON.stringify(s) } needs "id" and "agent"`);
      } else if (!this.catalog.has(s.agent)) {
        errors.push(`built-in step "${ s.id }" uses unknown agent "${ s.agent }"`);
      }
      if (!Builtins.PHASES.includes(s.phase)) {
        errors.push(`built-in step "${ s.id }" has unknown phase "${ s.phase }" (${ Builtins.PHASES.join(', ') })`);
      }
      if (s.state !== undefined && (!Builtins.FILE.test(s.state) || s.state.startsWith('.'))) {
        errors.push(`built-in step "${ s.id }": "state" must be a file name, e.g. "NOTES.md"`);
      }
      if (s.shares !== undefined && !Builtins.SHARES.includes(s.shares)) {
        errors.push(`built-in step "${ s.id }" shares with unknown "${ s.shares }" (${ Builtins.SHARES.join(', ') })`);
      }
      if (s.shares && !s.state) {
        errors.push(`built-in step "${ s.id }" shares its state, but has no "state"`);
      }
      if (s.shareNote !== undefined && (typeof s.shareNote !== 'string' || !s.shares)) {
        errors.push(`built-in step "${ s.id }": "shareNote" must be a string, and needs "shares"`);
      }
      if (ids.has(s.id)) {
        errors.push(`duplicate built-in step id "${ s.id }"`);
      }
      ids.add(s.id);
    }
    if (errors.length) {
      throw new ConfigError(`Invalid built-ins (${ file }):\n  - ${ errors.join('\n  - ') }`);
    }
    this.chatAgent = this.catalog.get(declared.chat!);
  }

  /** The harness's own built-ins (loaded once). */
  static get default(): Builtins {
    Builtins.#default ??= new Builtins();

    return Builtins.#default;
  }

  /** The agents of the built-in steps. */
  agents(): Agent[] {
    return [...new Set(this.steps.map((s) => s.agent))].map((a) => this.catalog.get(a));
  }

  /** The state documents the built-in steps keep (`state`), as `{ step, file }`. */
  stateDocuments(): { step: string; file: string }[] {
    return this.steps.flatMap((s) => (s.state ? [{
      step: s.id,
      file: s.state
    }] : []));
  }

  /** Step ids and agent names a configuration may not use (they would collide with the built-ins). */
  reserved(): { steps: Set<string>; agents: Set<string> } {
    return {
      steps:  new Set(this.steps.map((s) => s.id)),
      agents: new Set([...this.steps.map((s) => s.agent), this.chatAgent.name])
    };
  }
}
