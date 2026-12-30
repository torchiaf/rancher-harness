import fs from 'node:fs';
import { AgentFailure } from '../errors.ts';
import path from 'node:path';
import { spawn } from 'node:child_process';
import { McpConfig } from '../config/McpConfig.ts';
import type { AgentScope } from '../settings/AgentScope.ts';
import type { McpServerEntry, Runner, RunnerContext } from '../types.ts';

/**
 * Agents run in a process group of their own (POSIX), so stopping one stops everything it started – shells, servers,
 * MCP servers, browser-sidecar clients – not only the agent CLI. The groups still running are stopped when the harness
 * exits, or on SIGINT/SIGTERM when nothing else handles them (the CLI's own handlers cancel the run instead).
 */
const GROUPS = process.platform !== 'win32';
const running = new Set<number>();

function stopGroup(pid: number, sig: NodeJS.Signals): void {
  try {
    process.kill(-pid, sig);
  } catch {
    // Already gone.
  }
}

function stopAll(): void {
  for (const pid of running) {
    stopGroup(pid, 'SIGKILL');
  }
}

let cleanupInstalled = false;

function installCleanup(): void {
  if (cleanupInstalled) {
    return;
  }
  cleanupInstalled = true;
  process.on('exit', stopAll);
  for (const sig of ['SIGINT', 'SIGTERM'] as const) {
    process.on(sig, () => {
      if (process.listenerCount(sig) > 1) {
        return;
      }
      stopAll();
      process.exit(sig === 'SIGINT' ? 130 : 143);
    });
  }
}

export interface CommandRunnerOptions {
  command: string[];
  /** Appended after the command template (model and extra args from settings). */
  extraArgs?: string[];
  env?: Record<string, string>;
  mcpConfig?: string;
  /** OAuth access token for an MCP server (see McpOAuth), or null when it is not connected. */
  tokenFor?: (server: string) => Promise<string | null>;
  /** Limits each agent to its own variables and MCP servers (see AgentScope). Without it every agent gets everything. */
  scope?: AgentScope;
}

/** Linux refuses an argument of 128 KB (`spawn E2BIG`); the rest is for what the command template puts around the prompt. */
const MAX_PROMPT_BYTES = 127 * 1024;

export interface SpawnOptions {
  cwd: string;
  env?: Record<string, string>;
  /** Variables of the harness process the child must not inherit. */
  dropEnv?: string[];
  signal: AbortSignal;
  log: (text: string) => void;
}

/**
 * Runs any agent CLI headless (the `command` of a runner in the config). Placeholders in the command template:
 * {prompt} {promptFile} {artifact} {markdown} {cwd} {runDir} {agentDir} {toolsDir} {mcpConfig}.
 */
export class CommandRunner implements Runner {
  readonly command: string[];
  readonly extraArgs: string[];
  readonly env: Record<string, string>;
  readonly mcpConfig: string;
  readonly #tokenFor?: (server: string) => Promise<string | null>;
  readonly #scope?: AgentScope;

  constructor({
    command, extraArgs = [], env = {}, mcpConfig = '', tokenFor, scope
  }: CommandRunnerOptions) {
    if (!command.length) {
      throw new Error('command runner needs a non-empty "command" array');
    }
    this.command = command;
    this.extraArgs = extraArgs;
    this.env = env;
    this.mcpConfig = mcpConfig;
    this.#tokenFor = tokenFor;
    this.#scope = scope;
  }

  async execute(ctx: RunnerContext): Promise<void> {
    if (!fs.existsSync(ctx.cwd)) {
      throw new Error(`no checkout at "${ ctx.cwd }" – clone the repository or pass --checkout <path>`);
    }

    const { env, drop } = this.#scope ? this.#scope.envFor(ctx.agent, this.env) : {
      env:  this.env,
      drop: []
    };
    const inherited = Object.fromEntries(Object.entries(process.env).filter(([k]) => !drop.includes(k)));
    const missing = (ctx.agent.settings || []).filter((s) => s.required && !(env[s.key] || inherited[s.key]));

    if (missing.length) {
      throw new AgentFailure('blocked', `${ ctx.agent.title } needs ${ missing.map((s) => `${ s.label } (${ s.key })`).join(', ') } – set ${ missing.length > 1 ? 'them' : 'it' } in the agent's settings (Agents page) or with \`npm run settings -- set env.<KEY> <value>\``);
    }
    const mcpConfig = this.mcpConfig ? await CommandRunner.resolveMcpConfig(this.mcpConfig, {
      ...inherited,
      ...env
    }, ctx.runDir, {
      log:      ctx.log,
      tokenFor: this.#tokenFor,
      servers:  this.#scope?.serversFor(ctx.agent)
    }) : '';
    const [bin, ...args] = CommandRunner.expand([...this.command, ...this.extraArgs], {
      prompt:     CommandRunner.promptArgument(ctx),
      promptFile: ctx.promptFile,
      artifact:   ctx.artifactPath,
      markdown:   ctx.markdownPath,
      cwd:        ctx.cwd,
      runDir:     ctx.runDir,
      agentDir:   ctx.agent.dir,
      toolsDir:   ctx.toolsDir,
      mcpConfig
    });

    try {
      await CommandRunner.spawn(bin, args, {
        cwd: ctx.cwd,
        env: {
          ...env,
          RANCHER_HARNESS_ARTIFACT:  ctx.artifactPath,
          // Empty unless the run is in interrupt mode, so an agent never inherits them (e.g. a harness started by another one).
          RANCHER_HARNESS_QUESTIONS: ctx.questions?.dir || '',
          RANCHER_HARNESS_ASKER:     ctx.questions?.asker || ''
        },
        dropEnv: drop,
        signal:  ctx.signal,
        log:     ctx.log
      });
    } finally {
      // It may hold OAuth access tokens: do not leave it in the run folder.
      if (mcpConfig) {
        fs.rmSync(mcpConfig, { force: true });
      }
    }
  }

  /**
   * Writes the MCP config for one agent session: servers connected through OAuth (McpOAuth) get their access token as
   * `Authorization: Bearer …`; a server whose config still references an unset `${VAR}` is left out instead of
   * failing with a broken header. `${VAR:-default}` is filled in here – the variable, else the default (may be empty) –
   * and never leaves a server out. `servers` limits it to the agent's MCP servers. Harness-only fields (`oauth`,
   * `settings`) are removed. Returns the file path (mode 600).
   */
  static async resolveMcpConfig(
    file: string,
    env: Record<string, string | undefined>,
    runDir: string,
    { log = () => {}, tokenFor, servers: only }: { log?: (text: string) => void; tokenFor?: (server: string) => Promise<string | null>; servers?: string[] } = {}
  ): Promise<string> {
    const config = JSON.parse(fs.readFileSync(file, 'utf8')) as { mcpServers?: Record<string, McpServerEntry> };
    const servers: Record<string, Record<string, unknown>> = {};
    const skipped: string[] = [];
    const oauth: string[] = [];

    for (const [name, entry] of Object.entries(config.mcpServers || {})) {
      if (only && !only.includes(name)) {
        continue;
      }
      const server = CommandRunner.withDefaults(McpConfig.forAgent(entry), env);
      const token = server.url && tokenFor ? await tokenFor(name) : null;

      if (token) {
        server.headers = {
          ...server.headers as Record<string, string>,
          Authorization: `Bearer ${ token }`
        };
        oauth.push(name);
      }
      const missing = [...JSON.stringify(server).matchAll(/\$\{(\w+)\}/g)].map((m) => m[1]).filter((v) => !env[v]);

      if (missing.length) {
        skipped.push(`${ name } (${ [...new Set(missing)].join(', ') } not set)`);
      } else {
        servers[name] = server;
      }
    }
    if (oauth.length) {
      log(`MCP servers signed in with OAuth: ${ oauth.join(', ') }`);
    }
    if (skipped.length) {
      log(`MCP servers skipped: ${ skipped.join('; ') }`);
    }
    const out = path.join(runDir, `mcp-${ process.pid }-${ Date.now() }.json`);

    fs.writeFileSync(out, `${ JSON.stringify({
      ...config,
      mcpServers: servers
    }, null, 2) }\n`, { mode: 0o600 });

    return out;
  }

  /** `${VAR:-default}` → the variable's value, else the default, in every string of an MCP server entry. */
  static withDefaults<T>(value: T, env: Record<string, string | undefined>): T {
    if (typeof value === 'string') {
      return value.replace(/\$\{(\w+):-([^}]*)\}/g, (_m, k: string, d: string) => env[k] || d) as T;
    }
    if (Array.isArray(value)) {
      return value.map((v) => CommandRunner.withDefaults(v, env)) as T;
    }
    if (value && typeof value === 'object') {
      return Object.fromEntries(Object.entries(value).map(([k, v]) => [k, CommandRunner.withDefaults(v, env)])) as T;
    }

    return value;
  }

  /** The prompt, or where to read it when it is too long for the command line. */
  static promptArgument({ prompt, promptFile, log }: Pick<RunnerContext, 'prompt' | 'promptFile' | 'log'>): string {
    const size = Buffer.byteLength(prompt);

    if (size <= MAX_PROMPT_BYTES) {
      return prompt;
    }
    log(`The prompt is too long for the command line (${ Math.round(size / 1024) } KB): the agent reads it from ${ promptFile }`);

    return `Your task is in the file ${ promptFile }. Read all of it first, to its last line, in parts when your tool cuts it. Then do exactly what it says, as if it were written here.`;
  }

  /** Replaces {placeholders} in each argument; unknown placeholders are kept. */
  static expand(template: string[], vars: Record<string, string>): string[] {
    return template.map((part) => part.replace(/\{(\w+)\}/g, (m, k: string) => vars[k] ?? m));
  }

  /** Spawns the agent without a shell (argv array), so prompt content cannot inject commands. */
  static spawn(bin: string, args: string[], {
    cwd, env = {}, dropEnv = [], signal, log
  }: SpawnOptions): Promise<void> {
    log(`$ ${ bin } ${ args.map((a) => (a.length > 80 ? `${ a.slice(0, 77) }...` : a)).join(' ') }`);

    return new Promise<void>((resolve, reject) => {
      const inherited = Object.fromEntries(Object.entries(process.env).filter(([k]) => !dropEnv.includes(k)));
      const child = spawn(bin, args, {
        cwd,
        env: {
          ...inherited,
          ...env
        },
        stdio:    ['ignore', 'pipe', 'pipe'],
        detached: GROUPS
      });
      const pid = child.pid;
      const kill = () => {
        if (GROUPS && pid) {
          stopGroup(pid, 'SIGTERM');
          setTimeout(() => stopGroup(pid, 'SIGKILL'), 5000).unref();
        } else {
          child.kill('SIGTERM');
          setTimeout(() => child.exitCode === null && child.kill('SIGKILL'), 5000).unref();
        }
      };

      if (GROUPS && pid) {
        installCleanup();
        running.add(pid);
      }

      if (signal.aborted) {
        kill();
      }
      signal.addEventListener('abort', kill, { once: true });
      const stdout = CommandRunner.lineLogger(log);
      const stderr = CommandRunner.lineLogger(log);

      // utf8 encoding keeps multi-byte characters intact across chunk boundaries.
      child.stdout.setEncoding('utf8').on('data', stdout.write);
      child.stderr.setEncoding('utf8').on('data', stderr.write);
      child.on('error', (err: NodeJS.ErrnoException) => {
        reject(new Error(err.code === 'ENOENT' ? `"${ bin }" is not installed or not on PATH` : err.message));
      });
      child.on('close', (code, sig) => {
        stdout.flush();
        stderr.flush();
        signal.removeEventListener('abort', kill);
        if (GROUPS && pid) {
          // What the agent left running in the background (a server, a watcher) ends with it.
          running.delete(pid);
          stopGroup(pid, 'SIGTERM');
        }
        if (signal.aborted) {
          return reject(signal.reason);
        }
        if (code !== 0) {
          return reject(new Error(`${ bin } exited with ${ code ?? sig }`));
        }
        resolve();
      });
    });
  }

  /**
   * Re-assembles stream chunks (which split at arbitrary points) into whole lines, so each `log` call
   * receives complete lines. `flush` emits a trailing partial line when the stream ends.
   */
  static lineLogger(log: (text: string) => void) {
    let pending = '';

    return {
      write: (chunk: string) => {
        pending += chunk;
        const end = pending.lastIndexOf('\n');

        if (end < 0) {
          return;
        }
        log(pending.slice(0, end + 1));
        pending = pending.slice(end + 1);
      },
      flush: () => {
        if (pending) {
          log(pending);
        }
        pending = '';
      }
    };
  }
}
