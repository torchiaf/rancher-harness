<script setup lang="ts">
import { computed, nextTick, reactive, ref } from 'vue';
import ContextTag from './ContextTag.vue';
import { formatSize, pastedFiles, withFiles, type AttachmentDraft } from '../attachments.ts';

export interface ChatAgent { id: string; title: string; icon: string }
export interface ChatDraft { text: string; agent: string; files: AttachmentDraft[] }

/**
 * Where the user writes in the chat: the message, at most one agent tag and the attached files. `waiting`: the agent
 * that waits for the user's reply; its tag is then fixed, and everything written goes to it. `replying`: the reply to the last
 * message is not there yet: Stop is in the place of Send, and nothing can be sent before.
 */
const props = defineProps<{ agents: ChatAgent[]; waiting?: string; replying?: boolean; send:(draft: ChatDraft) => Promise<void> }>();
const emit = defineEmits<{ stop: [] }>();

const blank = (): ChatDraft => ({
  text:  '',
  agent: '',
  files: []
});
// Two drafts, so a question that arrives while the user writes to someone else does not get that text as its answer.
const message = reactive(blank());
const answer = reactive(blank());
const draft = computed(() => (props.waiting ? answer : message));
const tag = computed(() => props.waiting || message.agent);

const input = ref<HTMLTextAreaElement | null>(null);
const picker = ref<HTMLInputElement | null>(null);
const error = ref('');
const busy = ref(false);
const menuOpen = ref(false);

// Autocomplete of `#agent`: what is typed after the `#` before the caret, null when there is none.
const query = ref<string | null>(null);
const active = ref(0);
const matches = computed(() => {
  const q = query.value?.toLowerCase();

  return q === undefined || props.waiting ? [] : props.agents.filter((a) => [a.id, ...a.id.split('-'), a.title.toLowerCase()].some((s) => s.startsWith(q)));
});

const placeholder = computed(() => {
  if (props.waiting) {
    return `Reply to ${ props.waiting }`;
  }

  return message.agent ? `Write to ${ message.agent }` : 'Ask the harness, or type # for an agent';
});

function beforeCaret(): string {
  return draft.value.text.slice(0, input.value?.selectionStart ?? draft.value.text.length);
}

function onInput(): void {
  const before = beforeCaret();
  const typed = before.match(/(?:^|\s)#([\w-]*)$/);
  // The whole id typed by hand, then a space.
  const whole = before.match(/(?:^|\s)#([\w-]+)\s$/)?.[1];

  query.value = typed ? typed[1] : null;
  active.value = 0;
  if (whole && !props.waiting && props.agents.some((a) => a.id === whole)) {
    pick(whole);
  }
}

/** Tags the agent – a message has one, so it replaces the earlier tag – and removes the `#…` typed for it. */
function pick(id: string): void {
  const before = beforeCaret();
  const kept = before.replace(/#[\w-]*\s?$/, '');

  message.agent = id;
  message.text = kept + message.text.slice(before.length);
  query.value = null;
  void focus(kept.length);
}

async function focus(caret?: number): Promise<void> {
  await nextTick();
  input.value?.focus({ preventScroll: true });
  if (caret !== undefined) {
    input.value?.setSelectionRange(caret, caret);
  }
}

defineExpose({ focus: () => focus() });

/** "+" → Tag an agent: the same as typing `#`. */
async function startTag(): Promise<void> {
  menuOpen.value = false;
  const before = beforeCaret();
  const typed = `${ before }${ !before || /\s$/.test(before) ? '' : ' ' }#`;

  message.text = typed + message.text.slice(before.length);
  await focus(typed.length);
  onInput();
}

function onKeydown(e: KeyboardEvent): void {
  if (matches.value.length) {
    const step = {
      ArrowDown: 1,
      ArrowUp:   -1
    }[e.key];

    if (step) {
      e.preventDefault();
      active.value = (active.value + step + matches.value.length) % matches.value.length;
      document.getElementById(`chat-agent-${ matches.value[active.value].id }`)?.scrollIntoView({ block: 'nearest' });

      return;
    }
    if ((e.key === 'Enter' && !e.shiftKey) || e.key === 'Tab') {
      e.preventDefault();
      pick(matches.value[active.value].id);

      return;
    }
    if (e.key === 'Escape') {
      query.value = null;

      return;
    }
  }
  if (e.key === 'Enter' && !e.shiftKey && !e.isComposing) {
    e.preventDefault();
    void submit();
  }
}

async function addFiles(files: File[]): Promise<void> {
  const target = draft.value;
  const added = await withFiles(target.files, files);

  target.files = added.files;
  error.value = added.error;
  void focus();
}

async function onPaste(e: ClipboardEvent): Promise<void> {
  const files = pastedFiles(e);

  if (files.length) {
    await addFiles(files);
  }
}

async function onPick(e: Event): Promise<void> {
  const el = e.target as HTMLInputElement;
  const files = Array.from(el.files || []);

  el.value = '';
  await addFiles(files);
}

async function submit(): Promise<void> {
  const target = draft.value;
  const text = target.text.trim();

  if (!text || busy.value || props.replying) {
    return;
  }
  busy.value = true;
  error.value = '';
  try {
    await props.send({
      text,
      agent: tag.value,
      files: target.files
    });
    Object.assign(target, blank());
  } catch (e) {
    error.value = (e as Error).message;
  } finally {
    busy.value = false;
  }
  void focus();
}

function closeMenus(e: FocusEvent): void {
  if (!(e.currentTarget as HTMLElement).contains(e.relatedTarget as Node | null)) {
    menuOpen.value = false;
    query.value = null;
  }
}
</script>

<template>
  <form
    class="console"
    @submit.prevent="submit"
    @focusout="closeMenus"
    @keydown.esc="menuOpen = false"
  >
    <div
      v-if="error"
      class="banner error"
      role="alert"
    >
      <i class="icon-error" /> {{ error }}
    </div>

    <ul
      v-if="matches.length"
      id="chat-agents"
      class="menu"
      role="listbox"
      aria-label="Agents"
      data-testid="chat-agents"
    >
      <li
        v-for="(a, i) in matches"
        :id="`chat-agent-${ a.id }`"
        :key="a.id"
        role="option"
        :aria-selected="i === active"
        :class="{ active: i === active }"
        :data-testid="`chat-agent-${ a.id }`"
        @mousedown.prevent="pick(a.id)"
        @mousemove="active = i"
      >
        <i :class="`icon-${ a.icon }`" /> <b>{{ a.id }}</b> <span class="text-muted">{{ a.title }}</span>
      </li>
    </ul>

    <div class="input">
      <div
        v-if="tag || draft.files.length"
        class="tags"
      >
        <ContextTag
          v-if="tag"
          type="agent"
          :label="tag"
          :locked="!!waiting"
          :title="waiting ? `${ waiting } is waiting for your reply` : `Only ${ tag } gets this message and replies`"
          :removable="!waiting"
          @remove="message.agent = ''; focus()"
        />
        <ContextTag
          v-for="(f, i) in draft.files"
          :key="`${ i }-${ f.name }`"
          type="file"
          :label="f.name"
          :title="`${ f.name } (${ formatSize(f.size) })`"
          removable
          @remove="draft.files.splice(i, 1); focus()"
        />
      </div>
      <textarea
        ref="input"
        v-model="draft.text"
        rows="1"
        :placeholder="placeholder"
        aria-label="Message"
        aria-autocomplete="list"
        :aria-controls="matches.length ? 'chat-agents' : undefined"
        :aria-activedescendant="matches.length ? `chat-agent-${ matches[active].id }` : undefined"
        data-testid="chat-input"
        @input="onInput"
        @keydown="onKeydown"
        @paste="onPaste"
      />
      <div class="actions">
        <div class="add">
          <button
            type="button"
            class="plus"
            aria-label="Add context"
            title="Add context"
            aria-haspopup="menu"
            :aria-expanded="menuOpen"
            data-testid="chat-add"
            @click="menuOpen = !menuOpen"
          >
            <i class="icon-plus" />
          </button>
          <ul
            v-if="menuOpen"
            class="menu"
            role="menu"
          >
            <li v-if="!waiting">
              <button
                type="button"
                role="menuitem"
                data-testid="chat-add-agent"
                @click="startTag"
              >
                <i class="icon-tag-alt" /> Tag an agent <kbd>#</kbd>
              </button>
            </li>
            <li>
              <button
                type="button"
                role="menuitem"
                data-testid="chat-add-file"
                @click="menuOpen = false; picker?.click()"
              >
                <i class="icon-upload" /> Upload files
              </button>
            </li>
          </ul>
          <input
            ref="picker"
            type="file"
            multiple
            hidden
            data-testid="chat-files"
            @change="onPick"
          >
        </div>
        <button
          v-if="replying"
          key="stop"
          type="button"
          class="btn send stop"
          aria-label="Stop the reply"
          title="Stop"
          data-testid="chat-stop"
          @click="emit('stop'); focus()"
        >
          <i class="icon-stop" />
        </button>
        <button
          v-else
          key="send"
          type="submit"
          class="btn role-primary send"
          :disabled="!draft.text.trim() || busy"
          aria-label="Send"
          title="Send"
          data-testid="chat-send"
        >
          <i class="icon-send" />
        </button>
      </div>
    </div>
  </form>
</template>

<style scoped>
  .console {
    position: relative;
    display: flex;
    flex-direction: column;
    gap: 8px;
  }

  .input {
    display: flex;
    flex-direction: column;
    gap: 4px;
    padding: 8px;
    border: 1px solid var(--input-border);
    border-radius: 8px;
    background: var(--input-bg);
  }

  .input:focus-within {
    border-color: var(--primary);
  }

  .tags {
    display: flex;
    flex-wrap: wrap;
    gap: 6px;
  }

  textarea {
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

  .actions {
    display: flex;
    align-items: center;
    justify-content: space-between;
  }

  .add {
    position: relative;
  }

  .plus {
    display: grid;
    place-items: center;
    width: 32px;
    height: 32px;
    padding: 0;
    border: 0;
    border-radius: 4px;
    background: none;
    color: var(--primary);
    cursor: pointer;
  }

  .plus:hover,
  .plus[aria-expanded="true"] {
    background: var(--tertiary-hover);
  }

  .plus:focus-visible {
    outline: 2px solid var(--primary);
  }

  .btn.send {
    width: 32px;
    min-height: 32px;
    padding: 0;
  }

  .btn.stop {
    border: 0;
    background: var(--tertiary);
    color: var(--primary);
  }

  .btn.stop:hover {
    background: var(--tertiary-hover);
  }

  .menu {
    position: absolute;
    bottom: calc(100% + 4px);
    left: 0;
    z-index: 2;
    max-height: 260px;
    margin: 0;
    padding: 4px 0;
    overflow-y: auto;
    list-style: none;
    border: 1px solid var(--dropdown-border);
    border-radius: var(--border-radius);
    background: var(--dropdown-bg);
    box-shadow: 0 4px 16px var(--shadow);
  }

  .console > .menu {
    right: 0;
  }

  .console > .menu li,
  .menu button {
    display: flex;
    align-items: center;
    gap: 8px;
    width: 100%;
    padding: 8px 12px;
    border: 0;
    background: none;
    color: var(--body-text);
    font: inherit;
    text-align: left;
    white-space: nowrap;
    cursor: pointer;
  }

  .menu i {
    color: var(--primary);
  }

  .menu li.active,
  .menu button:hover,
  .menu button:focus-visible {
    outline: 0;
    background: var(--dropdown-hover-bg);
    color: var(--body-text);
  }

  kbd {
    margin-left: auto;
    padding: 0 6px;
    border: 1px solid var(--border);
    border-radius: 3px;
    color: var(--muted);
    font: inherit;
    font-size: 12px;
  }
</style>
