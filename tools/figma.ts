#!/usr/bin/env node
// Read Figma designs headless through the Figma REST API with a personal access token (no browser sign-in).
// Run with Node >= 22.18 (native TypeScript):
//   node figma.ts whoami
//   node figma.ts fetch <figma-url> [--out <dir>] [--scale 2] [--depth 6]
import fs from 'node:fs';
import path from 'node:path';
import { pathToFileURL } from 'node:url';

export const API = process.env.FIGMA_API_URL || 'https://api.figma.com';

export interface FigmaRef {
  fileKey: string;
  /** API form `1:2` (URLs use `1-2`); null when the link points at the whole file. */
  nodeId: string | null;
}

interface Color { r: number; g: number; b: number; a?: number }
interface Paint { type: string; visible?: boolean; color?: Color; opacity?: number; imageRef?: string }
interface Box { x: number; y: number; width: number; height: number }

export interface FigmaNode {
  id: string;
  name: string;
  type: string;
  visible?: boolean;
  characters?: string;
  absoluteBoundingBox?: Box | null;
  fills?: Paint[];
  strokes?: Paint[];
  strokeWeight?: number;
  cornerRadius?: number;
  layoutMode?: string;
  itemSpacing?: number;
  paddingLeft?: number;
  paddingRight?: number;
  paddingTop?: number;
  paddingBottom?: number;
  style?: { fontFamily?: string; fontSize?: number; fontWeight?: number };
  children?: FigmaNode[];
}

/** Parses figma.com/design|file|proto URLs (including branch URLs) into the file key and API node id. */
export function parseFigmaUrl(url: string): FigmaRef {
  let u: URL;

  try {
    u = new URL(url);
  } catch {
    throw new Error(`not a URL: ${ url }`);
  }
  if (!/(^|\.)figma\.com$/.test(u.hostname)) {
    throw new Error(`not a figma.com URL: ${ url }`);
  }
  const m = u.pathname.match(/^\/(?:design|file|proto|board)\/([\w-]+)(?:\/[^/]*)?(?:\/branch\/([\w-]+))?/);

  if (!m) {
    throw new Error(`cannot find the file key in ${ url }`);
  }
  const node = u.searchParams.get('node-id');

  return {
    fileKey: m[2] || m[1],
    nodeId:  node ? node.replace('-', ':') : null
  };
}

export function hex({
  r, g, b, a = 1
}: Color, opacity = 1): string {
  const h = (v: number) => Math.round(v * 255).toString(16).padStart(2, '0');
  const alpha = a * opacity;

  return `#${ h(r) }${ h(g) }${ h(b) }${ alpha < 1 ? h(alpha) : '' }`;
}

const paints = (list: Paint[] = []) => list
  .filter((p) => p.visible !== false)
  .map((p) => (p.type === 'SOLID' && p.color ? hex(p.color, p.opacity) : p.type.toLowerCase()));

/** Indented, human-readable outline of a node tree: type, size, colours, layout and text. */
export function outline(node: FigmaNode, maxDepth = 6, depth = 0): string[] {
  if (node.visible === false) {
    return [];
  }
  const b = node.absoluteBoundingBox;
  const parts = [`${ node.type } "${ node.name }" #${ node.id }`];

  if (b) {
    parts.push(`${ Math.round(b.width) }×${ Math.round(b.height) }`);
  }
  const fills = paints(node.fills);
  const strokes = paints(node.strokes);

  if (fills.length) {
    parts.push(`fill ${ fills.join(',') }`);
  }
  if (strokes.length) {
    parts.push(`stroke ${ strokes.join(',') }${ node.strokeWeight ? ` ${ node.strokeWeight }px` : '' }`);
  }
  if (node.cornerRadius) {
    parts.push(`radius ${ node.cornerRadius }`);
  }
  if (node.layoutMode && node.layoutMode !== 'NONE') {
    parts.push(`${ node.layoutMode.toLowerCase() } gap ${ node.itemSpacing ?? 0 } pad ${ [node.paddingTop, node.paddingRight, node.paddingBottom, node.paddingLeft].map((p) => p ?? 0).join('/') }`);
  }
  if (node.style?.fontSize) {
    parts.push(`font ${ node.style.fontFamily || '' } ${ node.style.fontSize }/${ node.style.fontWeight || '' }`.trim());
  }
  if (node.characters) {
    parts.push(JSON.stringify(node.characters.slice(0, 120)));
  }

  const lines = [`${ '  '.repeat(depth) }${ parts.join(' · ') }`];

  if (depth < maxDepth) {
    for (const c of node.children || []) {
      lines.push(...outline(c, maxDepth, depth + 1));
    }
  } else if (node.children?.length) {
    lines.push(`${ '  '.repeat(depth + 1) }… ${ node.children.length } more child node(s)`);
  }

  return lines;
}

function token(): string {
  const t = process.env.FIGMA_TOKEN || process.env.FIGMA_API_KEY;

  if (!t) {
    throw new Error('FIGMA_TOKEN is not set. Add a Figma personal access token (scope "File content: read") in the harness Settings → Figma.');
  }

  return t;
}

async function api<T>(route: string): Promise<T> {
  const res = await fetch(`${ API }${ route }`, { headers: { 'X-Figma-Token': token() } });

  if (res.ok) {
    return await res.json() as T;
  }
  const body = (await res.text()).slice(0, 300);

  if (res.status === 403) {
    throw new Error(`Figma API 403: the token cannot open this file (expired token, missing "File content: read" scope, or the file is not shared with the token's account). ${ body }`);
  }
  if (res.status === 404) {
    throw new Error(`Figma API 404: file or node not found. ${ body }`);
  }
  throw new Error(`Figma API ${ res.status }: ${ body }`);
}

async function download(url: string, file: string): Promise<void> {
  const res = await fetch(url);

  if (!res.ok) {
    throw new Error(`download failed (${ res.status }) for ${ file }`);
  }
  fs.writeFileSync(file, Buffer.from(await res.arrayBuffer()));
}

/** Fetches a node (or the first page of the file): raw JSON, outline, and PNG + SVG renders written to `outDir`. */
export async function fetchDesign(url: string, { outDir = '.', scale = 2, depth = 6 } = {}): Promise<{ files: string[]; outline: string[] }> {
  const { fileKey, nodeId } = parseFigmaUrl(url);
  let node: FigmaNode;

  if (nodeId) {
    const data = await api<{ nodes: Record<string, { document: FigmaNode } | null> }>(`/v1/files/${ fileKey }/nodes?ids=${ encodeURIComponent(nodeId) }`);
    const entry = data.nodes[nodeId];

    if (!entry) {
      throw new Error(`Figma API: node ${ nodeId } not found in file ${ fileKey }`);
    }
    node = entry.document;
  } else {
    node = (await api<{ document: FigmaNode }>(`/v1/files/${ fileKey }?depth=2`)).document;
  }

  fs.mkdirSync(outDir, { recursive: true });
  const base = path.join(outDir, `figma-${ fileKey }-${ (nodeId || 'file').replace(':', '-') }`);
  const files = [`${ base }.json`];

  fs.writeFileSync(`${ base }.json`, JSON.stringify(node, null, 2));
  if (nodeId) {
    for (const format of ['png', 'svg'] as const) {
      const q = `ids=${ encodeURIComponent(nodeId) }&format=${ format }${ format === 'png' ? `&scale=${ scale }` : '&svg_outline_text=false' }`;
      const { images } = await api<{ images: Record<string, string | null> }>(`/v1/images/${ fileKey }?${ q }`);
      const src = images[nodeId];

      if (src) {
        await download(src, `${ base }.${ format }`);
        files.push(`${ base }.${ format }`);
      }
    }
  }

  return {
    files,
    outline: outline(node, depth)
  };
}

async function main(argv: string[]): Promise<void> {
  const [cmd, ...rest] = argv;
  const opt = (name: string) => {
    const i = rest.indexOf(`--${ name }`);

    return i >= 0 ? rest[i + 1] : undefined;
  };

  switch (cmd) {
  case 'whoami': {
    const me = await api<{ handle: string; email: string }>('/v1/me');

    console.log(`${ me.handle } <${ me.email }>`);

    return;
  }
  case 'fetch': {
    const url = rest.find((a) => !a.startsWith('--') && /figma\.com/.test(a));

    if (!url) {
      throw new Error('usage: node figma.ts fetch <figma-url> [--out <dir>] [--scale 2] [--depth 6]');
    }
    const result = await fetchDesign(url, {
      outDir: opt('out') || '.',
      scale:  Number(opt('scale') || 2),
      depth:  Number(opt('depth') || 6)
    });

    console.log(result.outline.join('\n'));
    console.log(`\nwritten:\n${ result.files.map((f) => `  ${ f }`).join('\n') }`);

    return;
  }
  default:
    console.log('usage:\n  node figma.ts whoami\n  node figma.ts fetch <figma-url> [--out <dir>] [--scale 2] [--depth 6]\n\nNeeds FIGMA_TOKEN (Figma personal access token).');
    process.exitCode = cmd ? 2 : 0;
  }
}

if (import.meta.url === pathToFileURL(process.argv[1] || '').href) {
  main(process.argv.slice(2)).catch((e: Error) => {
    console.error(`✖ ${ e.message }`);
    process.exitCode = 1;
  });
}
