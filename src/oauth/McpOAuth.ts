import crypto from 'node:crypto';
import { FileJsonStore, type JsonStore } from '../settings/SettingsStore.ts';
import { McpConfig } from '../config/McpConfig.ts';
import type { McpServerEntry, McpServerView } from '../types.ts';

/**
 * OAuth 2.1 for remote MCP servers, following the MCP authorization spec – the same mechanism as rancher-ai-agent
 * (app/services/oauth2): discover the authorization server from the MCP server's 401, register a client (RFC 7591
 * dynamic registration, or a pre-registered `oauth.clientId` in mcp.json), run the authorization code flow with PKCE
 * through a callback on the harness server, and keep/refresh the tokens so headless agent runs can use the server.
 *
 * Tokens live in a local file (mode 600, gitignored), never in mcp.json or the run folders.
 */

export class OAuthError extends Error {
  override name = 'OAuthError';
}

interface AuthServerMetadata {
  issuer?: string;
  authorization_endpoint: string;
  token_endpoint: string;
  registration_endpoint?: string;
  scopes_supported?: string[];
}

interface StoredServer {
  url: string;
  resource: string;
  scope?: string;
  metadata: AuthServerMetadata;
  client?: { clientId: string; clientSecret?: string; redirectUri: string; registered: boolean };
  tokens?: { accessToken: string; refreshToken?: string; expiresAt?: number; scope?: string };
  connectedAt?: string;
}

interface PendingFlow { server: string; verifier: string; redirectUri: string; createdAt: number }

type Fetch = typeof fetch;

export class McpOAuth {
  static readonly STATE_TTL_MS = 10 * 60 * 1000;
  /** Refresh tokens this long before they expire. */
  static readonly REFRESH_SKEW_MS = 60 * 1000;

  readonly store: JsonStore<Record<string, StoredServer>>;
  readonly mcpConfigFile: string;
  readonly #fetch: Fetch;
  /** The variables `${VAR}` / `${VAR:-default}` in a server's URL are filled from (the agents' environment). */
  readonly #env: () => Record<string, string | undefined>;
  readonly #pending = new Map<string, PendingFlow>();

  /** `store` (e.g. a Kubernetes Secret) or `file` (a local JSON file, mode 600) keeps the tokens. */
  constructor({
    file, store, mcpConfigFile, fetch: fetchImpl = globalThis.fetch, env = () => process.env
  }: { file?: string; store?: JsonStore<Record<string, StoredServer>>; mcpConfigFile: string; fetch?: Fetch; env?: () => Record<string, string | undefined> }) {
    if (!store && !file) {
      throw new Error('McpOAuth needs a token store or file');
    }
    this.store = store || new FileJsonStore<Record<string, StoredServer>>(file as string);
    this.mcpConfigFile = mcpConfigFile;
    this.#fetch = fetchImpl;
    this.#env = env;
  }

  /** The URL of a server entry with its variables filled in (`${VAR:-default}`: the default when VAR is not set). */
  url(entry: McpServerEntry, env: Record<string, string | undefined> = this.#env()): string {
    return (entry.url || '').replace(/\$\{(\w+)(?::-([^}]*))?\}/g, (_m, k: string, d = '') => env[k] || d);
  }

  // ── servers and status ─────────────────────────────────────────────────

  entries(): Record<string, McpServerEntry> {
    return McpConfig.read(this.mcpConfigFile);
  }

  list(): McpServerView[] {
    const store = this.#load();

    const env = this.#env();

    return Object.entries(this.entries()).map(([name, e]) => {
      const saved = store[name]?.url === this.url(e, env) ? store[name] : undefined;
      const tokens = saved?.tokens;
      const expired = !!tokens?.expiresAt && tokens.expiresAt <= Date.now() && !tokens.refreshToken;

      return {
        name,
        type:        e.type || (e.command ? 'stdio' : 'http'),
        url:         e.url,
        auth:        !McpOAuth.isRemote(e) ? 'not-applicable' : !tokens ? 'disconnected' : expired ? 'expired' : 'connected',
        env:         McpConfig.variables(e),
        expiresAt:   tokens?.expiresAt ? new Date(tokens.expiresAt).toISOString() : undefined,
        connectedAt: tokens ? saved?.connectedAt : undefined
      };
    });
  }

  static isRemote(e: McpServerEntry): boolean {
    return !!e.url && (!e.type || e.type === 'http' || e.type === 'sse');
  }

  // ── authorization flow ─────────────────────────────────────────────────

  /** Starts the flow for `server`: discovery, client registration, PKCE. Returns the URL to open in a browser. */
  async begin(server: string, redirectUri: string, env: Record<string, string | undefined> = process.env): Promise<string> {
    const entry = this.#entry(server);
    const store = this.#load();
    const serverUrl = this.url(entry, {
      ...this.#env(),
      ...env
    });
    const saved: StoredServer = store[server]?.url === serverUrl ? store[server] : {
      url: serverUrl,
      ...await this.discover(serverUrl)
    };
    const pre = entry.oauth?.clientId ? McpOAuth.expandEnv(entry.oauth, env) : null;

    if (pre?.clientId) {
      saved.client = {
        clientId:     pre.clientId,
        clientSecret: pre.clientSecret || undefined,
        redirectUri,
        registered:   false
      };
      if (pre.scope) {
        saved.scope = pre.scope;
      }
    } else if (!saved.client || saved.client.redirectUri !== redirectUri) {
      saved.client = await this.register(saved.metadata, redirectUri, server);
    }
    store[server] = saved;
    await this.#save(store);

    const verifier = crypto.randomBytes(32).toString('base64url');
    const state = crypto.randomBytes(24).toString('base64url');

    this.#prune();
    this.#pending.set(state, {
      server,
      verifier,
      redirectUri,
      createdAt: Date.now()
    });
    const url = new URL(saved.metadata.authorization_endpoint);

    url.search = new URLSearchParams({
      response_type:         'code',
      client_id:             saved.client.clientId,
      redirect_uri:          redirectUri,
      code_challenge:        crypto.createHash('sha256').update(verifier).digest('base64url'),
      code_challenge_method: 'S256',
      state,
      resource:              saved.resource,
      ...(saved.scope ? { scope: saved.scope } : {})
    }).toString();

    return url.toString();
  }

  /** Completes the flow from the callback (`?code&state`). Returns the server name. The state is single-use. */
  async complete(state: string, code: string): Promise<string> {
    this.#prune();
    const flow = this.#pending.get(state);

    if (!flow) {
      throw new OAuthError('unknown or expired sign-in request – start it again');
    }
    this.#pending.delete(state);
    const store = this.#load();
    const saved = store[flow.server];

    if (!saved?.client) {
      throw new OAuthError(`no OAuth client registered for "${ flow.server }"`);
    }
    saved.tokens = await this.#token(saved, {
      grant_type:    'authorization_code',
      code,
      redirect_uri:  flow.redirectUri,
      code_verifier: flow.verifier,
      resource:      saved.resource
    });
    saved.connectedAt = new Date().toISOString();
    await this.#save(store);

    return flow.server;
  }

  /** A valid access token for `server` (refreshed when about to expire), or null when not connected. */
  async accessToken(server: string): Promise<string | null> {
    const store = this.#load();
    const saved = store[server];
    const entry = this.entries()[server];

    if (!saved?.tokens || !entry || saved.url !== this.url(entry)) {
      return null;
    }
    const { tokens } = saved;

    if (!tokens.expiresAt || tokens.expiresAt - McpOAuth.REFRESH_SKEW_MS > Date.now()) {
      return tokens.accessToken;
    }
    if (!tokens.refreshToken || !saved.client) {
      return null;
    }
    try {
      const next = await this.#token(saved, {
        grant_type:    'refresh_token',
        refresh_token: tokens.refreshToken,
        resource:      saved.resource
      });

      saved.tokens = {
        ...next,
        refreshToken: next.refreshToken || tokens.refreshToken
      };
      await this.#save(store);

      return saved.tokens.accessToken;
    } catch {
      return null;
    }
  }

  async disconnect(server: string): Promise<void> {
    const store = this.#load();

    if (store[server]) {
      delete store[server].tokens;
      delete store[server].connectedAt;
      await this.#save(store);
    }
  }

  // ── discovery and registration ─────────────────────────────────────────

  /** RFC 9728 protected-resource metadata (from the 401 or the well-known URIs), then RFC 8414 server metadata. */
  async discover(mcpUrl: string): Promise<Pick<StoredServer, 'resource' | 'scope' | 'metadata'>> {
    const u = new URL(mcpUrl);
    const challenge = await this.#challenge(mcpUrl);
    const prmUrls = [
      ...(challenge ? [challenge] : []),
      `${ u.origin }/.well-known/oauth-protected-resource${ u.pathname.replace(/\/$/, '') }`,
      `${ u.origin }/.well-known/oauth-protected-resource`
    ];
    let prm: { resource?: string; authorization_servers?: string[]; scopes_supported?: string[] } | null = null;

    for (const url of [...new Set(prmUrls)]) {
      prm = await this.#json(url);
      if (prm?.authorization_servers?.length) {
        break;
      }
    }
    if (!prm?.authorization_servers?.length) {
      throw new OAuthError(`${ mcpUrl } does not advertise an OAuth authorization server (no protected-resource metadata)`);
    }
    const metadata = await this.#authServerMetadata(prm.authorization_servers[0]);

    return {
      resource: prm.resource || mcpUrl,
      scope:    (prm.scopes_supported || metadata.scopes_supported)?.join(' ') || undefined,
      metadata
    };
  }

  /** RFC 7591 dynamic client registration. */
  async register(metadata: AuthServerMetadata, redirectUri: string, server: string): Promise<NonNullable<StoredServer['client']>> {
    if (!metadata.registration_endpoint) {
      throw new OAuthError(`"${ server }" does not support dynamic client registration – add a pre-registered client as "oauth": { "clientId": … } to its entry in mcp.json`);
    }
    // Same-origin check, as in rancher-ai-agent: a hostile metadata document must not redirect the POST elsewhere.
    if (metadata.issuer && new URL(metadata.registration_endpoint).origin !== new URL(metadata.issuer).origin) {
      throw new OAuthError('registration endpoint must share the origin of the authorization server');
    }
    const res = await this.#fetch(metadata.registration_endpoint, {
      method:  'POST',
      headers: {
        'content-type': 'application/json',
        accept:         'application/json'
      },
      body:    JSON.stringify({
        client_name:                'Rancher Harness',
        redirect_uris:              [redirectUri],
        grant_types:                ['authorization_code', 'refresh_token'],
        response_types:             ['code'],
        token_endpoint_auth_method: 'none'
      })
    });
    const body = await res.text();

    if (!res.ok) {
      throw new OAuthError(`"${ server }" rejected client registration (HTTP ${ res.status } ${ body.slice(0, 200).trim() }): it only accepts approved clients. ` +
        'Add a pre-registered "oauth": { "clientId": … } to its entry in mcp.json, or use a token instead.');
    }
    const reg = JSON.parse(body) as { client_id?: string; client_secret?: string };

    if (!reg.client_id) {
      throw new OAuthError(`"${ server }" registration returned no client_id`);
    }

    return {
      clientId:     reg.client_id,
      clientSecret: reg.client_secret,
      redirectUri,
      registered:   true
    };
  }

  async #challenge(mcpUrl: string): Promise<string | null> {
    try {
      const res = await this.#fetch(mcpUrl, {
        method:  'POST',
        headers: {
          'content-type': 'application/json',
          accept:         'application/json, text/event-stream'
        },
        body:    JSON.stringify({
          jsonrpc: '2.0',
          id:      1,
          method:  'initialize',
          params:  {
            protocolVersion: '2025-06-18',
            capabilities:    {},
            clientInfo:      {
              name:    'rancher-harness',
              version: '1'
            }
          }
        })
      });

      if (res.status !== 401) {
        return null;
      }

      return res.headers.get('www-authenticate')?.match(/resource_metadata="([^"]+)"/)?.[1] || null;
    } catch {
      return null;
    }
  }

  async #authServerMetadata(issuer: string): Promise<AuthServerMetadata> {
    const u = new URL(issuer);
    const p = u.pathname.replace(/\/$/, '');
    const urls = p ? [
      `${ u.origin }/.well-known/oauth-authorization-server${ p }`, `${ u.origin }/.well-known/openid-configuration${ p }`,
      `${ u.origin }${ p }/.well-known/openid-configuration`, `${ u.origin }/.well-known/oauth-authorization-server`,
      `${ u.origin }/.well-known/openid-configuration`
    ] : [`${ u.origin }/.well-known/oauth-authorization-server`, `${ u.origin }/.well-known/openid-configuration`];

    for (const url of urls) {
      const m = await this.#json<AuthServerMetadata>(url);

      if (m?.authorization_endpoint && m.token_endpoint) {
        return m;
      }
    }
    throw new OAuthError(`no authorization server metadata for ${ issuer } (tried ${ urls.join(', ') })`);
  }

  async #json<T = Record<string, unknown>>(url: string): Promise<T | null> {
    try {
      const res = await this.#fetch(url, { headers: { accept: 'application/json' } });

      return res.ok ? await res.json() as T : null;
    } catch {
      return null;
    }
  }

  async #token(saved: StoredServer, params: Record<string, string>): Promise<NonNullable<StoredServer['tokens']>> {
    const client = saved.client!;
    const res = await this.#fetch(saved.metadata.token_endpoint, {
      method:  'POST',
      headers: {
        'content-type': 'application/x-www-form-urlencoded',
        accept:         'application/json'
      },
      body:    new URLSearchParams({
        ...params,
        client_id: client.clientId,
        ...(client.clientSecret ? { client_secret: client.clientSecret } : {})
      })
    });
    const text = await res.text();

    if (!res.ok) {
      throw new OAuthError(`token request failed (HTTP ${ res.status }): ${ text.slice(0, 200) }`);
    }
    const t = JSON.parse(text) as { access_token?: string; refresh_token?: string; expires_in?: number; scope?: string };

    if (!t.access_token) {
      throw new OAuthError('token response has no access_token');
    }

    return {
      accessToken:  t.access_token,
      refreshToken: t.refresh_token,
      expiresAt:    t.expires_in ? Date.now() + t.expires_in * 1000 : undefined,
      scope:        t.scope
    };
  }

  // ── storage ────────────────────────────────────────────────────────────

  #entry(server: string): McpServerEntry {
    const entry = this.entries()[server];

    if (!entry) {
      throw new OAuthError(`unknown MCP server "${ server }"`);
    }
    if (!McpOAuth.isRemote(entry)) {
      throw new OAuthError(`"${ server }" is a local server and needs no sign-in`);
    }

    return entry;
  }

  /** Where the tokens are kept. */
  get file(): string {
    return this.store.location;
  }

  ready(): Promise<void> {
    return this.store.ready();
  }

  #load(): Record<string, StoredServer> {
    try {
      return this.store.read() || {};
    } catch {
      return {};
    }
  }

  #save(store: Record<string, StoredServer>): Promise<void> {
    return this.store.write(store);
  }

  #prune(): void {
    const now = Date.now();

    for (const [k, v] of this.#pending) {
      if (now - v.createdAt > McpOAuth.STATE_TTL_MS) {
        this.#pending.delete(k);
      }
    }
  }

  static expandEnv<T extends Record<string, unknown>>(obj: T, env: Record<string, string | undefined>): T {
    return JSON.parse(JSON.stringify(obj).replace(/\$\{(\w+)\}/g, (_, k: string) => JSON.stringify(env[k] || '').slice(1, -1))) as T;
  }
}
