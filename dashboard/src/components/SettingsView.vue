<script setup lang="ts">
import { useTextHighlight } from '../composables/useTextHighlight.ts';
import {
  computed, onBeforeUnmount, onMounted, reactive, ref
} from 'vue';
import BadgeState from './BadgeState.vue';
import EnvInput from './EnvInput.vue';
import MultiSelect from './MultiSelect.vue';
import { useNotifications } from '../composables/useNotifications.ts';
import {
  api, enabledKey, type ConnectionResult, type DashboardConfig, type EnvView, type McpServerView, type SettingsUpdate, type SettingsView
} from '../api.ts';
import { mcpStatus } from '../mcpStatus.ts';

const emit = defineEmits<{ saved: [] }>();

type AgentInfo = DashboardConfig['agents'][number];

const view = ref<SettingsView | null>(null);
const error = ref('');
const notice = ref('');
const saving = ref(false);
const form = reactive({
  defaultRunner:   '',
  checkout:        '',
  maxIterations:   3,
  interruptMode: false,
  notifications: false,
  runners:         {} as Record<string, { model: string; extraArgs: string }>
});
// Kept in the browser, not in the settings file, but saved and discarded with the rest of the page.
const {
  on: notifications, permission: notificationPermission, save: saveNotifications, askPermission
} = useNotifications();

const env = reactive<Record<string, string | null | undefined>>({});
const custom = ref<{ key: string; value: string }[]>([]);
const testing = reactive<Record<string, 'cli' | 'live' | ''>>({});
const results = reactive<Record<string, ConnectionResult | { error: string }>>({});

// Everything below is generated from harness.config.json (runners) and mcp.json. Agent settings
// (agent.json `settings`) are edited on the Agents page, next to each agent.
const agentRunners = computed(() => (view.value?.runners || []).filter((r) => r.agentCli));
const fieldsFor = (runner: string) => (view.value?.env || []).filter((f) => f.runner === runner);
const pipeline = ref<DashboardConfig | null>(null);
const agents = computed<AgentInfo[]>(() => pipeline.value?.agents || []);
/** The settings field of a variable (declared by an agent or an MCP server, or a plain one if only referenced). */
const envField = (key: string): EnvView => (view.value?.env || []).find((f) => f.key === key) ||
  {
    key,
    label:           key,
    help:            'Referenced by mcp.json',
    secret:          /TOKEN|SECRET|KEY|PASSWORD/i.test(key),
    custom:          true,
    set:             false,
    fromEnvironment: false
  };
// The agents of the pipeline and the built-in steps, switched by the same settings as on their cards (Agents page).
const runAgents = computed(() => {
  const used = new Set([...pipeline.value?.steps || [], ...pipeline.value?.builtins || []].map((s) => s.agent));

  return [...used].map((name) => agents.value.find((a) => a.name === name)).filter((a) => a !== undefined);
});
const savedSwitch = (agent: string) => {
  const { value, default: byDefault } = envField(enabledKey(agent));

  return /^(true|1|yes|on)$/i.test(String(value ?? byDefault ?? 'true'));
};
const defaultAgents = computed({
  get: () => runAgents.value.map((a) => a.name).filter((a) => (env[enabledKey(a)] ? env[enabledKey(a)] === 'true' : savedSwitch(a))),
  set: (names: string[]) => {
    for (const { name } of runAgents.value) {
      const on = names.includes(name);

      env[enabledKey(name)] = on === savedSwitch(name) ? undefined : String(on);
    }
  }
});
const fromShell = computed(() => runAgents.value.filter((a) => envField(enabledKey(a.name)).fromEnvironment));
const usedBy = (server: string) => agents.value.filter((a) => a.mcp?.includes(server));
/** A variable has a value (saved, from the shell, or typed in the form). */
const isSet = (k: string) => (env[k] !== undefined ? !!env[k] : envField(k).set);
const serverStatus = (s: McpServerView) => mcpStatus(s, isSet);
// Variables nobody declares as theirs and that are not custom (should be rare).
const shared = computed(() => (view.value?.env || []).filter((f) => !f.runner && !f.custom && !f.agents?.length && !f.mcpServers?.length));
const customSaved = computed(() => (view.value?.env || []).filter((f) => f.custom));
const dirty = computed(() => {
  const v = view.value;

  if (!v) {
    return false;
  }
  const s = v.settings;
  const runnersChanged = Object.entries(form.runners).some(([name, r]) => r.model !== (s.runners[name]?.model || '') || r.extraArgs !== (s.runners[name]?.extraArgs || []).join(' '));

  return form.defaultRunner !== (s.defaultRunner || '') || form.checkout !== (s.checkout || '') ||
    form.maxIterations !== (s.maxIterations ?? v.defaults.maxIterations) || form.interruptMode !== v.defaults.interruptMode ||
    form.notifications !== notifications.value || runnersChanged ||
    Object.values(env).some((x) => x !== undefined) || custom.value.some((c) => c.key);
});

function load(v: SettingsView): void {
  view.value = v;
  Object.assign(form, {
    defaultRunner:   v.settings.defaultRunner || '',
    checkout:        v.settings.checkout || '',
    maxIterations:   v.settings.maxIterations ?? v.defaults.maxIterations,
    interruptMode: v.defaults.interruptMode,
    notifications: notifications.value,
    runners:         Object.fromEntries(v.runners.map((r) => [r.name, {
      model:     v.settings.runners[r.name]?.model || '',
      extraArgs: (v.settings.runners[r.name]?.extraArgs || []).join(' ')
    }]))
  });
  for (const k of Object.keys(env)) {
    delete env[k];
  }
  custom.value = [];
}

// MCP servers of mcp.json and their OAuth sign-in (rancher-ai-agent style: the harness keeps and refreshes the tokens).
const mcp = ref<McpServerView[]>([]);
const mcpBusy = ref('');
const mcpError = reactive<Record<string, string>>({});

async function loadMcp(): Promise<void> {
  try {
    mcp.value = await api.mcpServers();
  } catch (e) {
    error.value = (e as Error).message;
  }
}

async function connectMcp(name: string): Promise<void> {
  mcpBusy.value = name;
  delete mcpError[name];
  try {
    const { url } = await api.mcpConnect(name);

    window.open(url, '_blank', 'noopener');
  } catch (e) {
    mcpError[name] = (e as Error).message;
  } finally {
    mcpBusy.value = '';
  }
}

async function disconnectMcp(name: string): Promise<void> {
  await api.mcpDisconnect(name);
  await loadMcp();
}

// The callback page tells us when the sign-in finished (it is opened without an opener, so also poll on focus).
const onMessage = (e: MessageEvent) => {
  if (e.origin === location.origin && e.data?.type === 'rh-mcp-auth') {
    void loadMcp();
  }
};
const onFocus = () => void loadMcp();

onMounted(async() => {
  window.addEventListener('message', onMessage);
  window.addEventListener('focus', onFocus);
  try {
    [pipeline.value] = await Promise.all([api.config(), api.settings().then(load)]);
  } catch (e) {
    error.value = (e as Error).message;
  }
  await loadMcp();
});
onBeforeUnmount(() => {
  window.removeEventListener('message', onMessage);
  window.removeEventListener('focus', onFocus);
});

function buildUpdate(): SettingsUpdate {
  const v = view.value as SettingsView;
  const envUpdate: Record<string, string | null> = {};

  for (const [k, value] of Object.entries(env)) {
    if (value !== undefined) {
      envUpdate[k] = value;
    }
  }
  for (const c of custom.value) {
    if (c.key.trim()) {
      envUpdate[c.key.trim()] = c.value;
    }
  }

  return {
    defaultRunner:   form.defaultRunner || null,
    checkout:        form.checkout.trim() || null,
    maxIterations:   form.maxIterations === v.defaults.maxIterations && v.settings.maxIterations === undefined ? null : form.maxIterations,
    interruptMode: form.interruptMode,
    runners:         Object.fromEntries(Object.entries(form.runners).map(([name, r]) => [name, {
      model:     r.model.trim(),
      extraArgs: r.extraArgs.split(/\s+/).filter(Boolean)
    }])),
    env: envUpdate
  };
}

async function save(): Promise<void> {
  saving.value = true;
  error.value = '';
  notice.value = '';
  try {
    const saved = await api.saveSettings(buildUpdate());

    saveNotifications(form.notifications);
    load(saved);
    notice.value = `Saved to ${ view.value?.file }`;
    emit('saved');
  } catch (e) {
    error.value = (e as Error).message;
  } finally {
    saving.value = false;
  }
}

async function test(runner: string, live: boolean): Promise<void> {
  if (dirty.value) {
    await save();
  }
  if (error.value) {
    return;
  }
  testing[runner] = live ? 'live' : 'cli';
  delete results[runner];
  try {
    results[runner] = await api.testConnection(runner, live);
  } catch (e) {
    results[runner] = { error: (e as Error).message };
  } finally {
    testing[runner] = '';
  }
}

const isResult = (r: ConnectionResult | { error: string }): r is ConnectionResult => 'checks' in r;
const keyOf = (f: EnvView) => f.key;
const filter = ref('');
const page = ref<HTMLElement | null>(null);

useTextHighlight(page, filter);
// A section shows when its title or one of its settings (label or variable name) matches.
const shows = (...names: string[]) => names.join(' ').toLowerCase().includes(filter.value.trim().toLowerCase());
const fieldNames = (fields: EnvView[]) => fields.flatMap((f) => [f.label, f.key]);
</script>

<template>
  <div
    v-if="view"
    ref="page"
    class="settings"
  >
    <div class="masthead">
      <div>
        <h1><i class="icon-gear" /> Settings</h1>
        <p class="text-muted">
          LLM connection for the agents. Saved locally to <code>{{ view.file }}</code> (gitignored, file mode 600).
          The CLI uses the same file: <code>npm run setup</code>, <code>npm run settings</code>.
        </p>
      </div>
      <input
        v-model="filter"
        type="search"
        class="filter"
        placeholder="Filter"
        aria-label="Filter"
        data-testid="settings-filter"
      >
    </div>

    <div
      v-if="!view.exists"
      class="banner"
    >
      <i class="icon-info" /> No settings saved yet – runs use <code>harness.config.json</code> defaults (runner <b>{{ view.defaults.runner }}</b>).
    </div>

    <section
      v-show="shows('Run defaults', 'Default runner', 'Checkout', 'Max implement test iterations', 'Default agents', 'Default Interrupt Mode')"
      class="box section"
    >
      <h2><i class="icon-pipeline" /> <span data-match>Run defaults</span></h2>
      <div class="grid-3">
        <div class="labeled-input">
          <label
            for="s-runner"
            data-match
          >Default runner</label>
          <select
            id="s-runner"
            v-model="form.defaultRunner"
            data-testid="settings-runner"
          >
            <option value="">
              Pipeline default ({{ view.pipelineRunner }})
            </option>
            <option
              v-for="r in view.runners"
              :key="r.name"
              :value="r.name"
            >
              {{ r.name }}
            </option>
          </select>
        </div>
        <div
          v-if="pipeline?.checkout"
          class="labeled-input"
        >
          <label
            for="s-checkout"
            data-match
          ><template v-if="pipeline.checkout.repo">Checkout of {{ pipeline.checkout.repo }}</template><template v-else>Checkout</template></label>
          <input
            id="s-checkout"
            v-model="form.checkout"
            :placeholder="view.defaults.checkout"
          >
        </div>
        <div class="labeled-input">
          <label
            for="s-max"
            data-match
          >Max implement ⇄ test iterations</label>
          <input
            id="s-max"
            v-model.number="form.maxIterations"
            type="number"
            min="1"
            max="10"
          >
        </div>
      </div>
      <MultiSelect
        id="settings-agents"
        v-model="defaultAgents"
        class="run-default"
        label="Default agents"
        down
        :options="runAgents.map((a) => ({ value: a.name, label: a.title, title: a.description }))"
      />
      <p
        v-if="fromShell.length"
        class="text-muted from-shell"
      >
        <i class="icon-terminal" /> Exported in the shell that started the harness, which overrides this: {{ fromShell.map((a) => a.title).join(', ') }}
      </p>
      <div class="labeled-input run-default">
        <label
          for="s-interrupt"
          data-match
        >Default Interrupt Mode</label>
        <label class="checkbox">
          <input
            id="s-interrupt"
            v-model="form.interruptMode"
            type="checkbox"
            data-testid="settings-interrupt"
          >
          {{ form.interruptMode ? 'On' : 'Off' }}
        </label>
        <span class="text-muted">
          On: the agents can ask you questions in the chat of the run, which waits for your reply. Off: they never ask you anything. Each run can override it.
        </span>
      </div>
    </section>

    <section
      v-for="r in agentRunners"
      v-show="shows(r.title, r.name, 'Model', 'Extra CLI arguments', 'Command', ...fieldNames(fieldsFor(r.name)))"
      :key="r.name"
      class="box section"
      :data-testid="`runner-${ r.name }`"
    >
      <h2>
        <i :class="r.icon" /> <span data-match>{{ r.title }}</span>
        <code
          class="text-muted"
          data-match
        >{{ r.name }}</code>
        <span
          v-if="(form.defaultRunner || view.defaults.runner) === r.name"
          class="tag"
        >default</span>
      </h2>
      <p
        v-if="r.login"
        class="text-muted"
      >
        {{ r.login }}
      </p>

      <div class="grid-2">
        <div class="labeled-input">
          <label
            :for="`m-${ r.name }`"
            data-match
          >Model</label>
          <input
            :id="`m-${ r.name }`"
            v-model="form.runners[r.name].model"
            placeholder="CLI default"
            spellcheck="false"
            :data-testid="`model-${ r.name }`"
          >
        </div>
        <div class="labeled-input">
          <label
            :for="`a-${ r.name }`"
            data-match
          >Extra CLI arguments</label>
          <input
            :id="`a-${ r.name }`"
            v-model="form.runners[r.name].extraArgs"
            placeholder="space separated"
            spellcheck="false"
          >
        </div>
      </div>

      <div class="env-list">
        <EnvInput
          v-for="f in fieldsFor(r.name)"
          :key="keyOf(f)"
          v-model="env[f.key]"
          :field="f"
        />
      </div>

      <div class="command">
        <span
          class="text-muted"
          data-match
        >Command</span>
        <code>$ {{ r.command }}</code>
      </div>

      <div class="test-row">
        <button
          class="btn btn-sm role-secondary"
          :disabled="!!testing[r.name]"
          :data-testid="`test-${ r.name }`"
          @click="test(r.name, false)"
        >
          <i :class="testing[r.name] === 'cli' ? 'icon-spinner' : 'icon-checkmark'" /> Check connection
        </button>
        <button
          class="btn btn-sm role-tertiary"
          :disabled="!!testing[r.name]"
          title="Sends a one-line prompt through the configured model (uses tokens)"
          @click="test(r.name, true)"
        >
          <i :class="testing[r.name] === 'live' ? 'icon-spinner' : 'icon-send'" /> Send test prompt
        </button>
      </div>

      <div
        v-if="results[r.name]"
        class="result"
      >
        <div
          v-if="!isResult(results[r.name])"
          class="banner error"
        >
          <i class="icon-error" /> {{ (results[r.name] as { error: string }).error }}
        </div>
        <template v-else>
          <BadgeState
            :state="(results[r.name] as ConnectionResult).ok ? 'pass' : 'fail'"
            :label="(results[r.name] as ConnectionResult).ok ? 'Ready' : 'Not ready'"
          />
          <ul class="checks">
            <li
              v-for="c in (results[r.name] as ConnectionResult).checks"
              :key="c.name"
              :class="c.ok ? 'ok' : 'ko'"
            >
              <i :class="c.ok ? 'icon-checkmark' : 'icon-close'" /> <code>{{ c.name }}</code> {{ c.detail }}
            </li>
          </ul>
          <pre v-if="(results[r.name] as ConnectionResult).output">{{ (results[r.name] as ConnectionResult).output }}</pre>
        </template>
      </div>
    </section>

    <section
      v-show="shows('MCP servers', ...mcp.flatMap((s) => [s.name, ...s.env || []]))"
      class="box section"
    >
      <h2><i class="icon-extension" /> <span data-match>MCP servers</span></h2>
      <p class="text-muted">
        From <code>mcp/mcp.json</code>. Remote servers that use OAuth are connected once here; the harness keeps and refreshes the tokens
        and passes them to every run. Local servers need no sign-in.
        Agent settings (declared in <code>agents/&lt;name&gt;/agent.json</code>) are on the <a href="#/agents">Agents</a> page, on each agent's card.
        Each agent only receives its own values and MCP servers.
      </p>
      <ul class="mcp-list">
        <li
          v-for="s in mcp"
          :key="s.name"
          :data-testid="`mcp-${ s.name }`"
        >
          <span class="mcp-name"><b data-match>{{ s.name }}</b> <code class="text-muted">{{ s.url || s.type }}</code></span>
          <span
            class="tag"
            :class="serverStatus(s).cls || 'outline'"
          >{{ serverStatus(s).text }}</span>
          <span
            v-if="s.auth !== 'not-applicable'"
            class="mcp-actions"
          >
            <button
              v-if="s.auth === 'connected'"
              class="btn btn-sm role-secondary"
              @click="disconnectMcp(s.name)"
            >Disconnect</button>
            <button
              class="btn btn-sm role-primary"
              :disabled="mcpBusy === s.name"
              @click="connectMcp(s.name)"
            >
              <i :class="mcpBusy === s.name ? 'icon-spinner' : 'icon-unlock'" /> {{ s.auth === 'connected' ? 'Reconnect' : 'Connect' }}
            </button>
          </span>
          <span
            class="mcp-users text-muted"
          >used by {{ usedBy(s.name).map((a) => a.title).join(', ') || 'no agent' }}</span>
          <span
            v-if="mcpError[s.name]"
            class="banner error mcp-error"
          ><i class="icon-error" /> {{ mcpError[s.name] }}</span>
          <div
            v-if="s.env.length"
            class="env-list mcp-env"
          >
            <EnvInput
              v-for="key in s.env"
              :key="key"
              v-model="env[key]"
              :field="envField(key)"
            />
          </div>
        </li>
      </ul>
    </section>

    <section
      v-if="shared.length"
      v-show="shows('Other credentials', ...fieldNames(shared))"
      class="box section"
    >
      <h2><i class="icon-lock" /> <span data-match>Other credentials</span></h2>
      <div class="env-list">
        <EnvInput
          v-for="f in shared"
          :key="keyOf(f)"
          v-model="env[f.key]"
          :field="f"
        />
      </div>
    </section>

    <section
      v-show="shows('Desktop notifications')"
      class="box section"
    >
      <h2><i class="icon-notify-bell" /> <span data-match>Desktop notifications</span></h2>
      <div class="labeled-input">
        <label class="checkbox">
          <input
            v-model="form.notifications"
            type="checkbox"
            aria-label="Desktop notifications"
            data-testid="settings-notifications"
            @change="form.notifications && askPermission()"
          >
          {{ form.notifications ? 'On' : 'Off' }}
        </label>
        <span class="text-muted">
          While you are not on this page: when a run passes or fails, when an agent asks you something, and when you get a reply in a chat. Applies to this browser only.
        </span>
        <span
          v-if="form.notifications && notificationPermission !== 'granted'"
          class="permission"
          data-testid="settings-notifications-permission"
        >
          <i class="icon-warning" /> They only work once you allow notifications for this page in your browser.
          <button
            v-if="notificationPermission === 'default'"
            type="button"
            class="allow"
            data-testid="settings-notifications-allow"
            @click="askPermission"
          >
            Allow
          </button>
        </span>
      </div>
    </section>

    <section
      v-show="shows('Other environment variables', ...fieldNames(customSaved), ...custom.map((c) => c.key))"
      class="box section"
    >
      <h2><i class="icon-list-flat" /> <span data-match>Other environment variables</span></h2>
      <p class="text-muted">
        Passed to every agent process, e.g. proxy settings or provider-specific variables.
      </p>
      <div class="env-list">
        <EnvInput
          v-for="f in customSaved"
          :key="keyOf(f)"
          v-model="env[f.key]"
          :field="f"
        />
        <div
          v-for="(c, i) in custom"
          :key="i"
          class="grid-custom"
        >
          <div class="labeled-input">
            <label>Name</label>
            <input
              v-model="c.key"
              placeholder="MY_VARIABLE"
              spellcheck="false"
            >
          </div>
          <div class="labeled-input">
            <label>Value</label>
            <input
              v-model="c.value"
              type="password"
              autocomplete="off"
            >
          </div>
          <button
            type="button"
            class="btn btn-sm role-link"
            title="Remove"
            @click="custom.splice(i, 1)"
          >
            <i class="icon-trash" />
          </button>
        </div>
      </div>
      <button
        type="button"
        class="btn btn-sm role-secondary"
        @click="custom.push({ key: '', value: '' })"
      >
        <i class="icon-plus" /> Add variable
      </button>
    </section>

    <footer class="save-bar">
      <div
        v-if="error"
        class="banner error"
      >
        <i class="icon-error" /> {{ error }}
      </div>
      <span
        v-else-if="notice && !dirty"
        class="saved"
      ><i class="icon-checkmark" /> {{ notice }}</span>
      <span
        v-else-if="dirty"
        class="text-muted"
      >Unsaved changes</span>
      <span class="spacer" />
      <button
        class="btn role-secondary"
        :disabled="!dirty || saving"
        @click="api.settings().then(load)"
      >
        Discard
      </button>
      <button
        class="btn role-primary"
        :disabled="!dirty || saving"
        data-testid="settings-save"
        @click="save"
      >
        <i :class="saving ? 'icon-spinner' : 'icon-checkmark'" /> Save
      </button>
    </footer>
  </div>

  <div
    v-else-if="error"
    class="banner error"
  >
    <i class="icon-error" /> {{ error }}
  </div>
</template>

<style scoped>
  .run-default {
    margin-top: 14px;
  }

  .permission {
    color: color-mix(in srgb, var(--warning) 35%, var(--body-text));
  }

  .allow {
    padding: 0;
    border: 0;
    background: none;
    color: var(--link);
    font: inherit;
    cursor: pointer;
  }

  .allow:hover {
    text-decoration: underline;
  }

  .from-shell {
    margin: 6px 0 0;
  }

  .settings {
    max-width: 1000px;
  }

  .masthead {
    display: flex;
    align-items: flex-start;
    justify-content: space-between;
    gap: 16px;
    padding-bottom: 16px;
    margin-bottom: 16px;
    border-bottom: 0 solid var(--border);
  }

  .masthead h1,
  h2 {
    display: flex;
    align-items: center;
    gap: 10px;
  }

  .masthead p {
    margin: 8px 0 0;
  }

  .banner {
    margin-bottom: 16px;
  }

  .section {
    padding: 16px 20px;
    margin-bottom: 16px;
  }

  .section h2 {
    font-size: 16px;
    margin-bottom: 8px;
  }

  .section > p {
    margin: 0 0 12px;
  }

  .grid-3 {
    display: grid;
    grid-template-columns: 1fr 2fr 1fr;
    gap: 14px;
  }

  .grid-2 {
    display: grid;
    grid-template-columns: 1fr 1fr;
    gap: 14px;
    margin-bottom: 14px;
  }

  .grid-custom {
    display: grid;
    grid-template-columns: 1fr 2fr auto;
    gap: 10px;
    align-items: center;
  }

  .env-list {
    display: flex;
    flex-direction: column;
    gap: 14px;
    margin-bottom: 14px;
  }

  .mcp-list {
    list-style: none;
    margin: 0;
    padding: 0;
  }

  .mcp-list li {
    display: flex;
    flex-wrap: wrap;
    align-items: center;
    gap: 10px;
    padding: 10px 0;
    border-top: 1px solid var(--border);
  }

  .mcp-name {
    flex: 1;
    min-width: 0;
    overflow: hidden;
    text-overflow: ellipsis;
    white-space: nowrap;
  }

  .mcp-actions {
    display: flex;
    gap: 8px;
  }

  .mcp-error {
    flex-basis: 100%;
  }

  .mcp-env {
    flex-basis: 100%;
    margin: 4px 0 0;
  }

  .mcp-users {
    flex-basis: 100%;
    font-size: 12px;
    margin-top: -6px;
  }

  .tag.ok {
    background: var(--success-banner-bg);
    color: var(--success);
  }

  .tag.off {
    background: var(--warning-banner-bg);
    color: var(--warning);
  }

  .command {
    display: flex;
    flex-direction: column;
    gap: 4px;
    padding: 10px 12px;
    margin-bottom: 12px;
    border-radius: var(--border-radius);
    background: var(--yaml-editor-bg);
    font-size: 12px;
  }

  .command code {
    word-break: break-all;
  }

  .test-row {
    display: flex;
    gap: 10px;
  }

  .result {
    margin-top: 12px;
  }

  .checks {
    list-style: none;
    margin: 8px 0 0;
    padding: 0;
    display: flex;
    flex-direction: column;
    gap: 4px;
  }

  .checks li {
    display: flex;
    align-items: center;
    gap: 8px;
  }

  .checks .ok i {
    color: var(--success);
  }

  .checks .ko {
    color: var(--error);
  }

  pre {
    margin: 8px 0 0;
    padding: 10px 12px;
    max-height: 200px;
    overflow: auto;
    border-radius: var(--border-radius);
    background: var(--yaml-editor-bg);
    white-space: pre-wrap;
  }

  .icon-error {
    margin-right: 4px;
  }

  .save-bar {
    position: sticky;
    bottom: 0;
    z-index: 2;
    display: flex;
    align-items: center;
    gap: 10px;
    padding: 12px 0;
    border-top: 0 solid var(--border);
    background: var(--body-bg);
  }

  .save-bar .banner {
    margin: 0;
  }

  .saved {
    color: var(--success);
    display: inline-flex;
    align-items: center;
    gap: 6px;
  }

  .spacer {
    flex: 1;
  }

  @media (width <= 900px) {
    .grid-3,
    .grid-2 {
      grid-template-columns: 1fr;
    }
  }
</style>
