<script setup lang="ts">
import { nextTick, onBeforeUnmount, onMounted, ref } from 'vue';
import { useAnalyticsSession } from './composables/useAnalyticsSession';
import AppSidebar from './components/AppSidebar.vue';
import NoticeBanner from './components/NoticeBanner.vue';
import ComposerBox from './components/ComposerBox.vue';
import GuessPrompts from './components/GuessPrompts.vue';
import TurnItem from './components/TurnItem.vue';
import SettingsModal from './components/SettingsModal.vue';

const props = withDefaults(
  defineProps<{
    fetchImpl?: typeof fetch;
    cancelRetryDelayMs?: number;
    autoBootstrap?: boolean;
  }>(),
  {
    fetchImpl: undefined,
    cancelRetryDelayMs: undefined,
    autoBootstrap: true,
  }
);

const NARROW_BREAKPOINT = 860;

const isNarrow = ref(typeof window !== 'undefined' ? window.innerWidth <= NARROW_BREAKPOINT : false);
const sidebarOpen = ref(!isNarrow.value);
const settingsOpen = ref(false);
const draftQuestion = ref('');

const feedScrollRef = ref<HTMLElement | null>(null);
const composerRef = ref<InstanceType<typeof ComposerBox> | null>(null);
const turnElementMap = new Map<number, HTMLElement>();

function isFeedNearBottom(): boolean {
  const scroller = feedScrollRef.value;
  if (!scroller) return true;
  return scroller.scrollHeight - scroller.scrollTop - scroller.clientHeight < 140;
}

function scrollFeedToBottom(force = false) {
  // Measure before Vue inserts a tall chart, while the reader is still at the bottom.
  if (!force && !isFeedNearBottom()) return;
  void nextTick(() => {
    const scroller = feedScrollRef.value;
    if (!scroller) return;
    if (typeof scroller.scrollTo === 'function') {
      scroller.scrollTo({
        top: scroller.scrollHeight,
        behavior: 'auto',
      });
    } else {
      scroller.scrollTop = scroller.scrollHeight;
    }
  });
}

const session = useAnalyticsSession({
  fetchImpl: props.fetchImpl,
  cancelRetryDelayMs: props.cancelRetryDelayMs,
  onRequireAuth: () => {
    settingsOpen.value = true;
  },
  onScrollFeed: scrollFeedToBottom,
});

function setTurnEl(turnId: number, el: unknown) {
  const dom =
    el instanceof HTMLElement
      ? el
      : el && typeof el === 'object' && '$el' in el && (el as { $el: unknown }).$el instanceof HTMLElement
        ? (el as { $el: HTMLElement }).$el
        : null;
  if (dom) {
    turnElementMap.set(turnId, dom);
  } else {
    turnElementMap.delete(turnId);
  }
}

async function handleSubmitQuestion(rawText: string) {
  if (session.streaming.value) return;
  const trimmed = rawText.trim();
  const clearDraftAfter = rawText === draftQuestion.value;
  const accepted = await session.submitQuestion(rawText);
  if (accepted && (clearDraftAfter || trimmed === draftQuestion.value.trim())) {
    draftQuestion.value = '';
  }
  await nextTick();
  composerRef.value?.focusEnd();
}

async function handleChoice(turnId: number, key: string, reply: string) {
  await session.pickClarificationOption(turnId, key, reply);
  await nextTick();
  composerRef.value?.focusEnd();
}

function handleFillQuestion(text: string) {
  if (session.streaming.value) return;
  draftQuestion.value = text;
  void nextTick(() => composerRef.value?.focusEnd());
}

function handleFocusInput() {
  void nextTick(() => composerRef.value?.focusEnd());
}

function handleSelectTurn(turnId: number) {
  session.flashTurn(turnId);
  const target = turnElementMap.get(turnId);
  if (target && typeof target.scrollIntoView === 'function') {
    target.scrollIntoView({ behavior: 'smooth', block: 'start' });
  }
  if (isNarrow.value) {
    sidebarOpen.value = false;
  }
}

async function handleNewSession() {
  await session.resetConversation();
  if (feedScrollRef.value) {
    feedScrollRef.value.scrollTop = 0;
  }
  if (isNarrow.value) {
    sidebarOpen.value = false;
  }
  await nextTick();
  composerRef.value?.focusEnd();
}

function handleTriggerMockScenario(question: string) {
  if (session.streaming.value) return;
  settingsOpen.value = false;
  if (isNarrow.value) {
    sidebarOpen.value = false;
  }
  void handleSubmitQuestion(question);
}

function handleResize() {
  isNarrow.value = window.innerWidth <= NARROW_BREAKPOINT;
}

function handleGlobalKeydown(event: KeyboardEvent) {
  if (event.key !== 'Escape') return;
  if (settingsOpen.value) {
    settingsOpen.value = false;
  } else if (isNarrow.value && sidebarOpen.value) {
    sidebarOpen.value = false;
  }
}

onMounted(() => {
  window.addEventListener('resize', handleResize);
  document.addEventListener('keydown', handleGlobalKeydown);
  if (props.autoBootstrap) {
    void session.bootstrap();
  }
});

onBeforeUnmount(() => {
  window.removeEventListener('resize', handleResize);
  document.removeEventListener('keydown', handleGlobalKeydown);
});
</script>

<template>
  <div id="app-shell" class="app-shell" :data-sidebar-open="String(sidebarOpen)">
    <div
      v-if="isNarrow && sidebarOpen"
      id="sidebar-backdrop"
      class="sidebar-backdrop"
      @click="sidebarOpen = false"
    />

    <AppSidebar
      :is-mock="session.isMock.value"
      :turns="session.turns.value"
      :active-turn-id="session.activeTurnId.value"
      :streaming="session.streaming.value"
      :status-kind="session.statusKind.value"
      :status-text="session.statusText.value"
      @collapse="sidebarOpen = false"
      @new-session="handleNewSession"
      @select-turn="handleSelectTurn"
      @open-settings="settingsOpen = true"
    />

    <main
      id="main-stage"
      class="main-stage"
      :data-empty="String(session.isEmpty.value)"
      aria-label="智能问数主区域"
    >
      <!-- Minimal Floating Controls (shown only when sidebar is collapsed or on narrow screens) -->
      <div id="floating-controls" class="floating-controls">
        <button
          id="sidebar-expand-btn"
          type="button"
          class="icon-btn floating-toggle-btn"
          aria-label="展开侧栏"
          title="展开侧栏"
          @click="sidebarOpen = true"
        >
          <svg width="16" height="16" viewBox="0 0 16 16" fill="none" aria-hidden="true">
            <rect x="1.75" y="2.25" width="12.5" height="11.5" rx="2" stroke="currentColor" stroke-width="1.35" />
            <path d="M5.75 2.5V13.5" stroke="currentColor" stroke-width="1.35" />
          </svg>
        </button>
        <span
          v-if="session.isMock.value"
          id="floating-mock-badge"
          class="mock-pill"
          title="演示模式 · 预置数据，结果仅用于展示"
        >
          演示数据
        </span>
      </div>

      <NoticeBanner :notice="session.notice.value" @close="session.clearNotice()" />

      <!-- Conversation Feed (visible after first question) -->
      <div ref="feedScrollRef" id="feed-scroll" class="feed-scroll thin-scroll">
        <div class="feed-inner">
          <section id="turn-list" class="turn-list" aria-label="对话记录" aria-live="polite">
            <TurnItem
              v-for="turn in session.turns.value"
              :key="turn.id"
              :ref="(el) => setTurnEl(turn.id, el)"
              :turn="turn"
              :latest="turn === session.turns.value.at(-1)"
              :service-mode="session.serviceMode.value"
              :streaming="session.streaming.value"
              @toggle-progress="turn.progressOpen = $event"
              @fill-question="handleFillQuestion"
              @pick-clarification="(key, reply) => handleChoice(turn.id, key, reply)"
              @focus-input="handleFocusInput"
              @retry="handleSubmitQuestion"
            />
          </section>
        </div>
      </div>

      <!-- Center-to-Bottom Stage Container (single shared ComposerBox instance!) -->
      <div class="stage-composer-area">
        <div v-if="session.isEmpty.value" id="empty-header" class="empty-header">
          <h1 class="empty-title">今天想分析什么数据？</h1>
        </div>

        <ComposerBox
          ref="composerRef"
          v-model="draftQuestion"
          :streaming="session.streaming.value"
          :is-mock="session.isMock.value"
          :service-mode="session.serviceMode.value"
          :input-error="session.inputError.value"
          @submit="handleSubmitQuestion"
          @cancel="session.cancelActiveTurn()"
          @clear-error="session.clearInputError()"
        />

        <!-- Single "Guess You Want to Ask" group (only shown on initial empty screen) -->
        <GuessPrompts
          v-if="session.isEmpty.value"
          :service-mode="session.serviceMode.value"
          :disabled="session.streaming.value"
          @select="handleSubmitQuestion"
        />
      </div>
    </main>

    <SettingsModal
      :open="settingsOpen"
      :is-mock="session.isMock.value"
      :service-mode="session.serviceMode.value"
      :service-mode-label="session.serviceModeLabel.value"
      :session-id-display="session.sessionIdDisplay.value"
      :streaming="session.streaming.value"
      :on-apply-token="session.applyBearerToken"
      :on-clear-token="session.clearBearerToken"
      :on-logout-oidc="session.logoutOidc"
      @close="settingsOpen = false"
      @trigger-mock-scenario="handleTriggerMockScenario"
    />
  </div>
</template>
