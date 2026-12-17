import crypto from 'node:crypto';
import fs from 'node:fs';
import http from 'node:http';
import path from 'node:path';
import type { AddressInfo } from 'node:net';
import express, { type Express } from 'express';
import { ConfigController } from './controllers/ConfigController.ts';
import { McpController } from './controllers/McpController.ts';
import { RunsController } from './controllers/RunsController.ts';
import { RunInputParser } from '../pipeline/RunInputParser.ts';
import { McpEndpoint, loadOpenApiSpec, withRunInputs } from './McpEndpoint.ts';
import { stringify } from 'yaml';
import { SettingsController } from './controllers/SettingsController.ts';
import {
  apiNotFound, errorHandler, hostGuard, noStore, requireJson
} from './middleware.ts';
import { AgentCatalog } from '../config/AgentCatalog.ts';
import { ConnectionTester } from '../runners/ConnectionTester.ts';
import { StateController } from './controllers/StateController.ts';
import { HARNESS_HOME } from '../paths.ts';
import type { RunManager } from '../pipeline/RunManager.ts';

export interface DashboardServerOptions {
  runs: RunManager;
  catalog?: AgentCatalog;
  /** Built Vue app; `npm run build` writes dashboard/dist. */
  staticDir?: string;
}

/**
 * The dashboard: an Express app serving the Vue UI and the JSON/SSE API.
 * It binds to 127.0.0.1 by default and only answers known Host headers (see middleware.ts).
 */
export class DashboardServer {
  readonly app: Express;
  readonly runs: RunManager;
  /** Changes on every start: the dashboard reloads when it sees a new one (e.g. after a restart). */
  readonly bootId = crypto.randomUUID();
  /** Set when the process will restart to apply a configuration change (see requestRestart). */
  restart: { reason: string; since: string } | null = null;
  readonly staticDir: string;
  #server: http.Server | null = null;

  constructor({ runs, catalog = runs.catalog, staticDir = path.join(HARNESS_HOME, 'dashboard', 'dist') }: DashboardServerOptions) {
    this.runs = runs;
    this.staticDir = staticDir;
    this.app = this.#createApp(catalog);
  }

  get port(): number | null {
    const addr = this.#server?.address();

    return addr && typeof addr === 'object' ? addr.port : null;
  }

  listen(port = 4848, host = '127.0.0.1'): Promise<AddressInfo> {
    this.runs.repository.ensureDir();

    return new Promise((resolve, reject) => {
      const server = this.app.listen(port, host);

      server.once('error', reject);
      server.once('listening', () => {
        this.#server = server;
        resolve(server.address() as AddressInfo);
      });
    });
  }

  /**
   * Restarts the process to apply a configuration change, as soon as no run is executing (a restart would kill it).
   * The process exits; in Kubernetes the container is restarted, and the dashboard reloads when the new boot answers.
   */
  requestRestart(reason: string, { exit = (code: number): void => process.exit(code), pollMs = 3000 }: { exit?: (code: number) => void; pollMs?: number } = {}): void {
    if (this.restart) {
      return;
    }
    this.restart = {
      reason,
      since: new Date().toISOString()
    };
    // eslint-disable-next-line no-console -- server log
    console.log(`↻ restart requested: ${ reason } – waiting for ${ this.runs.activeCount } running run(s)`);
    const tick = setInterval(() => {
      if (this.runs.activeCount) {
        return;
      }
      clearInterval(tick);
      // eslint-disable-next-line no-console -- server log
      console.log('↻ restarting to apply the new configuration');
      void this.close().finally(() => exit(0));
    }, pollMs);
  }

  /** Stops accepting connections and drops open SSE streams. */
  close(): Promise<void> {
    const server = this.#server;

    this.#server = null;
    if (!server) {
      return Promise.resolve();
    }
    server.closeAllConnections();

    return new Promise((resolve, reject) => server.close((err) => (err ? reject(err) : resolve())));
  }

  #createApp(catalog: AgentCatalog): Express {
    const { config, settings } = this.runs;
    const app = express();
    const api = express.Router();

    app.disable('x-powered-by');
    // Liveness/readiness probes call the pod IP, so they are answered before the Host check.
    app.get('/healthz', (_req, res) => void res.json({
      ok:     true,
      bootId: this.bootId
    }));
    app.use(hostGuard());

    api.use(noStore, requireJson, express.json({ limit: '20mb' }));
    api.get('/status', (_req, res) => void res.json({
      bootId:  this.bootId,
      restart: this.restart && {
        ...this.restart,
        waitingForRuns: this.runs.activeCount
      }
    }));
    api.use('/config', new ConfigController(config, settings, catalog).router);
    api.use('/settings', new SettingsController(config, settings, new ConnectionTester(config), () => this.runs.scope().fields()).router);
    api.use('/runs', new RunsController(this.runs).router);
    api.use('/mcp', new McpController(this.runs.oauth).router);
    api.use('/state', new StateController(this.runs.stateStore).router);
    const spec = withRunInputs(loadOpenApiSpec(), new RunInputParser(config).schema());

    api.get('/openapi.json', (_req, res) => void res.json(spec));
    api.get('/openapi.yaml', (_req, res) => void res.type('application/yaml').send(stringify(spec)));
    api.use(apiNotFound);
    // /api/v1 is the stable API (openapi.yaml); /api is the same router, used by the dashboard.
    app.use('/api/v1', api);
    app.use('/api', api);

    // The API as an MCP server (streamable HTTP, stateless): its tools are the `x-mcp-tool` operations of openapi.yaml.
    const mcp = new McpEndpoint(spec, () => `http://127.0.0.1:${ this.port }/api/v1`);

    app.post('/mcp', express.json({ limit: '1mb' }), (req, res, next) => void mcp.handle(req, res).catch(next));
    app.all('/mcp', (_req, res) => void res.status(405).json({
      jsonrpc: '2.0',
      error:   {
        code:    -32000,
        message: 'Method not allowed: POST /mcp (stateless streamable HTTP)'
      },
      id: null
    }));

    app.use(express.static(this.staticDir));
    app.use((_req, res) => {
      const built = fs.existsSync(path.join(this.staticDir, 'index.html'));

      res.status(404).type('text/plain').send(built ? 'not found' : 'dashboard not built – run `npm run build` first');
    });
    app.use(errorHandler);

    return app;
  }
}
