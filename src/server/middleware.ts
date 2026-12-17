import type { ErrorRequestHandler, RequestHandler } from 'express';
import { ConfigError, SettingsError } from '../errors.ts';
import { HttpError } from './HttpError.ts';

const LOCAL_HOSTS = ['localhost', '127.0.0.1', '[::1]'];

/**
 * The API can launch agents with write access to a repo, so only known Host headers are accepted.
 * This blocks DNS-rebinding attacks from web pages. Local hosts are always allowed; a deployment adds its
 * own (e.g. the Ingress host) with RANCHER_HARNESS_ALLOWED_HOSTS (comma separated, `*` = any).
 */
export function hostGuard(allowed: string[] = (process.env.RANCHER_HARNESS_ALLOWED_HOSTS || '').split(',')): RequestHandler {
  const hosts = new Set([...LOCAL_HOSTS, ...allowed.map((h) => h.trim().toLowerCase()).filter(Boolean)]);

  return (req, res, next) => {
    const host = (req.headers.host || '').replace(/:\d+$/, '').toLowerCase();

    if (!hosts.has('*') && !hosts.has(host)) {
      res.status(403).json({ error: 'forbidden host' });

      return;
    }
    next();
  };
}

/** Requiring JSON forces a CORS preflight, so other origins cannot POST/PUT to the local API (CSRF guard). */
export const requireJson: RequestHandler = (req, res, next) => {
  if ((req.method === 'POST' || req.method === 'PUT') && !req.is('application/json')) {
    res.status(415).json({ error: 'content-type must be application/json' });

    return;
  }
  next();
};

/** API responses always reflect live run state. */
export const noStore: RequestHandler = (_req, res, next) => {
  res.set('cache-control', 'no-store');
  next();
};

export const apiNotFound: RequestHandler = (_req, res) => {
  res.status(404).json({ error: 'unknown endpoint' });
};

/** Renders every error as `{ error }` JSON with the right status. */
export const errorHandler: ErrorRequestHandler = (err, _req, res, _next) => {
  const status = err instanceof HttpError ? err.status : err instanceof SettingsError || err instanceof ConfigError ? 400 : err?.type === 'entity.parse.failed' ? 400 : err?.type === 'entity.too.large' ? 413 : 500;

  if (status === 500) {
    // eslint-disable-next-line no-console -- server log
    console.error(err);
  }
  if (res.headersSent) {
    return;
  }
  res.status(status).json({ error: err instanceof Error ? err.message : String(err) });
};
