// Browser sidecar of Rancher Harness (runs in a browsers image next to the harness, in the same pod).
//
//  - Command runner on 127.0.0.1:${SIDECAR_PORT:-7900}: POST /run {cwd, argv, env} runs a command here, where the browsers
//    and their system libraries are (e.g. an e2e test command), and streams its output; the last line is `__EXIT__ <code>`.
//    Only containers of the pod can reach it. GET /healthz answers probes.
//  - Headless Chrome with the DevTools protocol on 127.0.0.1:${CDP_PORT:-9222} (unless SIDECAR_CHROME=0), for
//    browser automation over CDP. Restarted if it exits.
import http from 'node:http';
import { spawn } from 'node:child_process';

const PORT = Number(process.env.SIDECAR_PORT || 7900);
const CDP_PORT = Number(process.env.CDP_PORT || 9222);
// Never let a request replace these: they decide which binaries and libraries run.
const PROTECTED = /^(PATH|HOME|NODE_OPTIONS|LD_.*)$/;

function startChrome() {
  const bin = process.env.CHROME_BIN || 'google-chrome';
  const chrome = spawn(bin, [
    '--headless=new', '--no-sandbox', '--disable-gpu', '--disable-dev-shm-usage', '--ignore-certificate-errors',
    `--remote-debugging-port=${ CDP_PORT }`, '--remote-debugging-address=127.0.0.1', '--user-data-dir=/tmp/chrome', 'about:blank'
  ], { stdio: 'inherit' });

  chrome.on('exit', (code) => {
    console.error(`chrome exited (${ code }), restarting in 2s`);
    setTimeout(startChrome, 2000);
  });
}

function readJson(req) {
  return new Promise((resolve, reject) => {
    let body = '';

    req.on('data', (c) => (body += c));
    req.on('end', () => {
      try {
        resolve(JSON.parse(body || '{}'));
      } catch (e) {
        reject(e);
      }
    });
  });
}

const server = http.createServer(async(req, res) => {
  if (req.method === 'GET' && req.url === '/healthz') {
    res.writeHead(200, { 'content-type': 'application/json' }).end('{"ok":true}');

    return;
  }
  if (req.method !== 'POST' || req.url !== '/run') {
    res.writeHead(404).end();

    return;
  }
  let job;

  try {
    job = await readJson(req);
  } catch {
    res.writeHead(400).end('invalid JSON');

    return;
  }
  if (!Array.isArray(job.argv) || !job.argv.length) {
    res.writeHead(400).end('argv must be a non-empty array');

    return;
  }
  const env = { ...process.env };
  // Tools the harness installed for the user (e.g. kubectl and helm, downloaded by deploy-rancher.sh) live in
  // $HOME/.local/bin, and HOME is the volume both containers share: commands run here find them too.
  const localBin = `${ process.env.HOME }/.local/bin`;

  if (process.env.HOME && !(env.PATH || '').split(':').includes(localBin)) {
    env.PATH = `${ env.PATH || '' }:${ localBin }`;
  }

  for (const [k, v] of Object.entries(job.env || {})) if (!PROTECTED.test(k) && typeof v === 'string') env[k] = v;
  res.writeHead(200, { 'content-type': 'text/plain; charset=utf-8', 'cache-control': 'no-store' });
  // A process group of its own: stopping the command stops everything it started (e.g. Cypress, its browser and Xvfb),
  // not only its first process.
  const child = spawn(job.argv[0], job.argv.slice(1), { cwd: job.cwd || process.cwd(), env, stdio: ['ignore', 'pipe', 'pipe'], detached: true });
  const stopGroup = (sig) => {
    try {
      process.kill(-child.pid, sig);
    } catch {
      // Already gone.
    }
  };

  child.stdout.on('data', (c) => res.write(c));
  child.stderr.on('data', (c) => res.write(c));
  child.on('error', (e) => res.end(`${ e.message }\n__EXIT__ 127\n`));
  child.on('close', (code, signal) => {
    // What the command left running in the background ends with it.
    stopGroup('SIGTERM');
    res.end(`\n__EXIT__ ${ code ?? (signal ? 128 : 1) }\n`);
  });
  // The client went away (its agent was stopped, or the harness restarted): stop the command and everything it started.
  res.on('close', () => {
    if (child.exitCode === null && child.pid) {
      stopGroup('SIGTERM');
      setTimeout(() => stopGroup('SIGKILL'), 5000).unref();
    }
  });
});

server.listen(PORT, '127.0.0.1', () => console.log(`browser sidecar: commands on 127.0.0.1:${ PORT }, Chrome DevTools on 127.0.0.1:${ CDP_PORT }`));
if (process.env.SIDECAR_CHROME !== '0') startChrome();
