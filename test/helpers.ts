import type { StateStore } from '../src/storage/StateStore.ts';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import type { TestContext } from 'node:test';
import { ConfigLoader } from '../src/config/ConfigLoader.ts';
import { AgentCatalog } from '../src/config/AgentCatalog.ts';
import { RunManager } from '../src/pipeline/RunManager.ts';
import { DashboardServer } from '../src/server/DashboardServer.ts';
import { SettingsService } from '../src/settings/SettingsService.ts';
import { RunRepository } from '../src/storage/RunRepository.ts';
import type { HarnessConfig, Runner } from '../src/types.ts';
import type { McpOAuth } from '../src/oauth/McpOAuth.ts';

/**
 * Tests run on a test-only pipeline (test/fixtures/pipeline): neutral agents and steps that exercise the engine,
 * so they never depend on the real agents or on how the real pipeline is wired.
 *   start → side (optional) ∥ prep → make ⇄ check (loop until check reports `pass`)
 */
export const FIXTURE_DIR = path.join(import.meta.dirname, 'fixtures', 'pipeline');
export const fixtureAgents = () => new AgentCatalog(path.join(FIXTURE_DIR, 'agents'));
export const catalog = fixtureAgents();
export const config = new ConfigLoader(catalog).load(path.join(FIXTURE_DIR, 'harness.config.json'));

export const tmpDir = (prefix = 'rh-test-') => fs.mkdtempSync(path.join(os.tmpdir(), prefix));

/** A RunManager on an isolated runs folder and settings file (never the developer's real ones). */
export function runManager({
  runner, cfg = config, dir = tmpDir(), agents = catalog, oauth, stateStore
}: { runner?: Runner; cfg?: HarnessConfig; dir?: string; agents?: AgentCatalog; oauth?: McpOAuth; stateStore?: StateStore } = {}) {
  return new RunManager({
    config:     cfg,
    repository: new RunRepository(dir),
    settings:   new SettingsService(path.join(dir, 'settings.json')),
    catalog:    agents,
    oauth,
    stateStore,
    runnerFor:  runner ? () => runner : undefined
  });
}

/** Starts a DashboardServer on a random port, closed when the test ends. */
export async function startServer(t: TestContext, options: Parameters<typeof runManager>[0] = {}) {
  const runs = runManager(options);
  const server = new DashboardServer({ runs });
  const { port } = await server.listen(0);

  t.after(() => server.close());

  return {
    base:         `http://127.0.0.1:${ port }`,
    runs,
    server,
    dir:          runs.repository.dir,
    settingsFile: runs.settings.file
  };
}
