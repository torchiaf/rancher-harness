import type { HarnessConfig, RunInputDecl, RunInputs } from '../types.ts';

/** Validates the extra run inputs declared in harness.config.json `inputs` (form, API, CLI). */
export class RunInputParser {
  static readonly CORE = ['issue', 'notes', 'title'];

  readonly decls: RunInputDecl[];

  constructor(config: HarnessConfig) {
    this.decls = config.inputs || [];
  }

  /** Adds the declared inputs found in `values` to `inputs`; throws on unknown keys or invalid values. */
  apply(inputs: RunInputs, values: Record<string, unknown> = {}): RunInputs {
    for (const [key, value] of Object.entries(values)) {
      const decl = this.decls.find((d) => d.key === key);

      if (!decl) throw new Error(`unknown run input "${ key }"${ this.decls.length ? ` (declared: ${ this.decls.map((d) => d.key).join(', ') })` : '' }`);
      const parsed = RunInputParser.parse(decl, value);

      if (parsed.length) inputs[key] = parsed;
    }

    return inputs;
  }

  /** `key=value` pairs from the CLI (`--input key=value`, repeatable). */
  static pairs(list: string[] = []): Record<string, string> {
    const values: Record<string, string> = {};

    for (const item of list) {
      const i = item.indexOf('=');

      if (i < 1) throw new Error(`--input expects key=value, got "${ item }"`);
      const key = item.slice(0, i);

      values[key] = values[key] ? `${ values[key] }\n${ item.slice(i + 1) }` : item.slice(i + 1);
    }

    return values;
  }

  static parse(decl: RunInputDecl, value: unknown): string | string[] {
    if (decl.type === 'text') return value === undefined || value === null ? '' : String(value).trim();
    const items = (Array.isArray(value) ? value : String(value ?? '').split(/[\n,]+/)).map((v) => String(v).trim()).filter(Boolean);

    if (decl.type === 'urls') {
      for (const item of items) {
        let protocol = '';

        try {
          protocol = new URL(item).protocol;
        } catch {
          protocol = '';
        }
        if (protocol !== 'https:' && protocol !== 'http:') throw new Error(`${ decl.label }: not an http(s) URL: ${ item }`);
      }
    }

    return [...new Set(items)];
  }
}
