<script setup lang="ts">
import type { ResultStep } from '../types/contracts';
import { formatRawValueWithUnit, getStepIdLabel } from '../lib/formatting';

defineProps<{
  steps: ResultStep[];
  unit?: string;
}>();
</script>

<template>
  <details class="meta-disclosure">
    <summary>
      <span class="disclosure-left">{{ `多步执行明细（${steps.length} 步）` }}</span>
      <span class="disclosure-left">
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
      </span>
    </summary>

    <div class="disclosure-body">
      <ol class="steps-list">
        <li v-for="(step, idx) in steps" :key="step.requestId || `${step.id}-${idx}`" class="step-card">
          <div class="step-card-head">
            <span class="step-index">{{ `步骤 ${idx + 1}` }}</span>
            <span v-if="getStepIdLabel(step.id)" class="step-title">{{ getStepIdLabel(step.id) }}</span>
            <span v-if="step.metric">{{ step.metric }} · {{ step.groupBy?.join('、') || '汇总' }} · {{ step.rowCount }} 行</span>
            <span v-if="step.id" class="step-id">{{ step.id }}</span>
          </div>

          <div
            v-if="step.region || (step.value !== undefined && step.value !== null) || step.dependsOn"
            class="step-meta-line"
          >
            <span v-if="step.region">
              {{ `区域：${step.region.label || step.region.id || '—'}` }}
            </span>
            <span v-if="step.value !== undefined && step.value !== null" class="step-value">
              {{ formatRawValueWithUnit(step.value, unit) }}
            </span>
            <span v-if="step.dependsOn">{{ `前置依赖：${step.dependsOn}` }}</span>
          </div>

          <span v-if="step.requestId" class="step-req">{{ `requestId: ${step.requestId}` }}</span>
        </li>
      </ol>
    </div>
  </details>
</template>
