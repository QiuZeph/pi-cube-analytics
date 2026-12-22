<script setup lang="ts">
import { computed, nextTick, ref, watch } from 'vue';
import type { ServiceMode } from '../types/contracts';
import { MAX_QUESTION_CHARS, measureQuestionPayload } from '../lib/sse';
import { getScopeCaption } from '../lib/suggestions';

const props = defineProps<{
  modelValue: string;
  streaming: boolean;
  isMock: boolean;
  serviceMode: ServiceMode;
  inputError: string;
}>();

const emit = defineEmits<{
  'update:modelValue': [value: string];
  submit: [question: string];
  cancel: [];
  clearError: [];
}>();

const textareaRef = ref<HTMLTextAreaElement | null>(null);
const imeComposing = ref(false);

const metrics = computed(() => measureQuestionPayload(props.modelValue));
const showCounter = computed(
  () => metrics.value.over || metrics.value.trimmed.length >= 200 || metrics.value.byteLength > 4096
);
const counterText = computed(() => {
  const { trimmed, byteLength, over } = metrics.value;
  return byteLength > 4096 || over
    ? `${trimmed.length} / ${MAX_QUESTION_CHARS} (${byteLength}B)`
    : `${trimmed.length} / ${MAX_QUESTION_CHARS}`;
});

const sendDisabled = computed(() => props.streaming || metrics.value.trimmed.length === 0);
const scopeCaption = computed(() => getScopeCaption(props.serviceMode));

function autoResize() {
  const el = textareaRef.value;
  if (!el) return;
  el.style.height = 'auto';
  const nextHeight = Math.min(168, Math.max(48, el.scrollHeight));
  el.style.height = `${nextHeight}px`;
}

watch(
  () => props.modelValue,
  () => {
    if (!metrics.value.over && props.inputError) {
      emit('clearError');
    }
    void nextTick(autoResize);
  }
);

function onInput(event: Event) {
  const target = event.target as HTMLTextAreaElement;
  emit('update:modelValue', target.value);
}

function onKeydown(event: KeyboardEvent) {
  if (
    event.key === 'Enter' &&
    !event.shiftKey &&
    !event.isComposing &&
    !imeComposing.value &&
    event.keyCode !== 229
  ) {
    event.preventDefault();
    if (!props.streaming) {
      emit('submit', props.modelValue);
    }
  }
}

function onSubmit() {
  if (!props.streaming) {
    emit('submit', props.modelValue);
  }
}

function focusEnd() {
  const el = textareaRef.value;
  if (!el) return;
  el.focus();
  const len = el.value.length;
  el.setSelectionRange(len, len);
  autoResize();
}

defineExpose({ focusEnd });
</script>

<template>
  <section class="composer-wrap" aria-label="提问输入框">
    <form id="ask-form" class="composer-box" novalidate @submit.prevent="onSubmit">
      <label class="sr-only" for="question-input">输入你想分析的数据问题</label>
      <textarea
        id="question-input"
        ref="textareaRef"
        class="question-input"
        rows="2"
        :value="modelValue"
        :readonly="streaming"
        placeholder="输入问题，例如：查询上月总销售额、按月查看销售额趋势…"
        @input="onInput"
        @compositionstart="imeComposing = true"
        @compositionend="imeComposing = false"
        @keydown="onKeydown"
      />
      <div class="composer-bar">
        <div class="composer-scope">
          <svg class="scope-icon" width="14" height="14" viewBox="0 0 16 16" fill="none" aria-hidden="true">
            <ellipse cx="8" cy="4.2" rx="5.2" ry="2" stroke="currentColor" stroke-width="1.3" />
            <path d="M2.8 4.2V8C2.8 9.1 5.1 10 8 10C10.9 10 13.2 9.1 13.2 8V4.2" stroke="currentColor" stroke-width="1.3" />
            <path d="M2.8 8V11.8C2.8 12.9 5.1 13.8 8 13.8C10.9 13.8 13.2 12.9 13.2 11.8V8" stroke="currentColor" stroke-width="1.3" />
          </svg>
          <span class="scope-text">{{ scopeCaption }}</span>
          <span
            v-if="isMock"
            id="composer-mock-tag"
            class="mock-pill mock-pill-xs"
            title="本地 Mock 占位演示数据，非真实业务查询结果"
          >
            Mock
          </span>
        </div>

        <div class="composer-actions">
          <span
            v-if="showCounter"
            id="input-counter"
            class="input-counter"
            :data-over="String(metrics.over)"
          >
            {{ counterText }}
          </span>

          <button
            v-if="streaming"
            id="cancel-btn"
            type="button"
            class="send-icon-btn is-stop"
            aria-label="停止查询"
            title="停止查询"
            @click="emit('cancel')"
          >
            <svg width="13" height="13" viewBox="0 0 14 14" fill="none" aria-hidden="true">
              <rect x="2.5" y="2.5" width="9" height="9" rx="1.8" fill="currentColor" />
            </svg>
          </button>

          <button
            v-else
            id="send-btn"
            type="submit"
            class="send-icon-btn"
            aria-label="发送问题"
            title="发送 (Enter)"
            :disabled="sendDisabled"
          >
            <svg width="16" height="16" viewBox="0 0 16 16" fill="none" aria-hidden="true">
              <path
                d="M8 12.5V3.5M8 3.5L4.2 7.3M8 3.5L11.8 7.3"
                stroke="currentColor"
                stroke-width="1.8"
                stroke-linecap="round"
                stroke-linejoin="round"
              />
            </svg>
          </button>
        </div>
      </div>
    </form>

    <p v-if="inputError" id="input-error" class="input-error" role="alert">
      {{ inputError }}
    </p>
  </section>
</template>
