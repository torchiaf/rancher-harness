import fs from 'node:fs';
import crypto from 'node:crypto';
import { ChatLog } from './ChatLog.ts';
import { ChatPrompt } from './ChatPrompt.ts';
import { Builtins } from '../config/Builtins.ts';
import { ChatRejected, errorMessage } from '../errors.ts';
import { answererOf } from '../pipeline/InterruptMode.ts';
import { Orchestrator } from '../pipeline/Orchestrator.ts';
import type { RunManager } from '../pipeline/RunManager.ts';
import type {
  Agent, AttachmentInput, ChatMessage, ChatReply, Runner, RunState
} from '../types.ts';

export interface ChatInput {
  text: string;
  /** The agent the message is for; without one, the harness replies. */
  agent?: string;
  attachments?: AttachmentInput[];
  via?: ChatMessage['via'];
}

/**
 * The chat of each run: the user writes to one of its agents or, without a tag, to the harness, at any time – also
 * after the run ended. Each message starts a session of that agent with the run's runner (ChatPrompt), which writes the
 * reply to a file: it is shown as soon as it is there, and before that, what the agent does. While an agent of the run waits for the user (Questions), its question must be answered first.
 */
export class ChatService {
  static readonly MAX_REPLIES = 3;
  static readonly TIMEOUT_MS = 15 * 60_000;

  readonly #runs: RunManager;
  readonly #builtins: Builtins;
  /** The replies being written in this process, by message id. */
  readonly #active = new Map<string, { run: string; abort: AbortController; doing?: string }>();

  constructor(runs: RunManager, builtins: Builtins = Builtins.default) {
    this.#runs = runs;
    this.#builtins = builtins;
  }

  messages(runId: string): ChatMessage[] {
    const dir = this.#runs.repository.runDir(runId);

    if (!dir) {
      return [];
    }
    const log = new ChatLog(dir);

    return log.messages().map((m) => {
      if (m.status !== 'pending') {
        return m;
      }
      const active = this.#active.get(m.id);

      // A reply nobody is writing any more: the harness restarted meanwhile.
      return active ? {
        ...m,
        text:  ChatService.#written(log, m.id),
        doing: active.doing
      } : {
        ...m,
        status: 'failed',
        error:  'interrupted: the harness restarted'
      };
    });
  }

  /** The text of a reply, as far as its agent wrote it. */
  static #written(log: ChatLog, id: string): string {
    const file = log.path(`${ id }.md`);

    return fs.existsSync(file) ? fs.readFileSync(file, 'utf8').trim() : '';
  }

  /**
   * What an agent does, from new lines of its log: the last one that is not indented, as the details of a step are, without the
   * symbols before it and what comes after a gap (how long it took). Undefined when there is none.
   */
  static doing(lines: string): string | undefined {
    return lines.split('\n').filter((l) => /^ ?\S/.test(l)).at(-1)?.replace(/[*`]/g, '')
      .replace(/^[^\p{L}\p{N}~/]+/u, '')
      .replace(/\s{2,}.*$/, '')
      .slice(0, 200) || undefined;
  }

  /** The reply to a message; undefined for an unknown one. */
  replyTo(runId: string, messageId: string): ChatMessage | undefined {
    return this.messages(runId).find((m) => m.replyTo === messageId);
  }

  /** The replies to notify the user of, shortened: those that ended; not the ones they stopped, nor those another agent asked for. */
  replies(runId: string): ChatReply[] {
    const messages = this.messages(runId);
    const viaApi = new Set(messages.filter((m) => m.via).map((m) => m.id));

    return messages.filter((m) => (m.status === 'done' || m.status === 'failed') && !viaApi.has(m.replyTo!)).map((m) => ({
      id:    m.id,
      agent: m.agent,
      text:  (m.text || m.error || '').slice(0, 200),
      ...(m.status === 'failed' ? { failed: true } : {})
    }));
  }

  /** Adds the user's message and starts the reply; null for an unknown run. */
  send(runId: string, {
    text, agent, attachments, via
  }: ChatInput): ChatMessage | null {
    const run = this.#runs.repository.get(runId);
    const store = this.#runs.repository.open(runId);

    if (!run || !store) {
      return null;
    }
    // A question for another harness does not close the chat: two that work together may ask each other at the same time.
    const waiting = answererOf(run) === 'user' && run.questions?.find((q) => q.status === 'open');

    if (waiting) {
      throw new ChatRejected(`${ run.steps[waiting.step]?.title || waiting.step } is waiting for your reply`);
    }
    if ([...this.#active.values()].filter((a) => a.run === runId).length >= ChatService.MAX_REPLIES) {
      throw new ChatRejected(`${ ChatService.MAX_REPLIES } replies are being written – wait for one, or stop it`);
    }
    if (via && this.#builtins.steps.some((s) => s.agent === agent && s.state)) {
      throw new ChatRejected(`"${ agent }" keeps a document across runs: only the user can write to it, in the dashboard`);
    }
    const replier = agent ? this.#agentOf(run, agent) : this.#builtins.chatAgent;
    const runner = this.#runs.runnerOf(run);
    const log = new ChatLog(store.dir);
    const earlier = log.messages();
    const message: ChatMessage = {
      id:   ChatService.#id(),
      role: 'user',
      agent,
      text,
      at:   new Date().toISOString(),
      ...(via ? { via } : {}),
      ...(attachments?.length ? { attachments: store.saveAttachments(attachments) } : {})
    };
    const reply: ChatMessage = {
      id:      ChatService.#id(),
      role:    'agent',
      agent,
      text:    '',
      at:      message.at,
      status:  'pending',
      replyTo: message.id
    };
    const abort = new AbortController();

    this.#active.set(reply.id, {
      run: runId,
      abort
    });
    log.save([...earlier, message, reply]);
    void this.#reply({
      run,
      log,
      runDir: store.dir,
      runner,
      agent:  replier,
      message,
      earlier,
      id:     reply.id,
      signal: AbortSignal.any([abort.signal, AbortSignal.timeout(ChatService.TIMEOUT_MS)])
    }).then((result) => {
      // The run may have been deleted meanwhile: its folder must not come back.
      if (fs.existsSync(log.dir)) {
        log.save(log.messages().map((m) => (m.id === reply.id ? {
          ...m,
          ...(abort.signal.aborted ? {
            status: 'stopped' as const,
            text:   ChatService.#written(log, reply.id)
          } : result),
          at: new Date().toISOString()
        } : m)));
      }
      this.#active.delete(reply.id);
    });

    return message;
  }

  /** Stops writing a reply; false when it is not being written. */
  stop(runId: string, messageId: string): boolean {
    const active = this.#active.get(messageId);

    if (active?.run !== runId) {
      return false;
    }
    active.abort.abort();

    return true;
  }

  stopAll(runId: string): void {
    for (const [id, { run }] of this.#active) {
      if (run === runId) {
        this.stop(runId, id);
      }
    }
  }

  static #id(): string {
    return `m-${ crypto.randomBytes(4).toString('hex') }`;
  }

  #agentOf(run: RunState, name: string): Agent {
    const catalog = Object.values(run.builtins || {}).some((s) => s.agent === name) ? this.#builtins.catalog : Object.values(run.steps).some((s) => s.agent === name) ? this.#runs.catalog : null;

    if (!catalog?.has(name)) {
      throw new ChatRejected(`"${ name }" is not an agent of this run`);
    }

    return catalog.get(name);
  }

  async #reply({
    run, log, runDir, runner, agent, message, earlier, id, signal
  }: {
    run: RunState; log: ChatLog; runDir: string; runner: Runner; agent: Agent; message: ChatMessage; earlier: ChatMessage[]; id: string; signal: AbortSignal;
  }): Promise<Pick<ChatMessage, 'status' | 'text' | 'error' | 'note'>> {
    const step = agent.builtin ? this.#builtins.steps.find((s) => s.agent === agent.name && s.state) : undefined;
    const store = this.#runs.stateStore;
    const replyFile = log.path(`${ id }.md`);
    let release = () => {};

    try {
      let previous = '';
      let document;

      if (step?.state) {
        const lock = store.lock(step.id, step.state);

        release = () => void lock.then((unlock) => unlock());
        await Promise.race([lock, new Promise((_, reject) => signal.addEventListener('abort', () => reject(signal.reason), { once: true }))]);
        previous = await store.read(step.id, step.state);
        document = {
          file: log.path(`${ id }-${ step.state }`),
          name: step.state
        };
        fs.writeFileSync(document.file, previous);
      }
      const prompt = ChatPrompt.build({
        config:        this.#runs.config,
        run,
        runDir,
        agent,
        message,
        earlier,
        replyFile,
        document,
        stateLocation: store.backend.location
      });
      const promptFile = log.path(`${ id }.prompt.md`);

      fs.writeFileSync(promptFile, prompt);
      await runner.execute({
        step:         {
          id:    'chat',
          agent: agent.name
        },
        agent,
        prompt,
        promptFile,
        artifactPath: log.path(`${ id }.json`),
        markdownPath: replyFile,
        inputs:       run.inputs,
        context:      [],
        feedback:     null,
        iteration:    1,
        attempt:      1,
        // A passed run's own checkout is gone.
        cwd:          fs.existsSync(run.checkout.path) ? run.checkout.path : runDir,
        runDir,
        toolsDir:     Orchestrator.toolsDir(this.#runs.config),
        chat:         { message: message.text },
        signal,
        log:          (line) => {
          // Not when the run was deleted meanwhile.
          if (fs.existsSync(log.dir)) {
            fs.appendFileSync(log.path(`${ id }.log`), line.endsWith('\n') ? line : `${ line }\n`);
          }
          const active = this.#active.get(id);

          if (active) {
            // The runner logs the command it starts: `$ copilot …`.
            active.doing = line.startsWith('$ ') ? undefined : ChatService.doing(line) || active.doing;
          }
        }
      });
      const text = ChatService.#written(log, id);

      if (!text) {
        throw new Error(`no reply was written (see chat/${ id }.log in the run folder)`);
      }
      const next = document ? fs.readFileSync(document.file, 'utf8') : previous;

      if (!step?.state || next === previous) {
        return {
          status: 'done',
          text
        };
      }
      try {
        await store.write(step.id, step.state, next);
      } catch (e) {
        return {
          status: 'failed',
          text,
          error:  `${ step.state } was not saved: ${ errorMessage(e) }`
        };
      }

      return {
        status: 'done',
        text,
        note:   `${ step.state } saved`
      };
    } catch (e) {
      return {
        status: 'failed',
        text:   ChatService.#written(log, id),
        error:  (e as Error).name === 'TimeoutError' ? 'no reply within 15 minutes' : errorMessage(e)
      };
    } finally {
      release();
    }
  }
}
