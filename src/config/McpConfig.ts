import fs from 'node:fs';
import type { McpServerEntry } from '../types.ts';

/** Reads mcp.json (the MCP servers agents may use) and inspects its entries. */
export class McpConfig {
  /** Harness-only fields of an entry, removed before the config is handed to an agent CLI. */
  static readonly HARNESS_FIELDS = ['oauth', 'settings'] as const;

  static read(file: string): Record<string, McpServerEntry> {
    if (!file || !fs.existsSync(file)) {
      return {};
    }

    return (JSON.parse(fs.readFileSync(file, 'utf8')) as { mcpServers?: Record<string, McpServerEntry> }).mcpServers || {};
  }

  /** Settings variables an entry needs: `${VAR}` references outside `oauth`, plus its declared `settings`. */
  static variables(entry: McpServerEntry): string[] {
    const { oauth: _oauth, settings = [], ...rest } = entry;
    const refs = [...JSON.stringify(rest).matchAll(/\$\{(\w+)\}/g)].map((m) => m[1]);

    return [...new Set([...refs, ...settings.map((s) => s.key)])];
  }

  /** The entry an agent CLI receives (harness-only fields removed). */
  static forAgent(entry: McpServerEntry): Record<string, unknown> {
    const out: Record<string, unknown> = { ...entry };

    for (const f of McpConfig.HARNESS_FIELDS) {
      delete out[f];
    }

    return out;
  }
}
