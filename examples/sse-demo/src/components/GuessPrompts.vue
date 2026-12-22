<script setup lang="ts">
import { computed, ref } from 'vue';
import type { ServiceMode } from '../types/contracts';
import { getSuggestedQuestions, GUESS_BATCH_SIZE } from '../lib/suggestions';

const props = defineProps<{
  serviceMode: ServiceMode;
  disabled: boolean;
}>();

const emit = defineEmits<{
  select: [question: string];
}>();

const batchIndex = ref(0);

const currentItems = computed(() => {
  const list = getSuggestedQuestions(props.serviceMode);
  const totalBatches = Math.max(1, Math.ceil(list.length / GUESS_BATCH_SIZE));
  const start = (batchIndex.value % totalBatches) * GUESS_BATCH_SIZE;
  return list.slice(start, start + GUESS_BATCH_SIZE);
});

function refreshBatch() {
  batchIndex.value += 1;
}
</script>

<template>
  <section id="guess-section" class="guess-section" aria-label="猜你想问">
    <div class="guess-head">
      <span class="guess-label">猜你想问</span>
      <button
        id="guess-refresh-btn"
        type="button"
        class="guess-refresh-btn"
        :disabled="disabled"
        @click="refreshBatch"
      >
        <svg width="13" height="13" viewBox="0 0 16 16" fill="none" aria-hidden="true">
          <path
            d="M13.2 8A5.2 5.2 0 1 1 11.7 4.3M13.2 2.8V5.6H10.4"
            stroke="currentColor"
            stroke-width="1.4"
            stroke-linecap="round"
            stroke-linejoin="round"
          />
        </svg>
        <span>换一批</span>
      </button>
    </div>

    <div id="guess-list" class="guess-list">
      <button
        v-for="question in currentItems"
        :key="question"
        type="button"
        class="guess-item"
        :disabled="disabled"
        @click="emit('select', question)"
      >
        <span class="guess-item-text">{{ question }}</span>
        <svg
          class="guess-item-arrow"
          width="13"
          height="13"
          viewBox="0 0 16 16"
          fill="none"
          aria-hidden="true"
        >
          <path
            d="M3.5 8H12.5M8.5 4L12.5 8L8.5 12"
            stroke="currentColor"
            stroke-width="1.5"
            stroke-linecap="round"
            stroke-linejoin="round"
          />
        </svg>
      </button>
    </div>
  </section>
</template>
