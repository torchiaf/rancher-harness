import type { McpServerView } from './api.ts';

export interface McpStatus { text: string; cls: '' | 'ok' | 'off' }

/** Status of an MCP server as shown in the dashboard. `isSet` tells whether a variable has a value. */
export function mcpStatus(server: McpServerView | undefined, isSet: (key: string) => boolean): McpStatus {
  if (!server) {
    return {
      text: 'not in mcp.json',
      cls:  'off'
    };
  }
  if (server.auth === 'not-applicable') {
    return {
      text: 'local',
      cls:  ''
    };
  }
  if (server.auth === 'connected') {
    return {
      text: 'connected (OAuth)',
      cls:  'ok'
    };
  }
  if (server.env.length && server.env.every(isSet)) {
    return {
      text: 'token set',
      cls:  'ok'
    };
  }

  return {
    text: server.auth === 'expired' ? 'expired' : 'not connected',
    cls:  'off'
  };
}
