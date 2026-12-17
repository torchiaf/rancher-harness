#!/usr/bin/env node
// Query the published Rancher Storybook (a static build with no MCP endpoint) through its index.json.
// Run with Node >= 22.18 (native TypeScript): node storybook.ts search RcButton
import { pathToFileURL } from 'node:url';

export const STORYBOOK_URL = process.env.RANCHER_STORYBOOK_URL || 'https://rancher.github.io/storybook';

export interface IndexEntry {
  type: 'story' | 'docs';
  id: string;
  name: string;
  title: string;
  importPath: string;
  componentPath?: string;
  tags?: string[];
}

export interface StorybookIndex {
  v: number;
  entries: Record<string, IndexEntry>;
}

export interface StoryRef {
  id: string;
  name: string;
  url: string;
}

export interface Component {
  name: string;
  title: string;
  category: string;
  componentPath: string | null;
  import: string | null;
  docs: string | null;
  stories: StoryRef[];
}

/** Storybook paths use the dashboard monorepo layout; extensions import them as @components/* and @shell/*. */
export function toImportPath(componentPath?: string): string | null {
  if (!componentPath) {
    return null;
  }

  return componentPath
    .replace(/^@\/pkg\/rancher-components\/src\/components\//, '@components/')
    .replace(/^@\/shell\//, '@shell/');
}

export function groupComponents(index: StorybookIndex, baseUrl: string = STORYBOOK_URL): Component[] {
  const groups = new Map<string, Component>();

  for (const entry of Object.values(index.entries)) {
    if (!entry.title?.startsWith('stories/') || entry.title.startsWith('stories/Example')) {
      continue;
    }
    let group = groups.get(entry.title);

    if (!group) {
      group = {
        name:          entry.title.split('/').pop() as string,
        title:         entry.title,
        category:      entry.title.split('/')[1],
        componentPath: null,
        import:        null,
        docs:          null,
        stories:       []
      };
      groups.set(entry.title, group);
    }

    if (entry.type === 'docs') {
      group.docs = `${ baseUrl }/?path=/docs/${ entry.id }`;
    } else {
      if (entry.componentPath && !group.componentPath) {
        group.componentPath = entry.componentPath;
        group.import = toImportPath(entry.componentPath);
      }
      group.stories.push({
        id:   entry.id,
        name: entry.name,
        url:  `${ baseUrl }/?path=/story/${ entry.id }`
      });
    }
  }

  return [...groups.values()];
}

/** Ranks components by name match (exact > partial) then by title/path/story-name match. */
export function search(components: Component[], terms: string[]): (Component & { score: number })[] {
  const needles = terms.map((t) => t.toLowerCase());

  return components
    .map((c) => {
      const name = c.name.toLowerCase();
      const hay = `${ c.title } ${ c.componentPath || '' } ${ c.stories.map((s) => s.name).join(' ') }`.toLowerCase();
      let score = 0;

      for (const n of needles) {
        if (name === n) {
          score += 10;
        } else if (name.includes(n)) {
          score += 5;
        } else if (hay.includes(n)) {
          score += 1;
        }
      }

      return {
        ...c,
        score
      };
    })
    .filter((c) => c.score > 0)
    .sort((a, b) => b.score - a.score || a.name.localeCompare(b.name));
}

export async function loadIndex(baseUrl: string = STORYBOOK_URL): Promise<StorybookIndex> {
  const res = await fetch(`${ baseUrl }/index.json`);

  if (!res.ok) {
    throw new Error(`Failed to fetch ${ baseUrl }/index.json: ${ res.status } ${ res.statusText }`);
  }

  return res.json() as Promise<StorybookIndex>;
}

function print(components: Component[], json: boolean): void {
  if (json) {
    return console.log(JSON.stringify(components, null, 2));
  }
  for (const c of components) {
    console.log(`${ c.name }  [${ c.category }]`);
    if (c.import) {
      console.log(`  import:  ${ c.import }`);
    }
    if (c.docs) {
      console.log(`  docs:    ${ c.docs }`);
    }
    console.log(`  stories: ${ c.stories.map((s) => s.name).join(', ') || '-' }`);
  }
}

const USAGE = 'usage: node storybook.ts <search <term...> | list | story <story-id>> [--json]';

async function main(argv: string[]): Promise<void> {
  const json = argv.includes('--json');
  const [cmd, ...args] = argv.filter((a) => a !== '--json');

  if (!['search', 'list', 'story'].includes(cmd) || (cmd !== 'list' && !args.length)) {
    console.error(USAGE);
    process.exitCode = 2;

    return;
  }

  const components = groupComponents(await loadIndex());

  if (cmd === 'list') {
    return print(components, json);
  }
  if (cmd === 'search') {
    const found = search(components, args);

    if (!found.length) {
      console.error(`No component matches: ${ args.join(' ') }`);
    }

    return print(found, json);
  }

  const component = components.find((c) => c.stories.some((s) => s.id === args[0]));
  const story = component?.stories.find((s) => s.id === args[0]);

  if (!component || !story) {
    throw new Error(`Unknown story id ${ args[0] }`);
  }
  const out = {
    ...story,
    component: component.name,
    import:    component.import,
    source:    `https://github.com/rancher/dashboard/tree/master/storybook/src/stories/${ component.title.replace(/^stories\//, '') }.stories.ts`
  };

  console.log(json ? JSON.stringify(out, null, 2) : Object.entries(out).map(([k, v]) => `${ k }: ${ v }`).join('\n'));
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  main(process.argv.slice(2)).catch((err: Error) => {
    console.error(err.message);
    process.exitCode = 1;
  });
}
