import path from 'node:path';
import { fileURLToPath } from 'node:url';

/** Root of the harness project (the folder containing package.json). */
export const HARNESS_HOME = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
export const DEFAULT_RUNS_DIR = process.env.RANCHER_HARNESS_RUNS || path.join(HARNESS_HOME, '.runs');
export const DEFAULT_SETTINGS_FILE = process.env.RANCHER_HARNESS_SETTINGS || path.join(HARNESS_HOME, 'harness.settings.json');

/**
 * The pipeline config the harness loads. The configuration (pipeline, MCP servers, agents) lives outside the harness:
 * `RANCHER_HARNESS_CONFIG` (also from the harness's `.env`), else `harness.config.json` in the current directory.
 */
export function defaultConfigFile(): string {
  return path.resolve(process.env.RANCHER_HARNESS_CONFIG || 'harness.config.json');
}

/** The agents of a configuration: the `agents` folder next to its config file. */
export function agentsDirOf(configFile: string): string {
  return path.join(path.dirname(path.resolve(configFile)), 'agents');
}
