import { test } from 'node:test';
import assert from 'node:assert/strict';
import { directDeps, graphLayout, startStages, type StepConfig } from '../dashboard/src/api.ts';

/** `{ d: 'b c' }`: the step d waits for b and c. */
const pipeline = (deps: Record<string, string>): StepConfig[] => Object.entries(deps).map(([id, on]) => ({
  id,
  agent:     id,
  dependsOn: on.split(' ').filter(Boolean)
}));

test('no line of the graph passes behind the card of a step it does not connect', () => {
  // A reviewer: passes in parallel, and an environment that starts with them but is needed only at the end.
  const steps = pipeline({
    read:  '',
    a:     'read',
    b:     'read',
    c:     'read',
    d:     'read',
    env:   'read',
    merge: 'a b c d',
    use:   'merge env'
  });
  const { cells, rows } = graphLayout(steps);
  const cell = Object.fromEntries(cells.map((c) => [c.step.id, c]));

  assert.equal(cell.env.col, cell.merge.col, 'drawn next to the step that needs it');
  assert.equal(startStages(steps).get('env'), 1, 'but it starts with the passes');
  assert.equal(new Set(cells.map((c) => `${ c.col }/${ c.row }`)).size, steps.length, 'one card per place');
  assert.equal(rows, Math.max(...cells.map((c) => c.row)) + 1);
  for (const s of steps) {
    for (const d of directDeps(steps, s)) {
      const between = cells.filter((c) => c.row === cell[s.id].row && c.col > cell[d].col && c.col < cell[s.id].col);

      assert.deepEqual(between.map((c) => c.step.id), [], `${ d } → ${ s.id }`);
    }
  }
});
