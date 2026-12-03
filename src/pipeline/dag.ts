import type { StepConfig } from '../types.ts';

/** All steps reachable from `id` following dependsOn edges forward (including `id`). */
export function downstream(steps: StepConfig[], id: string): Set<string> {
  const out = new Set([id]);
  let grew = true;

  while (grew) {
    grew = false;
    for (const s of steps) {
      if (!out.has(s.id) && (s.dependsOn || []).some((d) => out.has(d))) {
        out.add(s.id);
        grew = true;
      }
    }
  }

  return out;
}

/** Drops dependencies already implied through another dependency, so fan-in joins stay minimal. */
export function directDependencies(steps: StepConfig[], step: StepConfig): string[] {
  const deps = step.dependsOn || [];
  const byId = new Map(steps.map((s) => [s.id, s]));
  const ancestors = (id: string, seen = new Set<string>()): Set<string> => {
    for (const d of byId.get(id)?.dependsOn || []) {
      if (!seen.has(d)) {
        seen.add(d);
        ancestors(d, seen);
      }
    }

    return seen;
  };

  return deps.filter((d) => !deps.some((other) => other !== d && ancestors(other).has(d)));
}
