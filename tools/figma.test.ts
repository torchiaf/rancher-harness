import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import http from 'node:http';
import path from 'node:path';
import type { AddressInfo } from 'node:net';
import os from 'node:os';

const tmpDir = (prefix: string) => fs.mkdtempSync(path.join(os.tmpdir(), prefix));

const frame = {
  id:                  '12:345',
  name:                'Ship',
  type:                'FRAME',
  absoluteBoundingBox: {
    x:      0,
    y:      0,
    width:  64,
    height: 48
  },
  fills:               [{
    type:  'SOLID',
    color: {
      r: 0,
      g: 0.2,
      b: 0.6,
      a: 1
    }
  }],
  layoutMode:          'VERTICAL',
  itemSpacing:         8,
  cornerRadius:        4,
  children:            [{
    id:         '12:346',
    name:       'Label',
    type:       'TEXT',
    characters: 'Liz',
    style:      {
      fontFamily: 'Lato',
      fontSize:   14,
      fontWeight: 700
    }
  }]
};

test('figma.ts parses design, file, proto and branch links into file key and API node id', async() => {
  const { parseFigmaUrl } = await import('./figma.ts');

  assert.deepEqual(parseFigmaUrl('https://www.figma.com/design/a5tk9qKWundUVy8ltw8sg6/AI-Assistant?node-id=1788-1702&t=x'), {
    fileKey: 'a5tk9qKWundUVy8ltw8sg6',
    nodeId:  '1788:1702'
  });
  assert.deepEqual(parseFigmaUrl('https://figma.com/file/KEY/Name'), {
    fileKey: 'KEY',
    nodeId:  null
  });
  assert.deepEqual(parseFigmaUrl('https://www.figma.com/design/MAIN/Name/branch/BRANCH/Name?node-id=1-2'), {
    fileKey: 'BRANCH',
    nodeId:  '1:2'
  });
  assert.throws(() => parseFigmaUrl('https://example.com/design/x'), /not a figma.com URL/);
});

test('figma.ts fetch reads the node and its PNG/SVG renders with the token, and outlines layout, colours and text', async(t) => {
  const seenTokens: string[] = [];
  const server = http.createServer((req, res) => {
    const base = `http://127.0.0.1:${ (server.address() as AddressInfo).port }`;

    seenTokens.push(String(req.headers['x-figma-token'] || ''));
    if (req.url!.startsWith('/v1/files/KEY/nodes')) {
      return res.end(JSON.stringify({ nodes: { '12:345': { document: frame } } }));
    }
    if (req.url!.startsWith('/v1/images/KEY')) {
      return res.end(JSON.stringify({ images: { '12:345': `${ base }/render/${ req.url!.includes('format=svg') ? 'svg' : 'png' }` } }));
    }
    if (req.url!.startsWith('/render/')) {
      return res.end(req.url!.endsWith('svg') ? '<svg/>' : 'PNG');
    }
    res.writeHead(404).end();
  });

  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  t.after(() => server.close());
  process.env.FIGMA_API_URL = `http://127.0.0.1:${ (server.address() as AddressInfo).port }`;
  process.env.FIGMA_TOKEN = 'figd_test';
  t.after(() => {
    delete process.env.FIGMA_API_URL;
    delete process.env.FIGMA_TOKEN;
  });
  // Fresh module instance so it picks up FIGMA_API_URL.
  const { fetchDesign } = await import(`./figma.ts?api=${ Date.now() }`);
  const out = tmpDir('rh-figma-');
  const { files, outline } = await fetchDesign('https://www.figma.com/design/KEY/Name?node-id=12-345', { outDir: out });

  assert.deepEqual(files.map((f: string) => path.basename(f)), ['figma-KEY-12-345.json', 'figma-KEY-12-345.png', 'figma-KEY-12-345.svg']);
  assert.equal(fs.readFileSync(path.join(out, 'figma-KEY-12-345.svg'), 'utf8'), '<svg/>');
  assert.match(outline[0], /FRAME "Ship" #12:345 · 64×48 · fill #003399 · radius 4 · vertical gap 8/);
  assert.match(outline[1], /^ {2}TEXT "Label".*font Lato 14\/700 · "Liz"/);
  assert.ok(seenTokens.filter(Boolean).every((tok) => tok === 'figd_test'));
});
