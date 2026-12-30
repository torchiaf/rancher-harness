import type {
  Agent, AttachmentInput, HarnessConfig, InterruptMode, RunQuestion, RunState, StepConfig, StepState, SubRun
} from '../../src/types.ts';

export type {
  AttachmentInput, ChatMessage, ConnectionResult, EnvView, RunAttachment, RunEvent, RunQuestion, RunState, SettingsUpdate, SettingsView, StepConfig, StepState
} from '../../src/types.ts';
import type {
  ChatMessage, ChatReply, ConnectionResult, HarnessStep, McpServerView, SettingsUpdate, SettingsView
} from '../../src/types.ts';

export type {
  HarnessStep, InterruptMode, McpServerView, SubRun
} from '../../src/types.ts';

export type DashboardConfig = Pick<HarnessConfig, 'name' | 'checkout' | 'runner' | 'limits' | 'steps' | 'loop' | 'inputs'> & {
  url?: string;
  runners: string[];
  agents: Omit<Agent, 'dir' | 'skillMeta'>[];
  /** Each run gets its own checkout (a cluster deployment): its path is not chosen per run. */
  workspaces?: boolean;
  /** Whom the agents may ask questions while they run, by default. */
  interruptMode: InterruptMode;
  /** Whether each step runs by default, by step id (its agent's `<AGENT>_ENABLED` setting). */
  enabled?: Record<string, boolean>;
  /** The engine's built-in steps (the harness's builtins/), run by every pipeline; their agents are in `agents` (`builtin`). */
  builtins?: { id: string; agent: string; phase: 'after'; state?: string; shares?: 'steps'; shareNote?: string }[];
};

/** `replies`: those in its chat. */
export type RunListItem = RunState & { replies?: ChatReply[] };

export interface NewRunRequest {
  notes?: string;
  attachments?: AttachmentInput[];
  /** Values of the run inputs declared in the config (`inputs`), by key. */
  inputs?: Record<string, string | string[]>;
  /** Steps turned on or off for this run, by step id. */
  enabled?: Record<string, boolean>;
  runner?: string;
  maxIterations?: number;
  interruptMode?: InterruptMode;
  checkout?: string;
}

async function request<T>(url: string, init?: RequestInit): Promise<T> {
  const res = await fetch(url, init);
  const isJson = res.headers.get('content-type')?.includes('json');
  const body: unknown = isJson ? await res.json() : await res.text();

  if (!res.ok) {
    const error = isJson ? (body as { error?: string } | null)?.error : undefined;

    throw new Error(error || `${ res.status } ${ res.statusText }`);
  }

  return body as T;
}

// POST/PUT bodies must be JSON: the server rejects other content types (CSRF guard).
const send = <T>(method: 'POST' | 'PUT', url: string, body: unknown) => request<T>(url, {
  method,
  headers: { 'content-type': 'application/json' },
  body:    JSON.stringify(body)
});
const post = <T>(url: string, body: unknown) => send<T>('POST', url, body);

/** The documents the built-in steps keep across runs, by `<step>/<file>`. */
export interface HarnessState {
  version: 1;
  exportedAt: string;
  location: string;
  documents: Record<string, string>;
}

export const api = {
  config:           () => request<DashboardConfig>('api/config?view=full'),
  runs:             () => request<RunListItem[]>('api/runs?view=full'),
  startRun:         (body: NewRunRequest) => post<{ id: string }>('api/runs', body),
  cancelRun:        (id: string) => post<{ ok: boolean }>(`api/runs/${ encodeURIComponent(id) }/cancel`, {}),
  rerunRun:         (id: string, step: string, prompt: string, { attachments }: { attachments?: AttachmentInput[] } = {}) => post<{ ok: boolean }>(`api/runs/${ encodeURIComponent(id) }/rerun`, {
    step,
    prompt,
    ...(attachments?.length ? { attachments } : {})
  }),
  /** An empty answer leaves the decision to the agent. */
  answerQuestion:   (id: string, question: string, answer: string, attachments?: AttachmentInput[]) => post<{ ok: boolean }>(`api/runs/${ encodeURIComponent(id) }/questions/${ encodeURIComponent(question) }`, answer ? {
    answer,
    attachments
  } : { dismiss: true }),
  /** Without an agent, the harness replies. */
  sendChat:         (id: string, message: { text: string; agent?: string; attachments?: AttachmentInput[] }) => post<ChatMessage>(`api/runs/${ encodeURIComponent(id) }/chat`, message),
  stopReply:        (id: string, message: string) => post<{ ok: boolean }>(`api/runs/${ encodeURIComponent(id) }/chat/${ encodeURIComponent(message) }/stop`, {}),
  deleteRun:        (id: string, force = false) => request<{ ok: boolean }>(`api/runs/${ encodeURIComponent(id) }${ force ? '?force=1' : '' }`, { method: 'DELETE' }),
  eventsUrl:        (id: string) => `api/runs/${ encodeURIComponent(id) }/events`,
  settings:         () => request<SettingsView>('api/settings'),
  saveSettings:     (update: SettingsUpdate) => send<SettingsView>('PUT', 'api/settings', update),
  harnessSteps:     (key: string) => request<HarnessStep[]>(`api/settings/${ encodeURIComponent(key) }/steps`),
  testConnection:   (runner: string, live: boolean) => post<ConnectionResult>('api/settings/test', {
    runner,
    live
  }),
  mcpServers:       () => request<McpServerView[]>('api/mcp'),
  mcpConnect:       (name: string) => post<{ url: string }>(`api/mcp/${ encodeURIComponent(name) }/connect`, {}),
  mcpDisconnect:    (name: string) => request<{ ok: boolean }>(`api/mcp/${ encodeURIComponent(name) }/oauth`, { method: 'DELETE' }),
  state:            () => request<HarnessState>('api/state'),
  uploadState:      (file: unknown) => send<{ imported: string[] }>('PUT', 'api/state', file),
  async file(id: string, file: string): Promise<string | null> {
    const res = await fetch(`api/runs/${ encodeURIComponent(id) }/files/${ file }`);

    return res.ok ? res.text() : null;
  }
};

/** Same naming as Orchestrator.fileBase: `<step>-<iteration>`, or `<step>-r<pass>-<iteration>` for reruns. */
export function fileBase(step: string, pass: number | undefined, iteration: number): string {
  return pass ? `${ step }-r${ pass }-${ iteration }` : `${ step }-${ iteration }`;
}

/** Mirrors Orchestrator.rerunBlocker: why the run cannot restart from `stepId` now, or null. */
export function rerunBlocker(run: RunState, stepId: string): string | null {
  const st = run.steps[stepId];

  if (!st) {
    return 'unknown step';
  }
  if (st.rerunEnabled === false) {
    return `${ st.title } cannot be rerun (args.rerunEnabled is false in its agent.json)`;
  }
  if (st.disabled) {
    return `${ st.title } is disabled for this run`;
  }
  const busy = Object.values(run.steps).find((s) => s.status === 'running' && s.rerunEnabled === false);

  if (busy) {
    return `${ busy.title } is running and cannot be interrupted – rerun once it has finished`;
  }
  if (run.status === 'pending') {
    return 'the run has not started yet';
  }

  return null;
}

/** Steps a rerun from `stepId` executes again: the step, the steps after it, and any step without a result. */
export function rerunSteps(run: RunState, steps: StepConfig[], stepId: string): string[] {
  const out = new Set([stepId]);

  for (let grew = true; grew;) {
    grew = false;
    for (const s of steps) {
      if (!out.has(s.id) && (s.dependsOn || []).some((d) => out.has(d))) {
        grew = out.add(s.id).size > 0;
      }
    }
  }
  for (const s of steps) {
    if (!['done', 'skipped'].includes(run.steps[s.id]?.status)) {
      out.add(s.id);
    }
  }

  return steps.map((s) => s.id).filter((id) => out.has(id));
}

/** Elapsed time `m:ss` / `h:mm:ss`; pass the reactive clock as `nowMs` for live values. */
export function duration(from?: string, to?: string, nowMs = Date.now()): string {
  if (!from) {
    return '';
  }
  const s = Math.max(0, Math.round(((to ? Date.parse(to) : nowMs) - Date.parse(from)) / 1000));
  const h = Math.floor(s / 3600);
  const m = Math.floor((s % 3600) / 60);

  return `${ h ? `${ h }:` : '' }${ String(m).padStart(h ? 2 : 1, '0') }:${ String(s % 60).padStart(2, '0') }`;
}

export function ago(iso: string, nowMs = Date.now()): string {
  const s = (nowMs - Date.parse(iso)) / 1000;

  if (s < 60) {
    return 'just now';
  }
  if (s < 3600) {
    return `${ Math.floor(s / 60) }m ago`;
  }
  if (s < 86400) {
    return `${ Math.floor(s / 3600) }h ago`;
  }

  return new Date(iso).toLocaleDateString();
}

export function issueLabel(url: string): string {
  const m = url.match(/github\.com\/[^/]+\/([^/]+)\/(?:issues|pull)\/(\d+)(?:\/commits\/([0-9a-f]{7,40}))?/);

  return m ? `${ m[1] }#${ m[2] }${ m[3] ? `@${ m[3].slice(0, 7) }` : '' }` : url;
}

/** The page of a repository of the config: a GitHub `owner/name`, or the git URL it is; empty for any other (e.g. ssh). */
export function repoUrl(repo: string): string {
  if (/^https?:\/\//.test(repo)) {
    return repo.replace(/\.git$/, '');
  }

  return /^[\w.-]+\/[\w.-]+$/.test(repo) ? `https://github.com/${ repo }` : '';
}

/** The repositories in one short text: the only one in full, else the names of the first three and how many more. */
export function reposLabel(repos: string[]): string {
  if (repos.length < 2) {
    return repos[0] || '';
  }
  const names = repos.slice(0, 3).map((r) => r.replace(/\.git$/, '').split('/').pop());

  return `${ names.join(', ') }${ repos.length > 3 ? ` +${ repos.length - 3 }` : '' }`;
}

/**
 * The page of a run of another harness, as this browser reaches it; empty when it cannot. An address inside the cluster
 * (`<service>.<namespace>.svc…`) is opened the way this page is: through Rancher's proxy to the services of the cluster.
 */
export function subRunPage({ url, id }: SubRun, pathname: string): string {
  const { protocol, hostname, port } = new URL(url);
  const service = hostname.match(/^([\w-]+)\.([\w-]+)\.svc(?:\.|$)/);
  const page = `#/runs/${ encodeURIComponent(id) }`;

  if (!service) {
    return `${ url.replace(/\/+$/, '') }/${ page }`;
  }
  const proxy = pathname.match(/^(.*\/api\/v1\/namespaces\/)[^/]+\/services\/[^/]+\/proxy\//);

  return proxy ? `${ proxy[1] }${ service[2] }/services/${ protocol.replace(':', '') }:${ service[1] }:${ port || (protocol === 'https:' ? 443 : 80) }/proxy/${ page }` : '';
}

/** Whether a text does not fit in the two lines the run header gives it. */
export function isLongText(text: string): boolean {
  return text.length > 160 || text.split('\n').length > 2;
}

/** What a run is about: its issue (e.g. rancher-ai-ui#123), otherwise its title, otherwise its id. */
export function runLabel(run: { id: string; inputs: { issue?: string; title?: string } }): string {
  return run.inputs.issue ? issueLabel(run.inputs.issue) : run.inputs.title || run.id;
}

/** Same transitive reduction the LangGraph builder uses for fan-in edges (src/pipeline/dag.ts). */
export function directDeps(steps: StepConfig[], step: StepConfig): string[] {
  const byId = new Map(steps.map((s) => [s.id, s]));
  const ancestors = (id: string, seen = new Set<string>()): Set<string> => {
    for (const d of byId.get(id)?.dependsOn || []) {
      if (!seen.has(d)) {
        ancestors(d, seen.add(d));
      }
    }

    return seen;
  };
  const deps = step.dependsOn || [];

  return deps.filter((d) => !deps.some((o) => o !== d && ancestors(o).has(d)));
}

/** The stage each step starts in, from 0: right after the last step it waits for. */
export function startStages(steps: StepConfig[]): Map<string, number> {
  const stage = new Map<string, number>();
  const byId = new Map(steps.map((s) => [s.id, s]));
  const of = (id: string): number => {
    if (!stage.has(id)) {
      stage.set(id, Math.max(-1, ...(byId.get(id)?.dependsOn || []).map(of)) + 1);
    }

    return stage.get(id) as number;
  };

  steps.forEach((s) => of(s.id));

  return stage;
}

/**
 * Graph columns: each step goes right after its last dependency; a step that waits for nothing upstream but is needed
 * only further on (e.g. one running in parallel with the others) moves right, next to the step that needs it.
 */
export function levels(steps: StepConfig[]): StepConfig[][] {
  const level = startStages(steps);

  // Latest column first, so a step's dependents are already placed when it moves.
  for (const s of [...steps].sort((a, b) => level.get(b.id)! - level.get(a.id)!)) {
    const next = steps.filter((d) => d.dependsOn?.includes(s.id)).map((d) => level.get(d.id) as number);

    if (next.length) {
      level.set(s.id, Math.max(level.get(s.id) as number, Math.min(...next) - 1));
    }
  }
  const cols: StepConfig[][] = [];

  for (const s of steps) {
    (cols[level.get(s.id) as number] ||= []).push(s);
  }

  return cols.filter(Boolean);
}

/** A step's place in the pipeline graph: its column (`levels`) and its row. */
export interface GraphCell { step: StepConfig; col: number; row: number }

/** The zoom at which `size` fits in `room`: never above 100%, nor below `min`. Rounded down, so it never overflows by a few pixels. */
export function fitLevel(room: { w: number; h: number }, size: { w: number; h: number }, min: number): number {
  return Math.max(min, Math.floor(Math.min(1, room.w / size.w, room.h / size.h) * 100) / 100);
}

/**
 * Columns from `levels`, rows so the graph reads straight: the widest column takes rows in config order, and every
 * other step the median row of its neighbours (the steps it is drawn connected to), nearest columns first. Chains then
 * stay on one row, and an edge that skips columns runs along rows the skipped columns leave empty.
 */
export function graphLayout(steps: StepConfig[]): { cells: GraphCell[]; rows: number; cols: number } {
  const cols = levels(steps);
  const colOf = new Map(cols.flatMap((c, i) => c.map((s) => [s.id, i] as const)));
  const neighbours = new Map<string, string[]>(steps.map((s) => [s.id, []]));

  for (const s of steps) {
    for (const d of directDeps(steps, s)) {
      neighbours.get(s.id)?.push(d);
      neighbours.get(d)?.push(s.id);
    }
  }
  const row = new Map<string, number>();
  const widest = cols.reduce((w, c, i) => (c.length > cols[w].length ? i : w), 0);
  const median = (id: string): number => {
    const r = (neighbours.get(id) || []).filter((n) => row.has(n)).map((n) => row.get(n) as number).sort((a, b) => a - b);

    return r.length ? (r[Math.floor((r.length - 1) / 2)] + r[Math.ceil((r.length - 1) / 2)]) / 2 : 0;
  };

  cols[widest]?.forEach((s, i) => row.set(s.id, i));
  for (const c of cols.map((_, i) => i).filter((i) => i !== widest).sort((a, b) => Math.abs(a - widest) - Math.abs(b - widest) || a - b)) {
    let last = -1;

    for (const w of cols[c].map((s, i) => ({
      s,
      i,
      r: median(s.id)
    })).sort((a, b) => a.r - b.r || a.i - b.i)) {
      last = Math.max(Math.round(w.r), last + 1);
      row.set(w.s.id, last);
    }
  }
  // A step whose edge skips columns: on the nearest row that is free there too, or the edge would pass behind their
  // cards, as if they were connected.
  const taken = (from: number, to: number, r: number) => cols.slice(from, to + 1).flat().some((s) => row.get(s.id) === r);

  cols.forEach((c, col) => c.forEach((s) => {
    const first = Math.min(...directDeps(steps, s).map((d) => colOf.get(d) as number)) + 1;
    const at = row.get(s.id) as number;

    if (first < col && taken(first, col - 1, at)) {
      const free = Array.from({ length: steps.length + 1 }, (_, r) => r).filter((r) => !taken(first, col, r));

      row.set(s.id, free.sort((a, b) => Math.abs(a - at) - Math.abs(b - at) || a - b)[0]);
    }
  }));
  const cells = steps.map((s) => ({
    step: s,
    col:  colOf.get(s.id) as number,
    row:  row.get(s.id) as number
  }));

  return {
    cells,
    rows: Math.max(0, ...cells.map((c) => c.row)) + 1,
    cols: cols.length
  };
}

export function escapeHtml(value: unknown): string {
  return String(value ?? '').replace(/[&<>"']/g, (c) => ({
    '&': '&amp;',
    '<': '&lt;',
    '>': '&gt;',
    '"': '&quot;',
    "'": '&#39;'
  }[c] as string));
}

/** Tiny markdown renderer for SUMMARY.md and the chat (headings, bold, code, lists, tables). Input is HTML-escaped first. */
export function markdown(md: string): string {
  // Links only to web pages; what is between backticks stays as it is.
  const inline = (s: string) => s.split(/(`[^`]+`)/).map((part) => (part.length > 2 && part.startsWith('`') && part.endsWith('`') ? `<code>${ escapeHtml(part.slice(1, -1)) }</code>` : escapeHtml(part)
    .replace(/\*\*(.+?)\*\*/g, '<b>$1</b>')
    .replace(/\[([^\]]+)\]\((https?:\/\/[^\s)]+)\)/g, '<a href="$2" target="_blank" rel="noopener">$1</a>'))).join('');
  const out: string[] = [];
  let table: string[][] = [];
  let fence: string[] | null = null;
  const flush = () => {
    if (!table.length) {
      return;
    }
    out.push(`<table>${ table.map((r, i) => `<tr>${ r.map((c) => (i ? `<td>${ inline(c) }</td>` : `<th>${ inline(c) }</th>`)).join('') }</tr>`).join('') }</table>`);
    table = [];
  };

  for (const line of md.split('\n')) {
    if (line.trimStart().startsWith('```')) {
      flush();
      if (fence) {
        out.push(`<pre>${ escapeHtml(fence.join('\n')) }</pre>`);
      }
      fence = fence ? null : [];
      continue;
    }
    if (fence) {
      fence.push(line);
      continue;
    }
    if (line.startsWith('|')) {
      if (!/^\|[-| ]+\|$/.test(line)) {
        table.push(line.slice(1, -1).split(/(?<!\\)\|/).map((c) => c.trim().replace(/\\\|/g, '|')));
      }
      continue;
    }
    flush();
    const heading = line.match(/^#{1,6} (.*)/);
    const item = line.match(/^(\s*)(?:[-*]|(\d+\.)) (.*)/);

    if (heading) {
      out.push(`<h2>${ inline(heading[1]) }</h2>`);
    } else if (item) {
      out.push(`<div${ item[1] ? ' class="nested"' : '' }>${ item[2] || '•' } ${ inline(item[3]) }</div>`);
    } else if (line.trim()) {
      out.push(`<p>${ inline(line) }</p>`);
    }
  }
  flush();
  if (fence) {
    out.push(`<pre>${ escapeHtml(fence.join('\n')) }</pre>`);
  }

  return out.join('');
}

/** The work of a step was a run of another harness, and that one failed: the step is done, and this run goes on. */
export function subRunFailed(step: StepState): boolean {
  return step.status === 'done' && step.history.at(-1)?.result === 'failed';
}

/** The agent of a step; runs saved before the harness → agent rename stored it as `harness`. */
export function agentOf(step?: StepState): string {
  return step?.agent ?? step?.harness ?? '';
}

export function isLive(run: RunState): boolean {
  return run.status === 'running' || run.status === 'pending';
}

/** The questions the agents of a run wait for the user to answer, oldest first; not those for the harness that started it. */
export function openQuestions(run: RunState): RunQuestion[] {
  return run.interruptMode === 'agents' ? [] : (run.questions || []).filter((q) => q.status === 'open');
}

/** The steps that run with a setting of type `steps`: `<step>=on` or `<step>=off`, over what runs while nothing is chosen. */
export function stepsOn(steps: HarnessStep[], value: string): string[] {
  const chosen = new Map(value.split(/[\s,]+/).map((item) => item.split('=') as [string, string]));

  return steps.filter((s) => (chosen.has(s.id) ? chosen.get(s.id) === 'on' : s.enabled)).map((s) => s.id);
}

/** The setting that makes these steps run: only what differs from what runs while nothing is chosen. */
export function stepsSetting(steps: HarnessStep[], on: string[]): string {
  return steps.filter((s) => s.enabled !== on.includes(s.id)).map((s) => `${ s.id }=${ s.enabled ? 'off' : 'on' }`).join(',');
}

/** Mirrors StepSwitches.key: the setting that says whether the agent runs by default. */
export function enabledKey(agent: string): string {
  return `${ agent.toUpperCase().replace(/[^A-Z0-9]+/g, '_') }_ENABLED`;
}

/** A step of the pipeline, or a built-in step of the engine (run after the pipeline, declared in builtins.json). */
export function stepOf(run: RunState, id: string): StepState | undefined {
  return run.steps[id] || run.builtins?.[id];
}
