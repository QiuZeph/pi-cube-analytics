<script setup lang="ts">
import { nextTick, ref, watch } from 'vue';
import type { ServiceMode } from '../types/contracts';
import { MOCK_DEBUG_SCENARIOS } from '../lib/suggestions';

const props = defineProps<{
  open: boolean;
  isMock: boolean;
  serviceMode: ServiceMode;
  serviceModeLabel: string;
  sessionIdDisplay: string;
  streaming: boolean;
  onApplyToken: (token: string) => Promise<{ ok: boolean; message: string }>;
  onClearToken: () => string;
  onLogoutOidc: () => Promise<{ ok: boolean; message: string }>;
}>();

const emit = defineEmits<{
  close: [];
  triggerMockScenario: [question: string];
}>();

const closeBtnRef = ref<HTMLButtonElement | null>(null);
const tokenInput = ref('');
const tokenStatus = ref('');
const busy = ref(false);

watch(
  () => props.open,
  (isOpen) => {
    if (isOpen) {
      void nextTick(() => closeBtnRef.value?.focus());
    }
  }
);

async function submitToken() {
  if (busy.value) return;
  const raw = tokenInput.value.trim();
  if (!raw) {
    tokenStatus.value = '请输入非空凭据。';
    return;
  }
  tokenInput.value = '';
  tokenStatus.value = '已应用内存凭据，正在建立会话…';
  busy.value = true;
  try {
    const res = await props.onApplyToken(raw);
    tokenStatus.value = res.message;
    if (res.ok) {
      emit('close');
    }
  } finally {
    busy.value = false;
  }
}

function handleClearToken() {
  tokenInput.value = '';
  tokenStatus.value = props.onClearToken();
}

async function handleLogout() {
  if (busy.value || props.streaming) return;
  busy.value = true;
  try {
    const res = await props.onLogoutOidc();
    tokenStatus.value = res.message;
  } finally {
    busy.value = false;
  }
}

function onBackdropClick(event: MouseEvent) {
  if (event.target === event.currentTarget) {
    emit('close');
  }
}
</script>

<template>
  <div
    v-if="open"
    id="settings-backdrop"
    class="modal-backdrop"
    @click="onBackdropClick"
  >
    <section
      id="settings-modal"
      class="settings-modal"
      role="dialog"
      aria-modal="true"
      aria-labelledby="settings-title"
    >
      <div class="modal-head">
        <h2 id="settings-title" class="modal-title">设置</h2>
        <button
          id="settings-close-btn"
          ref="closeBtnRef"
          type="button"
          class="icon-btn"
          aria-label="关闭设置"
          @click="emit('close')"
        >
          <svg width="15" height="15" viewBox="0 0 16 16" fill="none" aria-hidden="true">
            <path d="M4 4L12 12M12 4L4 12" stroke="currentColor" stroke-width="1.5" stroke-linecap="round" />
          </svg>
        </button>
      </div>

      <div class="modal-body thin-scroll">
        <div class="settings-section">
          <div class="settings-section-title">当前会话</div>
          <div class="settings-kv">
            <span class="settings-k">服务模式</span>
            <span id="settings-mode-text" class="settings-v">{{ serviceModeLabel }}</span>
          </div>
          <div class="settings-kv">
            <span class="settings-k">会话标识</span>
            <span id="settings-session-id" class="settings-v mono-text">{{ sessionIdDisplay }}</span>
          </div>
        </div>

        <div class="settings-section">
          <div class="settings-section-title">登录与访问凭据</div>
          <div class="settings-row">
            <span class="settings-hint">若服务开启登录鉴权，可前往登录页认证后返回刷新。</span>
            <div class="settings-row-actions">
              <a class="btn btn-secondary btn-sm" href="/auth/login" target="_blank" rel="noopener">
                前往登录
              </a>
              <button
                v-if="serviceMode === 'live'"
                id="oidc-logout-btn"
                type="button"
                class="btn btn-ghost btn-sm"
                :disabled="busy || streaming"
                @click="handleLogout"
              >
                退出登录
              </button>
            </div>
          </div>

          <form id="token-form" class="token-form" @submit.prevent="submitToken">
            <label class="sr-only" for="bearer-token-input">临时访问凭据</label>
            <input
              id="bearer-token-input"
              v-model="tokenInput"
              type="password"
              class="text-input"
              autocomplete="off"
              spellcheck="false"
              placeholder="临时 Bearer 凭据（仅存当前页面内存）"
            />
            <button type="submit" class="btn btn-primary btn-sm" :disabled="busy">应用</button>
            <button
              id="token-clear-btn"
              type="button"
              class="btn btn-ghost btn-sm"
              :disabled="busy"
              @click="handleClearToken"
            >
              清除
            </button>
          </form>
          <p v-if="tokenStatus" id="token-status" class="field-hint" aria-live="polite">
            {{ tokenStatus }}
          </p>
        </div>

        <!-- Strictly rendered only when X-Mock: 1 is detected -->
        <div v-if="isMock" id="mock-debug-section" class="settings-section">
          <div class="settings-section-head">
            <span class="settings-section-title">演示调试入口</span>
            <span class="mock-pill mock-pill-xs">Mock 专用</span>
          </div>
          <p class="settings-hint">点击触发对应演示场景（占位数据），用于验证异常与兼容路径。</p>
          <div id="mock-debug-list" class="mock-debug-grid">
            <button
              v-for="item in MOCK_DEBUG_SCENARIOS"
              :key="item.code"
              type="button"
              class="mock-debug-btn"
              :title="item.question"
              :disabled="streaming"
              @click="emit('triggerMockScenario', item.question)"
            >
              <span>{{ item.label }}</span>
              <span class="mock-debug-code">{{ item.code }}</span>
            </button>
          </div>
        </div>
      </div>
    </section>
  </div>
</template>
