import { McpConfig } from '../config/McpConfig.ts';
import type { EnvField, McpServerEntry, SettingDecl } from '../types.ts';

/** The parts of an agent that decide what it may receive (a full Agent works). */
export interface ScopedAgent {
  name: string;
  title?: string;
  mcp?: string[];
  settings?: SettingDecl[];
}

/**
 * Least privilege between agents, driven by their agent.json and by mcp.json:
 * - a variable declared by agents (`settings`) or referenced by MCP servers is **scoped**: only the agents that declare
 *   it, or that use (`mcp`) a server needing it, receive it – also when it is exported in the shell;
 * - every other variable (runner logins, custom variables) is **shared** by all agents;
 * - an agent only gets the MCP servers listed in its `mcp`.
 * The Settings page is generated from the same declarations, so adding an agent or a server needs no code change.
 */
export class AgentScope {
  readonly agents: ScopedAgent[];
  readonly servers: Record<string, McpServerEntry>;

  constructor(agents: ScopedAgent[], servers: Record<string, McpServerEntry>) {
    this.agents = agents;
    this.servers = servers;
  }

  /** Every variable some agent or MCP server owns. */
  get scopedKeys(): Set<string> {
    return new Set([
      ...this.agents.flatMap((a) => (a.settings || []).map((s) => s.key)),
      ...Object.values(this.servers).flatMap((e) => McpConfig.variables(e))
    ]);
  }

  /** MCP servers the agent may use (unknown names are ignored; ConfigLoader reports them). */
  serversFor(agent: ScopedAgent): string[] {
    return (agent.mcp || []).filter((n) => this.servers[n]);
  }

  /** Scoped variables the agent receives: its own settings plus those of its MCP servers. */
  keysFor(agent: ScopedAgent): Set<string> {
    return new Set([...(agent.settings || []).map((s) => s.key), ...this.serversFor(agent).flatMap((n) => McpConfig.variables(this.servers[n]))]);
  }

  /** Splits settings values for one agent: what to pass, and which inherited (shell) variables to remove. */
  envFor(agent: ScopedAgent, env: Record<string, string>): { env: Record<string, string>; drop: string[] } {
    const scoped = this.scopedKeys;
    const allowed = this.keysFor(agent);

    return {
      env:  Object.fromEntries(Object.entries(env).filter(([k]) => !scoped.has(k) || allowed.has(k))),
      drop: [...scoped].filter((k) => !allowed.has(k))
    };
  }

  /** Settings fields of agents and MCP servers, with who owns each (for the Settings page and the CLI wizard). */
  fields(): EnvField[] {
    const byKey = new Map<string, EnvField>();
    const add = (decl: SettingDecl, owner: { agent?: string; server?: string }) => {
      const f = byKey.get(decl.key) || {
        key:    decl.key,
        label:  decl.label || decl.key,
        help:   decl.help || '',
        secret: decl.secret ?? AgentScope.looksSecret(decl.key)
      };

      if (decl.required) {
        f.required = true;
      }
      if (decl.type) {
        f.type = decl.type;
      }
      if (decl.harness) {
        f.harness = decl.harness;
        f.defaults = decl.defaults;
      }
      if (decl.default !== undefined) {
        f.default = decl.default;
      }
      if (owner.agent) {
        f.agents = [...new Set([...f.agents || [], owner.agent])];
      }
      if (owner.server) {
        f.mcpServers = [...new Set([...f.mcpServers || [], owner.server])];
      }
      byKey.set(decl.key, f);
    };

    for (const a of this.agents) {
      for (const s of a.settings || []) {
        add(s, { agent: a.name });
      }
    }
    for (const [name, e] of Object.entries(this.servers)) {
      for (const key of McpConfig.variables(e)) {
        add(e.settings?.find((s) => s.key === key) || {
          key,
          label: key,
          help:  `Used by the ${ name } MCP server (mcp.json)`
        }, { server: name });
      }
    }

    return [...byKey.values()];
  }

  static looksSecret(key: string): boolean {
    return /TOKEN|KEY|PASSWORD|SECRET/i.test(key);
  }
}
