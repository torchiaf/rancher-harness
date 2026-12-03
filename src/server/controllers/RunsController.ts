import fs from 'node:fs';
import { Router, type Request } from 'express';
import { HttpError } from '../HttpError.ts';
import { RunInputParser } from '../../pipeline/RunInputParser.ts';
import { RunEventStream } from '../RunEventStream.ts';
import { RunResult } from '../../pipeline/RunResult.ts';
import { RunRepository } from '../../storage/RunRepository.ts';
import { RerunRejected } from '../../errors.ts';
import type { RunManager } from '../../pipeline/RunManager.ts';
import type { RunInputs, RunState } from '../../types.ts';

/**
 * Mounted at /api/runs and /api/v1/runs (documented in openapi.ts):
 * GET    /api/runs                    list runs (newest first)
 * POST   /api/runs                    start a run { issue, notes?, title?, runner?, maxIterations?, target?, inputs?, callbackUrl? }
 *                                     → 202 (Idempotency-Key header: a repeat returns the same run with 200)
 * GET    /api/runs/:id                run state
 * GET    /api/runs/:id/result         outcome and the latest artifact of every step
 * GET    /api/runs/:id/wait[?since&seconds] the steps that finished since `since`, once one did or the run ended
 *                                     (or after `seconds`, at most 240)
 * DELETE /api/runs/:id[?force=1]      delete a run folder
 * GET    /api/runs/:id/events         Server-Sent Events stream
 * POST   /api/runs/:id/cancel         cancel a run
 * POST   /api/runs/:id/rerun          restart from a step { step, prompt? } (interrupts the run if executing)
 * GET    /api/runs/:id/files/*path    a file from the run folder (prompts, artifacts, logs, SUMMARY.md)
 */
export class RunsController {
  /** waitForRun returns the running steps' new log lines at most this often (it returns at once for a finished step). */
  static readonly LOG_EVERY_SEC = 30;
  /** Most bytes of a log read per call: a caller far behind gets the latest activity, not all of it. */
  static readonly LOG_MAX_BYTES = 64 * 1024;
  readonly router = Router();
  readonly #runs: RunManager;

  constructor(runs: RunManager) {
    this.#runs = runs;
    const { router } = this;

    router.param('id', (_req, _res, next, id: string) => next(RunRepository.isValidId(id) ? undefined : HttpError.badRequest('bad run id')));

    router.get('/', (_req, res) => {
      res.json(this.#repository.list());
    });
    router.post('/', (req, res) => {
      const key = req.get('idempotency-key')?.trim();
      const existing = key ? this.#runs.findByIdempotencyKey(key) : null;
      const { id, status } = existing || { id: this.#start(req, key).id, status: 'running' };
      const self = `${ req.baseUrl }/${ id }`;

      // A repeated request (same Idempotency-Key) gets the run it started, with 200 instead of 202.
      res.status(existing ? 200 : 202).location(self).json({
        id, status, links: { self, result: `${ self }/result`, events: `${ self }/events`, dashboard: `#/runs/${ id }` }
      });
    });
    router.get('/:id', (req, res) => {
      const state = this.#repository.get(req.params.id);

      if (!state) throw HttpError.notFound('run not found');
      res.json(state);
    });
    router.get('/:id/result', (req, res) => {
      const state = this.#repository.get(req.params.id);

      if (!state) throw HttpError.notFound('run not found');
      res.json(RunResult.build(state, this.#repository));
    });
    // Long-poll for a caller following a run (e.g. an agent through MCP): it returns only what is new since `since`
    // (the previous call's cursor) – as soon as a step finished or the run ended, or with the running steps' new log
    // lines every LOG_EVERY_SEC – at most `seconds` later, which stays under the 5-minute read timeout of MCP clients.
    router.get('/:id/wait', async(req, res) => {
      const seconds = Math.max(1, Math.min(240, Number(req.query.seconds) || 240));
      const since = RunResult.parseCursor(req.query.since);
      const started = Date.now();
      const deadline = started + seconds * 1000;
      const ended = (s: RunState) => ['passed', 'failed', 'cancelled'].includes(s.status);
      const readFrom = (rel: string, offset: number) => this.#readFrom(req.params.id, rel, offset);
      // The cursor time is taken before reading the state (minus a second for a write in progress): a step that
      // finishes after the read is reported by the next call, never lost.
      const read = () => ({ at: new Date(Date.now() - 1000).toISOString(), state: this.#repository.get(req.params.id) });
      let { at, state } = read();

      if (!state) throw HttpError.notFound('run not found');
      let progress = RunResult.progress(state, since, at, readFrom);
      const done = () => progress.changes.length || ended(state!) || Date.now() >= deadline || req.socket.destroyed ||
        (Date.now() - started >= RunsController.LOG_EVERY_SEC * 1000 && progress.running.some((r) => r.log.length));

      while (!done()) {
        await new Promise((r) => setTimeout(r, 1000));
        const next = read();

        at = next.at;
        state = next.state || state;
        progress = RunResult.progress(state, since, at, readFrom);
      }
      res.json(progress);
    });
    router.delete('/:id', (req, res) => {
      const result = this.#runs.delete(req.params.id, { force: req.query.force === '1' });

      if (result === 'not-found') throw HttpError.notFound('run not found');
      if (result === 'active') throw HttpError.conflict('run is still executing – cancel it first');
      if (result === 'running') throw HttpError.conflict('run is marked running (it may still be executing in another process) – retry with force');
      res.json({ ok: true });
    });
    router.get('/:id/events', (req, res) => {
      new RunEventStream(this.#repository, req.params.id, res).start();
    });
    router.post('/:id/cancel', (req, res) => {
      if (!this.#runs.cancel(req.params.id)) throw HttpError.notFound('run not found');
      res.status(202).json({ ok: true });
    });
    router.post('/:id/rerun', async(req, res) => {
      const body = (req.body || {}) as Record<string, unknown>;

      if (!body.step) throw HttpError.badRequest('"step" is required');
      if (body.prompt !== undefined && typeof body.prompt !== 'string') throw HttpError.badRequest('"prompt" must be a string');
      try {
        if (!await this.#runs.rerun(req.params.id, String(body.step), body.prompt as string | undefined)) throw HttpError.notFound('run not found');
      } catch (err) {
        if (err instanceof RerunRejected) throw HttpError.conflict(err.message);
        throw err;
      }
      res.status(202).json({ ok: true });
    });
    router.get('/:id/files/*path', (req, res) => {
      const rel = ([] as string[]).concat((req.params as Record<string, string | string[]>).path).join('/');
      const file = this.#repository.file(req.params.id, rel);

      if (!file) throw HttpError.notFound('file not found');
      res.sendFile(file, { headers: { 'cache-control': 'no-store' }, dotfiles: 'allow' });
    });
  }

  get #repository(): RunRepository {
    return this.#runs.repository;
  }

  #start(req: Request, idempotencyKey?: string): { id: string } {
    const body = (req.body || {}) as Record<string, unknown>;

    if (!body.issue) throw HttpError.badRequest('"issue" is required');
    const callbackUrl = body.callbackUrl === undefined ? undefined : String(body.callbackUrl);

    if (callbackUrl && !/^https?:\/\//.test(callbackUrl)) throw HttpError.badRequest('"callbackUrl" must be an http(s) URL');
    const runnerName = body.runner ? String(body.runner) : undefined;

    if (runnerName && !this.#runs.config.runners[runnerName]) throw HttpError.badRequest(`unknown runner "${ runnerName }"`);
    const limits = body.maxIterations ? { maxIterations: Math.max(1, Math.min(10, Number(body.maxIterations))) } : {};
    const run = this.#runs.start({ inputs: this.#toInputs(body), runnerName, limits, targetPath: body.target ? String(body.target) : undefined, callbackUrl, idempotencyKey });

    return { id: run.store.runId };
  }

  /** A run file from `offset` on (only its last LOG_MAX_BYTES, from a line start); null when it does not exist. */
  #readFrom(id: string, rel: string, offset: number): { from: number; data: Buffer } | null {
    const file = this.#repository.file(id, rel);

    if (!file) return null;
    const size = fs.statSync(file).size;
    const start = Math.max(offset, size - RunsController.LOG_MAX_BYTES);

    if (start >= size) return { from: offset, data: Buffer.alloc(0) };
    const fd = fs.openSync(file, 'r');

    try {
      const buf = Buffer.alloc(size - start);

      fs.readSync(fd, buf, 0, buf.length, start);

      if (start === offset) return { from: start, data: buf };
      const lineStart = buf.indexOf(10) + 1;

      return { from: start + lineStart, data: buf.subarray(lineStart) };
    } finally {
      fs.closeSync(fd);
    }
  }

  /** Core inputs (issue, notes, title) plus the inputs declared in the config, sent as `inputs: { key: value }`. */
  #toInputs(body: Record<string, unknown>): RunInputs {
    const inputs: RunInputs = { issue: String(body.issue) };

    if (body.notes) inputs.notes = String(body.notes);
    if (body.title) inputs.title = String(body.title);
    try {
      return new RunInputParser(this.#runs.config).apply(inputs, (body.inputs || {}) as Record<string, unknown>);
    } catch (e) {
      throw HttpError.badRequest((e as Error).message);
    }
  }
}
