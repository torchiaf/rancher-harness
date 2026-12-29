<script setup lang="ts">
import ThemeToggle from './ThemeToggle.vue';
import { homepage } from '../../../package.json';
import type { View } from '../composables/useRoute.ts';

/** `subtitle`: which harness this is, with the page of its configuration; `chat`: the open run's chat, when it has one; `unread`: the messages that came since the user closed it. */
defineProps<{ view: View; subtitle: string; subtitleUrl?: string; chat?: { open: boolean; unread: number } }>();
defineEmits<{ navigate: [view: View]; newRun: []; toggleChat: [] }>();
</script>

<template>
  <header class="header">
    <div class="brand">
      <a
        class="brand-home"
        href="#/runs"
        aria-label="Rancher Harness home"
      >
        <!-- Official Rancher icon (rancher/dashboard shell/assets/images/pl/half-logo.svg) -->
        <img
          class="logo logo-light"
          :src="'assets/rancher-cow-light.svg'"
          alt="Rancher"
        >
        <img
          class="logo logo-dark"
          :src="'assets/rancher-cow-dark.svg'"
          alt="Rancher"
        >
      </a>
      <span class="product">
        <a
          class="product-name"
          :href="homepage"
          target="_blank"
          rel="noopener"
          :title="homepage"
          data-testid="header-title"
        >Rancher Harness</a>
        <a
          v-if="subtitleUrl"
          class="product-sub"
          :href="subtitleUrl"
          target="_blank"
          rel="noopener"
          :title="subtitleUrl"
          data-testid="header-subtitle"
        >{{ subtitle }}</a>
        <span
          v-else
          class="product-sub"
          data-testid="header-subtitle"
        >{{ subtitle }}</span>
      </span>
    </div>

    <nav class="top-nav">
      <button
        :class="{ active: view === 'runs' }"
        @click="$emit('navigate', 'runs')"
      >
        <i class="icon-pipeline" /> <span>Runs</span>
      </button>
      <button
        :class="{ active: view === 'pipeline' }"
        data-testid="nav-pipeline"
        @click="$emit('navigate', 'pipeline')"
      >
        <i class="icon-fork" /> <span>Pipeline</span>
      </button>
      <button
        :class="{ active: view === 'agents' }"
        @click="$emit('navigate', 'agents')"
      >
        <i class="icon-extension" /> <span>Agents</span>
      </button>
      <button
        :class="{ active: view === 'state' }"
        data-testid="nav-state"
        @click="$emit('navigate', 'state')"
      >
        <i class="icon-history" /> <span>State</span>
      </button>
      <button
        :class="{ active: view === 'settings' }"
        data-testid="nav-settings"
        @click="$emit('navigate', 'settings')"
      >
        <i class="icon-gear" /> <span>Settings</span>
      </button>
    </nav>

    <div class="actions">
      <ThemeToggle />
      <button
        v-if="chat"
        type="button"
        class="chat-toggle"
        :class="{ active: chat.open }"
        :aria-pressed="chat.open"
        :aria-label="chat.unread ? `Chat, ${ chat.unread } new` : 'Chat'"
        :title="chat.open ? 'Close the chat' : 'Open the chat of this run'"
        data-testid="chat-toggle"
        @click="$emit('toggleChat')"
      >
        <i class="icon-comment" /> <span class="label">Chat</span>
        <span
          v-if="chat.unread"
          class="unread"
          title="New messages"
        >{{ chat.unread }}</span>
      </button>
      <button
        class="btn role-primary"
        data-testid="new-run"
        @click="$emit('newRun')"
      >
        <i class="icon-plus" /> New run
      </button>
    </div>
  </header>
</template>

<style scoped>
  .header {
    position: sticky;
    top: 0;
    z-index: 10;
    display: flex;
    align-items: center;
    gap: 24px;
    height: 56px;
    padding: 0 16px;
    background: var(--header-bg);
    border-bottom: 1px solid var(--border);
  }

  .brand {
    display: flex;
    align-items: center;
    gap: 12px;
    flex-shrink: 0;
    color: var(--body-text);
    text-decoration: none;
  }

  .brand:hover {
    text-decoration: none;
  }

  .brand-home {
    display: flex;
  }

  .product-name,
  .product-name:hover {
    color: var(--body-text);
    text-decoration: none;
  }

  a.product-sub:hover {
    color: var(--link);
    text-decoration: underline;
  }

  .logo {
    height: 28px;
  }

  .product {
    display: flex;
    flex-direction: column;
    line-height: 1.2;
  }

  .product-name {
    font-family: var(--title-font-family);
    font-size: 18px;
    font-weight: 600;
    white-space: nowrap;
  }

  .product-sub {
    white-space: nowrap;
    color: var(--muted);
    font-size: 12px;
  }

  .top-nav {
    display: flex;
    gap: 4px;
    flex: 1;
    margin-left: 12px;
  }

  .top-nav button {
    display: inline-flex;
    align-items: center;
    gap: 8px;
    height: 36px;
    padding: 0 12px;
    border: 0;
    border-radius: var(--border-radius);
    background: transparent;
    color: var(--body-text);
    font: inherit;
    cursor: pointer;
  }

  .top-nav button:hover {
    background: var(--nav-hover);
  }

  .top-nav button.active {
    background: var(--category-active);
    color: var(--non-primary-text);
    font-weight: 700;
  }

  .actions {
    display: flex;
    align-items: center;
    gap: 12px;
  }

  .chat-toggle {
    position: relative;
    display: inline-flex;
    align-items: center;
    gap: 6px;
    padding: 6px 10px;
    border: 1px solid var(--border);
    border-radius: var(--border-radius);
    background: transparent;
    color: var(--muted);
    font: inherit;
    font-size: 12px;
    cursor: pointer;
  }

  .chat-toggle:hover {
    background: var(--nav-hover);
    color: var(--body-text);
  }

  .chat-toggle.active {
    background: var(--tertiary);
    color: var(--on-tertiary);
    font-weight: 700;
  }

  .chat-toggle:focus-visible {
    outline: 2px solid var(--primary);
    outline-offset: 1px;
  }

  .unread {
    position: absolute;
    top: -7px;
    right: -7px;
    min-width: 16px;
    padding: 0 4px;
    border-radius: 8px;
    background: var(--primary);
    color: var(--primary-text);
    font-size: 11px;
    font-weight: 700;
    line-height: 16px;
    text-align: center;
  }

  @media (width <= 1100px) {
    .product-sub,
    .chat-toggle .label,
    .actions :deep(.theme-toggle span) {
      display: none;
    }

    .header {
      gap: 12px;
    }
  }

  @media (width <= 800px) {
    .product-name,
    .top-nav button span {
      display: none;
    }
  }
</style>
