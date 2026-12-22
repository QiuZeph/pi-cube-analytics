<script setup lang="ts">
import type { GlobalNotice } from '../types/contracts';

defineProps<{
  notice: GlobalNotice | null;
}>();

const emit = defineEmits<{
  close: [];
}>();
</script>

<template>
  <div
    v-if="notice"
    id="notice-banner"
    class="notice-banner"
    :data-tone="notice.tone"
    role="status"
    aria-live="polite"
  >
    <span id="notice-text" class="notice-text">{{ notice.text }}</span>

    <div v-if="notice.actions.length > 0" id="notice-actions" class="notice-actions">
      <button
        v-for="(act, idx) in notice.actions"
        :key="idx"
        type="button"
        class="btn btn-sm"
        :class="
          act.variant === 'primary'
            ? 'btn-primary'
            : act.variant === 'ghost'
              ? 'btn-ghost'
              : 'btn-secondary'
        "
        @click="act.onClick()"
      >
        {{ act.label }}
      </button>
    </div>

    <button
      id="notice-close-btn"
      type="button"
      class="notice-close"
      aria-label="关闭提示"
      @click="emit('close')"
    >
      <svg width="14" height="14" viewBox="0 0 16 16" fill="none" aria-hidden="true">
        <path d="M4.5 4.5L11.5 11.5M11.5 4.5L4.5 11.5" stroke="currentColor" stroke-width="1.5" stroke-linecap="round" />
      </svg>
    </button>
  </div>
</template>
