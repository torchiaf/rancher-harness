<script setup lang="ts">
import { useTextHighlight } from '../composables/useTextHighlight.ts';
import {
  computed, nextTick, onBeforeUnmount, onMounted, reactive, ref, watch
} from 'vue';
import EnvInput from './EnvInput.vue';
import {
  api, enabledKey, type DashboardConfig, type EnvView, type McpServerView, type SettingsView
} from '../api.ts';
import { mcpStatus } from '../mcpStatus.ts';
import { useRoute } from '../composables/useRoute.ts';

type AgentInfo = DashboardConfig['agents'][number];

const props = defineProps<{ config: DashboardConfig }>();

// SKILL.md opens in a dialog, so a long skill never stretches the card or its row.
const skill = ref<AgentInfo | null>(null);
const skillDialog = ref<HTMLDialogElement | null>(null);

watch(skill, (s) => (s ? skillDialog.value?.showModal() : skillDialog.value?.close()));

// An agent's settings open in a dialog too; unsaved edits are kept when it closes (the card shows "unsaved").
const settingsFor = ref<AgentInfo | null>(null);
const settingsDialog = ref<HTMLDialogElement | null>(null);

watch(settingsFor, (a) => (a ? settingsDialog.value?.showModal() : settingsDialog.value?.close()));

// The top part of the cards of a visual row gets the same height so their SKILL.md / Settings links line up.
const grid = ref<HTMLElement | null>(null);

function alignRows(): void {
  const bodies = [...(grid.value?.querySelectorAll<HTMLElement>('.card-body') || [])];
  const rows = new Map<number, HTMLElement[]>();

  for (const b of bodies) {
    b.style.minHeight = '';
  }
  for (const b of bodies) {
    const top = (b.parentElement as HTMLElement).offsetTop;

    rows.set(top, [...(rows.get(top) || []), b]);
  }
  for (const row of rows.values()) {
    const h = Math.max(...row.map((b) => b.offsetHeight));

    for (const b of row) {
      b.style.minHeight = `${ h }px`;
    }
  }
}
const realign = () => void nextTick(alignRows);
let observer: ResizeObserver | undefined;

const filter = ref('');
/** The tags in a card's header. */
const rerunTag = (a: AgentInfo) => (a.args?.rerunEnabled === false ? 'no rerun' : 'rerunnable');
const tagsOf = (a: AgentInfo) => (a.builtin ? ['builtin'] : [rerunTag(a)]);
const page = ref<HTMLElement | null>(null);

useTextHighlight(page, filter);
const agents = computed(() => {
  const q = filter.value.trim().toLowerCase();

  // Matches the name and the card's tags: builtin, rerunnable, MCP servers (and their status), tools and output fields.
  const text = (a: AgentInfo) => [
    a.title, a.name, ...tagsOf(a), ...(a.mcp || []).map((m) => `${ m } ${ status(m).text }`), ...a.tools || [], ...a.output.required, ...Object.entries(a.output.nonEmptyUnless || {}).flat()
  ].join(' ').toLowerCase();

  return q ? props.config.agents.filter((a) => text(a).includes(q)) : props.config.agents;
});

watch(agents, realign);

// `#/agents/<name>` (e.g. from the Pipeline page) highlights that agent's card and scrolls to it.
const { agentName } = useRoute();

function reveal(): void {
  if (agentName.value) {
    grid.value?.querySelector(`[data-agent="${ agentName.value }"]`)?.scrollIntoView({
      behavior: 'smooth',
      block:    'center'
    });
  }
}
watch([agentName, () => props.config.agents], () => void nextTick(reveal));

// Agent settings: the variables declared in agent.json `settings`, saved under `env` in harness.settings.json.
const view = ref<SettingsView | null>(null);
const mcp = ref<McpServerView[]>([]);
const env = reactive<Record<string, string | null | undefined>>({});
const saving = ref('');
const errors = reactive<Record<string, string>>({});
const notices = reactive<Record<string, string>>({});

const fieldsOf = (a: AgentInfo) => (view.value?.env || []).filter((f) => f.agents?.includes(a.name));
const sharedWith = (f: EnvView, a: AgentInfo) => (f.agents || []).filter((n) => n !== a.name);
const isSet = (key: string) => (view.value?.env || []).some((f) => f.key === key && f.set);
const status = (server: string) => mcpStatus(mcp.value.find((s) => s.name === server), isSet);
// A setting with a default (e.g. the Enabled switch) counts as set; so does a choice of steps, which is empty when it is the default one.
const setCount = (a: AgentInfo) => fieldsOf(a).filter((f) => f.set || f.default !== undefined || f.type === 'steps').length;
// As the engine sees it when a run starts: what this agent requires itself, unless it is turned off.
const missing = (a: AgentInfo) => {
  const on = fieldsOf(a).find((f) => f.key === enabledKey(a.name));

  return /^(false|0|no|off)$/i.test(on?.value ?? on?.default ?? '') ? [] : (a.settings || []).filter((s) => s.required && !isSet(s.key)).map((s) => s.label);
};
const dirty = (a: AgentInfo) => fieldsOf(a).some((f) => env[f.key] !== undefined);

function discard(a: AgentInfo): void {
  for (const f of fieldsOf(a)) {
    delete env[f.key];
  }
}

async function save(a: AgentInfo): Promise<void> {
  const update: Record<string, string | null> = {};

  for (const f of fieldsOf(a)) {
    if (env[f.key] !== undefined) {
      update[f.key] = env[f.key] as string | null;
    }
  }
  saving.value = a.name;
  delete errors[a.name];
  try {
    view.value = await api.saveSettings({ env: update });
    discard(a);
    notices[a.name] = 'Saved';
  } catch (e) {
    errors[a.name] = (e as Error).message;
  } finally {
    saving.value = '';
  }
}

async function load(): Promise<void> {
  try {
    [view.value, mcp.value] = await Promise.all([api.settings(), api.mcpServers()]);
  } catch (e) {
    errors._ = (e as Error).message;
  }
}

// OAuth sign-ins happen in Settings (possibly in another tab): refresh the server status when coming back.
const onFocus = () => void api.mcpServers().then((m) => (mcp.value = m), () => undefined);

onMounted(() => {
  window.addEventListener('focus', onFocus);
  observer = new ResizeObserver(realign);
  if (grid.value) {
    observer.observe(grid.value);
  }
  void load().then(realign).then(reveal);
});
onBeforeUnmount(() => {
  window.removeEventListener('focus', onFocus);
  observer?.disconnect();
});
</script>

<template>
  <div
    ref="page"
    class="agents"
  >
    <div class="masthead">
      <div>
        <h1><i class="icon-extension" /> Agents</h1>
        <p class="text-muted">
          Agents in <code>agents/&lt;name&gt;/</code> (<code>agent.json</code> + <code>SKILL.md</code>). The steps that use them are on the
          <a href="#/pipeline">Pipeline</a> page.
        </p>
      </div>
      <input
        v-model="filter"
        type="search"
        class="filter"
        placeholder="Filter"
        aria-label="Filter"
        data-testid="agents-filter"
      >
    </div>

    <div
      v-if="errors._"
      class="banner error"
    >
      <i class="icon-error" /> {{ errors._ }}
    </div>

    <div
      ref="grid"
      class="grid"
    >
      <section
        v-for="h in agents"
        :key="h.name"
        class="box card"
        :class="{ selected: h.name === agentName }"
        :data-agent="h.name"
      >
        <div class="card-body">
          <header class="card-head">
            <i
              class="card-icon"
              :class="`icon-${ h.rancherIcon || 'gear' }`"
            />
            <h3 data-match>
              {{ h.title }}
            </h3>
            <code
              class="text-muted"
              data-match
            >{{ h.name }}</code>
            <span class="spacer" />
            <span class="card-tags">
              <span
                v-if="h.builtin"
                class="tag outline"
                title="A built-in agent of the engine (the harness's builtins/ folder): every pipeline runs it"
                data-testid="agent-builtin"
              ><i class="icon-gear" />&nbsp;<span data-match>builtin</span></span>
              <span
                v-else
                class="tag outline"
                :title="h.args?.rerunEnabled === false ? 'args.rerunEnabled: false – the run cannot restart from this agent, and reruns wait until it has finished' : 'args.rerunEnabled: true – the run can restart from this agent'"
              ><i :class="h.args?.rerunEnabled === false ? 'icon-lock' : 'icon-refresh'" />&nbsp;<span data-match>{{ rerunTag(h) }}</span></span>
              <span
                v-if="h.type === 'harness'"
                class="tag outline"
                :title="`Its work is a run of the ${ h.name } harness`"
              ><i class="icon-pipeline" />&nbsp;<span data-match>harness</span></span>
            </span>
          </header>
          <p class="text-muted description">
            {{ h.description }}
          </p>
          <dl class="facts">
            <dt>MCP</dt>
            <dd>
              <span
                v-for="m in h.mcp"
                :key="m"
                class="tag"
                :class="status(m).cls"
                :title="`MCP server ${ m }: ${ status(m).text }${ status(m).cls === 'off' ? ' – connect it in Settings → MCP servers' : '' }`"
                :data-testid="`agent-mcp-${ h.name }-${ m }`"
              ><i class="icon-network" />&nbsp;<span data-match>{{ m }}</span>&nbsp;·&nbsp;<span data-match>{{ status(m).text }}</span></span>
              <span
                v-if="!h.mcp?.length"
                class="text-muted"
              >–</span>
            </dd>
            <dt>Tools</dt>
            <dd>
              <span
                v-for="t in h.tools"
                :key="t"
                class="tag outline"
              ><i class="icon-terminal" />&nbsp;<span data-match>{{ t }}</span></span>
              <span
                v-if="!h.tools?.length"
                class="text-muted"
              >–</span>
            </dd>
            <dt>Output</dt>
            <dd>
              <code
                v-for="f in h.output.required"
                :key="f"
                class="field"
                data-match
              >{{ f }}</code>
              <span
                v-for="(reason, f) in h.output.nonEmptyUnless"
                :key="`ne-${ f }`"
                class="text-muted rule"
              ><code data-match>{{ f }}</code> non-empty unless <code data-match>{{ reason }}</code></span>
            </dd>
          </dl>
        </div>
        <div class="card-links">
          <button
            type="button"
            class="link-btn"
            :data-testid="`agent-skill-${ h.name }`"
            @click="skill = h"
          >
            <i class="icon-document" /> <span class="link-label">SKILL.md</span>
          </button>
          <button
            v-if="view && fieldsOf(h).length"
            type="button"
            class="link-btn"
            :data-testid="`agent-settings-${ h.name }`"
            @click="settingsFor = h"
          >
            <i class="icon-gear" /> <span class="link-label">Settings</span>
            <span
              class="text-muted"
              :class="{ 'text-warning': missing(h).length }"
              :title="missing(h).length ? `Required, not set: ${ missing(h).join(', ') }` : undefined"
            >({{ setCount(h) }}/{{ fieldsOf(h).length }} set)</span>
            <span
              v-if="dirty(h)"
              class="tag outline"
            >unsaved</span>
          </button>
        </div>
      </section>
    </div>

    <dialog
      ref="skillDialog"
      class="skill-dialog"
      @close="skill = null"
      @click.self="skill = null"
    >
      <template v-if="skill">
        <header>
          <h2><i class="icon-document" /> {{ skill.title }} <code class="text-muted">agents/{{ skill.name }}/SKILL.md</code></h2>
          <button
            type="button"
            class="btn btn-sm role-link"
            title="Close"
            @click="skill = null"
          >
            <i class="icon-close" />
          </button>
        </header>
        <pre>{{ skill.skill }}</pre>
      </template>
    </dialog>

    <dialog
      ref="settingsDialog"
      class="skill-dialog"
      @close="settingsFor = null"
      @click.self="settingsFor = null"
    >
      <template v-if="settingsFor">
        <header>
          <h2><i class="icon-gear" /> {{ settingsFor.title }} settings <code class="text-muted">{{ settingsFor.name }}</code></h2>
          <button
            type="button"
            class="btn btn-sm role-link"
            title="Close"
            @click="settingsFor = null"
          >
            <i class="icon-close" />
          </button>
        </header>
        <div class="agent-settings">
          <div
            v-for="f in fieldsOf(settingsFor)"
            :key="f.key"
          >
            <EnvInput
              v-model="env[f.key]"
              :field="f"
            />
            <p
              v-if="sharedWith(f, settingsFor).length"
              class="text-muted shared-note"
            >
              Shared with {{ sharedWith(f, settingsFor).join(', ') }}.
            </p>
          </div>
        </div>
        <div class="save-row">
          <span
            v-if="errors[settingsFor.name]"
            class="text-error"
          ><i class="icon-error" /> {{ errors[settingsFor.name] }}</span>
          <span
            v-else-if="dirty(settingsFor)"
            class="text-muted"
          >Unsaved changes</span>
          <span
            v-else-if="notices[settingsFor.name]"
            class="saved"
          ><i class="icon-checkmark" /> {{ notices[settingsFor.name] }}</span>
          <span class="spacer" />
          <button
            class="btn btn-sm role-secondary"
            :disabled="!dirty(settingsFor) || !!saving"
            @click="discard(settingsFor)"
          >
            Discard
          </button>
          <button
            class="btn btn-sm role-primary"
            :disabled="!dirty(settingsFor) || !!saving"
            :data-testid="`agent-save-${ settingsFor.name }`"
            @click="save(settingsFor)"
          >
            <i :class="saving === settingsFor.name ? 'icon-spinner' : 'icon-checkmark'" /> Save
          </button>
        </div>
      </template>
    </dialog>
  </div>
</template>

<style scoped>
  .masthead {
    display: flex;
    align-items: flex-start;
    justify-content: space-between;
    gap: 16px;
    padding-bottom: 16px;
    margin-bottom: 16px;
    border-bottom: 0 solid var(--border);
  }

  .masthead h1 {
    display: flex;
    align-items: center;
    gap: 10px;
  }

  .masthead p {
    margin: 8px 0 0;
  }

  h3 {
    display: flex;
    align-items: center;
    gap: 8px;
    margin-bottom: 10px;
  }

  .tags {
    display: flex;
    flex-wrap: wrap;
    align-items: center;
    gap: 6px;
    margin: 8px 0;
  }

  .grid {
    display: grid;
    grid-template-columns: repeat(auto-fill, minmax(380px, 1fr));
    align-items: start;
    gap: 16px;
  }

  .card {
    display: flex;
    flex-direction: column;
    gap: 10px;
    min-width: 0;
    padding: 16px;
  }

  .card.selected {
    border-color: var(--primary);
    box-shadow: 0 0 0 1px var(--primary);
  }

  .card-body {
    display: flex;
    flex-direction: column;
    gap: 12px;
    padding-bottom: 8px;
  }

  .card-tags {
    display: flex;
    flex-direction: column;
    align-items: flex-end;
    gap: 6px;
    flex-shrink: 0;
  }

  .card-head {
    display: flex;
    align-items: center;
    gap: 8px;
  }

  .card-head h3 {
    margin: 0;
  }

  .card-icon {
    font-size: 20px;
    color: var(--primary);
  }

  .description {
    margin: 0;
  }

  .facts {
    display: grid;
    grid-template-columns: max-content 1fr;
    gap: 8px 12px;
    align-items: baseline;
    margin: 0;
  }

  .facts dt {
    color: var(--muted);
    font-size: 12px;
    text-transform: uppercase;
  }

  .facts dd {
    display: flex;
    flex-wrap: wrap;
    align-items: center;
    gap: 6px;
    margin: 0;
  }

  .field {
    padding: 1px 6px;
    border: 1px solid var(--border);
    border-radius: var(--border-radius);
    font-size: 12px;
  }

  .rule {
    flex-basis: 100%;
    font-size: 12px;
  }

  .tag.ok {
    background: var(--success-banner-bg);
    color: var(--success);
  }

  .tag.off {
    background: var(--warning-banner-bg);
    color: var(--warning);
  }

  .card-links {
    display: flex;
    align-items: center;
    justify-content: space-between;
    gap: 12px;
  }

  .link-btn {
    display: flex;
    align-items: center;
    gap: 6px;
    padding: 0;
    border: 0;
    background: none;
    color: var(--link);
    cursor: pointer;
    font: inherit;
  }

  .link-btn:hover .link-label {
    text-decoration: underline;
  }

  .skill-dialog {
    width: min(960px, 94vw);
    max-height: 88vh;
    padding: 0;
    border: 1px solid var(--border);
    border-radius: var(--border-radius);
    background: var(--modal-bg);
    color: var(--body-text);
    box-shadow: 0 8px 32px var(--shadow);
  }

  .skill-dialog::backdrop {
    background: var(--overlay-bg);
  }

  .skill-dialog[open] {
    display: flex;
    flex-direction: column;
  }

  .skill-dialog header {
    display: flex;
    align-items: center;
    justify-content: space-between;
    gap: 10px;
    padding: 14px 20px;
    border-bottom: 1px solid var(--border);
  }

  .skill-dialog h2 {
    display: flex;
    align-items: center;
    gap: 10px;
    margin: 0;
    font-size: 16px;
  }

  .skill-dialog pre {
    flex: 1;
    min-height: 0;
    max-height: none;
    margin: 0;
    padding: 20px;
    border-radius: 0;
    overflow: auto;
    white-space: pre-wrap;
    overflow-wrap: anywhere;
  }

  .agent-settings {
    display: flex;
    flex-direction: column;
    gap: 18px;
    padding: 20px;
    overflow: auto;
  }

  .agent-settings :deep(.help) {
    margin-top: 6px;
    margin-bottom: 6px;
    line-height: 1.45;
  }

  .text-warning {
    color: var(--warning);
  }

  .agent-settings .shared-note {
    margin: 4px 0 0;
    font-size: 12px;
  }

  .save-row {
    display: flex;
    align-items: center;
    gap: 8px;
    padding: 12px 20px;
    border-top: 1px solid var(--border);
    font-size: 12px;
  }

  .saved {
    display: inline-flex;
    align-items: center;
    gap: 6px;
    color: var(--success);
  }

  .text-error {
    color: var(--error);
  }

  .spacer {
    flex: 1;
  }

  pre {
    max-height: 360px;
    overflow: auto;
    padding: 12px;
    border-radius: var(--border-radius);
    background: var(--yaml-editor-bg);
    white-space: pre-wrap;
  }

  .icon-error {
    margin-right: 4px;
  }
</style>
