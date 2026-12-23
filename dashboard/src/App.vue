<script setup lang="ts">
import {
  computed, nextTick, onBeforeUnmount, onMounted, ref, watch
} from 'vue';
import AppHeader from './components/AppHeader.vue';
import ChatPanel from './components/ChatPanel.vue';
import RunList from './components/RunList.vue';
import RunHeader from './components/RunHeader.vue';
import PipelineGraph from './components/PipelineGraph.vue';
import StepDetail from './components/StepDetail.vue';
import NewRunModal from './components/NewRunModal.vue';
import AgentsView from './components/AgentsView.vue';
import PipelineView from './components/PipelineView.vue';
import SettingsView from './components/SettingsView.vue';
import StateView from './components/StateView.vue';
import ConfirmDialog from './components/ConfirmDialog.vue';
import PromptField, { type AttachmentDraft } from './components/PromptField.vue';
import {
  agentOf, api, isLive, openQuestions, rerunBlocker, rerunSteps, runLabel, stepOf, type DashboardConfig, type RunListItem, type RunState
} from './api.ts';
import { noticesBetween, type RunNotice } from './notifications.ts';
import { useChatPanel } from './composables/useChatPanel.ts';
import { useNotifications } from './composables/useNotifications.ts';
import { useRoute } from './composables/useRoute.ts';
import { useRunStream } from './composables/useRunStream.ts';
import { useServerStatus } from './composables/useServerStatus.ts';

const { restart: pendingRestart, down } = useServerStatus();
const {
  view, runId, openRun, openRuns, openPipeline, openAgents, openState, openSettings
} = useRoute();
const {
  run, events, logs, chat
} = useRunStream(runId);

const config = ref<DashboardConfig | null>(null);
const runs = ref<RunState[]>([]);
const loadError = ref('');
const showNewRun = ref(false);
// The run the New-run form starts from (Rerun), or null for a blank form.
const rerunOf = ref<RunState | null>(null);
const openNewRun = (from: RunState | null = null) => {
  rerunOf.value = from;
  showNewRun.value = true;
};
const selectedStep = ref<string | null>(null);
// Runs awaiting delete confirmation; `stale` = still marked running/pending, deleted with force.
const toDelete = ref<RunState[] | null>(null);
const deleting = ref(false);
const deleteError = ref('');
// Step the user wants to restart the run from, and the prompt being edited for it.
const rerunFrom = ref<string | null>(null);
const rerunPrompt = ref('');
const rerunAttachments = ref<AttachmentDraft[]>([]);
const rerunning = ref(false);
const rerunError = ref('');
const rerunList = computed(() => (run.value && config.value && rerunFrom.value ? rerunSteps(run.value, config.value.steps, rerunFrom.value) : []));
// Run awaiting cancel confirmation.
const toCancel = ref<RunState | null>(null);
const cancelling = ref(false);
const cancelError = ref('');
const deleteStale = computed(() => (toDelete.value || []).filter(isLive));

const subtitle = computed(() => (config.value ? config.value.target?.repo || config.value.name : 'AI harness for Rancher'));
// The open run's issue, otherwise the target repository on GitHub.
const subtitleUrl = computed(() => run.value?.inputs.issue || (config.value?.target?.repo ? `https://github.com/${ config.value.target.repo }` : ''));
// The step the user picked; otherwise the running step (also a built-in one, after the pipeline), else the first one.
const activeStep = computed(() => {
  const r = run.value;

  if (!r) {
    return '';
  }
  if (selectedStep.value && stepOf(r, selectedStep.value)) {
    return selectedStep.value;
  }

  return [...Object.values(r.steps), ...Object.values(r.builtins || {})].find((s) => s.status === 'running')?.id || Object.keys(r.steps)[0];
});
const icons = computed(() => Object.fromEntries((config.value?.agents || []).map((a) => [a.name, a.rancherIcon])));

// Every run has its chat, next to it.
const hasChat = computed(() => view.value === 'runs' && !!config.value && !!run.value);
const {
  open: chatOpen, unread, show: showChat, toggle: toggleChat
} = useChatPanel(run, chat);
const chatPanel = ref<InstanceType<typeof ChatPanel> | null>(null);

/** The run whose chat takes the focus as soon as it is shown: another run has to load first. */
let focusChatOf = '';

function focusChat(): void {
  if (chatPanel.value && run.value?.id === focusChatOf) {
    focusChatOf = '';
    chatPanel.value.focus();
  }
}

/** Brings the user to the chat of a run, to reply. */
async function goToChat(id: string): Promise<void> {
  focusChatOf = id;
  showChat(id);
  await nextTick();
  focusChat();
}

/** The card of an agent that waits for the user also brings them to its question. */
function selectStep(id: string): void {
  selectedStep.value = id;
  if (run.value && openQuestions(run.value).some((q) => q.step === id)) {
    void goToChat(run.value.id);
  }
}

/** So does a run that waits for them. */
function selectRun(id: string): void {
  openRun(id);
  if (runs.value.some((r) => r.id === id && openQuestions(r).length)) {
    void goToChat(id);
  }
}

const stepIcons = computed(() => Object.fromEntries([...Object.values(run.value?.steps || {}), ...Object.values(run.value?.builtins || {})]
  .map((s) => [s.id, s.builtin ? s.icon : icons.value[agentOf(s)]])));

// Settings change the defaults shown in the New-run form (runner, target, max iterations).
async function reloadConfig(): Promise<void> {
  config.value = await api.config();
}

const { notify } = useNotifications();
let lastRead: RunListItem[] | null = null;

function openNotice({ run: id, source }: RunNotice): void {
  openRun(id);
  if (source === 'chat') {
    void goToChat(id);
  }
}

async function refreshRuns(): Promise<void> {
  try {
    const read = await api.runs();

    // Compared with the last reading, not with `runs` (a copy): the stream of the open run updates that one in between.
    if (lastRead) {
      notify(noticesBetween(lastRead, read), openNotice);
    }
    lastRead = read;
    runs.value = [...read];
  } catch (e) {
    loadError.value = (e as Error).message;
  }
}

watch(runId, () => (selectedStep.value = null));
// The Runs view always shows a run: a bare `#/runs` opens the most recent one (runs are sorted newest first).
// `replace` keeps the bare URL out of the history, so Back does not bounce here again.
watch([view, runId, () => runs.value[0]?.id], ([v, id, newest]) => {
  if (v === 'runs' && !id && newest) {
    openRun(newest, { replace: true });
  }
});
// Keep the sidebar entry of the open run in sync with the live stream.
// Nothing left to cancel once the run ends (or another run is opened) while the dialog is open.
watch(run, (r) => {
  if (toCancel.value && !cancelling.value && (r?.id !== toCancel.value.id || !isLive(r))) {
    toCancel.value = null;
  }
});
watch(run, (r) => {
  const i = r ? runs.value.findIndex((x) => x.id === r.id) : -1;

  if (r && i >= 0) {
    runs.value[i] = r;
  }
});

let poll: ReturnType<typeof setInterval> | undefined;

onMounted(async() => {
  try {
    config.value = await api.config();
  } catch (e) {
    loadError.value = `Cannot reach the harness API: ${ (e as Error).message }`;
  }
  await refreshRuns();
  poll = setInterval(refreshRuns, 3000);
});
onBeforeUnmount(() => clearInterval(poll));

function askDelete(list: RunState[]): void {
  if (!list.length) {
    return;
  }
  deleteError.value = '';
  toDelete.value = list;
}

async function confirmDelete(): Promise<void> {
  const list = toDelete.value || [];

  deleting.value = true;
  deleteError.value = '';
  try {
    for (const r of list) {
      await api.deleteRun(r.id, isLive(r));
    }
  } catch (e) {
    deleteError.value = (e as Error).message;
  } finally {
    deleting.value = false;
  }
  const removed = new Set(list.map((r) => r.id));
  const currentRemoved = runId.value && removed.has(runId.value);

  await refreshRuns();
  if (currentRemoved && !runs.value.some((r) => r.id === runId.value)) {
    if (runs.value[0]) {
      openRun(runs.value[0].id);
    } else {
      openRuns();
    }
  }
  if (!deleteError.value) {
    toDelete.value = null;
  }
}

function askRerun(stepId: string): void {
  rerunError.value = '';
  rerunPrompt.value = run.value?.inputs.notes || '';
  rerunAttachments.value = [];
  rerunFrom.value = stepId;
}

async function confirmRerun(): Promise<void> {
  const r = run.value;

  if (!r || !rerunFrom.value) {
    return;
  }
  const blocker = rerunBlocker(r, rerunFrom.value);

  if (blocker) {
    rerunError.value = blocker;

    return;
  }
  rerunning.value = true;
  rerunError.value = '';
  try {
    const files = rerunAttachments.value.length ? rerunAttachments.value.map(({ name, type, content }) => ({
      name,
      type,
      content
    })) : undefined;

    await api.rerunRun(r.id, rerunFrom.value, rerunPrompt.value, { attachments: files });
    selectedStep.value = null;
    rerunFrom.value = null;
    rerunAttachments.value = [];
  } catch (e) {
    rerunError.value = (e as Error).message;
  } finally {
    rerunning.value = false;
  }
}

function askCancel(r: RunState): void {
  cancelError.value = '';
  toCancel.value = r;
}

async function confirmCancel(): Promise<void> {
  if (!toCancel.value) {
    return;
  }
  cancelling.value = true;
  cancelError.value = '';
  try {
    await api.cancelRun(toCancel.value.id);
    toCancel.value = null;
  } catch (e) {
    cancelError.value = (e as Error).message;
  } finally {
    cancelling.value = false;
  }
}

async function onCreated(id: string): Promise<void> {
  showNewRun.value = false;
  await refreshRuns();
  openRun(id);
}

// The graph and the step details each scroll inside the page: clicking one brings it to the middle of the window.
function centerPanel(e: MouseEvent): void {
  (e.currentTarget as HTMLElement).scrollIntoView({
    block:    'center',
    behavior: 'smooth'
  });
}
</script>

<template>
  <div
    v-if="pendingRestart"
    class="restart-banner banner"
    data-testid="restart-pending"
  >
    <i class="icon-refresh" /> {{ pendingRestart.reason }}: the harness restarts to apply it
    <template v-if="pendingRestart.waitingForRuns">
      as soon as {{ pendingRestart.waitingForRuns }} running run{{ pendingRestart.waitingForRuns > 1 ? 's finish' : ' finishes' }}.
    </template>
    <template v-else>
      now.
    </template>
  </div>
  <div
    v-if="down"
    class="restart-overlay"
    :data-testid="down"
  >
    <div class="box restart-box">
      <i class="icon-spinner" />
      <template v-if="down === 'restarting'">
        <h2>Restarting Rancher Harness…</h2>
        <p class="text-muted">
          Applying the new configuration. This page reloads when it is back.
        </p>
      </template>
      <template v-else>
        <h2>Rancher Harness is not running</h2>
        <p class="text-muted">
          The dashboard lost its connection to the harness. This page reloads when it is back.
        </p>
      </template>
    </div>
  </div>
  <AppHeader
    :view="view"
    :subtitle="subtitle"
    :subtitle-url="subtitleUrl"
    :chat="hasChat && run ? { open: chatOpen, unread } : undefined"
    @navigate="(v) => (v === 'pipeline' ? openPipeline() : v === 'agents' ? openAgents() : v === 'state' ? openState() : v === 'settings' ? openSettings() : openRuns(runId))"
    @new-run="openNewRun()"
    @toggle-chat="toggleChat"
  />

  <div
    class="layout"
    :class="{ 'with-chat': hasChat && chatOpen }"
  >
    <RunList
      :runs="runs"
      :active-id="runId"
      @select="selectRun"
      @delete="(r) => askDelete([r])"
      @rerun="openNewRun"
      @clear-finished="askDelete(runs.filter((r) => !isLive(r)))"
    />

    <main class="main">
      <div
        v-if="loadError"
        class="banner error"
      >
        <i class="icon-error" /> {{ loadError }}
      </div>

      <PipelineView
        v-if="view === 'pipeline' && config"
        :config="config"
      />

      <AgentsView
        v-else-if="view === 'agents' && config"
        :config="config"
      />

      <StateView v-else-if="view === 'state'" />

      <SettingsView
        v-else-if="view === 'settings'"
        @saved="reloadConfig"
      />

      <template v-else-if="view === 'runs'">
        <template v-if="run && config">
          <RunHeader
            :run="run"
            :inputs="config.inputs"
          />
          <PipelineGraph
            :run="run"
            :config="config"
            :selected="activeStep"
            @select="selectStep"
            @rerun="askRerun"
            @click="centerPanel"
          >
            <template #actions>
              <button
                v-if="run.status === 'running'"
                class="btn btn-sm role-danger"
                data-testid="cancel-run"
                aria-label="Cancel run"
                title="Cancel run"
                @click="askCancel(run)"
              >
                <i class="icon-stop" /><span class="label">Cancel run</span>
              </button>
              <button
                v-else-if="!isLive(run)"
                class="btn btn-sm role-secondary"
                data-testid="rerun-run"
                aria-label="Rerun"
                title="Rerun – a new run with the same inputs, choosing the agents"
                @click="openNewRun(run)"
              >
                <i class="icon-refresh" /><span class="label">Rerun</span>
              </button>
            </template>
          </PipelineGraph>
          <StepDetail
            :run="run"
            :step-id="activeStep"
            :logs="logs"
            :events="events"
            :icon="stepIcons[activeStep]"
            @click="centerPanel"
          />
        </template>

        <div
          v-else-if="!runId"
          class="empty"
        >
          <img
            :src="'assets/rancher-cow-light.svg'"
            alt=""
            class="empty-logo logo-light"
          >
          <img
            :src="'assets/rancher-cow-dark.svg'"
            alt=""
            class="empty-logo logo-dark"
          >
          <h1>No run selected</h1>
          <p class="text-muted">
            Start a run with the pipeline's inputs. The orchestrator spawns the agents, loops implement ⇄ test,
            and streams everything here.
          </p>
          <button
            class="btn role-primary"
            @click="openNewRun()"
          >
            <i class="icon-plus" /> New run
          </button>
        </div>

        <p
          v-else
          class="text-muted"
        >
          <i class="icon-spinner" /> Loading run…
        </p>
      </template>
    </main>

    <ChatPanel
      v-if="hasChat && chatOpen && run"
      :key="run.id"
      ref="chatPanel"
      class="chat-panel"
      :run="run"
      :messages="chat"
      :icons="stepIcons"
      @close="toggleChat"
      @ready="focusChat"
    />
  </div>

  <ConfirmDialog
    :open="!!toDelete"
    :title="toDelete && toDelete.length > 1 ? `Delete ${ toDelete.length } runs?` : 'Delete run?'"
    :confirm-label="deleteStale.length ? 'Delete anyway' : 'Delete'"
    :busy="deleting"
    :error="deleteError"
    @cancel="toDelete = null"
    @confirm="confirmDelete"
  >
    <p v-if="toDelete && toDelete.length === 1">
      <b>{{ runLabel(toDelete[0]) }}</b> · <code>{{ toDelete[0].id }}</code>
    </p>
    <p>
      This permanently removes the run folder: prompts, agent logs, artifacts and summary.
      Code the agents changed in the target repo is not touched.
    </p>
    <p
      v-if="deleteStale.length"
      class="text-muted"
    >
      <i class="icon-warning" />
      {{ deleteStale.length === 1 ? 'This run is' : `${ deleteStale.length } runs are` }} still marked <b>running</b>.
      If it is executing in another process (CLI, LangGraph Studio), cancel it first. A run left over by a crashed process can be deleted safely.
    </p>
  </ConfirmDialog>

  <ConfirmDialog
    :open="!!rerunFrom && !!run"
    :title="`Rerun from ${ run && rerunFrom ? run.steps[rerunFrom]?.title : '' }?`"
    confirm-label="Rerun"
    confirm-icon="icon-refresh"
    tone="primary"
    testid="confirm-rerun"
    :busy="rerunning"
    :error="rerunError"
    @cancel="rerunFrom = null"
    @confirm="confirmRerun"
  >
    <template v-if="run && rerunFrom">
      <p>
        These cards run again, in this run:
        <template
          v-for="(id, i) in rerunList"
          :key="id"
        >
          <b>{{ run.steps[id].title }}</b>{{ i < rerunList.length - 1 ? ', ' : '.' }}
        </template>
        The other cards keep their current result. The implement ⇄ test loop gets a fresh budget of {{ run.limits.maxIterations }} iteration(s).
      </p>
      <p
        v-if="run.status === 'running'"
        class="text-muted"
      >
        <i class="icon-warning" /> The run is in progress: cards that are running now are stopped and started again.
      </p>
      <PromptField
        id="rerun-prompt"
        v-model="rerunPrompt"
        v-model:attachments="rerunAttachments"
        label="Prompt – replaces the run prompt and is sent to every card that reruns"
        :rows="4"
        testid="rerun-prompt"
        placeholder="e.g. reuse the existing Confirmation component and keep the copy short"
      />
    </template>
  </ConfirmDialog>

  <ConfirmDialog
    :open="!!toCancel"
    title="Cancel run?"
    confirm-label="Cancel run"
    dismiss-label="Keep running"
    confirm-icon="icon-stop"
    testid="confirm-cancel"
    :busy="cancelling"
    :error="cancelError"
    @cancel="toCancel = null"
    @confirm="confirmCancel"
  >
    <p v-if="toCancel">
      <b>{{ runLabel(toCancel) }}</b> · <code>{{ toCancel.id }}</code>
    </p>
    <p v-if="run?.outcome">
      The pipeline has already ended: this only stops the built-in agents, and the run ends as <b>{{ run.outcome.status }}</b>.
    </p>
    <p v-else>
      This stops the running agent and ends the run as <b>cancelled</b>. It cannot be resumed: start a new run to try again.
      Logs, artifacts and any code the agents already changed in the target repo are kept.
    </p>
  </ConfirmDialog>

  <NewRunModal
    v-if="config"
    :open="showNewRun"
    :config="config"
    :from="rerunOf"
    @close="showNewRun = false"
    @created="onCreated"
  />
</template>

<style scoped>
  .restart-banner {
    position: sticky;
    top: 0;
    z-index: 20;
    display: flex;
    align-items: center;
    gap: 8px;
    border-radius: 0;
  }

  .restart-overlay {
    position: fixed;
    inset: 0;
    z-index: 100;
    display: grid;
    place-items: center;
    background: var(--overlay-bg);
  }

  .restart-box {
    display: flex;
    flex-direction: column;
    align-items: center;
    gap: 8px;
    padding: 28px 36px;
    text-align: center;
  }

  .restart-box > i {
    font-size: 32px;
    color: var(--primary);
  }

  .restart-box h2 {
    margin: 0;
  }

  .restart-box p {
    margin: 0;
  }

  .layout {
    display: grid;
    grid-template-columns: 280px minmax(0, 1fr);
    min-height: calc(100vh - 56px);
  }

  .layout.with-chat {
    grid-template-columns: 280px minmax(0, 1fr) auto;
  }

  /* No room for three columns: the chat lies over the page. */
  @media (width <= 1200px) {
    .layout.with-chat {
      grid-template-columns: 280px minmax(0, 1fr);
    }

    .chat-panel {
      position: fixed;
      right: 0;
      z-index: 10;
      box-shadow: -4px 0 16px var(--shadow);
    }
  }

  @media (width <= 900px) {
    .layout,
    .layout.with-chat {
      grid-template-columns: 200px minmax(0, 1fr);
    }

    .main {
      padding: 16px;
    }
  }

  .main {
    padding: 20px 24px 40px;
  }

  .main > .banner {
    margin-bottom: 16px;
  }

  .empty {
    max-width: 520px;
    margin: 12vh auto;
    text-align: center;
  }

  .empty-logo {
    height: 72px;
    margin: 0 auto 16px;
  }

  .empty p {
    margin: 12px 0 20px;
  }

  .btn.btn-sm.role-danger {
    margin-right: 8px;
  }

  .btn.btn-sm.role-secondary {
    margin-right: 8px;
  }

  .icon-error {
    margin-right: 4px;
  }
</style>
