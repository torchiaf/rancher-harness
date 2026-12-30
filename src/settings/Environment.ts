/** The variables that come from the harness's `.env` (env.ts), not from the shell that started it. */
const fromFile = new Set<string>();

export function addFromFile(keys: string[]): void {
  keys.forEach((k) => fromFile.add(k));
}

/**
 * A variable of the shell that started the harness: typed for this start, it wins over the settings. One of the `.env` does not:
 * it is what applies while the settings say nothing.
 */
export function shellVariable(key: string): string | undefined {
  return fromFile.has(key) ? undefined : process.env[key];
}
