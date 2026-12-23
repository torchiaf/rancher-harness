import { Server } from '@modelcontextprotocol/sdk/server/index.js';
import { StreamableHTTPServerTransport } from '@modelcontextprotocol/sdk/server/streamableHttp.js';
import { CallToolRequestSchema, ListToolsRequestSchema, type CallToolResult, type Tool } from '@modelcontextprotocol/sdk/types.js';
import fs from 'node:fs';
import path from 'node:path';
import { parse } from 'yaml';
import type { Request, Response } from 'express';
import { HARNESS_HOME } from '../paths.ts';

type Schema = Record<string, unknown>;
interface Parameter { name: string; in: 'path' | 'query' | 'header'; required?: boolean; description?: string; schema: Schema }
interface Operation {
  operationId: string;
  summary: string;
  description?: string;
  parameters?: (Parameter | { $ref: string })[];
  requestBody?: { content: { 'application/json': { schema: Schema } } };
  'x-mcp-tool'?: boolean;
}
export type OpenApiSpec = { info: { version: string }; paths: Record<string, Record<string, unknown>>; components: Schema };
interface ToolRoute { method: string; path: string; operation: Operation; parameters: Parameter[] }

/** The harness API description (openapi.yaml at the root of the harness), with the harness's version. */
export function loadOpenApiSpec(file = path.join(HARNESS_HOME, 'openapi.yaml')): OpenApiSpec {
  const spec = parse(fs.readFileSync(file, 'utf8')) as OpenApiSpec;
  const { version } = JSON.parse(fs.readFileSync(path.join(HARNESS_HOME, 'package.json'), 'utf8')) as { version: string };

  return {
    ...spec,
    info: {
      ...spec.info,
      version
    }
  };
}

/** The spec with the `inputs` of StartRun set to the run inputs the pipeline declares (`schema`), so REST and MCP describe them. */
export function withRunInputs(spec: OpenApiSpec, schema: Schema): OpenApiSpec {
  const schemas = (spec.components.schemas || {}) as Record<string, Schema>;
  const startRun = schemas.StartRun as { properties?: Schema; required?: string[] };
  const required = (schema.required as string[] | undefined)?.length ? ['inputs'] : [];

  return {
    ...spec,
    components: {
      ...spec.components,
      schemas: {
        ...schemas,
        StartRun: {
          ...startRun,
          properties: {
            ...startRun.properties,
            inputs: schema
          },
          required
        }
      }
    }
  };
}

/**
 * The harness REST API as an MCP server (streamable HTTP, stateless), for agents that use tools through MCP. Every operation of the OpenAPI spec marked
 * `x-mcp-tool` is a tool named after its operationId; its input is the operation's path and query parameters plus the
 * fields of its JSON body. A call is the same HTTP request to the REST API (`apiBase`), so both share one
 * implementation and one contract.
 */
export class McpEndpoint {
  readonly tools: Tool[];
  readonly #routes = new Map<string, ToolRoute>();
  readonly #spec: OpenApiSpec;
  readonly #apiBase: () => string;

  /** `apiBase`: the REST API root this process serves, e.g. http://127.0.0.1:4848/api/v1 (resolved per call). */
  constructor(spec: OpenApiSpec, apiBase: () => string) {
    this.#spec = spec;
    this.#apiBase = apiBase;
    this.tools = [];
    for (const [route, item] of Object.entries(spec.paths)) {
      const shared = (item.parameters || []) as NonNullable<Operation['parameters']>;

      for (const [method, value] of Object.entries(item)) {
        const operation = value as Operation;

        if (method === 'parameters' || !operation['x-mcp-tool']) {
          continue;
        }
        // Headers (e.g. Idempotency-Key) are for HTTP clients: a tool call has none.
        const parameters = [...shared, ...operation.parameters || []].map((p) => this.#resolve(p as Schema) as unknown as Parameter).filter((p) => p.in !== 'header');

        this.#routes.set(operation.operationId, {
          method: method.toUpperCase(),
          path:   route,
          operation,
          parameters
        });
        this.tools.push({
          name:        operation.operationId,
          description: [operation.summary, operation.description].filter(Boolean).join('. '),
          inputSchema: this.#inputSchema(operation, parameters)
        });
      }
    }
  }

  /** POST /mcp: one MCP request (JSON-RPC), answered as JSON. */
  async handle(req: Request, res: Response): Promise<void> {
    const server = new Server({
      name:    'rancher-harness',
      version: String(this.#spec.info.version)
    }, { capabilities: { tools: {} } });
    const transport = new StreamableHTTPServerTransport({
      sessionIdGenerator: undefined,
      enableJsonResponse: true
    });

    server.setRequestHandler(ListToolsRequestSchema, async() => ({ tools: this.tools }));
    server.setRequestHandler(CallToolRequestSchema, async(request) => this.call(request.params.name, request.params.arguments || {}));
    res.on('close', () => {
      void transport.close();
      void server.close();
    });
    await server.connect(transport);
    await transport.handleRequest(req, res, req.body);
  }

  /** Runs a tool: the matching REST request; an HTTP error is a tool error with the API's message. */
  async call(name: string, args: Record<string, unknown>): Promise<CallToolResult> {
    const route = this.#routes.get(name);

    if (!route) {
      return {
        isError: true,
        content: [{
          type: 'text',
          text: `unknown tool "${ name }"`
        }]
      };
    }
    const params = route.parameters;
    const pathPart = route.path.replace(/\{(\w+)\}/g, (_m, key: string) => encodeURI(String(args[key] ?? '')));
    const query = new URLSearchParams(params.filter((p) => p.in === 'query' && args[p.name] !== undefined).map((p) => [p.name, String(args[p.name])]));
    const bodyFields = Object.fromEntries(Object.entries(args).filter(([key]) => !params.some((p) => p.name === key)));
    const res = await fetch(`${ this.#apiBase() }${ pathPart }${ query.size ? `?${ query }` : '' }`, {
      method:  route.method,
      headers: route.operation.requestBody || route.method !== 'GET' ? { 'content-type': 'application/json' } : {},
      body:    route.method === 'GET' ? undefined : JSON.stringify(bodyFields)
    });
    const text = await res.text();

    return {
      isError: !res.ok,
      content: [{
        type: 'text',
        text: res.ok ? text : `HTTP ${ res.status }: ${ text }`
      }]
    };
  }

  #inputSchema(operation: Operation, params: Parameter[]): Tool['inputSchema'] {
    const body = this.#resolve(operation.requestBody?.content['application/json'].schema) as { properties?: Record<string, object>; required?: string[] } | undefined;

    return {
      type:       'object',
      properties: {
        ...Object.fromEntries(params.map((p) => [p.name, {
          ...p.schema,
          ...(p.description ? { description: p.description } : {})
        }])),
        ...Object.fromEntries(Object.entries(body?.properties || {}).map(([key, value]) => [key, this.#resolve(value as Schema)!]))
      },
      required: [...params.filter((p) => p.required).map((p) => p.name), ...(body?.required || [])]
    };
  }

  /** Follows a local `$ref` (#/components/…). */
  #resolve(value: Schema | undefined): Schema | undefined {
    if (typeof value?.$ref !== 'string') {
      return value;
    }

    return value.$ref.replace(/^#\//, '').split('/').reduce<unknown>((node, key) => (node as Schema)?.[key], this.#spec) as Schema;
  }
}
