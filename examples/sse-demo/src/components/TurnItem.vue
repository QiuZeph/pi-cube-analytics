<script setup lang="ts">
import type { ServiceMode, TurnRecord } from '../types/contracts';
import ProgressDisclosure from './ProgressDisclosure.vue';
import ResultView from './ResultView.vue';
import ClarificationCard from './ClarificationCard.vue';
import ErrorCard from './ErrorCard.vue';

defineProps<{
  turn: TurnRecord;
  latest: boolean;
  serviceMode: ServiceMode;
  streaming: boolean;
}>();

const emit = defineEmits<{
  toggleProgress: [open: boolean];
  fillQuestion: [question: string];
  pickClarification: [optionKey: string, replyText: string];
  focusInput: [];
  retry: [question: string];
}>();
</script>

<template>
  <article
    class="chat-turn"
    :data-turn-id="String(turn.id)"
    :data-flash="turn.flashing ? 'true' : undefined"
  >
    <div class="user-row">
      <div class="user-bubble">{{ turn.question }}</div>
    </div>

    <div class="assistant-row">
      <div class="assistant-avatar" aria-hidden="true">
        <svg width="14" height="14" viewBox="0 0 20 20" fill="none">
          <rect x="2.5" y="2.5" width="6.2" height="6.2" rx="1.6" fill="currentColor" />
          <rect x="11.3" y="2.5" width="6.2" height="6.2" rx="1.6" stroke="currentColor" stroke-width="1.8" />
          <rect x="2.5" y="11.3" width="6.2" height="6.2" rx="1.6" stroke="currentColor" stroke-width="1.8" />
          <path d="M12.2 16.8V14M14.6 16.8V11.8M17 16.8V14.7" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" />
        </svg>
      </div>

      <div class="assistant-body">
        <ProgressDisclosure
          :status="turn.status"
          :open="turn.progressOpen"
          :hidden="turn.progressHidden"
          :label="turn.progressLabel"
          :degraded="turn.degraded"
          :steps="turn.steps"
          @toggle="emit('toggleProgress', $event)"
        />

        <div class="turn-outcome">
          <ResultView
            v-if="turn.result"
            :question="turn.question"
            :result="turn.result"
            :service-mode="serviceMode"
            :streaming="streaming"
            @fill-question="emit('fillQuestion', $event)"
          />

          <ClarificationCard
            v-if="turn.clarification"
            :clarification="turn.clarification"
            :picked-key="turn.pickedClarificationKey"
            :streaming="streaming || !latest"
            @pick="(key, reply) => emit('pickClarification', key, reply)"
            @focus-input="emit('focusInput')"
          />

          <ErrorCard
            v-if="turn.error"
            :error="turn.error"
            :streaming="streaming"
            @retry="emit('retry', turn.question)"
          />

          <div
            v-if="turn.notice"
            class="outcome-alert"
            :data-tone="turn.notice.tone"
            :role="turn.notice.tone === 'error' ? 'alert' : 'status'"
          >
            <div class="error-main-row">
              <span>{{ turn.notice.message }}</span>
              <button
                v-if="turn.notice.allowManualRetry"
                type="button"
                class="btn btn-secondary btn-sm"
                :disabled="streaming"
                @click="emit('retry', turn.question)"
              >
                重试
              </button>
            </div>
          </div>
        </div>
      </div>
    </div>
  </article>
</template>
