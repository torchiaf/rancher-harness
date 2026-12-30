import type { HarnessConfig, RunInputDecl, RunInputs } from '../types.ts';

/** Validates the run inputs declared in harness.config.json `inputs` (form, API, CLI). */
export class RunInputParser {
  /** Inputs every run has, besides the declared ones. */
  static readonly CORE = ['notes', 'title'];
  static readonly TYPES = ['url', 'urls', 'list', 'text'];

  readonly decls: RunInputDecl[];

  constructor(config: HarnessConfig) {
    this.decls = config.inputs || [];
  }

  /** Adds the declared inputs found in `values` to `inputs`; throws on unknown keys, invalid values or missing required ones. */
  apply(inputs: RunInputs, values: Record<string, unknown> = {}): RunInputs {
    for (const [key, value] of Object.entries(values)) {
      const decl = this.decls.find((d) => d.key === key);

      if (!decl) {
        throw new Error(`unknown run input "${ key }"${ this.decls.length ? ` (declared: ${ this.decls.map((d) => d.key).join(', ') })` : '' }`);
      }
      const parsed = RunInputParser.parse(decl, value);

      if (parsed.length) {
        inputs[key] = parsed;
      }
    }
    const missing = this.decls.filter((d) => d.required && !inputs[d.key]?.length);

    if (missing.length) {
      throw new Error(`missing required run input(s): ${ missing.map((d) => `${ d.key } (${ d.label })`).join(', ') }`);
    }

    return inputs;
  }

  /** JSON schema of the `inputs` of a new run, for the API description and the MCP `startRun` tool. */
  schema(): Record<string, unknown> {
    const required = this.decls.filter((d) => d.required).map((d) => d.key);

    return {
      type:                 'object',
      description:          'The run inputs declared by the pipeline (getPipeline `inputs`)',
      properties:           Object.fromEntries(this.decls.map((d) => [d.key, RunInputParser.fieldSchema(d)])),
      ...(required.length ? { required } : {}),
      additionalProperties: false
    };
  }

  static fieldSchema(d: RunInputDecl): Record<string, unknown> {
    const description = [
      d.form === false && 'Only for a harness that starts this run as a part of its own: otherwise leave it out',
      d.label, d.help, d.placeholder && `e.g. ${ d.placeholder }`
    ].filter(Boolean).join(' – ');

    if (d.type === 'url') {
      return {
        type:   'string',
        format: 'uri',
        description
      };
    }
    if (d.type === 'text') {
      return {
        type: 'string',
        description
      };
    }

    return {
      type:  'array',
      items: d.type === 'urls' ? {
        type:   'string',
        format: 'uri'
      } : { type: 'string' },
      description
    };
  }

  /** `key=value` pairs from the CLI (`--input key=value`, repeatable). */
  static pairs(list: string[] = []): Record<string, string> {
    const values: Record<string, string> = {};

    for (const item of list) {
      const i = item.indexOf('=');

      if (i < 1) {
        throw new Error(`--input expects key=value, got "${ item }"`);
      }
      const key = item.slice(0, i);

      values[key] = values[key] ? `${ values[key] }\n${ item.slice(i + 1) }` : item.slice(i + 1);
    }

    return values;
  }

  static parse(decl: RunInputDecl, value: unknown): string | string[] {
    if (decl.type === 'text' || decl.type === 'url') {
      const text = value === undefined || value === null ? '' : String(value).trim();

      if (decl.type === 'url' && text) {
        RunInputParser.checkUrl(decl, text);
      }

      return text;
    }
    const items = (Array.isArray(value) ? value : String(value ?? '').split(/[\n,]+/)).map((v) => String(v).trim()).filter(Boolean);

    if (decl.type === 'urls') {
      for (const item of items) {
        RunInputParser.checkUrl(decl, item);
      }
    }

    return [...new Set(items)];
  }

  static checkUrl(decl: RunInputDecl, item: string): void {
    let protocol = '';

    try {
      protocol = new URL(item).protocol;
    } catch {
      protocol = '';
    }
    if (protocol !== 'https:' && protocol !== 'http:') {
      throw new Error(`${ decl.label }: not an http(s) URL: ${ item }`);
    }
  }
}
