<script setup lang="ts">
import type { SessionStatusKind, TurnRecord } from '../types/contracts';

defineProps<{
  isMock: boolean;
  turns: TurnRecord[];
  activeTurnId: number | null;
  streaming: boolean;
  statusKind: SessionStatusKind;
  statusText: string;
}>();

const emit = defineEmits<{
  collapse: [];
  newSession: [];
  selectTurn: [turnId: number];
  openSettings: [];
}>();
</script>

<template>
  <aside id="left-sidebar" class="left-sidebar" aria-label="会话与设置">
    <div class="sidebar-top">
      <div class="brand">
        <span class="brand-mark" aria-hidden="true">
          <svg width="15" height="15" viewBox="0 0 20 20" fill="none">
            <rect x="2.5" y="2.5" width="6.2" height="6.2" rx="1.6" fill="currentColor" />
            <rect x="11.3" y="2.5" width="6.2" height="6.2" rx="1.6" stroke="currentColor" stroke-width="1.8" />
            <rect x="2.5" y="11.3" width="6.2" height="6.2" rx="1.6" stroke="currentColor" stroke-width="1.8" />
            <path d="M12.2 16.8V14M14.6 16.8V11.8M17 16.8V14.7" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" />
          </svg>
        </span>
        <span class="brand-name">电商问数</span>
        <span
          v-if="isMock"
          id="sidebar-mock-badge"
          class="mock-pill"
          title="当前连接本地 Mock 演示服务，返回数据为占位演示结果"
        >
          Mock
        </span>
      </div>

      <button
        id="sidebar-collapse-btn"
        type="button"
        class="icon-btn"
        aria-label="收起侧栏"
        title="收起侧栏"
        @click="emit('collapse')"
      >
        <svg width="16" height="16" viewBox="0 0 16 16" fill="none" aria-hidden="true">
          <rect x="1.75" y="2.25" width="12.5" height="11.5" rx="2" stroke="currentColor" stroke-width="1.35" />
          <path d="M5.75 2.5V13.5" stroke="currentColor" stroke-width="1.35" />
        </svg>
      </button>
    </div>

    <div class="sidebar-action">
      <button
        id="new-session-btn"
        type="button"
        class="new-chat-btn"
        :disabled="streaming"
        @click="emit('newSession')"
      >
        <svg width="14" height="14" viewBox="0 0 16 16" fill="none" aria-hidden="true">
          <path d="M8 3V13M3 8H13" stroke="currentColor" stroke-width="1.7" stroke-linecap="round" />
        </svg>
        <span>新对话</span>
      </button>
    </div>

    <div class="sidebar-history thin-scroll" aria-label="本会话提问记录">
      <div class="history-head">
        <span class="history-title">本会话问题</span>
        <span v-if="turns.length > 0" id="turn-count-badge" class="history-count">
          {{ turns.length }}
        </span>
      </div>

      <ol v-if="turns.length > 0" id="session-nav-list" class="history-list">
        <li v-for="turn in turns" :key="turn.id">
          <button
            type="button"
            class="history-item-btn"
            :title="turn.question"
            :data-active="String(turn.id === activeTurnId)"
            @click="emit('selectTurn', turn.id)"
          >
            <span class="history-dot" :data-status="turn.status" aria-hidden="true" />
            <span class="history-text">{{ turn.question }}</span>
          </button>
        </li>
      </ol>

      <p v-else id="session-nav-empty" class="history-empty">暂无提问记录</p>
    </div>

    <div class="sidebar-footer">
      <div class="session-status" aria-live="polite">
        <span id="session-status-dot" class="status-dot" :data-state="statusKind" aria-hidden="true" />
        <span id="session-status-text" class="status-text">{{ statusText }}</span>
      </div>

      <button
        id="settings-btn"
        type="button"
        class="sidebar-settings-btn"
        aria-haspopup="dialog"
        aria-controls="settings-modal"
        @click="emit('openSettings')"
      >
        <svg width="15" height="15" viewBox="0 0 16 16" fill="none" aria-hidden="true">
          <circle cx="8" cy="8" r="2.2" stroke="currentColor" stroke-width="1.35" />
          <path
            d="M8 1.8V3.2M8 12.8V14.2M1.8 8H3.2M12.8 8H14.2M3.6 3.6L4.6 4.6M11.4 11.4L12.4 12.4M12.4 3.6L11.4 4.6M4.6 11.4L3.6 12.4"
            stroke="currentColor"
            stroke-width="1.35"
            stroke-linecap="round"
          />
        </svg>
        <span>设置</span>
      </button>
    </div>
  </aside>
</template>
