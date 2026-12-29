import { Router, type Request } from 'express';
import { HttpError } from '../HttpError.ts';
import { StepSwitches } from '../../pipeline/StepSwitches.ts';
import { RunInputParser } from '../../pipeline/RunInputParser.ts';
import { RunEventStream } from '../RunEventStream.ts';
import { RunResult } from '../../pipeline/RunResult.ts';
import { RunRepository } from '../../storage/RunRepository.ts';
import { MAX_ATTACHMENT_BYTES, MAX_ATTACHMENTS } from '../../storage/RunStore.ts';
import { ChatService } from '../../chat/ChatService.ts';
import { ChatRejected, RerunRejected } from '../../errors.ts';
import type { RunManager } from '../../pipeline/RunManager.ts';
import type { AttachmentInput, RunInputs, RunState } from '../../types.ts';

const MAX_CHAT_CHARS = 20_000;
/** How long a call may wait for news: under the 5-minute read timeout of MCP clients. */
const MAX_WAIT_MS = 240_000;
/** How long an agent of a run started through /api/v1 waits for an answer: its caller may be gone. */
const API_ANSWER_TIMEOUT_SEC = 30 * 60;

/**
 * Mounted at /api/runs and /api/v1/runs (documented in openapi.ts):
 * GET    /api/runs[?status&limit&view] runs, newest first: summaries (`view=full`: whole states)
 * POST   /api/runs                    start a run { inputs, notes?, title?, enabled?, attachments?, runner?, maxIterations?, interruptMode?, checkout?, callbackUrl?, from? } (`issue`: inputs.issue; `from`: a run to start again)
 *                                     → 202 (Idempotency-Key header: a repeat returns the same run with 200)
 * GET    /api/runs/:id                run state
 * GET    /api/runs/:id/result         outcome and the latest artifact of every step
 * GET    /api/runs/:id/wait[?since]   the steps that finished since `since`, the questions waiting for an answer and the replies
 *                                     to API messages, once there is one or the run ended (at most after 4 minutes)
 * DELETE /api/runs/:id[?force=1]      delete a run folder
 * GET    /api/runs/:id/events         Server-Sent Events stream
 * POST   /api/runs/:id/cancel         cancel a run
 * GET    /api/runs/:id/chat           the messages of the run's chat, also sent in the events stream (`chat`)
 * POST   /api/runs/:id/chat           write to an agent of the run, or to the harness { text, agent?, attachments? } → 202
 * GET    /api/runs/:id/chat/:message/reply   the reply to a message, once it ended (at most after 4 minutes: `pending`)
 * POST   /api/runs/:id/chat/:message/stop   stop writing a reply
 * POST   /api/runs/:id/questions/:question  answer what an agent asked { answer, attachments? } – or { dismiss: true }: it decides
 * POST   /api/runs/:id/rerun          restart from a step { step, prompt?, attachments?, interruptMode? } (interrupts the run if executing)
 * GET    /api/runs/:id/files/*path    a file from the run folder (prompts, artifacts, logs, SUMMARY.md)
 *
 * Runs started or rerun through /api/v1 (other agents and services, MCP) have interrupt mode only when the request itself
 * turns it on, whatever the setting or the run they come from: their caller must know that it has to answer. Then the
 * agents wait for an answer for 30 minutes at most.
 */
export class RunsController {
  readonly router = Router();
  readonly #runs: RunManager;
  readonly #chat: ChatService;

  constructor(runs: RunManager) {
    this.#runs = runs;
    this.#chat = new ChatService(runs);
    const { router } = this;

    router.param('id', (_req, _res, next, id: string) => next(RunRepository.isValidId(id) ? undefined : HttpError.badRequest('bad run id')));

    // Summaries by default (an agent asking "what is running?" needs a few lines per run); `view=full` returns the
    // whole state of every run, for the dashboard – which also gets the replies in their chats, to notify the user.
    router.get('/', (req, res) => {
      const full = req.query.view === 'full';
      const statuses = typeof req.query.status === 'string' ? req.query.status.split(',').filter(Boolean) : [];
      const limit = Number(req.query.limit) > 0 ? Number(req.query.limit) : full ? Infinity : 20;
      const runs = this.#repository.list().filter((r) => !statuses.length || statuses.includes(r.status)).slice(0, limit);

      if (full && !RunsController.#isAgentApi(req)) {
        res.json(runs.map((r) => ({
          ...r,
          replies: this.#chat.replies(r.id)
        })));

        return;
      }
      res.json(full ? runs : runs.map((r) => RunResult.summary(r)));
    });
    router.post('/', (req, res) => {
      const key = req.get('idempotency-key')?.trim();
      const existing = key ? this.#runs.findByIdempotencyKey(key) : null;
      const { id, status } = existing || {
        id:     this.#start(req, key).id,
        status: 'running'
      };
      const self = `${ req.baseUrl }/${ id }`;

      // A repeated request (same Idempotency-Key) gets the run it started, with 200 instead of 202.
      res.status(existing ? 200 : 202).location(self).json({
        id,
        status,
        links: {
          self,
          result:    `${ self }/result`,
          events:    `${ self }/events`,
          dashboard: `#/runs/${ id }`
        }
      });
    });
    router.get('/:id', (req, res) => {
      const state = this.#repository.get(req.params.id);

      if (!state) {
        throw HttpError.notFound('run not found');
      }
      res.json(state);
    });
    router.get('/:id/result', (req, res) => {
      const state = this.#repository.get(req.params.id);

      if (!state) {
        throw HttpError.notFound('run not found');
      }
      res.json(RunResult.build(state, this.#repository));
    });
    // Long-poll for a caller following a run (e.g. an agent through MCP): it returns what happened since `since` (the
    // previous call's cursor), as soon as something did or the run ended – at most MAX_WAIT_MS later.
    router.get('/:id/wait', async(req, res) => {
      const deadline = Date.now() + MAX_WAIT_MS;
      const ended = (s: RunState) => ['passed', 'failed', 'cancelled'].includes(s.status);
      let state = this.#repository.get(req.params.id);

      if (!state) {
        throw HttpError.notFound('run not found');
      }
      // Without a cursor (the first call), from the start of the run: steps that finished before the call are reported.
      const since = typeof req.query.since === 'string' && !Number.isNaN(Date.parse(req.query.since)) ? new Date(req.query.since).toISOString() : state.createdAt;
      const read = (s: RunState) => RunResult.progress(s, since, this.#chat.messages(s.id));
      let progress = read(state);

      while (!RunResult.hasNews(progress, since) && !ended(state) && Date.now() < deadline && !req.socket.destroyed) {
        await new Promise((r) => setTimeout(r, 1000));
        state = this.#repository.get(req.params.id) || state;
        progress = read(state);
      }
      res.json(progress);
    });
    router.delete('/:id', (req, res) => {
      const result = this.#runs.delete(req.params.id, { force: req.query.force === '1' });

      if (result === 'not-found') {
        throw HttpError.notFound('run not found');
      }
      if (result === 'active') {
        throw HttpError.conflict('run is still executing – cancel it first');
      }
      if (result === 'running') {
        throw HttpError.conflict('run is marked running (it may still be executing in another process) – retry with force');
      }
      this.#chat.stopAll(req.params.id);
      res.json({ ok: true });
    });
    router.get('/:id/events', (req, res) => {
      new RunEventStream(this.#repository, this.#chat, req.params.id, res).start();
    });
    router.post('/:id/cancel', (req, res) => {
      if (!this.#runs.cancel(req.params.id)) {
        throw HttpError.notFound('run not found');
      }
      res.status(202).json({ ok: true });
    });
    router.get('/:id/chat', (req, res) => {
      if (!this.#repository.get(req.params.id)) {
        throw HttpError.notFound('run not found');
      }
      res.json(this.#chat.messages(req.params.id));
    });
    router.get('/:id/chat/:message/reply', async(req, res) => {
      const deadline = Date.now() + MAX_WAIT_MS;
      const read = () => this.#chat.replyTo(req.params.id, req.params.message);
      let reply = read();

      while (reply?.status === 'pending' && Date.now() < deadline && !req.socket.destroyed) {
        await new Promise((r) => setTimeout(r, 1000));
        reply = read();
      }
      if (!reply) {
        throw HttpError.notFound('message not found');
      }
      res.json(reply);
    });
    router.post('/:id/chat', (req, res) => {
      const { text, agent, attachments } = (req.body || {}) as Record<string, unknown>;

      if (typeof text !== 'string' || !text.trim()) {
        throw HttpError.badRequest('"text" must be a non-empty string');
      }
      if (text.length > MAX_CHAT_CHARS) {
        throw HttpError.badRequest(`the message is longer than ${ MAX_CHAT_CHARS } characters – attach it as a file`);
      }
      if (agent !== undefined && (typeof agent !== 'string' || !agent)) {
        throw HttpError.badRequest('"agent" must be the id of an agent of the run');
      }
      try {
        const message = this.#chat.send(req.params.id, {
          text:        text.trim(),
          agent:       agent as string | undefined,
          attachments: this.#parseAttachments(attachments),
          via:         RunsController.#isAgentApi(req) ? 'api' : undefined
        });

        if (!message) {
          throw HttpError.notFound('run not found');
        }
        res.status(202).json(message);
      } catch (err) {
        throw err instanceof ChatRejected ? HttpError.conflict(err.message) : err;
      }
    });
    router.post('/:id/chat/:message/stop', (req, res) => {
      if (!this.#chat.stop(req.params.id, req.params.message)) {
        throw HttpError.conflict('this reply is not being written any more');
      }
      res.json({ ok: true });
    });
    router.post('/:id/questions/:question', (req, res) => {
      const { answer, dismiss, attachments } = (req.body || {}) as Record<string, unknown>;

      if (dismiss !== true && (typeof answer !== 'string' || !answer.trim())) {
        throw HttpError.badRequest('"answer" must be a non-empty string (or send "dismiss": true to let the agent decide)');
      }
      const result = this.#runs.answer(req.params.id, req.params.question, dismiss === true ? { dismissed: true } : { answer: (answer as string).trim() }, this.#parseAttachments(attachments));

      if (result === 'not-found') {
        throw HttpError.notFound('question not found');
      }
      if (result === 'closed') {
        throw HttpError.conflict('the question is not waiting for an answer any more');
      }
      res.json({ ok: true });
    });
    router.post('/:id/rerun', async(req, res) => {
      const body = (req.body || {}) as Record<string, unknown>;

      if (!body.step) {
        throw HttpError.badRequest('"step" is required');
      }
      if (body.prompt !== undefined && typeof body.prompt !== 'string') {
        throw HttpError.badRequest('"prompt" must be a string');
      }
      if (body.interruptMode !== undefined && typeof body.interruptMode !== 'boolean') {
        throw HttpError.badRequest('"interruptMode" must be a boolean');
      }
      const attachments = this.#parseAttachments(body.attachments);

      try {
        if (!await this.#runs.rerun(req.params.id, String(body.step), body.prompt as string | undefined, {
          attachments,
          ...RunsController.#interruptMode(req)
        })) {
          throw HttpError.notFound('run not found');
        }
      } catch (err) {
        if (err instanceof RerunRejected) {
          throw HttpError.conflict(err.message);
        }
        throw err;
      }
      res.status(202).json({ ok: true });
    });
    router.get('/:id/files/*path', (req, res) => {
      const rel = ([] as string[]).concat((req.params as Record<string, string | string[]>).path).join('/');
      const file = this.#repository.file(req.params.id, rel);

      if (!file) {
        throw HttpError.notFound('file not found');
      }
      res.sendFile(file, {
        headers:  { 'cache-control': 'no-store' },
        dotfiles: 'allow'
      });
    });
  }

  /** /api/v1 is the API of other agents and services (MCP calls it too); the dashboard uses /api. */
  static #isAgentApi(req: Request): boolean {
    return req.baseUrl.startsWith('/api/v1');
  }

  /** The interrupt mode of a run a request starts or reruns: what it asks for, else `inherited` – off for other agents. */
  static #interruptMode(req: Request, inherited?: boolean): { interruptMode?: boolean; answerTimeoutSec?: number } {
    const asked = (req.body as { interruptMode?: boolean } | undefined)?.interruptMode;

    if (!RunsController.#isAgentApi(req)) {
      return { interruptMode: asked ?? inherited };
    }

    return asked ? {
      interruptMode:    true,
      answerTimeoutSec: API_ANSWER_TIMEOUT_SEC
    } : { interruptMode: false };
  }

  get #repository(): RunRepository {
    return this.#runs.repository;
  }

  #start(req: Request, idempotencyKey?: string): { id: string } {
    const body = this.#withRunDefaults((req.body || {}) as Record<string, unknown>);

    const callbackUrl = body.callbackUrl === undefined ? undefined : String(body.callbackUrl);

    if (callbackUrl && !/^https?:\/\//.test(callbackUrl)) {
      throw HttpError.badRequest('"callbackUrl" must be an http(s) URL');
    }
    const runnerName = body.runner ? String(body.runner) : undefined;

    if (runnerName && !this.#runs.config.runners[runnerName]) {
      throw HttpError.badRequest(`unknown runner "${ runnerName }"`);
    }
    const limits = body.maxIterations ? { maxIterations: Math.max(1, Math.min(10, Number(body.maxIterations))) } : {};
    let enabled: Record<string, boolean>;

    try {
      enabled = StepSwitches.check(this.#runs.config, body.enabled);
    } catch (e) {
      throw HttpError.badRequest((e as Error).message);
    }
    if (body.interruptMode !== undefined && typeof body.interruptMode !== 'boolean') {
      throw HttpError.badRequest('"interruptMode" must be a boolean');
    }
    const attachments = this.#parseAttachments(body.attachments);
    const run = this.#runs.start({
      inputs:          this.#toInputs(body),
      runnerName,
      limits,
      checkoutPath:    body.checkout ? String(body.checkout) : undefined,
      callbackUrl,
      idempotencyKey,
      enabled,
      attachments,
      ...RunsController.#interruptMode(req, body.interruptMode as boolean | undefined)
    });

    return { id: run.store.runId };
  }

  #parseAttachments(raw: unknown): AttachmentInput[] | undefined {
    if (raw === undefined) {
      return undefined;
    }
    if (!Array.isArray(raw)) {
      throw HttpError.badRequest('"attachments" must be an array');
    }
    if (raw.length > MAX_ATTACHMENTS) {
      throw HttpError.badRequest(`at most ${ MAX_ATTACHMENTS } files may be attached`);
    }

    return raw.map((item, i) => {
      if (!item || typeof item !== 'object') {
        throw HttpError.badRequest(`attachments[${ i }] must be an object`);
      }
      const { name, content, type } = item as Record<string, unknown>;

      if (typeof name !== 'string' || !name.trim()) {
        throw HttpError.badRequest(`attachments[${ i }].name is required`);
      }
      if (typeof content !== 'string') {
        throw HttpError.badRequest(`attachments[${ i }].content must be a base64 string`);
      }
      if (Buffer.byteLength(content, 'base64') > MAX_ATTACHMENT_BYTES) {
        throw HttpError.badRequest(`attachment "${ name }" exceeds the ${ Math.round(MAX_ATTACHMENT_BYTES / 1024 / 1024) } MB limit`);
      }

      return {
        name: name.trim(),
        content,
        ...(typeof type === 'string' && type ? { type } : {})
      };
    });
  }

  /**
   * `from: <run id>` starts the run again as a new run: its inputs, prompt, title, runner, iterations, interrupt mode, agents
   * (the steps it had turned off, built-in ones too) are the defaults; the fields of the request override them.
   */
  #withRunDefaults(body: Record<string, unknown>): Record<string, unknown> {
    if (body.from === undefined) {
      return body;
    }
    const from = this.#repository.get(String(body.from));

    if (!from) {
      throw HttpError.badRequest(`"from": run "${ String(body.from) }" not found`);
    }
    const { notes, title, ...declared } = from.inputs;
    const ids = StepSwitches.steps(this.#runs.config).map((s) => s.id);
    const enabled = Object.fromEntries([...Object.values(from.steps), ...Object.values(from.builtins || {})].filter((s) => ids.includes(s.id)).map((s) => [s.id, !s.disabled]));
    const { from: _from, ...rest } = body;

    return {
      ...(notes ? { notes } : {}),
      ...(title ? { title } : {}),
      ...(this.#runs.config.runners[from.runner] ? { runner: from.runner } : {}),
      maxIterations:   from.limits.maxIterations,
      interruptMode: from.interruptMode === true,
      ...rest,
      inputs:          {
        ...Object.fromEntries(Object.entries(declared).filter(([k]) => (this.#runs.config.inputs || []).some((d) => d.key === k))),
        ...rest.inputs as object
      },
      enabled:       {
        ...enabled,
        ...rest.enabled as object
      }
    };
  }

  /** `notes` and `title`, plus the inputs declared in the config, sent as `inputs: { key: value }` (a top-level `issue` is `inputs.issue`). */
  #toInputs(body: Record<string, unknown>): RunInputs {
    const inputs: RunInputs = {};
    const values = {
      ...(body.issue ? { issue: body.issue } : {}),
      ...(body.inputs || {}) as Record<string, unknown>
    };

    if (body.notes) {
      inputs.notes = String(body.notes);
    }
    if (body.title) {
      inputs.title = String(body.title);
    }
    try {
      return new RunInputParser(this.#runs.config).apply(inputs, values);
    } catch (e) {
      throw HttpError.badRequest((e as Error).message);
    }
  }
}
