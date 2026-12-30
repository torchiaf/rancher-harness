<script setup lang="ts">
import BadgeState from './BadgeState.vue';
import { ago, openQuestions, runLabel, type RunState } from '../api.ts';
import { useNow } from '../composables/useNow.ts';
import { usePointed } from '../composables/usePointed.ts';

defineProps<{ runs: RunState[]; activeId: string | null }>();
defineEmits<{ select: [id: string]; delete: [run: RunState]; rerun: [run: RunState]; clearFinished: [] }>();

const now = useNow();
const { isPointed, pointable } = usePointed();
const isFinished = (r: RunState) => r.status !== 'running' && r.status !== 'pending';
</script>

<template>
  <aside class="side-nav">
    <div class="side-title">
      <i class="icon-history" /> Runs <span class="count">{{ runs.length }}</span>
      <button
        v-if="runs.some(isFinished)"
        type="button"
        class="clear"
        title="Delete all passed, failed and cancelled runs"
        data-testid="clear-finished"
        @click="$emit('clearFinished')"
      >
        <i class="icon-trash" /> Clear finished
      </button>
    </div>
    <p
      v-if="!runs.length"
      class="text-muted empty"
    >
      No runs yet.
    </p>
    <ul>
      <li
        v-for="r in runs"
        :key="r.id"
        :class="{ active: r.id === activeId }"
        tabindex="0"
        :data-testid="`run-${ r.id }`"
        v-on="pointable(r.id)"
        @click="$emit('select', r.id)"
        @keydown.enter.self="$emit('select', r.id)"
      >
        <div class="line">
          <span class="issue"><i :class="r.inputs.issue ? 'icon-github' : 'icon-pipeline'" /> {{ runLabel(r) }}</span>
          <BadgeState
            v-if="openQuestions(r).length"
            state="warning"
            label="Your turn"
            title="An agent asked a question: reply in the chat"
          />
          <BadgeState
            v-else
            :state="r.status"
          />
        </div>
        <div class="meta">
          <span class="meta-text">iteration {{ r.iteration }}/{{ r.limits.maxIterations }}{{ r.reruns?.length ? ` (rerun ${ r.reruns.length })` : "" }} · {{ r.runner }} · {{ ago(r.createdAt, now) }}</span>
          <div
            class="actions"
            :class="{ two: isFinished(r) }"
          >
            <template v-if="r.id === activeId || isPointed(r.id)">
              <button
                v-if="isFinished(r)"
                type="button"
                class="delete rerun"
                title="Rerun – a new run with the same inputs, choosing the agents"
                :aria-label="`Rerun ${ r.id }`"
                :data-testid="`rerun-run-${ r.id }`"
                @click.stop="$emit('rerun', r)"
              >
                <i class="icon-refresh" />
              </button>
              <button
                type="button"
                class="delete"
                :title="isFinished(r) ? 'Delete run' : 'Delete run (still marked running)'"
                :aria-label="`Delete run ${ r.id }`"
                :data-testid="`delete-${ r.id }`"
                @click.stop="$emit('delete', r)"
              >
                <i class="icon-trash" />
              </button>
            </template>
          </div>
        </div>
      </li>
    </ul>
  </aside>
</template>

<style scoped>
  .side-nav {
    position: sticky;
    top: 56px;
    height: calc(100vh - 56px);
    overflow-y: auto;
    padding: 12px 8px;
    background: var(--nav-bg);
    border-right: 1px solid var(--border);
  }

  .side-title {
    display: flex;
    align-items: center;
    gap: 8px;
    padding: 4px 8px 10px;
    color: var(--muted);
    font-size: 12px;
    font-weight: 700;
    letter-spacing: 0.5px;
    text-transform: uppercase;
  }

  .count {
    margin-left: auto;
  }

  .clear {
    display: inline-flex;
    align-items: center;
    gap: 4px;
    padding: 2px 6px;
    border: 0;
    border-radius: var(--border-radius);
    background: none;
    color: var(--muted);
    font: inherit;
    font-size: 11px;
    text-transform: none;
    letter-spacing: 0;
    cursor: pointer;
  }

  .clear:hover {
    color: var(--error);
  }

  .empty {
    padding: 0 8px;
  }

  ul {
    list-style: none;
    margin: 0;
    padding: 0;
    display: flex;
    flex-direction: column;
    gap: 2px;
  }

  li {
    padding: 8px 10px;
    border-left: 3px solid transparent;
    border-radius: var(--border-radius);
    cursor: pointer;
  }

  /* As large as its buttons also without them, so that nothing moves. */
  .actions {
    flex-shrink: 0;
    display: flex;
    gap: 6px;
    width: 24px;
    height: 24px;
  }

  .actions.two {
    width: 54px;
  }

  .delete {
    flex-shrink: 0;
    display: inline-flex;
    align-items: center;
    justify-content: center;
    width: 24px;
    height: 24px;
    padding: 0;
    font-size: 14px;
    line-height: 1;
    border: 0;
    border-radius: var(--border-radius);
    background: transparent;
    color: var(--muted);
    cursor: pointer;
    transition: color 0.15s;
  }

  .delete i {
    display: block;
    line-height: 1;
  }

  .delete:hover {
    color: var(--error);
  }

  .delete.rerun:hover {
    color: var(--primary);
  }

  li:focus-visible,
  .delete:focus-visible {
    outline: 2px solid var(--primary);
    outline-offset: 1px;
  }

  li:hover {
    background: var(--nav-hover);
  }

  li.active {
    background: var(--category-active);
    border-left-color: var(--primary);
  }

  .line {
    display: flex;
    align-items: center;
    justify-content: space-between;
    gap: 8px;
  }

  .issue {
    display: inline-flex;
    align-items: center;
    gap: 6px;
    font-weight: 700;
    overflow: hidden;
    text-overflow: ellipsis;
    white-space: nowrap;
  }

  .meta {
    display: flex;
    align-items: center;
    justify-content: space-between;
    gap: 6px;
    margin-top: 8px;
    color: var(--muted);
    font-size: 12px;
  }

  .meta-text {
    overflow: hidden;
    text-overflow: ellipsis;
    white-space: nowrap;
  }
</style>
