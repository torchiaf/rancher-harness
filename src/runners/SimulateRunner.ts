import fs from 'node:fs';
import type {
  Artifact, LoopConfig, RunnerConfig, Runner, RunnerContext
} from '../types.ts';

function sleep(ms: number, signal: AbortSignal): Promise<void> {
  return new Promise((resolve, reject) => {
    if (signal.aborted) {
      return reject(signal.reason);
    }
    const t = setTimeout(resolve, ms);

    signal.addEventListener('abort', () => {
      clearTimeout(t);
      reject(signal.reason);
    }, { once: true });
  });
}

/**
 * Offline, deterministic stand-in for real agents, so the orchestrator, the loop and the dashboard can be demoed and
 * tested without credentials. Each agent gets an artifact that satisfies its output contract (`output.required`,
 * `output.nonEmptyUnless`); the loop source fails its first `failFirst` iterations, with feedback, to exercise the loop.
 */
export class SimulateRunner implements Runner {
  readonly options: RunnerConfig;
  readonly #loop?: LoopConfig;

  constructor(options: RunnerConfig = {}, loop?: LoopConfig) {
    this.options = options;
    this.#loop = loop;
  }

  async execute(ctx: RunnerContext): Promise<void> {
    const { logs, artifact } = this.result(ctx);
    const speed = this.options.speed ?? 1;

    ctx.log(`[simulate] ${ ctx.agent.title } – iteration ${ ctx.iteration }`);
    for (const line of logs) {
      await sleep(speed * (400 + Math.random() * 600), ctx.signal);
      ctx.log(line);
    }
    fs.writeFileSync(ctx.artifactPath, JSON.stringify(artifact, null, 2));
    fs.writeFileSync(ctx.markdownPath, `# ${ ctx.agent.title }\n\n${ artifact.summary || artifact.reason }\n`);
  }

  result(ctx: RunnerContext): { logs: string[]; artifact: Artifact } {
    const { required, nonEmptyUnless = {} } = ctx.agent.output;
    const artifact: Artifact = {
      status:  'done',
      summary: `${ ctx.agent.title } (simulated)`
    };
    const logs = [`Reading ${ ctx.context.length } upstream artifact(s)`, `Writing ${ required.join(', ') }`];

    for (const f of required) {
      if (!(f in artifact)) {
        artifact[f] = [];
      }
    }
    for (const reason of Object.values(nonEmptyUnless)) {
      artifact[reason] = 'simulated run';
    }

    const loop = this.#loop;

    if (loop && ctx.step.id === loop.from) {
      const failing = ctx.iteration <= (this.options.failFirst ?? 0);

      artifact[loop.until.field] = failing ? 'fail' : loop.until.equals;
      artifact.summary = failing ? `simulated failure (iteration ${ ctx.iteration })` : 'simulated pass';
      if (loop.feedbackField) {
        artifact[loop.feedbackField] = failing ? [{ message: `simulated failure ${ ctx.iteration }` }] : [];
      }
      logs.push(failing ? '✖ simulated failure' : '✔ simulated pass');
    }
    if (ctx.feedback) {
      logs.unshift(`Addressing ${ (ctx.feedback.items as unknown[] | undefined)?.length ?? 0 } item(s) of feedback`);
    }

    return {
      logs,
      artifact
    };
  }
}
