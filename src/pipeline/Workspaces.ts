import fs from 'node:fs';
import path from 'node:path';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';

const run = promisify(execFile);

/**
 * One checkout per run, for deployments where runs must not share a working tree (RANCHER_HARNESS_WORKSPACES, set by
 * the Helm chart). Each run gets a `git worktree` of the checkout, detached at the latest default branch, under
 * `<root>/<run id>`, and the config's `checkout.setup` (e.g. installing dependencies) runs in it once. The worktree is
 * removed when the run passes (its branch has been pushed); a failed or cancelled run keeps it, so it can be rerun from
 * a card.
 */
export class Workspaces {
  readonly root: string;
  readonly setup: string[];

  constructor(root: string, setup: string[] = []) {
    this.root = root;
    this.setup = setup;
  }

  static fromEnv(setup: string[] = [], env: NodeJS.ProcessEnv = process.env): Workspaces | null {
    return env.RANCHER_HARNESS_WORKSPACES ? new Workspaces(path.resolve(env.RANCHER_HARNESS_WORKSPACES), setup) : null;
  }

  dirFor(runId: string): string {
    return path.join(this.root, runId);
  }

  /** Creates the run's worktree from `base` (a clone), unless it already exists (a rerun). */
  async ensure(base: string, dir: string): Promise<void> {
    if (fs.existsSync(path.join(dir, '.git'))) {
      return;
    }
    if (!fs.existsSync(path.join(base, '.git'))) {
      throw new Error(`no checkout at ${ base } to make the run's workspace from`);
    }
    fs.mkdirSync(path.dirname(dir), { recursive: true });
    // Best effort: start from the latest default branch; offline, from what the checkout has.
    await run('git', ['-C', base, 'fetch', '--quiet', 'origin'], { timeout: 120_000 }).catch(() => {});
    const ref = await run('git', ['-C', base, 'rev-parse', '--verify', '--quiet', 'origin/HEAD']).then(() => 'origin/HEAD', () => 'HEAD');

    await run('git', ['-C', base, 'worktree', 'add', '--detach', dir, ref]);
    if (!this.setup.length) {
      return;
    }
    try {
      await run(this.setup[0], this.setup.slice(1), {
        cwd:       dir,
        maxBuffer: 64 << 20,
        timeout:   30 * 60_000
      });
    } catch (err) {
      await this.remove(base, dir);
      const output = String((err as { stderr?: string }).stderr || (err as Error).message).trim().split('\n').slice(-5)
        .join('\n');

      throw new Error(`\`${ this.setup.join(' ') }\` failed in the run's workspace: ${ output }`);
    }
  }

  /** The folder of a run whose configuration has no `checkout`: empty, for what its agents clone. */
  static emptyDir(runDir: string): string {
    return path.join(runDir, 'work');
  }

  /** Its own git repository: a stray git command must not reach one the runs folder is in. */
  static async createEmpty(dir: string): Promise<void> {
    fs.mkdirSync(dir, { recursive: true });
    if (!fs.existsSync(path.join(dir, '.git'))) {
      await run('git', ['init', '--quiet', dir]);
    }
  }

  async remove(base: string, dir: string): Promise<void> {
    await run('git', ['-C', base, 'worktree', 'remove', '--force', dir]).catch(() => {});
    fs.rmSync(dir, {
      recursive: true,
      force:     true
    });
    await run('git', ['-C', base, 'worktree', 'prune']).catch(() => {});
  }
}
