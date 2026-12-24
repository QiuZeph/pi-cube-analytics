<script setup lang="ts">
import { computed, ref, watch } from 'vue';
import type { ResultEvent, ServiceMode } from '../types/contracts';
import { resolveChartModel, resolveSingleValueSpotlight } from '../lib/chart';
import { pickFollowupSuggestions } from '../lib/suggestions';
import ChartSvg from './ChartSvg.vue';
import DataTable from './DataTable.vue';
import CaliberDisclosure from './CaliberDisclosure.vue';
import StepsDisclosure from './StepsDisclosure.vue';
import QueryJsonDisclosure from './QueryJsonDisclosure.vue';

type ViewMode = 'bar' | 'line' | 'table';

const props = defineProps<{
  question: string;
  result: ResultEvent;
  serviceMode: ServiceMode;
  streaming: boolean;
}>();

const emit = defineEmits<{
  fillQuestion: [question: string];
}>();

const columns = computed(() => (Array.isArray(props.result.columns) ? props.result.columns : []));
const rows = computed(() => (Array.isArray(props.result.rows) ? props.result.rows : []));

const chartModel = computed(() => resolveChartModel(props.result, columns.value, rows.value));
const spotlight = computed(() =>
  chartModel.value ? null : resolveSingleValueSpotlight(props.result, columns.value, rows.value)
);
const followups = computed(() =>
  pickFollowupSuggestions(props.question, props.result, props.serviceMode)
);

const viewModes: Array<{ key: ViewMode; label: string }> = [
  { key: 'bar', label: '柱状图' },
  { key: 'line', label: '折线图' },
  { key: 'table', label: '明细' },
];

const activeView = ref<ViewMode>('table');
const tabRefs = ref<Record<ViewMode, HTMLButtonElement | null>>({
  bar: null,
  line: null,
  table: null,
});

watch(
  chartModel,
  (model) => {
    activeView.value = model ? model.recommendedType : 'table';
  },
  { immediate: true }
);

function setTabRef(key: ViewMode, el: unknown) {
  tabRefs.value[key] = el instanceof HTMLButtonElement ? el : null;
}

function onTabKeydown(event: KeyboardEvent, idx: number) {
  if (event.key !== 'ArrowRight' && event.key !== 'ArrowLeft') return;
  event.preventDefault();
  const delta = event.key === 'ArrowRight' ? 1 : -1;
  const target = viewModes[(idx + delta + viewModes.length) % viewModes.length];
  activeView.value = target.key;
  tabRefs.value[target.key]?.focus();
}
</script>

<template>
  <div class="result-stack">
    <p v-if="result.message" class="result-summary">{{ result.message }}</p>

    <div v-if="result.truncated === true" class="truncated-alert" role="status">
      本次仅展示前 {{ rows.length }} 条记录。你可以继续提问。
    </div>

    <template v-if="columns.length > 0">
      <!-- Chart + Switchable Table Card -->
      <div v-if="chartModel" class="result-card">
        <div class="result-toolbar">
          <div class="result-chart-meta">
            <span class="result-chart-series">{{ chartModel.seriesLabel }}</span>
            <span v-if="chartModel.unit" class="result-chart-unit">({{ chartModel.unit }})</span>
            <span class="result-row-count">{{ rows.length }} 条</span>
          </div>

          <div class="view-switcher" role="tablist" aria-label="视图切换">
            <button
              v-for="(m, idx) in viewModes"
              :key="m.key"
              :ref="(el) => setTabRef(m.key, el)"
              type="button"
              class="view-tab"
              role="tab"
              :data-view="m.key"
              :data-active="String(activeView === m.key)"
              :aria-selected="activeView === m.key"
              @click="activeView = m.key"
              @keydown="onTabKeydown($event, idx)"
            >
              <span>{{ m.label }}</span>
              <span
                v-if="m.key === chartModel.recommendedType"
                class="rec-dot"
                title="推荐视图"
              />
            </button>
          </div>
        </div>

        <ChartSvg
          v-if="activeView === 'bar' || activeView === 'line'"
          :model="chartModel"
          :mode="activeView"
        />

        <DataTable v-else :columns="columns" :rows="rows" />
      </div>

      <!-- Scalar KPI Spotlight + Table Fallback -->
      <template v-else>
        <div v-if="spotlight" class="kpi-card">
          <div>
            <span class="kpi-label">{{ spotlight.label }}</span>
            <div class="kpi-value-row">
              <span class="kpi-value" :class="{ 'cell-null': spotlight.isNull }">
                {{ spotlight.valueText }}
              </span>
              <span v-if="spotlight.unit" class="kpi-unit">{{ spotlight.unit }}</span>
            </div>
          </div>

          <div v-if="spotlight.chips.length > 0" class="kpi-chips">
            <span v-for="chip in spotlight.chips" :key="chip" class="kpi-chip">{{ chip }}</span>
          </div>
        </div>

        <div class="result-card">
          <DataTable :columns="columns" :rows="rows" />
        </div>
      </template>
    </template>

    <!-- Collapsed on-demand details -->
    <div class="details-stack">
      <StepsDisclosure
        v-if="Array.isArray(result.steps) && result.steps.length > 0"
        :steps="result.steps"
        :unit="result.metric?.unit"
      />

      <CaliberDisclosure v-if="columns.length || result.metric || result.scope" :result="result" />

      <!-- Strictly omitted when absent (v1.0 compatibility) -->
      <QueryJsonDisclosure
        v-if="result.cubeQuery !== undefined && result.cubeQuery !== null"
        :cube-query="result.cubeQuery"
      />
    </div>

    <!-- Follow-up suggestions (click to fill input for editing) -->
    <div v-if="followups.length > 0" class="followup-bar">
      <span class="followup-label">继续追问（点击填入编辑）</span>
      <div class="followup-chips">
        <button
          v-for="q in followups"
          :key="q"
          type="button"
          class="followup-chip"
          title="填入输入框以便编辑"
          :disabled="streaming"
          @click="emit('fillQuestion', q)"
        >
          <span>{{ q }}</span>
        </button>
      </div>
    </div>
  </div>
</template>
