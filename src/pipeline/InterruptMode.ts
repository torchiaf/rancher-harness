import type { InterruptMode, RunState } from '../types.ts';

export const INTERRUPT_MODES: readonly InterruptMode[] = ['off', 'agents', 'all'];

/** Reads a mode; versions up to 2.0.1 had true (now `all`) and false (`off`). Undefined for anything else. */
export function toInterruptMode(value: unknown): InterruptMode | undefined {
  if (typeof value === 'boolean') {
    return value ? 'all' : 'off';
  }

  return INTERRUPT_MODES.find((m) => m === value);
}

/** Who answers the agents of a run: the user, the harness (or another agent) that started it, or nobody. */
export function answererOf({ interruptMode, answerTimeoutSec }: Pick<RunState, 'interruptMode' | 'answerTimeoutSec'>): 'user' | 'caller' | null {
  if (interruptMode === 'all') {
    return 'user';
  }

  // Only runs started through the API have the limit, and only they have somebody else to ask.
  return interruptMode === 'agents' && answerTimeoutSec ? 'caller' : null;
}
