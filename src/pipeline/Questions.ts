import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';
import type { RunAttachment } from '../types.ts';

/** A question as the agent wrote it. `asker` identifies the attempt that asked (Orchestrator tells whose it is). */
export interface AskedQuestion {
  id: string;
  asker: string;
  question: string;
  options?: string[];
  /** When it was asked; always later than the questions already there, so it also gives their order. */
  at: string;
}

/** The user's reply: an answer, or `dismissed` – the agent decides by itself (`expired`: because no answer came in time). */
export interface QuestionReply { answer?: string; attachments?: RunAttachment[]; dismissed?: boolean; expired?: boolean; at: string }

export const MAX_QUESTION_CHARS = 10_000;
export const MAX_OPTIONS = 10;

/**
 * The questions agents ask while they run (whom: InterruptMode), as files of the run folder – like everything of a run, so any
 * process can answer: the agent (through the bundled `ask-user.ts`) writes `questions/<id>.json` and waits for
 * `questions/<id>.answer.json`, written by the dashboard, the API or the CLI.
 */
export class Questions {
  static readonly POLL_MS = 500;

  readonly dir: string;

  constructor(dir: string) {
    this.dir = dir;
  }

  static isValidId(id: string): boolean {
    return /^q-[0-9a-f]{6}$/.test(id);
  }

  /** Files a question; asking the same thing again while it is unanswered returns the one already waiting. */
  ask(asker: string, question: string, options: string[] = []): string {
    const text = question.trim();

    if (!text) {
      throw new Error('the question is empty');
    }
    if (text.length > MAX_QUESTION_CHARS) {
      throw new Error(`the question is longer than ${ MAX_QUESTION_CHARS } characters`);
    }
    if (options.length > MAX_OPTIONS) {
      throw new Error(`at most ${ MAX_OPTIONS } options`);
    }
    const asked = this.list();
    const waiting = asked.find((q) => q.asker === asker && q.question === text && !this.reply(q.id));

    if (waiting) {
      return waiting.id;
    }
    const id = `q-${ crypto.randomBytes(3).toString('hex') }`;
    const file = path.join(this.dir, `${ id }.json`);

    fs.mkdirSync(this.dir, { recursive: true });
    fs.writeFileSync(`${ file }.tmp`, JSON.stringify({
      id,
      asker,
      question: text,
      ...(options.length ? { options } : {}),
      at:       new Date(Math.max(Date.now(), ...asked.map((q) => Date.parse(q.at) + 1))).toISOString()
    } satisfies AskedQuestion));
    fs.renameSync(`${ file }.tmp`, file);

    return id;
  }

  list(): AskedQuestion[] {
    return this.ids().map((id) => this.#read<AskedQuestion>(`${ id }.json`)).filter((q): q is AskedQuestion => q !== null);
  }

  ids(): string[] {
    if (!fs.existsSync(this.dir)) {
      return [];
    }

    return fs.readdirSync(this.dir).map((f) => f.replace(/\.json$/, '')).filter(Questions.isValidId);
  }

  get(id: string): AskedQuestion | null {
    return Questions.isValidId(id) ? this.#read<AskedQuestion>(`${ id }.json`) : null;
  }

  reply(id: string): QuestionReply | null {
    return this.#read<QuestionReply>(`${ id }.answer.json`);
  }

  /** False when it already has a reply: the first one counts. */
  answer(id: string, {
    answer, attachments, dismissed, expired
  }: Omit<QuestionReply, 'at'>): boolean {
    try {
      fs.writeFileSync(path.join(this.dir, `${ id }.answer.json`), JSON.stringify({
        ...(dismissed ? {
          dismissed,
          expired
        } : {
          answer,
          attachments
        }),
        at: new Date().toISOString()
      } satisfies QuestionReply), { flag: 'wx' });

      return true;
    } catch (e) {
      if ((e as NodeJS.ErrnoException).code === 'EEXIST') {
        return false;
      }
      throw e;
    }
  }

  /** The reply once there is one, or null after `timeoutMs`. */
  async wait(id: string, { timeoutMs = Infinity, signal }: { timeoutMs?: number; signal?: AbortSignal } = {}): Promise<QuestionReply | null> {
    const deadline = Date.now() + timeoutMs;

    for (;;) {
      signal?.throwIfAborted();
      const reply = this.reply(id);

      if (reply || Date.now() >= deadline) {
        return reply;
      }
      await new Promise((r) => setTimeout(r, Questions.POLL_MS));
    }
  }

  /** Null for a missing file, or one still being written. */
  #read<T>(file: string): T | null {
    try {
      return JSON.parse(fs.readFileSync(path.join(this.dir, file), 'utf8')) as T;
    } catch {
      return null;
    }
  }
}
