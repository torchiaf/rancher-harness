import { Router } from 'express';
import { HttpError } from '../HttpError.ts';
import { Builtins } from '../../config/Builtins.ts';
import type { StateStore } from '../../storage/StateStore.ts';

/**
 * The documents the built-in steps keep across runs (dashboard only, not part of the stable API):
 * GET /api/state   download them all (StateStore.export) – `?download=1` as a file
 * PUT /api/state   upload a downloaded state: replaces the documents it lists, keeps the others
 */
export class StateController {
  readonly router = Router();

  constructor(store: StateStore, builtins: Builtins = Builtins.default) {
    this.router.get('/', async(req, res) => {
      const state = await store.export();

      if (req.query.download) {
        res.attachment(`harness-state-${ state.exportedAt.slice(0, 10) }.json`);
      }
      res.json({
        ...state,
        location: store.backend.location
      });
    });
    this.router.put('/', async(req, res) => {
      try {
        res.json({ imported: await store.import(req.body, builtins.stateDocuments()) });
      } catch (e) {
        throw HttpError.badRequest((e as Error).message);
      }
    });
  }
}
