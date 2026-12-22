<script setup lang="ts">
import { computed, ref } from 'vue';
import { copyToClipboard } from '../lib/formatting';

const props = defineProps<{
  cubeQuery: unknown;
}>();

const copyState = ref<'idle' | 'copied' | 'failed'>('idle');
const formattedJson = computed(() => JSON.stringify(props.cubeQuery, null, 2));

async function handleCopy() {
  const ok = await copyToClipboard(formattedJson.value);
  copyState.value = ok ? 'copied' : 'failed';
  setTimeout(() => {
    copyState.value = 'idle';
  }, 1500);
}
</script>

<template>
  <details class="meta-disclosure">
    <summary>
      <span class="disclosure-left">查询定义（JSON）</span>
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
      <div class="cube-toolbar">
        <span>结构化语义查询</span>
        <button type="button" class="copy-btn" @click="handleCopy">
          {{ copyState === 'copied' ? '已复制' : copyState === 'failed' ? '复制失败' : '复制 JSON' }}
        </button>
      </div>

      <pre class="cube-pre thin-scroll"><code>{{ formattedJson }}</code></pre>
    </div>
  </details>
</template>
