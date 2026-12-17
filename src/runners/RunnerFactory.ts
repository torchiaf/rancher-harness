import path from 'node:path';
import { CommandRunner } from './CommandRunner.ts';
import { SimulateRunner } from './SimulateRunner.ts';
import { SettingsService } from '../settings/SettingsService.ts';
import { AgentScope } from '../settings/AgentScope.ts';
import { Builtins } from '../config/Builtins.ts';
import { McpConfig } from '../config/McpConfig.ts';
import type { AgentCatalog } from '../config/AgentCatalog.ts';
import type { McpOAuth } from '../oauth/McpOAuth.ts';
import type { HarnessConfig, Runner, Settings } from '../types.ts';

/** Builds the runner configured under `runners.<name>` in harness.config.json, with the local settings applied. */
export class RunnerFactory {
  readonly config: HarnessConfig;
  readonly oauth?: McpOAuth;
  readonly catalog?: AgentCatalog;

  constructor(config: HarnessConfig, oauth?: McpOAuth, catalog?: AgentCatalog) {
    this.config = config;
    this.oauth = oauth;
    this.catalog = catalog;
  }

  /** Who may receive which variables and MCP servers, from the agents' agent.json and mcp.json (re-read each time). */
  scope(): AgentScope | undefined {
    return this.catalog ? new AgentScope([...this.catalog.list(), ...Builtins.default.agents()], McpConfig.read(this.mcpConfigPath)) : undefined;
  }

  get names(): string[] {
    return Object.keys(this.config.runners);
  }

  has(name: string): boolean {
    return !!this.config.runners[name];
  }

  get mcpConfigPath(): string {
    return this.config.mcpConfig ? path.resolve(this.config.dir || '.', this.config.mcpConfig) : '';
  }

  create(name: string, settings: Settings = {}): Runner {
    const opts = this.config.runners[name];

    if (!opts) {
      throw new Error(`Unknown runner "${ name }". Configured: ${ this.names.join(', ') }`);
    }

    if (name === 'simulate') {
      const speed = process.env.RANCHER_HARNESS_SIM_SPEED;

      return new SimulateRunner({
        ...opts,
        ...(speed ? { speed: Number(speed) } : {})
      }, this.config.loop);
    }

    if (!opts.command) {
      throw new Error(`runner "${ name }" needs a "command" array`);
    }

    return new CommandRunner({
      command:   opts.command,
      extraArgs: SettingsService.runnerArgs(this.config, name, settings),
      env:       {
        ...opts.env,
        ...SettingsService.agentEnv(settings)
      },
      mcpConfig: this.mcpConfigPath,
      tokenFor:  this.oauth ? (server) => this.oauth!.accessToken(server) : undefined,
      scope:     this.scope()
    });
  }
}
