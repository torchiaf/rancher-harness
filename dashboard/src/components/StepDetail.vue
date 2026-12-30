<script setup lang="ts">
import { computed, nextTick, ref, watch } from 'vue';
import BadgeState from './BadgeState.vue';
import {
  api, fileBase, markdown, openQuestions, stepOf, subRunFailed, type RunEvent, type RunState
} from '../api.ts';

type Tab = 'logs' | 'artifact' | 'prompt' | 'timeline' | 'summary';

const props = defineProps<{ run: RunState; stepId: string; logs: Map<string, string[]>; events: RunEvent[]; icon?: string }>();

const tabs: { id: Tab; label: string; icon: string }[] = [
  {
    id:    'logs',
    label: 'Logs',
    icon:  'icon-terminal'
  },
  {
    id:    'artifact',
    label: 'Artifact',
    icon:  'icon-file'
  },
  {
    id:    'prompt',
    label: 'Prompt',
    icon:  'icon-ai'
  },
  {
    id:    'timeline',
    label: 'Timeline',
    icon:  'icon-history'
  },
  {
    id:    'summary',
    label: 'Summary',
    icon:  'icon-document'
  }
];
const tab = ref<Tab>('logs');
const picked = ref<string | null>(null);
const content = ref<string | null>(null);
const terminal = ref<HTMLElement | null>(null);
const code = ref<HTMLElement | null>(null);
const follow = ref(true);
// Whether the Logs or Prompt body is scrolled to its end (the "scroll to bottom" button shows otherwise).
const atBottom = ref(true);

const step = computed(() => stepOf(props.run, props.stepId)!);
// One entry per (rerun, iteration) this step ran in, oldest first; `key` names its log/prompt/artifact files.
const iterations = computed(() => {
  const seen = new Map<string, { key: string; label: string }>();
  const add = (pass: number | undefined, iteration: number) => {
    const key = fileBase(props.stepId, pass, iteration);

    if (iteration && !seen.has(key)) {
      seen.set(key, {
        key,
        label: pass ? `Rerun ${ pass } · iteration ${ iteration }` : `Iteration ${ iteration }`
      });
    }
  };

  for (const h of step.value.history) {
    add(h.pass, h.iteration);
  }
  add(step.value.pass, step.value.iteration);

  return [...seen.values()];
});
// What the agent could not read in the shown iteration (`unread` of its artifact).
const warnings = computed(() => {
  const h = [...step.value.history].reverse().find((e) => fileBase(props.stepId, e.pass, e.iteration) === current.value.key && e.warnings?.length);

  return h?.warnings || [];
});
const current = computed(() => iterations.value.find((i) => i.key === picked.value) || iterations.value.at(-1) || {
  key:   fileBase(props.stepId, undefined, 1),
  label: 'Iteration 1'
});
const key = computed(() => current.value.key);
const lines = computed(() => props.logs.get(key.value) || []);

function lineClass(line: string): string {
  if (/✖|error|fail/i.test(line)) {
    return 'ko';
  }
  if (/✔|pass(ed)?\b/i.test(line)) {
    return 'ok';
  }
  if (/^\$ /.test(line)) {
    return 'cmd';
  }
  if (/^\[simulate]/.test(line)) {
    return 'dim';
  }

  return '';
}

function eventInfo(e: RunEvent): string {
  if (e.type === 'loop.iteration') {
    return `${ (e.feedback as { items: unknown[] }).items.length } failure(s) fed back to ${ e.to }`;
  }

  return String(e.question || e.answer || e.summary || e.error || e.status || '');
}

function eventClass(e: RunEvent): string {
  if (e.type.startsWith('loop') || ['run.rerun', 'step.question'].includes(e.type)) {
    return 'loop';
  }
  if (/error|failed/.test(e.type)) {
    return 'ko';
  }
  if (/completed|finished/.test(e.type)) {
    return 'ok';
  }

  return '';
}

async function loadFile(): Promise<void> {
  const file = {
    artifact: `artifacts/${ key.value }.json`,
    prompt:   `prompts/${ key.value }.md`,
    summary:  'SUMMARY.md'
  }[tab.value as 'artifact' | 'prompt' | 'summary'];

  if (!file) {
    return;
  }
  const text = await api.file(props.run.id, file);

  if (text === null || tab.value !== 'artifact') {
    content.value = text;

    return;
  }
  try {
    content.value = JSON.stringify(JSON.parse(text), null, 2);
  } catch {
    content.value = text;
  }
}

watch(() => props.stepId, () => {
  picked.value = null;
  follow.value = true;
});
watch([tab, key, () => step.value.status, () => props.run.status], () => {
  content.value = null;
  void loadFile();
}, { immediate: true });
watch(() => lines.value.length, () => nextTick(() => {
  if (follow.value && terminal.value) {
    terminal.value.scrollTop = terminal.value.scrollHeight;
  }
  onScroll();
}), { immediate: true });
watch([tab, content], () => nextTick(onScroll));

const scroller = () => (tab.value === 'logs' ? terminal.value : tab.value === 'prompt' ? code.value : null);

function onScroll(): void {
  const el = scroller();

  atBottom.value = !el || el.scrollTop + el.clientHeight >= el.scrollHeight - 8;
  if (el && tab.value === 'logs') {
    follow.value = atBottom.value;
  }
}

function scrollToBottom(): void {
  const el = scroller();

  if (!el) {
    return;
  }
  el.scrollTop = el.scrollHeight;
  if (tab.value === 'logs') {
    follow.value = true;
  }
  onScroll();
}
</script>

<template>
  <section class="box detail">
    <header class="detail-head">
      <h3><i :class="`icon-${ icon || 'gear' }`" /> {{ step.title }}</h3>
      <span
        v-if="step.builtin"
        class="tag outline"
        title="A step of the engine, run after the pipeline"
      >builtin</span>
      <BadgeState
        v-if="openQuestions(run).some((q) => q.step === stepId)"
        state="warning"
        label="Your turn"
      />
      <BadgeState
        v-else-if="subRunFailed(step)"
        state="failed"
        title="Its run in the other harness failed. This run goes on"
      />
      <BadgeState
        v-else
        :state="step.status"
      />
      <BadgeState
        v-if="warnings.length"
        state="warning"
        :title="`Reported done, but could not read:\n${ warnings.join('\n') }`"
        data-testid="step-warnings"
      />
      <div class="head-actions">
        <select
          v-if="iterations.length > 1"
          class="iteration"
          :value="current.key"
          aria-label="Iteration"
          @change="picked = ($event.target as HTMLSelectElement).value"
        >
          <option
            v-for="i in iterations"
            :key="i.key"
            :value="i.key"
          >
            {{ i.label }}
          </option>
        </select>
        <span
          v-else
          class="text-muted"
        >{{ current.label }}</span>
      </div>
    </header>

    <nav class="tabs">
      <button
        v-for="t in tabs"
        :key="t.id"
        :class="{ active: tab === t.id }"
        :data-testid="`tab-${ t.id }`"
        @click="tab = t.id"
      >
        <i :class="t.icon" /> {{ t.label }}
      </button>
    </nav>

    <div class="body">
      <pre
        v-if="tab === 'logs'"
        ref="terminal"
        class="terminal"
        @scroll="onScroll"
      ><template v-if="lines.length"><span
        v-for="(l, i) in lines"
        :key="i"
        :class="lineClass(l)"
      >{{ l }}
</span></template><span
        v-else
        class="dim"
      >Waiting for output…</span></pre>

      <ul
        v-else-if="tab === 'timeline'"
        class="timeline"
      >
        <li
          v-for="(e, i) in events"
          :key="i"
        >
          <span class="text-muted">{{ new Date(e.ts).toLocaleTimeString() }}</span>
          <span class="text-muted"><template v-if="e.pass">r{{ e.pass }} · </template>it {{ e.iteration }}</span>
          <span
            class="type"
            :class="eventClass(e)"
          >{{ e.type }}<template v-if="e.step"> · {{ e.step }}</template></span>
          <span>{{ eventInfo(e) }}</span>
        </li>
      </ul>

      <!-- eslint-disable vue/no-v-html -- markdown() escapes the document before adding its tags -->
      <div
        v-else-if="tab === 'summary' && content"
        class="markdown"
        v-html="markdown(content)"
      />
      <!-- eslint-enable vue/no-v-html -->

      <pre
        v-else
        ref="code"
        class="code"
        @scroll="onScroll"
      >{{ content ?? 'Not available yet' }}</pre>

      <button
        v-if="(tab === 'logs' || tab === 'prompt') && !atBottom"
        class="to-bottom"
        title="Scroll to bottom"
        aria-label="Scroll to bottom"
        data-testid="scroll-to-bottom"
        @click="scrollToBottom"
      >
        <i class="icon-chevron-down" />
      </button>
    </div>
  </section>
</template>

<style scoped>
  .detail {
    overflow: hidden;
  }

  .detail-head {
    display: flex;
    align-items: center;
    gap: 12px;
    padding: 12px 16px;
    min-height: 60px;
    box-sizing: border-box;
  }

  .detail-head h3 {
    display: flex;
    align-items: center;
    gap: 8px;
  }

  .head-actions {
    margin-left: auto;
    display: flex;
    align-items: center;
    gap: 12px;
  }

  .iteration {
    padding: 4px 8px;
    border: 1px solid var(--input-border);
    border-radius: var(--border-radius);
    background: var(--input-bg);
    color: var(--input-text);
    font: inherit;
  }

  .tabs {
    padding: 0 8px;
  }

  .body {
    position: relative;
  }

  .to-bottom {
    position: absolute;
    right: 20px;
    bottom: 16px;
    display: flex;
    align-items: center;
    justify-content: center;
    width: 32px;
    height: 32px;
    padding: 0;
    border-radius: 50%;
    cursor: pointer;
    border: 1px solid var(--border);
    background: var(--body-bg);
    color: var(--body-text);
    box-shadow: 0 2px 6px rgb(0 0 0 / 30%);
    opacity: 0.85;
  }

  .to-bottom:hover {
    opacity: 1;
    border-color: var(--body-text);
  }

  /* Every tab body has the same fixed height and scrolls inside: switching tabs or loading content
   never changes the page height, so the page does not jump. */
  .terminal,
  .code,
  .timeline,
  .markdown {
    height: 440px;
    overflow: auto;
    box-sizing: border-box;
  }

  .terminal,
  .code {
    margin: 0;
    padding: 14px 16px;
    background: var(--yaml-editor-bg);
    color: var(--body-text);
    font-size: 12.5px;
    line-height: 1.6;
    white-space: pre-wrap;
    overflow-wrap: anywhere;
  }

  .terminal .ok {
    color: var(--success);
  }

  .terminal .ko {
    color: var(--error);
  }

  .terminal .cmd {
    color: var(--link);
  }

  .terminal .dim,
  .dim {
    color: var(--muted);
  }

  .timeline {
    list-style: none;
    margin: 0;
    padding: 8px 16px;
    font-size: 13px;
  }

  .timeline li {
    display: grid;
    grid-template-columns: 90px 50px 200px 1fr;
    gap: 12px;
    padding: 6px 0;
    border-bottom: 1px solid var(--border);
  }

  .type {
    font-weight: 700;
  }

  .type.ok {
    color: var(--success);
  }

  .type.ko {
    color: var(--error);
  }

  .type.loop {
    color: var(--on-tertiary);
  }

  .markdown {
    padding: 16px 20px;
  }

  .markdown :deep(table) {
    width: 100%;
    border-collapse: collapse;
    margin-top: 8px;
  }

  .markdown :deep(th) {
    background: var(--sortable-table-header-bg);
    text-align: left;
  }

  .markdown :deep(td),
  .markdown :deep(th) {
    padding: 8px 10px;
    border-bottom: 1px solid var(--border);
  }

  .markdown :deep(tr:last-child td) {
    border-bottom: 0;
  }

  .markdown :deep(tr:hover td) {
    background: var(--sortable-table-hover-bg);
  }
</style>
