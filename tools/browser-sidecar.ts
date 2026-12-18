#!/usr/bin/env node
// Runs a command in the browser sidecar (in a cluster, browsers and their libraries live in a sidecar container of the
// harness pod). Output is streamed; the exit code is the command's.
//
//   node browser-sidecar.ts status
//   node browser-sidecar.ts run [--cwd <dir>] -- <command> [args…]
//
// The sidecar URL is BROWSER_SIDECAR_URL (set by the Helm chart). The current environment is passed along, so the
// command sees the same variables (API, TEST_BASE_URL, credentials…) as the caller.
import { pathToFileURL } from 'node:url';

export const EXIT_MARK = '__EXIT__ ';
// Decided by the sidecar itself (its binaries, libraries and caches).
// Temporary folders too: the agent's may not exist in the sidecar, which only shares the checkout and the network.
const LOCAL_ONLY = /^(PATH|HOME|NODE_OPTIONS|LD_.*|PWD|OLDPWD|SHLVL|_|TMPDIR|TMP|TEMP)$/;

export function sidecarUrl(env: NodeJS.ProcessEnv = process.env): string {
  const url = env.BROWSER_SIDECAR_URL;

  if (!url) {
    throw new Error('BROWSER_SIDECAR_URL is not set: there is no browser sidecar here, run the command directly');
  }

  return url.replace(/\/$/, '');
}

/** Runs argv in the sidecar, writing its output to `out`; resolves with the command's exit code. */
export async function runInSidecar(argv: string[], {
  cwd = process.cwd(), env = process.env, out = (t: string) => void process.stdout.write(t), url = sidecarUrl(env)
}: {
  cwd?: string; env?: NodeJS.ProcessEnv; out?: (text: string) => void; url?: string;
} = {}): Promise<number> {
  const passed = Object.fromEntries(Object.entries(env).filter(([k, v]) => typeof v === 'string' && !LOCAL_ONLY.test(k)));
  const res = await fetch(`${ url }/run`, {
    method:  'POST',
    headers: { 'content-type': 'application/json' },
    body:    JSON.stringify({
      cwd,
      argv,
      env: passed
    })
  });

  if (!res.ok || !res.body) {
    throw new Error(`browser sidecar: HTTP ${ res.status } ${ await res.text() }`);
  }
  const decoder = new TextDecoder();
  let pending = '';
  let code = 1;

  // Hold back a possible partial exit mark at the end of each chunk.
  for await (const chunk of res.body) {
    pending += decoder.decode(chunk, { stream: true });
    const cut = pending.lastIndexOf('\n');

    if (cut >= 0) {
      out(stripExit(pending.slice(0, cut + 1), (c) => (code = c)));
      pending = pending.slice(cut + 1);
    }
  }
  out(stripExit(pending, (c) => (code = c)));

  return code;
}

function stripExit(text: string, onCode: (code: number) => void): string {
  return text.split('\n').filter((line) => {
    if (!line.startsWith(EXIT_MARK)) {
      return true;
    }
    onCode(Number(line.slice(EXIT_MARK.length)) || 0);

    return false;
  }).join('\n');
}

async function main(args: string[]): Promise<number> {
  const [cmd, ...rest] = args;

  if (cmd === 'status') {
    const res = await fetch(`${ sidecarUrl() }/healthz`);

    console.log(res.ok ? `browser sidecar is up at ${ sidecarUrl() }` : `browser sidecar answered HTTP ${ res.status }`);

    return res.ok ? 0 : 1;
  }
  if (cmd === 'run') {
    const sep = rest.indexOf('--');
    const opts = sep >= 0 ? rest.slice(0, sep) : [];
    const argv = sep >= 0 ? rest.slice(sep + 1) : rest;
    const cwdAt = opts.indexOf('--cwd');

    if (!argv.length) {
      throw new Error('usage: browser-sidecar.ts run [--cwd <dir>] -- <command> [args…]');
    }

    return runInSidecar(argv, { cwd: cwdAt >= 0 ? opts[cwdAt + 1] : process.cwd() });
  }
  console.error('usage: browser-sidecar.ts status | run [--cwd <dir>] -- <command> [args…]');

  return 2;
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  main(process.argv.slice(2)).then((code) => process.exit(code), (e) => {
    console.error((e as Error).message);
    process.exit(1);
  });
}
