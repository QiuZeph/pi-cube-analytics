<script setup lang="ts">
import type { TimelineStep, TurnStatus } from '../types/contracts';

defineProps<{
  status: TurnStatus;
  open: boolean;
  hidden: boolean;
  label: string;
  degraded: boolean;
  steps: TimelineStep[];
}>();

const emit = defineEmits<{
  toggle: [open: boolean];
}>();

function onToggle(event: Event) {
  const details = event.target as HTMLDetailsElement;
  emit('toggle', details.open);
}
</script>

<template>
  <details
    v-if="!hidden"
    class="progress-disclosure"
    :open="open"
    :data-degraded="degraded ? 'true' : undefined"
    @toggle="onToggle"
  >
    <summary>
      <span class="progress-dot" :data-state="status" />
      <span>{{ label }}</span>
      <svg
        class="chevron-icon"
        width="13"
        height="13"
        viewBox="0 0 16 16"
        fill="none"
        aria-hidden="true"
      >
        <path
          d="M4 6L8 10L12 6"
          stroke="currentColor"
          stroke-width="1.5"
          stroke-linecap="round"
          stroke-linejoin="round"
        />
      </svg>
    </summary>

    <ol class="timeline" aria-label="执行步骤">
      <li v-for="step in steps" :key="step.id" class="timeline-item">
        <span class="timeline-ts">{{ step.timestamp }}</span>
        <span v-if="step.stageLabel" class="stage-badge">{{ step.stageLabel }}</span>
        <span v-if="step.degraded" class="degraded-badge">已降级</span>
        <span>{{ step.message }}</span>
      </li>
    </ol>
  </details>
</template>
