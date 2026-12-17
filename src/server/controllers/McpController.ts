import { Router, type Request } from 'express';
import { HttpError } from '../HttpError.ts';
import { OAuthError, type McpOAuth } from '../../oauth/McpOAuth.ts';

/**
 * GET    /api/mcp                       MCP servers of mcp.json with their sign-in status
 * POST   /api/mcp/:name/connect         start OAuth sign-in → { url } to open in the browser
 * GET    /api/mcp/oauth/callback        OAuth redirect target (?code&state): stores the tokens, shows a closing page
 * DELETE /api/mcp/:name/oauth           forget the tokens of a server
 */
export class McpController {
  static readonly CALLBACK_PATH = '/api/mcp/oauth/callback';

  readonly router = Router();
  readonly #oauth: McpOAuth;

  constructor(oauth: McpOAuth) {
    this.#oauth = oauth;
    const { router } = this;

    router.get('/', (_req, res) => {
      res.json(this.#oauth.list());
    });
    router.get('/oauth/callback', async(req, res) => {
      const {
        code, state, error, error_description: description
      } = req.query as Record<string, string | undefined>;
      let ok = false;
      let message: string;

      try {
        if (error) {
          throw new OAuthError(description || error);
        }
        if (!code || !state) {
          throw new OAuthError('missing code or state');
        }
        message = `Connected to ${ await this.#oauth.complete(state, code) }.`;
        ok = true;
      } catch (e) {
        message = `Sign-in failed: ${ (e as Error).message }`;
      }
      res.status(ok ? 200 : 400).type('html').send(McpController.page(ok, message));
    });
    router.post('/:name/connect', async(req, res) => {
      res.json({ url: await this.#oauthCall(() => this.#oauth.begin(req.params.name, McpController.redirectUri(req))) });
    });
    router.delete('/:name/oauth', async(req, res) => {
      await this.#oauth.disconnect(req.params.name);
      res.json({ ok: true });
    });
  }

  /** The callback on the host the browser used (the server only answers localhost hosts). */
  static redirectUri(req: Request): string {
    return `${ req.protocol }://${ req.get('host') }${ McpController.CALLBACK_PATH }`;
  }

  async #oauthCall<T>(fn: () => Promise<T>): Promise<T> {
    try {
      return await fn();
    } catch (e) {
      if (e instanceof OAuthError) {
        throw HttpError.badRequest(e.message);
      }
      throw e;
    }
  }

  static page(ok: boolean, message: string): string {
    const text = message.replace(/[&<>"']/g, (c) => `&#${ c.charCodeAt(0) };`);

    return `<!doctype html><meta charset="utf-8"><title>Rancher Harness – MCP sign-in</title>
<body style="font-family:system-ui,sans-serif;display:grid;place-items:center;height:90vh;margin:0">
<div style="text-align:center"><h2>${ ok ? '✔' : '✖' } ${ text }</h2><p>${ ok ? 'You can close this tab and go back to the dashboard.' : 'Close this tab and try again from the dashboard.' }</p></div>
<script>try { window.opener && window.opener.postMessage({ type: 'rh-mcp-auth', ok: ${ ok } }, location.origin); } catch (e) {}
${ ok ? 'setTimeout(() => window.close(), 1500);' : '' }</script></body>`;
  }
}
