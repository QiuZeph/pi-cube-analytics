<script setup lang="ts">
import { computed, ref } from 'vue';
import type { ErrorEvent } from '../types/contracts';
import { shouldShowRetryForError } from '../lib/sse';
import { copyToClipboard, getStepIdLabel } from '../lib/formatting';

const props = defineProps<{
  error: ErrorEvent;
  streaming: boolean;
}>();

const emit = defineEmits<{
  retry: [];
}>();

const copyState = ref<'idle' | 'copied' | 'failed'>('idle');

const code = computed(() =>
  typeof props.error.code === 'string' && props.error.code ? props.error.code : 'UNKNOWN_ERROR'
);
const isCancelled = computed(() => code.value === 'CANCELLED');
const canRetry = computed(() => shouldShowRetryForError(props.error));

const debugChips = computed(() => {
  const parts = [code.value];
  if (typeof props.error.stage === 'string' && props.error.stage) {
    parts.push(`stage=${props.error.stage}`);
  }
  if (typeof props.error.cause === 'string' && props.error.cause) {
    parts.push(`cause=${props.error.cause}`);
  }
  if (props.error.incomplete === true) {
    parts.push('incomplete=true');
  }
  if (props.error.degraded === true) {
    parts.push('degraded=true');
  }
  return parts;
});

async function handleCopyAuditRequestId() {
  const reqId = props.error.audit?.requestId;
  if (!reqId) return;
  const ok = await copyToClipboard(reqId);
  copyState.value = ok ? 'copied' : 'failed';
  setTimeout(() => {
    copyState.value = 'idle';
  }, 1500);
}
</script>

<template>
  <div
    class="outcome-alert"
    role="alert"
    :data-tone="isCancelled ? 'neutral' : undefined"
  >
    <div class="error-main-row">
      <span>{{ error.message || '本次分析未能完成。' }}</span>
      <button
        v-if="canRetry"
        type="button"
        class="btn btn-secondary btn-sm"
        :disabled="streaming"
        @click="emit('retry')"
      >
        重试
      </button>
    </div>

    <div class="error-debug">
      <span v-for="chip in debugChips" :key="chip" class="debug-chip">{{ chip }}</span>
    </div>

    <!-- Safe Audit Receipt (emitted on interrupted/aborted turns after a verified query) -->
    <details v-if="error.audit" class="audit-disclosure">
      <summary>
        <span>已执行查询审计回执</span>
        <span class="audit-summary-id mono-text">{{ error.audit.requestId }}</span>
      </summary>
      <div class="audit-body">
        <div class="request-id-row">
          <span class="request-id-value">{{ error.audit.requestId }}</span>
          <button type="button" class="copy-btn" @click="handleCopyAuditRequestId">
            {{ copyState === 'copied' ? '已复制' : copyState === 'failed' ? '复制失败' : '复制' }}
          </button>
        </div>

        <div class="audit-meta-row">
          <span class="audit-meta-label">目录版本</span>
          <span class="mono-text">{{ error.audit.catalogVersion }}</span>
        </div>

        <ol
          v-if="Array.isArray(error.audit.steps) && error.audit.steps.length > 0"
          class="audit-steps-list"
        >
          <li v-for="(step, idx) in error.audit.steps" :key="`${step.id}-${idx}`" class="audit-step-item">
            <span class="step-index">{{ `步骤 ${idx + 1}` }}</span>
            <span v-if="getStepIdLabel(step.id)">{{ getStepIdLabel(step.id) }}</span>
            <span class="mono-text">{{ step.id }}</span>
            <span v-if="step.dependsOn">{{ `依赖 ${step.dependsOn}` }}</span>
            <span class="step-req">{{ step.requestId }}</span>
          </li>
        </ol>
      </div>
    </details>
  </div>
</template>
