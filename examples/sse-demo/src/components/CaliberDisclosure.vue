<script setup lang="ts">
import { computed, ref } from 'vue';
import type { ResultEvent } from '../types/contracts';
import { copyToClipboard } from '../lib/formatting';

const props = defineProps<{
  result: ResultEvent;
}>();

const copyState = ref<'idle' | 'copied' | 'failed'>('idle');

const metricName = computed(() => props.result.metric?.title || '指标口径');

const timeText = computed(() => {
  const t = props.result.time;
  if (t && (t.start || t.endExclusive)) {
    return `[${t.start || '—'}, ${t.endExclusive || '—'})`;
  }
  return '全部时间';
});

const metricHeading = computed(() => {
  const title = props.result.metric?.title || '未命名指标';
  const unit = props.result.metric?.unit;
  return unit ? `${title}（${unit}）` : title;
});

const dlItems = computed(() => {
  const r = props.result;
  const items: Array<{ label: string; value: string; isMono?: boolean }> = [];

  if (r.time && (r.time.start || r.time.endExclusive)) {
    items.push({
      label: '时间区间',
      value: `[${r.time.start || '—'}, ${r.time.endExclusive || '—'}) 左闭右开`,
      isMono: true,
    });
  } else {
    items.push({ label: '时间区间', value: '全部时间' });
  }

  items.push({ label: '时区', value: r.timezone || '—', isMono: true });
  items.push({ label: '区域', value: r.regionLabel || '全部' });

  if (r.productLabel) {
    items.push({ label: '商品', value: r.productLabel });
  } else if (r.scope?.productId) {
    items.push({ label: '商品 ID', value: r.scope.productId, isMono: true });
  }

  if (r.scope?.customer) {
    items.push({ label: '客户', value: r.scope.customer });
  }

  if (r.catalogVersion) {
    items.push({ label: '目录版本', value: r.catalogVersion, isMono: true });
  }

  if (r.scope && typeof r.scope === 'object') {
    const scope = r.scope;
    if (Array.isArray(scope.groupBy) && scope.groupBy.length > 0) {
      items.push({ label: '分组维度', value: scope.groupBy.join(', ') });
    }
    if (scope.granularity) {
      items.push({ label: '时间粒度', value: scope.granularity });
    }
    if (scope.sort && typeof scope.sort === 'object') {
      items.push({
        label: '排序',
        value: `${scope.sort.field || '—'} (${scope.sort.direction || '—'})`,
        isMono: true,
      });
    }
    if (typeof scope.limit === 'number') {
      items.push({ label: '行数上限', value: String(scope.limit), isMono: true });
    }
  }

  return items;
});

async function handleCopy() {
  if (!props.result.requestId) return;
  const ok = await copyToClipboard(props.result.requestId);
  copyState.value = ok ? 'copied' : 'failed';
  setTimeout(() => {
    copyState.value = 'idle';
  }, 1500);
}
</script>

<template>
  <details class="meta-disclosure">
    <summary>
      <span class="disclosure-left">口径与溯源</span>
      <span class="disclosure-left">
        <span class="disclosure-hint">{{ `${metricName} · ${timeText}` }}</span>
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
      <div class="caliber-grid">
        <div class="caliber-block">
          <span class="caliber-label">指标定义</span>
          <p class="caliber-title">{{ metricHeading }}</p>
          <p v-if="result.metric?.id" class="caliber-id mono-text">{{ result.metric.id }}</p>
          <p v-if="result.metric?.definition" class="caliber-def">{{ result.metric.definition }}</p>
        </div>

        <div class="caliber-block">
          <span class="caliber-label">生效范围</span>
          <dl class="meta-dl">
            <template v-for="item in dlItems" :key="item.label">
              <dt>{{ item.label }}</dt>
              <dd :class="{ 'is-mono': item.isMono }">{{ item.value }}</dd>
            </template>
          </dl>
        </div>

        <div class="caliber-block is-full">
          <span class="caliber-label">请求号</span>
          <div class="request-id-row">
            <span class="request-id-value">{{ result.requestId || '—' }}</span>
            <button
              type="button"
              class="copy-btn"
              :disabled="!result.requestId"
              @click="handleCopy"
            >
              {{ copyState === 'copied' ? '已复制' : copyState === 'failed' ? '复制失败' : '复制' }}
            </button>
          </div>
        </div>
      </div>
    </div>
  </details>
</template>
