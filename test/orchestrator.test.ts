import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { execFileSync } from 'node:child_process';
import { directDependencies } from '../src/pipeline/dag.ts';
import { RerunRejected } from '../src/errors.ts';
import { RunResult } from '../src/pipeline/RunResult.ts';
import { StepSwitches } from '../src/pipeline/StepSwitches.ts';
import {
  catalog, config, fixtureAgents, runManager, startServer, tmpDir
} from './helpers.ts';
import type { Artifact, RunEvent, Runner, RunnerContext } from '../src/types.ts';

/** Fake agent: per step, returns an artifact (or throws) based on the iteration/attempt. Records the pipeline's steps (not the built-ins). */
function fakeRunner(behaviour: Record<string, (ctx: RunnerContext) => Artifact | Promise<Artifact>>, calls: string[] = []): Runner {
  return {
    async execute(ctx) {
      if (!ctx.agent.builtin) {
        calls.push(`${ ctx.step.id }#${ ctx.iteration }.${ ctx.attempt }`);
      }
      const fn = behaviour[ctx.step.id] || (() => ({
        status:      'done',
        summary:     'ok',
        items:       [],
        changes:     [],
        checksAdded: ['a']
      }));
      const artifact = await fn(ctx);

      fs.writeFileSync(ctx.artifactPath, JSON.stringify(artifact));
    }
  };
}

/** The loop source: reports `fail` (with feedback) until the given iteration, then `pass`. */
const checker = (passOnIteration: number) => (ctx: RunnerContext): Artifact => (ctx.iteration >= passOnIteration ? {
  status:   'pass',
  summary:  'green',
  failures: []
} : {
  status:   'fail',
  summary:  'red',
  failures: [{ message: `bug ${ ctx.iteration }` }]
});

function run(runner: Runner, limits = {}, cfg = config) {
  return runManager({
    runner,
    cfg
  }).start({
    inputs: { issue: 'https://github.com/example/repo/issues/1' },
    limits: {
      retries: 0,
      ...limits
    }
  });
}

const inputs = { issue: 'https://github.com/example/repo/issues/1' };
const made = {
  status:      'done',
  summary:     'made',
  changes:     [],
  checksAdded: ['a']
};
/** A step that blocks until its run is interrupted (rerun or cancel). */
const blockUntilAborted = (ctx: RunnerContext) => new Promise<Artifact>((_, reject) => ctx.signal.addEventListener('abort', () => reject(ctx.signal.reason)));
/** Calls without the steps that run after the loop (checked by their own tests). */
const beforeEnd = (calls: string[]) => calls.filter((c) => !/^(ship|report)#/.test(c));
const waitFor = async(cond: () => boolean) => {
  while (!cond()) {
    await new Promise((r) => setTimeout(r, 5));
  }
};

test('loops back to the loop target with the loop source feedback until it passes', async() => {
  const feedbackSeen: unknown[] = [];
  const { done } = run(fakeRunner({
    check: checker(3),
    make:  (ctx) => {
      feedbackSeen.push(ctx.feedback?.items);

      return made;
    }
  }));
  const state = await done;

  assert.equal(state.status, 'passed');
  assert.equal(state.iteration, 3);
  assert.deepEqual(feedbackSeen, [undefined, [{ message: 'bug 1' }], [{ message: 'bug 2' }]]);
  assert.equal(state.steps.start.history.length, 1, 'steps before the loop target are not re-run by the loop');
});

test('a step that runs in parallel with the loop target and feeds the loop source does not block a loop retry', async() => {
  const calls: string[] = [];
  // `env` (e.g. a test environment) starts with the loop target and is needed by the loop source, but is not in the loop.
  const steps = config.steps.map((s) => (s.id === 'check' ? {
    ...s,
    dependsOn: [...(s.dependsOn || []), 'env']
  } : s));
  const cfg = {
    ...config,
    steps: [...steps, {
      id:        'env',
      agent:     'prep',
      dependsOn: ['start']
    }]
  };
  const state = await run(fakeRunner({ check: checker(2) }, calls), {}, cfg).done;

  assert.equal(state.status, 'passed', state.error);
  assert.equal(state.iteration, 2);
  assert.deepEqual(calls.filter((c) => /^env#/.test(c)), ['env#1.1'], 'it ran once: the retry reuses its result');
  assert.deepEqual(calls.filter((c) => /^check#/.test(c)), ['check#1.1', 'check#2.1']);
});

test('fails the run when the loop source is still failing after maxIterations', async() => {
  const calls: string[] = [];
  const state = await run(fakeRunner({ check: checker(99) }, calls), { maxIterations: 2 }).done;

  assert.equal(state.status, 'failed');
  assert.match(state.error || '', /still not passing after 2 iteration/);
  assert.equal(calls.filter((c) => c.startsWith('check#')).length, 2);
});

test('retries a step whose artifact is missing a required field (LangGraph retryPolicy), then succeeds', async() => {
  const calls: string[] = [];
  const state = await run(fakeRunner({
    check: checker(1),
    prep:  (ctx) => (ctx.attempt === 1 ? {
      status:  'done',
      summary: 'missing items field'
    } : {
      status:  'done',
      summary: 'ok',
      items:   []
    })
  }, calls), { retries: 1 }).done;

  assert.equal(state.status, 'passed');
  assert.ok(calls.includes('prep#1.1') && calls.includes('prep#1.2'));
  assert.equal(state.steps.prep.attempts, 2);
});

test('output.nonEmptyUnless rejects an empty array unless the reason field explains it', async() => {
  const calls: string[] = [];
  const state = await run(fakeRunner({
    check: checker(1),
    make:  (ctx) => (ctx.attempt === 1 ? {
      status:      'done',
      summary:     'no checks',
      changes:     ['a'],
      checksAdded: []
    } : {
      status:      'done',
      summary:     'trivial',
      changes:     ['a'],
      checksAdded: [],
      skipReason:  'nothing to check'
    })
  }, calls), { retries: 1 }).done;

  assert.deepEqual(calls.filter((c) => c.startsWith('make')), ['make#1.1', 'make#1.2']);
  assert.equal(state.steps.make.status, 'done');
  assert.equal(state.status, 'passed');
});

test('an optional step that fails every retry is skipped and the downstream join still runs', async() => {
  const calls: string[] = [];
  const state = await run(fakeRunner({
    check: checker(1),
    side:  () => {
      throw new Error('source unreachable');
    }
  }, calls), { retries: 1 }).done;

  assert.deepEqual(calls.filter((c) => c.startsWith('side')), ['side#1.1', 'side#1.2']);
  assert.equal(state.steps.side.status, 'skipped');
  assert.match(state.steps.side.summary || '', /source unreachable/);
  // make waits on the [side, prep] join: it must run even though side was skipped.
  assert.equal(state.steps.make.status, 'done');
  assert.equal(state.steps.check.status, 'done');
  assert.equal(state.status, 'passed');
});

test('an optional step whose agent reports "blocked" fails the run without retries', async() => {
  const calls: string[] = [];
  const state = await run(fakeRunner({
    check: checker(1),
    side:  () => ({
      status:  'blocked',
      summary: 'Could not read the source',
      reason:  'credentials missing'
    }),
    // Runs in parallel with side and is stopped when side fails the run.
    prep: (ctx) => blockUntilAborted(ctx)
  }, calls), { retries: 1 }).done;

  assert.equal(state.status, 'failed');
  assert.equal(state.steps.side.status, 'failed');
  assert.match(state.error || '', /blocked.*credentials missing/);
  assert.deepEqual(calls.filter((c) => c.startsWith('side')), ['side#1.1'], 'blocked is not retried');
  assert.equal(state.steps.make.status, 'pending');
  assert.equal(state.steps.prep.status, 'cancelled', 'a parallel step stopped by the failure is not blamed for it');
  assert.match(state.steps.prep.error || '', /^stopped because the run failed/);
});

test('a required step failure fails the run', async() => {
  const state = await run(fakeRunner({
    start: () => {
      throw new Error('HTTP 404');
    }
  })).done;

  assert.equal(state.status, 'failed');
  assert.equal(state.steps.start.status, 'failed');
  assert.match(state.error || '', /HTTP 404/);
  assert.equal(state.steps.make.status, 'pending');
});

test('cancel() aborts the running agent and marks the run cancelled', async() => {
  const { orchestrator, done } = run(fakeRunner({ start: (ctx) => blockUntilAborted(ctx) }));

  setTimeout(() => orchestrator.cancel(), 50);
  const state = await done;

  assert.equal(state.status, 'cancelled');
  assert.equal(state.steps.start.status, 'cancelled');
});

test('a cancelled run can be rerun: the cancellation request does not stop the resumed run', async() => {
  let blocked = true;
  // The rerun's step outlasts one CANCEL-file poll (500ms), so a stale request would stop it.
  const slow = (ctx: RunnerContext) => new Promise<Artifact>((resolve, reject) => {
    setTimeout(() => resolve(made), 700);
    ctx.signal.addEventListener('abort', () => reject(ctx.signal.reason));
  });
  const manager = runManager({
    runner: fakeRunner({
      check: checker(1),
      make:  (ctx) => (blocked ? blockUntilAborted(ctx) : slow(ctx))
    })
  });
  const { orchestrator, done } = manager.start({
    inputs,
    limits: { retries: 0 }
  });

  await waitFor(() => orchestrator.state.steps.make.status === 'running');
  manager.cancel(orchestrator.state.id);
  assert.equal((await done).status, 'cancelled');

  blocked = false;
  const again = await manager.rerun(orchestrator.state.id, 'make');

  assert.ok(again && again !== 'restarted');
  assert.equal((await again.done).status, 'passed');
});

test('cancelling a run cancels the runs of other harnesses it started; a failed run leaves them alone', async(t) => {
  // Another harness, with a run that goes on until it is cancelled.
  const other = await startServer(t, { runner: fakeRunner({ start: (ctx) => blockUntilAborted(ctx) }) });
  const status = (id: string) => other.runs.repository.get(id)?.status;
  const subRun = async(end: 'cancel' | 'fail') => {
    const { orchestrator: sub } = other.runs.start({ inputs });
    const manager = runManager({
      runner: fakeRunner({
        start: (ctx) => {
          const dir = path.join(ctx.runDir, 'subruns');

          fs.mkdirSync(dir);
          fs.writeFileSync(path.join(dir, 'other.json'), JSON.stringify({
            url: `${ other.base }/`,
            id:  sub.state.id
          }));
          fs.writeFileSync(path.join(dir, 'gone.json'), JSON.stringify({
            url: 'http://127.0.0.1:1',
            id:  'x'
          }));
          fs.writeFileSync(path.join(dir, 'result.json'), '{"id": "not a sub-run"}');
          if (end === 'fail') {
            throw new Error('HTTP 404');
          }

          return blockUntilAborted(ctx);
        }
      })
    });
    const { orchestrator, done } = manager.start({
      inputs,
      limits: { retries: 0 }
    });
    const events: RunEvent[] = [];

    orchestrator.on('event', (e: RunEvent) => events.push(e));
    await waitFor(() => fs.existsSync(path.join(manager.repository.runDir(orchestrator.state.id)!, 'subruns', 'result.json')));
    if (end === 'cancel') {
      manager.cancel(orchestrator.state.id);
    }

    return {
      sub:    sub.state.id,
      state:  await done,
      events: events.filter((e) => e.type.startsWith('subrun')).map((e) => e.type).sort()
    };
  };

  const cancelled = await subRun('cancel');

  assert.equal(cancelled.state.status, 'cancelled');
  assert.deepEqual(cancelled.events, ['subrun.cancelled', 'subrun.error'], 'a harness that does not answer is reported, and does not stop the cancellation');
  await waitFor(() => status(cancelled.sub) === 'cancelled');

  const failed = await subRun('fail');

  assert.equal(failed.state.status, 'failed');
  assert.deepEqual(failed.events, []);
  assert.equal(status(failed.sub), 'running', 'a rerun may pick it up');
  other.runs.cancel(failed.sub);
});

test('a run exceeding runTimeoutSec is stopped and fails', async() => {
  const state = await run(fakeRunner({ start: (ctx) => blockUntilAborted(ctx) }), { runTimeoutSec: 0.1 }).done;

  assert.equal(state.status, 'failed');
  assert.match(state.error || '', /run timeout after 0.1s/);
  assert.notEqual(state.steps.start.status, 'running', 'the running agent was stopped');
});

test('a step exceeding stepTimeoutSec is aborted', async() => {
  const state = await run(fakeRunner({ start: (ctx) => new Promise((_, reject) => ctx.signal.addEventListener('abort', () => reject(new Error('killed')))) }), { stepTimeoutSec: 0.05 }).done;

  assert.equal(state.status, 'failed');
  assert.equal(state.steps.start.status, 'failed');
});

test('rerun of a finished run restarts from a step in the same run, keeping earlier results; its prompt replaces the run prompt', async() => {
  const calls: string[] = [];
  const prompts: string[] = [];
  const manager = runManager({
    runner: fakeRunner({
      check: checker(1),
      make:  (ctx) => {
        prompts.push(ctx.prompt);

        return made;
      }
    }, calls)
  });
  const first = await manager.start({
    inputs: {
      ...inputs,
      notes: 'Make it yellow'
    },
    limits: { retries: 0 }
  }).done;

  calls.length = 0;
  const again = await manager.rerun(first.id, 'make', 'Use plan B');

  assert.ok(again && again !== 'restarted');
  const state = await again.done;

  assert.equal(state.status, 'passed');
  assert.equal(state.id, first.id);
  assert.deepEqual(beforeEnd(calls), ['make#1.1', 'check#1.1'], 'only the step and the steps after it run again, from iteration 1');
  assert.match(prompts[1], /## Developer prompt[^\n]*\n\nUse plan B/);
  assert.match(prompts[0], /## Developer prompt[^\n]*\n\nMake it yellow/);
  assert.doesNotMatch(prompts[1], /yellow/, 'the previous run prompt is gone');
  assert.equal(state.inputs.notes, 'Use plan B');
  assert.equal(state.reruns?.[0].prompt, 'Use plan B');
  assert.deepEqual(state.steps.make.history.map((h) => [h.pass, h.iteration]), [[undefined, 1], [1, 1]]);
  assert.equal(state.iteration, 1);
  assert.equal(state.steps.make.artifact, 'artifacts/make-r1-1.json', 'rerun files do not overwrite the first run');
  assert.equal(state.steps.start.history.length, 1);
  assert.deepEqual(state.reruns?.map((r) => [r.from, r.pass]), [['make', 1]]);
});

test('rerun from after the loop target still re-runs the loop target when the loop retries', async() => {
  const calls: string[] = [];
  let checks = 0;
  const manager = runManager({
    runner: fakeRunner({
    // Passes in the first run, fails the first attempt of the rerun, then passes.
      check: () => (++checks === 2 ? {
        status:   'fail',
        summary:  'red',
        failures: [{ message: 'bug' }]
      } : {
        status:   'pass',
        summary:  'green',
        failures: []
      })
    }, calls)
  });
  const first = await manager.start({
    inputs,
    limits: { retries: 0 }
  }).done;

  calls.length = 0;
  const again = await manager.rerun(first.id, 'check');

  assert.ok(again && again !== 'restarted');
  const state = await again.done;

  assert.equal(state.status, 'passed', state.error);
  assert.deepEqual(beforeEnd(calls), ['check#1.1', 'make#2.1', 'check#2.1']);
  assert.equal(state.steps.make.status, 'done');
});

test('an interrupted agent that exits late does not overwrite the state of its restarted step', async() => {
  let makeCalls = 0;
  let firstExited = false;
  const manager = runManager({
    runner: fakeRunner({
      check: checker(1),
      make:  async(ctx) => {
        if (++makeCalls === 1) {
        // Like a CLI agent that needs a moment to exit after SIGTERM.
          await new Promise((resolve) => ctx.signal.addEventListener('abort', resolve));
          await new Promise((r) => setTimeout(r, 100));
          firstExited = true;
          throw ctx.signal.reason;
        }
        await waitFor(() => firstExited);
        await new Promise((r) => setTimeout(r, 50));

        return made;
      }
    })
  });
  const { orchestrator, done } = manager.start({
    inputs,
    limits: { retries: 0 }
  });

  await waitFor(() => orchestrator.state.steps.make.status === 'running');
  await manager.rerun(orchestrator.state.id, 'make');
  await waitFor(() => firstExited);
  await new Promise((r) => setTimeout(r, 10));
  assert.equal(orchestrator.state.steps.make.status, 'running', 'the restarted attempt is still the one shown');
  assert.equal((await done).status, 'passed');
});

test('rerun while running interrupts the current pass and restarts from the step', async() => {
  const calls: string[] = [];
  let firstMake = true;
  const manager = runManager({
    runner: fakeRunner({
      check: checker(1),
      make:  (ctx) => {
        if (!firstMake) {
          return made;
        }
        firstMake = false;

        return blockUntilAborted(ctx);
      }
    }, calls)
  });
  const { orchestrator, done } = manager.start({
    inputs,
    limits: { retries: 0 }
  });

  await waitFor(() => orchestrator.state.steps.make.status === 'running');
  assert.equal(await manager.rerun(orchestrator.state.id, 'prep'), 'restarted');
  const state = await done;
  const before = /^(start|side)#/;

  assert.equal(state.status, 'passed');
  assert.deepEqual(calls.filter((c) => before.test(c)), ['start#1.1', 'side#1.1'], 'steps not after the rerun step are not run again');
  assert.deepEqual(beforeEnd(calls).filter((c) => !before.test(c)), ['prep#1.1', 'make#1.1', 'prep#1.1', 'make#1.1', 'check#1.1']);
  assert.deepEqual(state.steps.make.history.map((h) => [h.pass, h.iteration]), [[1, 1]], 'the interrupted attempt is not a failure');
});

test('args.rerunEnabled: false blocks reruns from the step and reruns that would interrupt it', async() => {
  const agents = fixtureAgents();

  agents.get('maker').args = { rerunEnabled: false };
  const manager = runManager({
    agents,
    runner: fakeRunner({
      check: checker(1),
      make:  (ctx) => (ctx.signal.aborted ? made : blockUntilAborted(ctx))
    })
  });
  const { orchestrator, done } = manager.start({
    inputs,
    limits: { retries: 0 }
  });

  await waitFor(() => orchestrator.state.steps.make.status === 'running');
  await assert.rejects(manager.rerun(orchestrator.state.id, 'prep'), (e) => e instanceof RerunRejected && /cannot be interrupted/.test(e.message));
  await assert.rejects(manager.rerun(orchestrator.state.id, 'make'), /cannot be rerun/);
  assert.equal(orchestrator.state.steps.make.status, 'running');
  orchestrator.cancel();
  await done;
});

test('fan-in joins only keep direct dependencies', () => {
  const step = (id: string) => config.steps.find((s) => s.id === id)!;

  // make lists start, side and prep, but start is already upstream of side and prep.
  assert.deepEqual(directDependencies(config.steps, step('make')), ['side', 'prep']);
  assert.deepEqual(directDependencies(config.steps, step('check')), ['make']);
});

test('the sources a done agent lists as unread are its warnings; the words of its report are not', async() => {
  const state = await run(fakeRunner({
    check: checker(1),
    prep:  () => ({
      status:  'done',
      summary: 'ok',
      items:   [],
      unread:  ['The Figma file – HTTP 403', {
        source: 'The spec',
        reason: 'not found'
      }]
    }),
    side: () => ({
      status:  'done',
      summary: 'Another user could not read the chat: the API returned 403',
      unread:  []
    })
  })).done;

  assert.equal(state.status, 'passed', 'a warning does not fail the run');
  assert.deepEqual(state.steps.prep.warnings, ['The Figma file – HTTP 403', 'The spec – not found']);
  assert.deepEqual(state.steps.prep.history.at(-1)?.warnings, state.steps.prep.warnings);
  assert.equal(state.steps.side.warnings, undefined);
});

test('inputs declared in the config are listed in every prompt, a text only once', async() => {
  const prompts: string[] = [];
  const state = await runManager({
    runner: fakeRunner({
      check: checker(1),
      start: (ctx) => {
        prompts.push(ctx.prompt);

        return {
          status:  'done',
          summary: 'ok'
        };
      }
    })
  }).start({
    inputs: {
      ...inputs,
      links: ['https://example.com/a'],
      notes: 'Mind the gap'
    },
    limits: { retries: 0 }
  }).done;

  assert.equal(state.status, 'passed');
  assert.match(prompts[0], /## Run input: Links \(`links`\)\n\n- https:\/\/example\.com\/a/);
  assert.equal(prompts[0].split('Mind the gap').length, 2);
});

test('the simulate runner plays an agent\'s simulate.ts, or a generic result that meets its output contract', async() => {
  const state = await runManager().start({
    inputs,
    runnerName: 'simulate',
    limits:     { retries: 0 }
  }).done;

  assert.equal(state.status, 'passed', state.error);
  assert.equal(state.iteration, 2, 'the checker\'s simulate.ts fails its first iteration (failFirst: 1)');
  assert.equal(state.steps.make.status, 'done', 'the generic result satisfies output.nonEmptyUnless');
});

test('a failed run of another harness is told as the result of its step, and this run goes on', async() => {
  const reports = (id: string) => ({
    status:  'done',
    summary: 'ok',
    result:  'failed',
    id
  });
  const state = await runManager({
    runner: fakeRunner({
      check: checker(1),
      ship:  () => reports('ship'),
      start: () => reports('start')
    })
  }).start({
    inputs,
    limits: { retries: 0 }
  }).done;

  assert.equal(state.status, 'passed');
  assert.deepEqual([state.steps.ship.status, state.steps.ship.history.at(-1)?.result], ['done', 'failed']);
  assert.equal(state.steps.start.history.at(-1)?.result, 'done', 'only of an agent that is another harness');

  const { changes } = RunResult.progress(state, '');
  const told = (id: string) => changes.find((c) => c.step === id);

  assert.deepEqual([told('ship')?.status, told('ship')?.result], ['done', 'failed'], 'the callers of the API see it too');
  assert.equal(told('check')?.result, 'pass');
  assert.ok(!('result' in told('start')!), 'nothing to add to its status');
});

test('the prompt lists the bundled tools of the agent (the config\'s, then the harness\'s), not CLI tools', async() => {
  const prompts: string[] = [];
  const state = await run(fakeRunner({
    check: checker(1),
    start: (ctx) => {
      prompts.push(ctx.prompt);

      return {
        status:  'done',
        summary: 'ok'
      };
    }
  })).done;

  assert.equal(state.status, 'passed');
  assert.match(prompts[0], /## Bundled tools[^\n]*\n\n- `sample\.ts`: `[^`]*fixtures\/pipeline\/tools\/sample\.ts`/);
  assert.match(prompts[0], /- `figma\.ts`: `[^`]*\/tools\/figma\.ts`/, 'a harness tool the config does not have');
  assert.doesNotMatch(prompts[0], /fixtures\/pipeline\/tools\/figma\.ts/);
  assert.doesNotMatch(prompts[0], /- `git`:/);
});

test('steps that depend on the loop source run once, in parallel, after the loop passed', async() => {
  const calls: string[] = [];
  const running = new Set<string>();
  let overlap = false;
  const parallel = async(ctx: RunnerContext): Promise<Artifact> => {
    running.add(ctx.step.id);
    await new Promise((r) => setTimeout(r, 30));
    overlap ||= running.size === 2;
    running.delete(ctx.step.id);

    return {
      status:  'done',
      summary: ctx.step.id
    };
  };
  const state = await run(fakeRunner({
    check:  checker(2),
    ship:   parallel,
    report: parallel
  }, calls)).done;

  assert.equal(state.status, 'passed');
  assert.deepEqual(calls.slice(-2).sort(), ['report#2.1', 'ship#2.1'], 'not after the failing iteration 1');
  assert.ok(calls.indexOf('check#2.1') < calls.indexOf('ship#2.1'));
  assert.ok(overlap, 'ship and report run at the same time');
  assert.equal(state.steps.ship.status, 'done');
});

test('steps after the loop do not run when the loop is exhausted', async() => {
  const calls: string[] = [];
  const state = await run(fakeRunner({ check: checker(99) }, calls), { maxIterations: 2 }).done;

  assert.equal(state.status, 'failed');
  assert.ok(!calls.some((c) => /^(ship|report)#/.test(c)));
  assert.equal(state.steps.report.status, 'pending');
});

test('without a `checkout` each run works in an empty folder of its own, a git repository, removed once it passed', async() => {
  const { checkout: _checkout, ...cfg } = config;
  const seen: { cwd: string; files: string[]; root: string; prompt: string }[] = [];
  const start = (fail: boolean) => runManager({
    cfg,
    runner: {
      async execute(ctx: RunnerContext) {
        seen.push({
          cwd:    ctx.cwd,
          files:  fs.readdirSync(ctx.cwd),
          root:   execFileSync('git', ['-C', ctx.cwd, 'rev-parse', '--show-toplevel']).toString().trim(),
          prompt: ctx.prompt
        });
        fs.writeFileSync(ctx.artifactPath, JSON.stringify(fail ? { summary: 'no status' } : {
          status:      'pass',
          summary:     'ok',
          items:       [],
          changes:     [],
          checksAdded: ['a'],
          failures:    []
        }));
      }
    }
  }).start({
    inputs,
    limits: { retries: 0 }
  });
  const run = start(false);
  const passed = await run.done;
  const work = path.join(run.store.dir, 'work');

  assert.equal(passed.status, 'passed');
  assert.ok(seen.length && seen.every((s) => s.cwd === work && fs.realpathSync(run.store.dir) === path.dirname(s.root)), 'git stays in the folder of the run');
  assert.deepEqual(seen[0].files, ['.git']);
  assert.match(seen[0].prompt, /Your working directory: `[^`]*\/work`, a folder of this run/);
  assert.ok(!fs.existsSync(work), 'a passed run\'s folder is removed');

  const failing = start(true);

  assert.equal((await failing.done).status, 'failed');
  assert.ok(fs.existsSync(path.join(failing.store.dir, 'work')), 'a failed run keeps it, for a rerun');
});

test('with RANCHER_HARNESS_WORKSPACES each run works in its own worktree, set up with checkout.setup, removed once it passed', async(t) => {
  const dir = tmpDir();
  const base = path.join(dir, 'checkout');
  const git = (...args: string[]) => execFileSync('git', ['-c', 'user.name=t', '-c', 'user.email=t@t', ...args], {
    cwd:   base,
    stdio: 'pipe'
  }).toString().trim();

  fs.mkdirSync(base);
  fs.writeFileSync(path.join(base, 'package.json'), '{}');
  git('init', '-q');
  git('add', '.');
  git('commit', '-qm', 'init');
  process.env.RANCHER_HARNESS_WORKSPACES = path.join(dir, 'workspaces');
  t.after(() => delete process.env.RANCHER_HARNESS_WORKSPACES);
  const cfg = (setup: string[]) => ({
    ...config,
    checkout: {
      ...config.checkout,
      path: base,
      setup
    }
  });
  const seen: { cwd: string; head: string; setUp: boolean }[] = [];
  const runner = (fail: boolean): Runner => ({
    async execute(ctx: RunnerContext) {
      seen.push({
        cwd:   ctx.cwd,
        head:  execFileSync('git', ['-C', ctx.cwd, 'rev-parse', 'HEAD']).toString().trim(),
        setUp: fs.existsSync(path.join(ctx.cwd, 'installed'))
      });
      fs.writeFileSync(ctx.artifactPath, JSON.stringify(fail ? { summary: 'no status' } : {
        status:      'pass',
        summary:     'ok',
        items:       [],
        changes:     [],
        checksAdded: ['a'],
        failures:    []
      }));
    }
  });
  const install = ['sh', '-c', 'touch installed'];

  const passed = await runManager({
    runner: runner(false),
    cfg:    cfg(install)
  }).start({
    inputs,
    limits: { retries: 0 }
  }).done;
  const workspace = path.join(dir, 'workspaces', passed.id);

  assert.equal(passed.status, 'passed');
  assert.ok(seen.length && seen.every((s) => s.cwd === workspace && s.head === git('rev-parse', 'HEAD') && s.setUp), 'every step ran in the run\'s worktree, after checkout.setup');
  assert.ok(!fs.existsSync(workspace), 'a passed run\'s workspace is removed');
  assert.ok(!git('worktree', 'list').includes(passed.id));

  const failed = await runManager({
    runner: runner(true),
    cfg:    cfg(install)
  }).start({
    inputs,
    limits: { retries: 0 }
  }).done;

  assert.equal(failed.status, 'failed');
  assert.ok(fs.existsSync(path.join(dir, 'workspaces', failed.id, '.git')), 'a failed run keeps its workspace, for a rerun');

  const broken = await runManager({
    runner: runner(false),
    cfg:    cfg(['sh', '-c', 'echo no registry >&2; exit 1'])
  }).start({ inputs }).done;

  assert.equal(broken.status, 'failed');
  assert.match(broken.error || '', /failed in the run's workspace: no registry/);
  assert.ok(!fs.existsSync(path.join(dir, 'workspaces', broken.id)), 'a workspace whose setup failed is removed');
});

test('a step turned off is skipped without running its agent; a disabled loop source ends the loop as passed', async() => {
  const calls: string[] = [];
  const manager = runManager({ runner: fakeRunner({ check: checker(9) }, calls) });
  const state = await manager.start({
    inputs,
    limits:  { retries: 0 },
    enabled: {
      side:  false,
      check: false
    }
  }).done;

  assert.equal(state.status, 'passed', 'the loop does not retry a disabled checker');
  assert.ok(!calls.some((c) => /^(side|check)#/.test(c)), 'their agents never ran');
  assert.equal(state.steps.side.status, 'skipped');
  assert.equal(state.steps.check.summary, `${ state.steps.check.title } is disabled for this run`);
  assert.ok(calls.some((c) => c.startsWith('make#1')), 'steps after a disabled one still run');
  assert.throws(() => manager.start({
    inputs,
    enabled: { nope: false }
  }), /unknown step "nope"/);
});

test('a loop source that reports `skipped` ends the loop: there is nothing to fix', async() => {
  const calls: string[] = [];
  const state = await run(fakeRunner({
    check: () => ({
      status:   'skipped',
      reason:   'the prompt asks for no checks',
      summary:  'nothing checked',
      failures: []
    })
  }, calls)).done;

  assert.equal(state.status, 'passed');
  assert.equal(state.steps.check.status, 'skipped');
  assert.equal(calls.filter((c) => c.startsWith('make#')).length, 1, 'no second iteration');
  assert.ok(calls.some((c) => c.startsWith('ship#')), 'the steps after the loop run');
});

test('an optional loop source that crashes does not pass the loop', async() => {
  const calls: string[] = [];
  const cfg = {
    ...config,
    steps: config.steps.map((s) => (s.id === 'check' ? {
      ...s,
      optional: true
    } : s))
  };
  const state = await run(fakeRunner({
    check: () => {
      throw new Error('boom');
    }
  }, calls), { maxIterations: 2 }, cfg).done;

  assert.equal(state.status, 'failed');
  assert.match(state.error || '', /still not passing after 2 iteration/);
  assert.ok(!calls.some((c) => c.startsWith('ship#')), 'the steps after the loop do not run');
});

test('a step runs by default unless its agent\'s <AGENT>_ENABLED setting (or agent.json args.enabled) turns it off', async() => {
  const dir = tmpDir();
  const manager = runManager({ dir });
  const side = catalog.get('side');

  assert.equal(side.settings?.[0].key, 'SIDE_ENABLED', 'the harness adds the switch to every agent');
  assert.equal(manager.enabledSteps().side, true);
  fs.writeFileSync(path.join(dir, 'settings.json'), JSON.stringify({ env: { SIDE_ENABLED: 'false' } }));
  assert.equal(manager.enabledSteps().side, false);
  assert.equal(StepSwitches.defaults(config, {
    has: () => true,
    get: () => ({ args: { enabled: false } })
  } as never, {}).side, false, 'args.enabled is the default');
});

test('turning a step off also turns off the steps that require it (step `requires`, transitively)', () => {
  const steps = [{ id: 'a' }, {
    id:       'b',
    requires: ['a']
  }, {
    id:       'c',
    requires: ['b']
  }, { id: 'd' }];

  assert.deepEqual(StepSwitches.withRequirements(steps, ['a']), ['a', 'b', 'c']);
  assert.deepEqual(StepSwitches.withRequirements(steps, ['c']), ['c'], 'required steps stay on');
});

test('a run whose process stopped (stale HEARTBEAT) is reported failed with its running steps interrupted', async() => {
  const manager = runManager({ runner: fakeRunner({ check: checker(1) }) });

  await manager.settings.update({ env: { REPORT_URL: 'https://r' } }, manager.config);
  const state = await manager.start({
    inputs,
    runnerName: 'cli-a'
  }).done;
  const dir = manager.repository.runDir(state.id)!;
  const saved = JSON.parse(fs.readFileSync(path.join(dir, 'state.json'), 'utf8'));

  // As the harness leaves it when it is killed mid-run: running, a step running, a heartbeat from long ago.
  Object.assign(saved, {
    status:     'running',
    finishedAt: undefined
  });
  Object.assign(saved.steps.check, {
    status:     'running',
    finishedAt: undefined
  });
  fs.writeFileSync(path.join(dir, 'state.json'), JSON.stringify(saved));
  const old = new Date(Date.now() - 5 * 60_000);

  fs.utimesSync(path.join(dir, 'HEARTBEAT'), old, old);
  const recovered = manager.repository.get(state.id)!;

  assert.equal(recovered.status, 'failed');
  assert.match(recovered.error!, /interrupted/);
  assert.equal(recovered.steps.check.status, 'cancelled');
  assert.equal(JSON.parse(fs.readFileSync(path.join(dir, 'state.json'), 'utf8')).status, 'failed', 'written back');

  // A fresh heartbeat: still executing somewhere, left alone.
  Object.assign(saved, { status: 'running' });
  fs.writeFileSync(path.join(dir, 'state.json'), JSON.stringify(saved));
  fs.writeFileSync(path.join(dir, 'HEARTBEAT'), 'now');
  assert.equal(manager.repository.get(state.id)!.status, 'running');
});
