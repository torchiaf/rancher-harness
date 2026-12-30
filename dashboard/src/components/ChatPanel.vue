<script setup lang="ts">
import { computed, onMounted, ref } from 'vue';
import ChatConsole, { type ChatAgent, type ChatDraft } from './ChatConsole.vue';
import ContextTag from './ContextTag.vue';
import { toInput } from '../attachments.ts';
import { useStored } from '../composables/useStored.ts';
import {
  agentOf, api, markdown, openQuestions, stepOf, type ChatMessage, type RunAttachment, type RunQuestion, type RunState
} from '../api.ts';

/**
 * The chat of a run: the user asks the harness or one of the agents, and the agents ask the user (`run.questions`).
 * `icons`: by step id.
 */
const props = defineProps<{ run: RunState; messages: ChatMessage[]; icons: Record<string, string | undefined> }>();

/** `ready`: it is shown, and can take the focus. */
const emit = defineEmits<{ close: []; ready: [] }>();

onMounted(() => emit('ready'));

const panel = ref<HTMLElement | null>(null);
/** Width in px, kept in the browser; the CSS holds it within its limits. */
const width = useStored<number>('rancher-harness-chat-width', 380);
const error = ref('');
const chatConsole = ref<InstanceType<typeof ChatConsole> | null>(null);

defineExpose({ focus: () => chatConsole.value?.focus() });

/** One bubble. `agent`: who speaks, or whom the user speaks to ('' is the harness). */
interface Entry {
  key: string;
  at: string;
  mine: boolean;
  agent: string;
  text: string;
  files?: RunAttachment[];
  /** Sent by another agent or service, not from here. */
  viaApi?: boolean;
  question?: RunQuestion;
  reply?: ChatMessage;
}

const steps = computed(() => [...Object.values(props.run.steps), ...Object.values(props.run.builtins || {})]);
const agents = computed<ChatAgent[]>(() => [...new Map(steps.value.map((s) => [agentOf(s), {
  id:    agentOf(s),
  title: s.title,
  icon:  props.icons[s.id] || 'gear'
}])).values()]);
const agentById = computed(() => new Map(agents.value.map((a) => [a.id, a])));

const askerOf = (q: RunQuestion) => agentOf(stepOf(props.run, q.step)) || q.step;
/** The question that waits for the user, the oldest first: the next message is its answer. */
const waiting = computed<RunQuestion | undefined>(() => openQuestions(props.run)[0]);

const entries = computed<Entry[]>(() => [
  ...(props.run.questions || []).flatMap((q): Entry[] => [{
    key:      q.id,
    at:       q.askedAt,
    mine:     false,
    agent:    askerOf(q),
    text:     q.question,
    question: q
  }, ...(q.answer ? [{
    key:    `${ q.id }-answer`,
    at:     q.answeredAt!,
    mine:   true,
    agent:  askerOf(q),
    text:   q.answer,
    files:  q.attachments,
    viaApi: forCaller.value
  }] : [])]),
  ...props.messages.filter((m) => m.status !== 'pending' || m.text).map((m): Entry => ({
    key:    m.id,
    at:     m.at,
    mine:   m.role === 'user',
    agent:  m.agent || '',
    text:   m.text,
    files:  m.attachments,
    viaApi: !!m.via,
    reply:  m.role === 'agent' ? m : undefined
  }))
].sort((a, b) => a.at.localeCompare(b.at)));

/** The replies being written: each has a row above the input. */
const pending = computed(() => props.messages.filter((m) => m.status === 'pending'));
/** Those to the user: not what another agent asked through the API. */
const mine = computed(() => pending.value.filter((r) => !props.messages.find((m) => m.id === r.replyTo)?.via));
/** The last message sent from here, which is not in the chat at once. */
const sent = ref('');
const replying = computed(() => mine.value.length > 0 || (!!sent.value && !props.messages.some((m) => m.id === sent.value)));
const titleOf = (agent?: string) => (agent ? agentById.value.get(agent)?.title || agent : 'Harness');

// The questions of this run go to the harness that started it, not to the user.
const forCaller = computed(() => props.run.interruptMode === 'agents');
const noteOf = (q: RunQuestion) => ({
  open:      forCaller.value ? 'Waiting for the harness that started this run' : '',
  dismissed: q.expired ? 'No answer came in time: the agent decides' : `${ forCaller.value ? 'The harness that started this run' : 'You' } left the decision to the agent`,
  closed:    'The agent stopped waiting before a reply came'
}[q.status as string]);
const time = (iso: string) => new Date(iso).toLocaleTimeString([], {
  hour:   '2-digit',
  minute: '2-digit'
});

/** Each agent keeps its colour through the run: the theme's primary with the hue turned by its place in the pipeline. */
function colorOf(agent: string): Record<string, string> {
  const i = agents.value.findIndex((a) => a.id === agent);

  return i < 0 ? { '--agent': 'var(--muted)' } : { '--agent': `oklch(from var(--primary) l c calc(h + ${ Math.round(i * 360 / agents.value.length) }))` };
}

function resize(px: number): void {
  width.value = Math.round(px);
}

function grab(e: PointerEvent): void {
  (e.currentTarget as HTMLElement).setPointerCapture(e.pointerId);
}

function drag(e: PointerEvent): void {
  if (panel.value && (e.currentTarget as HTMLElement).hasPointerCapture(e.pointerId)) {
    resize(panel.value.getBoundingClientRect().right - e.clientX);
  }
}

async function send(draft: ChatDraft): Promise<void> {
  if (waiting.value) {
    await api.answerQuestion(props.run.id, waiting.value.id, draft.text, toInput(draft.files));
  } else {
    sent.value = (await api.sendChat(props.run.id, {
      text:        draft.text,
      agent:       draft.agent || undefined,
      attachments: toInput(draft.files)
    })).id;
  }
}

const stopMine = () => Promise.all(mine.value.map((m) => api.stopReply(props.run.id, m.id)));

async function attempt(action: Promise<unknown>): Promise<void> {
  error.value = '';
  try {
    await action;
  } catch (e) {
    error.value = (e as Error).message;
  }
}
</script>

<template>
  <aside
    ref="panel"
    class="chat"
    :style="{ '--chat-width': `${ width }px` }"
    aria-label="Chat"
    data-testid="chat"
  >
    <div
      class="resize-bar"
      role="separator"
      tabindex="0"
      aria-orientation="vertical"
      aria-label="Resize the chat with the left and right arrows"
      :aria-valuenow="width"
      data-testid="chat-resize"
      @pointerdown.prevent="grab"
      @pointermove="drag"
      @keydown.left.prevent="resize(panel!.offsetWidth + 20)"
      @keydown.right.prevent="resize(panel!.offsetWidth - 20)"
    />
    <header>
      <h2>Chat</h2>
      <button
        type="button"
        class="close"
        aria-label="Close the chat"
        title="Close the chat"
        data-testid="chat-close"
        @click="$emit('close')"
      >
        <i class="icon-close" />
      </button>
    </header>

    <!-- column-reverse keeps the newest message in view. -->
    <div class="scroll">
      <div
        class="messages"
        aria-live="polite"
      >
        <p
          v-if="!entries.length"
          class="hint text-muted"
        >
          Ask the harness anything about this run: why something failed, why an agent did something, whether one is stuck.
          Type <b>#</b> to ask one agent instead.
        </p>
        <template
          v-for="e in entries"
          :key="e.key"
        >
          <div
            class="message"
            :class="{ user: e.mine }"
            :style="e.mine ? undefined : colorOf(e.agent)"
            :data-testid="e.question ? `question-${ e.key }` : `message-${ e.key }`"
          >
            <span class="avatar">
              <i
                v-if="e.mine"
                class="icon-user"
              />
              <i
                v-else-if="e.agent"
                :class="`icon-${ agentById.get(e.agent)?.icon || 'gear' }`"
              />
              <template v-else>
                <img
                  class="logo-light"
                  :src="'assets/rancher-cow-light.svg'"
                  alt=""
                >
                <img
                  class="logo-dark"
                  :src="'assets/rancher-cow-dark.svg'"
                  alt=""
                >
              </template>
            </span>
            <div class="content">
              <div class="bubble">
                <span
                  v-if="!e.mine"
                  class="author"
                >{{ titleOf(e.agent) }}</span>
                <div
                  v-if="e.mine && (e.agent || e.files?.length)"
                  class="tags"
                >
                  <ContextTag
                    v-if="e.agent"
                    type="agent"
                    :label="e.agent"
                  />
                  <ContextTag
                    v-for="f in e.files"
                    :key="f.path"
                    type="file"
                    :label="f.name"
                  />
                </div>
                <div
                  v-if="e.mine"
                  class="text plain"
                >
                  {{ e.text }}
                </div>
                <!-- eslint-disable vue/no-v-html -- markdown() escapes the text before adding its tags -->
                <div
                  v-else-if="e.text"
                  class="text"
                  v-html="markdown(e.text)"
                />
                <!-- eslint-enable vue/no-v-html -->
                <div
                  v-if="e.reply?.status === 'stopped'"
                  class="text-muted"
                >
                  Stopped
                </div>
                <div
                  v-if="e.reply?.error"
                  class="failed"
                >
                  <i class="icon-error" /> {{ e.text ? '' : 'No reply: ' }}{{ e.reply.error }}
                </div>
                <div
                  v-if="e.reply?.note"
                  class="saved"
                >
                  <i class="icon-checkmark" /> {{ e.reply.note }}
                </div>
                <ul v-if="e.question?.options?.length">
                  <li
                    v-for="o in e.question.options"
                    :key="o"
                  >
                    <button
                      type="button"
                      class="option"
                      :disabled="e.question.status !== 'open' || forCaller"
                      @click="attempt(api.answerQuestion(run.id, e.key, o))"
                    >
                      {{ o }}
                    </button>
                  </li>
                </ul>
              </div>
              <span class="time">{{ time(e.at) }}{{ e.viaApi ? ' · via API' : '' }}</span>
            </div>
          </div>
          <p
            v-if="e.question && noteOf(e.question)"
            class="note text-muted"
          >
            {{ noteOf(e.question) }}
          </p>
        </template>
      </div>
    </div>

    <div class="bottom">
      <div
        v-if="error"
        class="banner error"
      >
        <i class="icon-error" /> {{ error }}
      </div>
      <div
        v-for="m in pending"
        :key="m.id"
        class="pending text-muted"
        :data-testid="`pending-${ m.id }`"
      >
        <i class="icon-spinner" />
        <span
          class="doing"
          :title="m.doing"
        ><b>{{ titleOf(m.agent) }}</b> {{ m.text ? 'Finishing…' : m.doing || 'Looking into it…' }}</span>
        <button
          v-if="!mine.includes(m)"
          type="button"
          class="link"
          title="Another agent asked for this reply, through the API"
          :aria-label="`Stop the reply of ${ titleOf(m.agent) }`"
          data-testid="chat-stop-api"
          @click="attempt(api.stopReply(run.id, m.id))"
        >
          Stop
        </button>
      </div>
      <div
        v-if="waiting"
        class="status text-muted"
      >
        <span data-testid="chat-status">{{ agentById.get(askerOf(waiting))?.title }} is waiting for your reply</span>
        <button
          type="button"
          class="link"
          data-testid="chat-dismiss"
          @click="attempt(api.answerQuestion(run.id, waiting.id, ''))"
        >
          Let the agent decide
        </button>
      </div>
      <ChatConsole
        ref="chatConsole"
        :agents="agents"
        :waiting="waiting && askerOf(waiting)"
        :replying="!waiting && replying"
        :send="send"
        @stop="attempt(stopMine())"
      />
    </div>
  </aside>
</template>

<style scoped>
  .chat {
    position: sticky;
    top: 56px;
    display: flex;
    flex-direction: column;
    width: clamp(250px, var(--chat-width), max(380px, 40vw));
    max-width: 100vw;
    height: calc(100vh - 56px);
    border-left: 1px solid var(--border);
    background: var(--box-bg);
  }

  /* Like the panels of Rancher's window manager. */
  .resize-bar {
    position: absolute;
    top: 0;
    left: 0;
    z-index: 1;
    width: 4px;
    height: 100%;
    cursor: ew-resize;
    touch-action: none;
    transition: background 0.2s;
  }

  .resize-bar:hover,
  .resize-bar:active,
  .resize-bar:focus-visible {
    outline: 0;
    background: var(--primary);
  }

  header {
    display: flex;
    align-items: center;
    justify-content: space-between;
    padding: 12px;
    border-bottom: 1px solid var(--border);
  }

  h2 {
    font-size: 1.3em;
  }

  .close {
    display: grid;
    place-items: center;
    width: 32px;
    height: 32px;
    padding: 0;
    border: 0;
    border-radius: var(--border-radius);
    background: none;
    color: var(--body-text);
    cursor: pointer;
  }

  .close:hover {
    background: var(--tertiary-hover);
  }

  .scroll {
    flex: 1;
    display: flex;
    flex-direction: column-reverse;
    min-height: 0;
    overflow-y: auto;
  }

  .messages {
    display: flex;
    flex-direction: column;
    gap: 16px;
    margin-bottom: auto;
    padding: 24px 12px 16px;
  }

  .hint,
  .note {
    margin: 0;
    text-align: center;
  }

  .note {
    font-size: 12px;
  }

  .message {
    display: flex;
    align-items: flex-start;
    gap: 8px;
  }

  .message.user {
    flex-direction: row-reverse;
  }

  .avatar {
    flex-shrink: 0;
    display: grid;
    place-items: center;
    width: 32px;
    height: 32px;
    border: 1px solid var(--agent, var(--border));
    border-radius: 50%;
    background: var(--body-bg);
    color: var(--agent, var(--body-text));
    font-size: 16px;
  }

  .avatar img {
    width: 20px;
  }

  .tags {
    display: flex;
    flex-wrap: wrap;
    gap: 6px;
    margin-bottom: 8px;
  }

  .pending {
    display: flex;
    align-items: center;
    gap: 6px;
    font-size: 12px;
  }

  .doing {
    flex: 1;
    overflow: hidden;
    text-overflow: ellipsis;
    white-space: nowrap;
  }

  .failed,
  .saved {
    margin-top: 4px;
    font-size: 12px;
  }

  .failed {
    color: var(--error);
  }

  .saved {
    color: var(--success);
  }

  .content {
    min-width: 0;
    display: flex;
    flex-direction: column;
    gap: 4px;
    margin-right: 40px;
  }

  .user .content {
    align-items: flex-end;
    margin: 0 0 0 40px;
  }

  .bubble {
    max-width: 100%;
    padding: 12px;
    border: 1px solid color-mix(in srgb, var(--agent) 45%, var(--border));
    border-radius: 12px;
    background: color-mix(in srgb, var(--agent) 12%, var(--body-bg));
    line-height: 21px;
    overflow-wrap: anywhere;
  }

  .user .bubble {
    border-color: var(--border);
    background: var(--tertiary-hover);
  }

  .author {
    display: block;
    margin-bottom: 8px;
    color: var(--muted);
  }

  .plain {
    white-space: pre-wrap;
  }

  .text :deep(> :first-child) {
    margin-top: 0;
  }

  .text :deep(> :last-child) {
    margin-bottom: 0;
  }

  .text :deep(p) {
    margin: 0 0 8px;
  }

  .text :deep(.nested) {
    padding-left: 16px;
  }

  .text :deep(h2) {
    margin: 8px 0 4px;
    font-size: 15px;
  }

  .text :deep(pre) {
    margin: 8px 0;
    padding: 8px;
    overflow-x: auto;
    border-radius: var(--border-radius);
    background: var(--box-bg);
  }

  ul {
    margin: 8px 0 0;
    padding: 0;
    list-style: none;
    display: flex;
    flex-direction: column;
    align-items: flex-start;
    gap: 6px;
  }

  .option {
    padding: 4px 10px;
    border: 1px solid var(--agent);
    border-radius: var(--border-radius);
    background: var(--body-bg);
    color: var(--body-text);
    font: inherit;
    text-align: left;
    cursor: pointer;
  }

  .option:hover:not(:disabled) {
    background: color-mix(in srgb, var(--agent) 20%, var(--body-bg));
  }

  .option:disabled {
    opacity: 0.5;
    cursor: default;
  }

  .time {
    color: var(--muted);
    font-size: 0.75rem;
  }

  .bottom {
    display: flex;
    flex-direction: column;
    gap: 8px;
    padding: 8px 16px 16px;
  }

  .status {
    display: flex;
    justify-content: space-between;
    gap: 8px;
    font-size: 12px;
  }

  .link {
    flex-shrink: 0;
    padding: 0;
    border: 0;
    background: none;
    color: var(--link);
    font: inherit;
    cursor: pointer;
  }

  .link:hover {
    text-decoration: underline;
  }

  .close:focus-visible,
  .option:focus-visible,
  .link:focus-visible {
    outline: 2px solid var(--primary);
    outline-offset: 1px;
  }
</style>
