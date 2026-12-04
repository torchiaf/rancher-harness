import type { AgentCatalog } from '../config/AgentCatalog.ts';
import type { AgentManifest, HarnessConfig, SettingDecl } from '../types.ts';

/**
 * Turning the pipeline's nodes on and off. Every agent has an `<AGENT>_ENABLED` setting (added by the harness): a step
 * whose agent is disabled is reported `skipped` without running the agent. Its default is agent.json `args.enabled`,
 * else true; a run can override it per step (New-run form, CLI `--disable`/`--enable`, API `enabled`).
 */
export class StepSwitches {
  /** `issue-analyst` → `ISSUE_ANALYST_ENABLED`. */
  static key(agent: string): string {
    return `${ agent.toUpperCase().replace(/[^A-Z0-9]+/g, '_') }_ENABLED`;
  }

  /** The setting the harness adds to every agent. */
  static setting(agent: Pick<AgentManifest, 'name' | 'args'>): SettingDecl {
    return {
      key:     StepSwitches.key(agent.name),
      label:   'Enabled',
      type:    'boolean',
      default: String(agent.args?.enabled !== false),
      help:    'Whether its step runs by default; a run can still turn it on or off. A disabled step is reported skipped and its agent does not start.'
    };
  }

  /** `true`/`false` (also 1/0, yes/no, on/off); undefined when empty or unknown. */
  static parse(value: string | undefined): boolean | undefined {
    if (value === undefined) return undefined;
    if (/^(true|1|yes|on)$/i.test(value.trim())) return true;
    if (/^(false|0|no|off)$/i.test(value.trim())) return false;

    return undefined;
  }

  /** Whether each step runs by default: its agent's setting (an exported variable wins), else `args.enabled`, else true. */
  static defaults(config: HarnessConfig, catalog: AgentCatalog, env: Record<string, string>): Record<string, boolean> {
    return Object.fromEntries(config.steps.map((s) => {
      const key = StepSwitches.key(s.agent);
      const value = StepSwitches.parse(process.env[key]) ?? StepSwitches.parse(env[key]);

      return [s.id, value ?? (catalog.has(s.agent) ? catalog.get(s.agent).args?.enabled !== false : true)];
    }));
  }

  /** Checks a run's overrides (`{ <step id>: boolean }`); throws on unknown steps or non-boolean values. */
  static check(config: HarnessConfig, overrides: unknown): Record<string, boolean> {
    if (overrides === undefined || overrides === null) return {};
    if (typeof overrides !== 'object' || Array.isArray(overrides)) throw new Error('"enabled" must be an object: { "<step id>": true | false }');
    const ids = config.steps.map((s) => s.id);

    for (const [id, value] of Object.entries(overrides)) {
      if (!ids.includes(id)) throw new Error(`"enabled": unknown step "${ id }" (steps: ${ ids.join(', ') })`);
      if (typeof value !== 'boolean') throw new Error(`"enabled.${ id }" must be true or false`);
    }

    return overrides as Record<string, boolean>;
  }

  /** The steps disabled in a run: the defaults with the run's overrides, plus the steps that require a disabled one. */
  static disabled(config: HarnessConfig, catalog: AgentCatalog, env: Record<string, string>, overrides: Record<string, boolean> = {}): string[] {
    const enabled = { ...StepSwitches.defaults(config, catalog, env), ...StepSwitches.check(config, overrides) };

    return StepSwitches.withRequirements(config.steps, config.steps.map((s) => s.id).filter((id) => !enabled[id]));
  }

  /** `off` plus every step that requires (step `requires`, transitively) a step that is off. */
  static withRequirements(steps: { id: string; requires?: string[] }[], off: string[]): string[] {
    const result = new Set(off);
    let grew = true;

    while (grew) {
      grew = false;
      for (const s of steps) {
        if (!result.has(s.id) && (s.requires || []).some((r) => result.has(r))) {
          result.add(s.id);
          grew = true;
        }
      }
    }

    return steps.map((s) => s.id).filter((id) => result.has(id));
  }
}
