<script setup lang="ts">
import { computed } from 'vue';
import type { ClarificationEvent } from '../types/contracts';
import { formatScopeChips, getClarificationFieldLabel } from '../lib/formatting';

const props = defineProps<{
  clarification: ClarificationEvent;
  pickedKey: string | null;
  streaming: boolean;
}>();

const emit = defineEmits<{
  pick: [optionKey: string, replyText: string];
  focusInput: [];
}>();

const fieldLabel = computed(() => getClarificationFieldLabel(props.clarification.field));
const scopeChips = computed(() => formatScopeChips(props.clarification.scope));

const normalizedOptions = computed(() => {
  const raw = Array.isArray(props.clarification.options) ? props.clarification.options : [];
  const source =
    raw.length === 0 && props.clarification.field === 'query'
      ? [{ id: 'confirm', label: '确认执行' }]
      : raw;

  return source
    .map((opt, idx) => {
      const displayLabel =
        (opt && typeof opt.label === 'string' && opt.label.trim()) ||
        (opt && typeof opt.title === 'string' && opt.title.trim()) ||
        (opt && opt.id !== undefined ? String(opt.id) : '');
      const id = opt && opt.id !== undefined ? String(opt.id) : '';
      const key = `${id || displayLabel}-${idx}`;
      const showSubId =
        Boolean(id) &&
        id !== displayLabel &&
        (props.clarification.field === 'product' || props.clarification.field === 'catalog');
      return { key, id, displayLabel, showSubId };
    })
    .filter((item) => Boolean(item.displayLabel));
});

const emptyOptionHint = computed(() => {
  if (normalizedOptions.value.length > 0) return '';
  if (props.clarification.field === 'time') {
    return '请在下方输入框补充时间范围，例如：2026-10 或 2026-10-01 至 2026-10-31。';
  }
  return '请在下方输入框直接回复需要补充的条件。';
});
</script>

<template>
  <div class="clarification-box">
    <div class="clarification-head">
      <span v-if="fieldLabel" class="clarification-field">{{ fieldLabel }}</span>
      <p class="clarification-msg">{{ clarification.message || '请选择后续操作。' }}</p>
    </div>

    <div v-if="scopeChips.length > 0" class="error-debug">
      <span v-for="chip in scopeChips" :key="chip" class="debug-chip">{{ chip }}</span>
    </div>

    <div v-if="normalizedOptions.length > 0" class="clarification-options">
      <button
        v-for="opt in normalizedOptions"
        :key="opt.key"
        type="button"
        class="option-btn"
        :data-picked="pickedKey === opt.key ? 'true' : undefined"
        :disabled="streaming || pickedKey !== null"
        @click="emit('pick', opt.key, opt.displayLabel)"
      >
        <span>{{ opt.displayLabel }}</span>
        <span v-if="opt.showSubId" class="option-sub-id">{{ opt.id }}</span>
      </button>
    </div>

    <div v-else class="clarification-input-hint">
      <span>{{ emptyOptionHint }}</span>
      <button
        type="button"
        class="btn btn-secondary btn-sm"
        :disabled="streaming"
        @click="emit('focusInput')"
      >
        去输入
      </button>
    </div>
  </div>
</template>
