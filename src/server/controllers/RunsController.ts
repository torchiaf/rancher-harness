import { Router, type Request } from 'express';
import { HttpError } from '../HttpError.ts';
import { RunInputParser } from '../../pipeline/RunInputParser.ts';
import { RunEventStream } from '../RunEventStream.ts';
import { RunRepository } from '../../storage/RunRepository.ts';
import { RerunRejected } from '../../errors.ts';
import type { RunManager } from '../../pipeline/RunManager.ts';
import type { RunInputs } from '../../types.ts';

/**
 * GET    /api/runs                    list runs (newest first)
 * POST   /api/runs                    start a run { issue, notes?, title?, runner?, maxIterations?, target? }
 * GET    /api/runs/:id                run state
 * DELETE /api/runs/:id[?force=1]      delete a run folder
 * GET    /api/runs/:id/events         Server-Sent Events stream
 * POST   /api/runs/:id/cancel         cancel a run
 * POST   /api/runs/:id/rerun          restart from a step { step, prompt? } (interrupts the run if executing)
 * GET    /api/runs/:id/files/*path    a file from the run folder (prompts, artifacts, logs, SUMMARY.md)
 */
export class RunsController {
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
      res.status(201).json(this.#start(req));
    });
    router.get('/:id', (req, res) => {
      const state = this.#repository.get(req.params.id);

      if (!state) throw HttpError.notFound('run not found');
      res.json(state);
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

  #start(req: Request): { id: string } {
    const body = (req.body || {}) as Record<string, unknown>;

    if (!body.issue) throw HttpError.badRequest('"issue" is required');
    const runnerName = body.runner ? String(body.runner) : undefined;

    if (runnerName && !this.#runs.config.runners[runnerName]) throw HttpError.badRequest(`unknown runner "${ runnerName }"`);
    const limits = body.maxIterations ? { maxIterations: Math.max(1, Math.min(10, Number(body.maxIterations))) } : {};
    const run = this.#runs.start({ inputs: this.#toInputs(body), runnerName, limits, targetPath: body.target ? String(body.target) : undefined });

    return { id: run.store.runId };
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
