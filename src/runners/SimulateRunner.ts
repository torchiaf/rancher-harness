import fs from 'node:fs';
import { Questions } from '../pipeline/Questions.ts';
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
 * In a run's chat it answers with a fixed text. In interrupt mode, the loop target has an example conversation on its first iteration: the user's replies are
 * simulated too, unless the user is faster.
 */
export class SimulateRunner implements Runner {
  static readonly REPLY_MS = 4000;

  readonly options: RunnerConfig;
  readonly #loop?: LoopConfig;

  constructor(options: RunnerConfig = {}, loop?: LoopConfig) {
    this.options = options;
    this.#loop = loop;
  }

  async execute(ctx: RunnerContext): Promise<void> {
    if (ctx.chat) {
      for (const line of ['Reading the log of the run', 'Looking at its artifacts']) {
        ctx.log(line);
        await sleep((this.options.speed ?? 1) * 1000, ctx.signal);
      }
      fs.writeFileSync(ctx.markdownPath, `This is a **simulated reply** from \`${ ctx.agent.name }\`. A real agent would read the logs and files of the run to answer:\n\n- ${ ctx.chat.message.split('\n')[0] }\n`);

      return;
    }
    const { logs, artifact } = this.result(ctx);
    const speed = this.options.speed ?? 1;

    ctx.log(`[simulate] ${ ctx.agent.title } – iteration ${ ctx.iteration }`);
    for (const line of logs) {
      await sleep(speed * (400 + Math.random() * 600), ctx.signal);
      ctx.log(line);
    }
    if (ctx.step.id === this.#loop?.to && ctx.iteration === 1) {
      artifact.summary += await this.#converse(ctx);
    }
    fs.writeFileSync(ctx.artifactPath, JSON.stringify(artifact, null, 2));
    fs.writeFileSync(ctx.markdownPath, `# ${ ctx.agent.title }\n\n${ artifact.summary || artifact.reason }\n`);
  }

  /** Two questions, the second one built on the first answer; returns what was decided, for the summary. */
  async #converse(ctx: RunnerContext): Promise<string> {
    const approach = await this.#ask(ctx, [
      'I found **two ways** to do this (simulated question):',
      '- **Simple**: reuse what is already there, a small change',
      '- **Thorough**: a new component, with its own tests',
      '',
      'Which one do you prefer?'
    ].join('\n'), 'Thorough', ['Simple', 'Thorough']);

    if (!approach) {
      return '';
    }
    const extra = await this.#ask(ctx, `Thanks, I go with **${ approach }**. Is there anything I should pay attention to?`, 'Yes: keep the change small, and add a test for it.');

    return ` – you chose "${ approach }"${ extra ? ` and said "${ extra }"` : '' }`;
  }

  /** The answer: `mock` in the user's place after a moment to read the question, unless they reply first. Empty outside interrupt mode. */
  async #ask(ctx: RunnerContext, question: string, mock: string, options: string[] = []): Promise<string> {
    if (!ctx.questions) {
      return '';
    }
    const questions = new Questions(ctx.questions.dir);
    const id = questions.ask(ctx.questions.asker, question, options);

    ctx.log(`Asked (question ${ id }). Waiting for the answer…`);
    let reply = await questions.wait(id, {
      timeoutMs: (this.options.speed ?? 1) * SimulateRunner.REPLY_MS,
      signal:    ctx.signal
    });

    if (!reply) {
      questions.answer(id, { answer: mock });
      reply = questions.reply(id);
    }
    ctx.log(reply?.answer ? `The answer: ${ reply.answer }` : 'It is left to the agent');

    return reply?.answer || '';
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
