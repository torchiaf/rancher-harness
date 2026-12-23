<script setup lang="ts">
import { computed, ref } from 'vue';
import {
  api, isLive, markdown, openQuestions, stepOf, type RunQuestion, type RunState
} from '../api.ts';

/** The chat with the agents of a run: what they ask, and the user's replies. `icons`: by step id. */
const props = defineProps<{ run: RunState; icons: Record<string, string | undefined> }>();

defineEmits<{ close: [] }>();

const WIDTH_KEY = 'rancher-harness-chat-width';
const panel = ref<HTMLElement | null>(null);
/** Width in px, kept in the browser; the CSS holds it within its limits. */
const width = ref(Number(localStorage.getItem(WIDTH_KEY)) || 380);

const draft = ref('');
const picked = ref('');
const error = ref('');
/** Replies on their way to the agent, by question id ('' = left to the agent). */
const sent = ref<Record<string, string>>({});

const questions = computed(() => props.run.questions || []);
const waiting = computed(() => openQuestions(props.run).filter((q) => !(q.id in sent.value)));
/** The question the console replies to: the one the user clicked, otherwise the oldest. */
const current = computed(() => waiting.value.find((q) => q.id === picked.value) || waiting.value[0]);
const status = computed(() => {
  if (current.value) {
    return `${ titleOf(current.value) } is waiting for your reply`;
  }

  return isLive(props.run) ? 'The agents are working' : `The run is over (${ props.run.status })`;
});

const titleOf = (q: RunQuestion) => stepOf(props.run, q.step)?.title || q.step;
const answerOf = (q: RunQuestion) => q.answer || sent.value[q.id];
const noteOf = (q: RunQuestion) => {
  if (q.status === 'dismissed' || sent.value[q.id] === '') {
    return 'You left the decision to the agent';
  }

  return q.status === 'closed' ? 'The agent stopped waiting before a reply came' : '';
};
const time = (iso: string) => new Date(iso).toLocaleTimeString([], {
  hour:   '2-digit',
  minute: '2-digit'
});

/** Each agent keeps its colour through the run: the theme's primary with the hue turned by its place in the pipeline. */
function colorOf(q: RunQuestion): Record<string, string> {
  const steps = [...Object.keys(props.run.steps), ...Object.keys(props.run.builtins || {})];

  return { '--agent': `oklch(from var(--primary) l c calc(h + ${ Math.round(steps.indexOf(q.step) * 360 / steps.length) }))` };
}

function resize(px: number): void {
  width.value = Math.round(px);
  localStorage.setItem(WIDTH_KEY, String(width.value));
}

function grab(e: PointerEvent): void {
  (e.currentTarget as HTMLElement).setPointerCapture(e.pointerId);
}

function drag(e: PointerEvent): void {
  if (panel.value && (e.currentTarget as HTMLElement).hasPointerCapture(e.pointerId)) {
    resize(panel.value.getBoundingClientRect().right - e.clientX);
  }
}

async function reply(q: RunQuestion, answer: string): Promise<void> {
  error.value = '';
  sent.value[q.id] = answer;
  try {
    await api.answerQuestion(props.run.id, q.id, answer);
  } catch (e) {
    delete sent.value[q.id];
    error.value = (e as Error).message;
  }
}

async function send(): Promise<void> {
  const q = current.value;
  const text = draft.value.trim();

  if (!q || !text) {
    return;
  }
  draft.value = '';
  await reply(q, text);
  if (error.value) {
    draft.value ||= text;
  }
}
</script>

<template>
  <aside
    ref="panel"
    class="chat"
    :style="{ '--chat-width': `${ width }px` }"
    aria-label="Chat with the agents"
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
          v-if="!questions.length"
          class="hint text-muted"
        >
          When an agent needs to know something, it asks here and waits for your reply.
        </p>
        <template
          v-for="q in questions"
          :key="q.id"
        >
          <div
            class="message"
            :style="colorOf(q)"
            :data-testid="`question-${ q.id }`"
          >
            <span class="avatar"><i :class="`icon-${ icons[q.step] || 'gear' }`" /></span>
            <div class="content">
              <!-- eslint-disable vue/no-v-html -- markdown() escapes the question before adding its tags -->
              <div
                class="bubble"
                :class="{ picked: waiting.length > 1 && q.id === current?.id }"
                @click="picked = q.id"
              >
                <span class="author">{{ titleOf(q) }}</span>
                <div
                  class="text"
                  v-html="markdown(q.question)"
                />
                <ul v-if="q.options?.length">
                  <li
                    v-for="o in q.options"
                    :key="o"
                  >
                    <button
                      type="button"
                      class="option"
                      :disabled="!waiting.includes(q)"
                      @click="reply(q, o)"
                    >
                      {{ o }}
                    </button>
                  </li>
                </ul>
              </div>
              <!-- eslint-enable vue/no-v-html -->
              <span class="time">{{ time(q.askedAt) }}</span>
            </div>
          </div>
          <div
            v-if="answerOf(q)"
            class="message user"
          >
            <span class="avatar"><i class="icon-user" /></span>
            <div class="content">
              <div class="bubble">
                <div class="text plain">
                  {{ answerOf(q) }}
                </div>
              </div>
              <span class="time">{{ time(q.answeredAt || new Date().toISOString()) }}</span>
            </div>
          </div>
          <p
            v-else-if="noteOf(q)"
            class="note text-muted"
          >
            {{ noteOf(q) }}
          </p>
        </template>
      </div>
    </div>

    <div class="console">
      <div
        v-if="error"
        class="banner error"
      >
        <i class="icon-error" /> {{ error }}
      </div>
      <div class="status text-muted">
        <span data-testid="chat-status"><i
          v-if="!current && isLive(run)"
          class="icon-spinner"
        /> {{ status }}</span>
        <button
          v-if="current"
          type="button"
          class="decide"
          data-testid="chat-dismiss"
          @click="reply(current, '')"
        >
          Let the agent decide
        </button>
      </div>
      <form
        class="input"
        @submit.prevent="send"
      >
        <textarea
          v-model="draft"
          rows="1"
          :placeholder="current ? `Reply to ${ titleOf(current) }` : 'No agent is asking anything'"
          :disabled="!current"
          aria-label="Reply"
          data-testid="chat-input"
          @keydown.enter.exact="(e) => { if (!e.isComposing) { e.preventDefault(); send(); } }"
        />
        <button
          type="submit"
          class="btn role-primary send"
          :disabled="!current || !draft.trim()"
          aria-label="Send"
          title="Send"
          data-testid="chat-send"
        >
          <i class="icon-send" />
        </button>
      </form>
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

  .bubble.picked {
    box-shadow: 0 0 0 1px var(--agent);
  }

  .user .bubble {
    border-color: var(--border);
    background: var(--tertiary-hover);
  }

  .author {
    display: block;
    margin-bottom: 4px;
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

  .text :deep(h2) {
    font-size: 16px;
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

  .console {
    display: flex;
    flex-direction: column;
    gap: 8px;
    padding: 0 16px 16px;
  }

  .status {
    display: flex;
    justify-content: space-between;
    gap: 8px;
    font-size: 12px;
  }

  .decide {
    flex-shrink: 0;
    padding: 0;
    border: 0;
    background: none;
    color: var(--link);
    font: inherit;
    cursor: pointer;
  }

  .decide:hover {
    text-decoration: underline;
  }

  .input {
    display: flex;
    align-items: flex-end;
    gap: 8px;
    padding: 8px;
    border: 1px solid var(--input-border);
    border-radius: 8px;
    background: var(--input-bg);
  }

  .input:focus-within {
    border-color: var(--primary);
  }

  textarea {
    flex: 1;
    min-width: 0;
    max-height: 200px;
    padding: 4px;
    border: 0;
    outline: 0;
    resize: none;
    background: none;
    color: var(--input-text);
    font: inherit;
    font-size: 1rem;
    field-sizing: content;
  }

  .btn.send {
    width: 32px;
    min-height: 32px;
    padding: 0;
  }

  .close:focus-visible,
  .option:focus-visible,
  .decide:focus-visible {
    outline: 2px solid var(--primary);
    outline-offset: 1px;
  }
</style>
