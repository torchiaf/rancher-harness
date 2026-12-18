// Records what a page of the browser shows, through the Chrome DevTools Protocol (CDP), into an animated GIF (shown
// inline on GitHub) and a .webm video. Dependency-free (Node >= 22.18: built-in WebSocket, native TypeScript); ffmpeg is
// taken from the PATH, else installed once from npm (@ffmpeg-installer/<platform>-<arch>) into ~/.cache/screen-record.
//
//   node screen-record.ts start <dir> [--match <url part>]   start recording in the background (default: the page
//                                                            showing localhost:8005, else the most recent page)
//   node screen-record.ts stop <dir> <name>                  stop, and write <dir>/<name>.gif and <dir>/<name>.webm
//   node screen-record.ts status                             list the pages the browser has open
//
// The browser is the one at $BROWSER_CDP_URL (the harness's browser sidecar), else http://127.0.0.1:9222 – the same
// browser the Playwright MCP server drives, so start recording once the page is open, then reproduce. While it records,
// the page shows a big dot where the mouse is, and a ripple on each click.
import { spawn, execFileSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

const CDP = (process.env.BROWSER_CDP_URL || 'http://127.0.0.1:9222').replace(/\/$/, '');
const [cmd, ...args] = process.argv.slice(2);

type Target = { id: string; type: string; url: string; webSocketDebuggerUrl?: string };

async function pages(): Promise<Target[]> {
  const res = await fetch(`${ CDP }/json/list`).catch((e: Error) => {
    throw new Error(`no browser at ${ CDP } (${ e.message }) – set BROWSER_CDP_URL to a Chrome with remote debugging`);
  });

  return ((await res.json()) as Target[]).filter((t) => t.type === 'page' && t.webSocketDebuggerUrl);
}

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

// A big dot that follows the mouse – headless screencasts show no cursor – and a ripple on each click, so the viewer
// sees where the actions happen. Added to the page (and to each page it navigates to) only while recording.
const POINTER = `(() => {
  if (window.__rhPointer) return;
  const css = 'position:fixed;left:0;top:0;pointer-events:none;z-index:2147483647;border-radius:50%;box-sizing:border-box;';
  const dot = document.createElement('div');
  dot.id = '__rh-pointer';
  dot.style.cssText = css + 'width:16px;height:16px;margin:-8px 0 0 -8px;background:rgba(255,72,72,.55);' +
    'border:2px solid #fff;box-shadow:0 0 6px rgba(0,0,0,.5);display:none;transition:transform .1s;';
  const show = () => (document.body || document.documentElement).appendChild(dot);
  const move = (e) => {
    dot.style.display = 'block';
    dot.style.left = e.clientX + 'px';
    dot.style.top = e.clientY + 'px';
  };
  const down = (e) => {
    move(e);
    dot.style.transform = 'scale(.7)';
    const ring = document.createElement('div');
    ring.style.cssText = css + 'width:16px;height:16px;margin:-8px 0 0 -8px;border:2px solid rgba(255,72,72,.9);' +
      'left:' + e.clientX + 'px;top:' + e.clientY + 'px;transition:transform .5s ease-out,opacity .5s ease-out;';
    (document.body || document.documentElement).appendChild(ring);
    requestAnimationFrame(() => { ring.style.transform = 'scale(2.6)'; ring.style.opacity = '0'; });
    setTimeout(() => ring.remove(), 600);
  };
  const up = () => { dot.style.transform = ''; };
  window.__rhPointer = { remove: () => {
    dot.remove();
    removeEventListener('mousemove', move, true);
    removeEventListener('mousedown', down, true);
    removeEventListener('mouseup', up, true);
    delete window.__rhPointer;
  } };
  addEventListener('mousemove', move, true);
  addEventListener('mousedown', down, true);
  addEventListener('mouseup', up, true);
  if (document.body) show(); else addEventListener('DOMContentLoaded', show, { once: true });
})();`;

// Runs in the background: saves a PNG per screencast frame and its timestamp, until SIGTERM.
async function record(dir: string, match: string): Promise<void> {
  const all = await pages();
  const page = all.find((p) => p.url.includes(match)) || all[0];

  if (!page) {
    throw new Error('the browser has no page open – open it first');
  }
  const ws = new WebSocket(page.webSocketDebuggerUrl as string);
  const frames: { file: string; t: number }[] = [];
  let id = 0;
  const replies: Map<number, (result: Record<string, unknown>) => void> = new Map();
  const send = (method: string, params: object = {}) => new Promise<Record<string, unknown>>((resolve) => {
    replies.set(++id, resolve);
    ws.send(JSON.stringify({
      id,
      method,
      params
    }));
  });

  await new Promise((resolve, reject) => {
    ws.onopen = resolve;
    ws.onerror = () => reject(new Error(`cannot attach to ${ page.url }`));
  });
  ws.onmessage = (e) => {
    const msg = JSON.parse(String(e.data));

    if (msg.id && replies.has(msg.id)) {
      replies.get(msg.id)?.(msg.result || {});
      replies.delete(msg.id);
    }
    if (msg.method === 'Page.screencastFrame') {
      const file = `frame-${ String(frames.length).padStart(5, '0') }.png`;

      fs.writeFileSync(path.join(dir, file), Buffer.from(msg.params.data, 'base64'));
      frames.push({
        file,
        t: msg.params.metadata?.timestamp || Date.now() / 1000
      });
      send('Page.screencastFrameAck', { sessionId: msg.params.sessionId });
    }
  };
  await send('Page.enable');
  const pointer = await send('Page.addScriptToEvaluateOnNewDocument', { source: POINTER });

  await send('Runtime.evaluate', { expression: POINTER });
  send('Page.startScreencast', {
    format:        'png',
    maxWidth:      1280,
    maxHeight:     800,
    everyNthFrame: 1
  });
  fs.writeFileSync(path.join(dir, 'recording.json'), JSON.stringify({ page: page.url }));

  await new Promise<void>((resolve) => process.on('SIGTERM', () => resolve()));
  send('Page.stopScreencast');
  // Leave the page as it was: the next actions are not recorded.
  await send('Page.removeScriptToEvaluateOnNewDocument', { identifier: pointer.identifier });
  await send('Runtime.evaluate', { expression: 'window.__rhPointer?.remove()' });
  // A frame only arrives when the page changes: each one lasts until the next, the last one 1.5 s.
  const lines = frames.flatMap((f, i) => [`file '${ f.file }'`, `duration ${ Math.max(0.05, (frames[i + 1]?.t ?? f.t + 1.5) - f.t).toFixed(3) }`]);

  if (frames.length) {
    lines.push(`file '${ frames[frames.length - 1].file }'`);
  }
  fs.writeFileSync(path.join(dir, 'frames.txt'), `${ lines.join('\n') }\n`);
  ws.close();
  process.exit(0);
}

function ffmpeg(): string {
  try {
    execFileSync('ffmpeg', ['-version'], { stdio: 'ignore' });

    return 'ffmpeg';
  } catch {
    // A static ffmpeg build for this platform (its npm package holds the binary), installed once.
    const pkg = `@ffmpeg-installer/${ process.platform }-${ process.arch }`;
    const cache = path.join(os.homedir(), '.cache', 'screen-record');
    const bin = path.join(cache, 'node_modules', pkg, process.platform === 'win32' ? 'ffmpeg.exe' : 'ffmpeg');

    if (!fs.existsSync(bin)) {
      fs.mkdirSync(cache, { recursive: true });
      execFileSync('npm', ['install', '--silent', '--no-audit', '--no-fund', '--prefix', cache, pkg], { stdio: 'inherit' });
    }
    fs.chmodSync(bin, 0o755);

    return bin;
  }
}

async function stop(dir: string, name: string): Promise<void> {
  try {
    process.kill(Number(fs.readFileSync(path.join(dir, 'recorder.pid'), 'utf8')), 'SIGTERM');
  } catch {
    // Already stopped (e.g. a second `stop`): encode what it recorded.
  }
  const list = path.join(dir, 'frames.txt');

  for (let i = 0; i < 50 && !fs.existsSync(list); i++) {
    await sleep(200);
  }
  if (!fs.existsSync(list) || !fs.readFileSync(list, 'utf8').trim()) {
    throw new Error('no frames were recorded – did the page change while recording?');
  }
  const bin = ffmpeg();
  const gif = path.join(dir, `${ name }.gif`);
  const webm = path.join(dir, `${ name }.webm`);
  const input = ['-y', '-loglevel', 'error', '-f', 'concat', '-safe', '0', '-i', list];

  execFileSync(bin, [...input, '-vf', 'fps=8,scale=960:-1:flags=lanczos,split[a][b];[a]palettegen=max_colors=128[p];[b][p]paletteuse=dither=bayer', gif], { cwd: dir });
  execFileSync(bin, [...input, '-vf', 'fps=15,scale=1280:-2', '-c:v', 'libvpx-vp9', '-b:v', '0', '-crf', '40', '-pix_fmt', 'yuv420p', webm], { cwd: dir });
  for (const f of fs.readdirSync(dir).filter((f) => /^frame-\d+\.png$/.test(f) || ['frames.txt', 'recorder.pid', 'recording.json'].includes(f))) {
    fs.rmSync(path.join(dir, f));
  }
  const size = (f: string) => `${ (fs.statSync(f).size / 1024 / 1024).toFixed(1) } MB`;

  console.log(`GIF=${ gif } (${ size(gif) })\nWEBM=${ webm } (${ size(webm) })`);
}

try {
  if (cmd === 'start' && args[0]) {
    const dir = path.resolve(args[0]);
    const at = args.indexOf('--match');
    const match = at >= 0 && args[at + 1] ? args[at + 1] : 'localhost:8005';

    fs.mkdirSync(dir, { recursive: true });
    for (const f of fs.readdirSync(dir).filter((f) => /^frame-\d+\.png$/.test(f) || ['frames.txt', 'recording.json'].includes(f))) {
      fs.rmSync(path.join(dir, f));
    }
    const child = spawn(process.execPath, [process.argv[1], '__record', dir, match], {
      detached: true,
      stdio:    ['ignore', 'ignore', fs.openSync(path.join(dir, 'recorder.log'), 'a')]
    });

    fs.writeFileSync(path.join(dir, 'recorder.pid'), String(child.pid));
    child.unref();
    for (let i = 0; i < 20 && !fs.existsSync(path.join(dir, 'recording.json')); i++) {
      await sleep(250);
    }
    if (!fs.existsSync(path.join(dir, 'recording.json'))) {
      throw new Error(`the recorder did not start: ${ fs.readFileSync(path.join(dir, 'recorder.log'), 'utf8').trim().split('\n').pop() }`);
    }
    console.log(`recording ${ JSON.parse(fs.readFileSync(path.join(dir, 'recording.json'), 'utf8')).page }`);
  } else if (cmd === '__record') {
    await record(args[0], args[1]);
  } else if (cmd === 'stop' && args[0] && args[1]) {
    await stop(path.resolve(args[0]), args[1].replace(/[^\w.-]/g, '-'));
  } else if (cmd === 'status') {
    for (const p of await pages()) {
      console.log(`${ p.id }  ${ p.url }`);
    }
  } else {
    console.error('usage: screen-record.ts start <dir> [--match <url part>] | stop <dir> <name> | status');
    process.exit(2);
  }
} catch (e) {
  console.error(`✖ ${ (e as Error).message }`);
  process.exit(1);
}
