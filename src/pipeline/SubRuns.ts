import fs from 'node:fs';
import path from 'node:path';
import { errorMessage } from '../errors.ts';

/** A run of another harness that an agent of this run started. */
export interface SubRun { url: string; id: string }

/**
 * The runs of other harnesses that belong to a run: a tool that starts one records it in `<run folder>/subruns/`, in a
 * file of its own: `{ "url": "<base URL of that harness>", "id": "<run id>" }` (other fields are the tool's). They end
 * with this run when it is cancelled. When it fails they go on: a rerun may pick them up.
 */
export class SubRuns {
  static readonly DIR = 'subruns';
  static readonly TIMEOUT_MS = 10_000;

  static list(runDir: string): SubRun[] {
    const dir = path.join(runDir, SubRuns.DIR);

    if (!fs.existsSync(dir)) {
      return [];
    }

    return fs.readdirSync(dir).filter((f) => f.endsWith('.json')).flatMap((f) => {
      try {
        const { url, id } = JSON.parse(fs.readFileSync(path.join(dir, f), 'utf8')) as Partial<SubRun>;

        return typeof url === 'string' && typeof id === 'string' ? [{
          url,
          id
        }] : [];
      } catch {
        return [];
      }
    });
  }

  /** Asks each harness to cancel its run. Never throws: `error` says why one could not be asked. */
  static async cancel(runDir: string): Promise<(SubRun & { error?: string })[]> {
    return Promise.all(SubRuns.list(runDir).map(async(run) => {
      try {
        const res = await fetch(`${ run.url.replace(/\/+$/, '') }/api/v1/runs/${ encodeURIComponent(run.id) }/cancel`, {
          method:  'POST',
          headers: { 'content-type': 'application/json' },
          body:    '{}',
          signal:  AbortSignal.timeout(SubRuns.TIMEOUT_MS)
        });

        return res.ok ? run : {
          ...run,
          error: `HTTP ${ res.status }`
        };
      } catch (e) {
        return {
          ...run,
          error: errorMessage(e)
        };
      }
    }));
  }
}
