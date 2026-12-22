<script setup lang="ts">
import { computed, ref, useId } from 'vue';
import type { ChartModel, ChartPoint } from '../types/contracts';
import { buildBarPath, computeNiceAxisScale, formatAxisTick } from '../lib/chart';
import { truncateAxisLabel } from '../lib/formatting';

const props = defineProps<{
  model: ChartModel;
  mode: 'bar' | 'line';
}>();

const uid = useId();
const cardRef = ref<HTMLElement | null>(null);
const tooltipRef = ref<HTMLElement | null>(null);
const activeIndex = ref<number | null>(null);
const tooltip = ref<{
  visible: boolean;
  left: number;
  top: number;
  xText: string;
  valueText: string;
}>({
  visible: false,
  left: 8,
  top: 8,
  xText: '',
  valueText: '',
});

const svgHeight = 272;

const svgWidth = computed(() => Math.max(620, props.model.points.length * 96 + 96));

const barLayout = computed(() => {
  const pad = { top: 32, right: 24, bottom: 46, left: 60 };
  const plotW = svgWidth.value - pad.left - pad.right;
  const plotH = svgHeight - pad.top - pad.bottom;
  const scale = computeNiceAxisScale(props.model.validValues, { includeZero: true });
  const yToPx = (val: number) =>
    pad.top + plotH - ((val - scale.min) / (scale.max - scale.min)) * plotH;
  const zeroY = Math.max(pad.top, Math.min(pad.top + plotH, yToPx(0)));
  const n = props.model.points.length;
  const slotW = plotW / n;
  const barW = Math.min(40, Math.max(18, slotW * 0.42));
  const maxLabelUnits = Math.max(6, Math.floor((slotW - 10) / 6.2));

  const ticks = scale.ticks.map((tick) => ({
    value: tick,
    y: yToPx(tick),
    label: formatAxisTick(tick),
    isBaseline: tick === 0,
  }));

  const items = props.model.points.map((pt, idx) => {
    const slotX = pad.left + idx * slotW;
    const cx = slotX + slotW / 2;
    let barPath = '';
    let valueY = zeroY - 8;
    if (pt.numY !== null) {
      const valY = yToPx(pt.numY);
      const isPositive = pt.numY >= 0;
      const barH = pt.numY === 0 ? 1.5 : Math.max(2, Math.abs(zeroY - valY));
      const barTop = isPositive ? zeroY - barH : zeroY;
      const barX = cx - barW / 2;
      barPath = buildBarPath(barX, barTop, barW, barH, 4, isPositive);
      valueY = isPositive
        ? Math.max(14, barTop - 7)
        : Math.min(pad.top + plotH + 12, barTop + barH + 13);
    }

    return {
      pt,
      slotX,
      slotWidth: Math.max(0, slotW - 6),
      cx,
      barPath,
      valueY,
      shortLabel: truncateAxisLabel(pt.axisX, maxLabelUnits),
    };
  });

  return { pad, plotW, plotH, zeroY, ticks, items };
});

const lineLayout = computed(() => {
  const pad = { top: 34, right: 40, bottom: 44, left: 60 };
  const plotW = svgWidth.value - pad.left - pad.right;
  const plotH = svgHeight - pad.top - pad.bottom;
  const includeZero = props.model.validValues.every((v) => v >= 0);
  const scale = computeNiceAxisScale(props.model.validValues, { includeZero });
  const yToPx = (val: number) =>
    pad.top + plotH - ((val - scale.min) / (scale.max - scale.min)) * plotH;
  const baselineY = pad.top + plotH;
  const n = props.model.points.length;
  const xInset = Math.min(34, plotW / (n * 2));
  const usableW = Math.max(1, plotW - xInset * 2);
  const xAt = (idx: number) =>
    n === 1 ? pad.left + plotW / 2 : pad.left + xInset + (idx / (n - 1)) * usableW;

  const ticks = scale.ticks.map((tick) => ({
    value: tick,
    y: yToPx(tick),
    label: formatAxisTick(tick),
    isBaseline: tick === scale.min,
  }));

  const segments: Array<{ lineD: string; areaD: string }> = [];
  let currentSeg: Array<{ x: number; y: number }> = [];
  props.model.points.forEach((pt, idx) => {
    if (pt.numY !== null) {
      currentSeg.push({ x: xAt(idx), y: yToPx(pt.numY) });
    } else if (currentSeg.length > 0) {
      if (currentSeg.length >= 2) {
        const lineD = currentSeg
          .map((p, i) => `${i === 0 ? 'M' : 'L'} ${p.x.toFixed(2)},${p.y.toFixed(2)}`)
          .join(' ');
        const areaD = `${lineD} L ${currentSeg[currentSeg.length - 1].x.toFixed(2)},${baselineY.toFixed(2)} L ${currentSeg[0].x.toFixed(2)},${baselineY.toFixed(2)} Z`;
        segments.push({ lineD, areaD });
      }
      currentSeg = [];
    }
  });
  if (currentSeg.length >= 2) {
    const lineD = currentSeg
      .map((p, i) => `${i === 0 ? 'M' : 'L'} ${p.x.toFixed(2)},${p.y.toFixed(2)}`)
      .join(' ');
    const areaD = `${lineD} L ${currentSeg[currentSeg.length - 1].x.toFixed(2)},${baselineY.toFixed(2)} L ${currentSeg[0].x.toFixed(2)},${baselineY.toFixed(2)} Z`;
    segments.push({ lineD, areaD });
  }

  const stepX = n > 1 ? usableW / (n - 1) : plotW;
  const maxLabelUnits = Math.max(7, Math.floor((stepX - 6) / 6.2));

  const items = props.model.points.map((pt, idx) => {
    const cx = xAt(idx);
    const cy = pt.numY !== null ? yToPx(pt.numY) : baselineY - 10;
    return {
      pt,
      cx,
      cy,
      valueY: pt.numY !== null ? Math.max(15, cy - 11) : cy - 9,
      shortLabel: truncateAxisLabel(pt.axisX, maxLabelUnits),
    };
  });

  return { pad, plotW, plotH, baselineY, ticks, segments, items };
});

const activeLineX = computed(() => {
  if (activeIndex.value === null || props.mode !== 'line') return null;
  const item = lineLayout.value.items[activeIndex.value];
  return item ? item.cx : null;
});

function showTooltip(event: MouseEvent | FocusEvent, pt: ChartPoint) {
  activeIndex.value = pt.index;
  const cardEl = cardRef.value;
  if (!cardEl) return;

  let clientX = 0;
  let clientY = 0;
  if ('clientX' in event && (event.clientX !== 0 || event.clientY !== 0)) {
    clientX = event.clientX;
    clientY = event.clientY;
  } else if (event.currentTarget instanceof Element) {
    const rect = event.currentTarget.getBoundingClientRect();
    clientX = rect.left + rect.width / 2;
    clientY = rect.top + rect.height / 2;
  }

  const cardRect = cardEl.getBoundingClientRect();
  const tipWidth = tooltipRef.value?.offsetWidth || 160;
  const tipHeight = tooltipRef.value?.offsetHeight || 52;

  let left = clientX - cardRect.left + 12;
  let top = clientY - cardRect.top - tipHeight - 10;

  if (left + tipWidth > cardRect.width - 8) {
    left = Math.max(8, clientX - cardRect.left - tipWidth - 12);
  }
  if (left < 8) left = 8;
  if (top < 8) {
    top = Math.min(Math.max(8, cardRect.height - tipHeight - 8), clientY - cardRect.top + 14);
  }
  if (top < 8) top = 8;

  tooltip.value = {
    visible: true,
    left: Math.round(left),
    top: Math.round(top),
    xText: pt.fullX,
    valueText: pt.displayY,
  };
}

function hideTooltip() {
  activeIndex.value = null;
  tooltip.value.visible = false;
}
</script>

<template>
  <div ref="cardRef" class="chart-card">
    <div class="chart-frame thin-scroll">
      <!-- Bar Chart -->
      <svg
        v-if="mode === 'bar'"
        class="chart-svg"
        :viewBox="`0 0 ${svgWidth} ${svgHeight}`"
        :style="model.points.length > 7 ? { minWidth: `${svgWidth}px` } : undefined"
        role="img"
        :aria-label="`${model.seriesLabel} 柱状图`"
      >
        <g>
          <template v-for="tick in barLayout.ticks" :key="tick.value">
            <line
              :x1="barLayout.pad.left"
              :y1="tick.y"
              :x2="svgWidth - barLayout.pad.right"
              :y2="tick.y"
              :class="tick.isBaseline ? 'svg-baseline' : 'svg-grid-line'"
            />
            <text
              :x="barLayout.pad.left - 10"
              :y="tick.y"
              text-anchor="end"
              dominant-baseline="middle"
              class="svg-y-tick"
            >
              {{ tick.label }}
            </text>
          </template>
        </g>

        <g>
          <g
            v-for="item in barLayout.items"
            :key="item.pt.index"
            class="svg-bar-group"
            tabindex="0"
            role="graphics-symbol"
            :aria-label="`${item.pt.fullX}，${model.seriesLabel}：${item.pt.displayY}`"
            @mouseenter="showTooltip($event, item.pt)"
            @mousemove="showTooltip($event, item.pt)"
            @mouseleave="hideTooltip"
            @focus="showTooltip($event, item.pt)"
            @blur="hideTooltip"
          >
            <title>{{ `${item.pt.fullX}：${item.pt.displayY}` }}</title>
            <rect
              :x="item.slotX + 3"
              :y="barLayout.pad.top"
              :width="item.slotWidth"
              :height="barLayout.plotH"
              rx="5"
              class="svg-slot-bg"
            />
            <template v-if="item.pt.numY !== null">
              <path :d="item.barPath" class="svg-bar-rect" />
              <text :x="item.cx" :y="item.valueY" text-anchor="middle" class="svg-value-label">
                {{ item.pt.displayY }}
              </text>
            </template>
            <text
              v-else
              :x="item.cx"
              :y="barLayout.zeroY - 8"
              text-anchor="middle"
              class="svg-null-label"
            >
              —
            </text>
            <text
              :x="item.cx"
              :y="barLayout.pad.top + barLayout.plotH + 22"
              text-anchor="middle"
              :class="item.pt.isTimeLike ? 'svg-axis-label is-time' : 'svg-axis-label'"
            >
              <title>{{ item.pt.fullX }}</title>
              {{ item.shortLabel }}
            </text>
          </g>
        </g>
      </svg>

      <!-- Line Chart -->
      <svg
        v-else
        class="chart-svg"
        :viewBox="`0 0 ${svgWidth} ${svgHeight}`"
        :style="model.points.length > 7 ? { minWidth: `${svgWidth}px` } : undefined"
        role="img"
        :aria-label="`${model.seriesLabel} 折线图`"
      >
        <defs>
          <linearGradient :id="`line-area-${uid}`" x1="0" y1="0" x2="0" y2="1">
            <stop offset="0%" stop-color="#2563eb" stop-opacity="0.12" />
            <stop offset="100%" stop-color="#2563eb" stop-opacity="0" />
          </linearGradient>
        </defs>

        <g>
          <template v-for="tick in lineLayout.ticks" :key="tick.value">
            <line
              :x1="lineLayout.pad.left"
              :y1="tick.y"
              :x2="svgWidth - lineLayout.pad.right"
              :y2="tick.y"
              :class="tick.isBaseline ? 'svg-baseline' : 'svg-grid-line'"
            />
            <text
              :x="lineLayout.pad.left - 10"
              :y="tick.y"
              text-anchor="end"
              dominant-baseline="middle"
              class="svg-y-tick"
            >
              {{ tick.label }}
            </text>
          </template>
        </g>

        <g>
          <template v-for="(seg, sIdx) in lineLayout.segments" :key="sIdx">
            <path :d="seg.areaD" :fill="`url(#line-area-${uid})`" />
            <path :d="seg.lineD" class="svg-line-path" />
          </template>
        </g>

        <line
          v-if="activeLineX !== null"
          :x1="activeLineX"
          :y1="lineLayout.pad.top"
          :x2="activeLineX"
          :y2="lineLayout.baselineY"
          class="svg-crosshair"
        />

        <g>
          <template v-for="item in lineLayout.items" :key="item.pt.index">
            <text
              :x="item.cx"
              :y="lineLayout.baselineY + 22"
              text-anchor="middle"
              :class="item.pt.isTimeLike ? 'svg-axis-label is-time' : 'svg-axis-label'"
            >
              <title>{{ item.pt.fullX }}</title>
              {{ item.shortLabel }}
            </text>

            <g
              class="svg-point-group"
              tabindex="0"
              role="graphics-symbol"
              :aria-label="`${item.pt.fullX}，${model.seriesLabel}：${item.pt.displayY}`"
              @mouseenter="showTooltip($event, item.pt)"
              @mousemove="showTooltip($event, item.pt)"
              @mouseleave="hideTooltip"
              @focus="showTooltip($event, item.pt)"
              @blur="hideTooltip"
            >
              <title>{{ `${item.pt.fullX}：${item.pt.displayY}` }}</title>
              <template v-if="item.pt.numY !== null">
                <circle :cx="item.cx" :cy="item.cy" r="14" fill="transparent" />
                <circle
                  :cx="item.cx"
                  :cy="item.cy"
                  :r="activeIndex === item.pt.index ? 5.5 : 4"
                  class="svg-point-dot"
                />
                <text
                  :x="item.cx"
                  :y="item.valueY"
                  text-anchor="middle"
                  class="svg-value-label svg-value-halo"
                >
                  {{ item.pt.displayY }}
                </text>
              </template>
              <template v-else>
                <circle :cx="item.cx" :cy="item.cy" r="4" class="svg-point-null" />
                <text :x="item.cx" :y="item.valueY" text-anchor="middle" class="svg-null-label">
                  —
                </text>
              </template>
            </g>
          </template>
        </g>
      </svg>
    </div>

    <div
      v-show="tooltip.visible"
      ref="tooltipRef"
      class="chart-tooltip"
      role="tooltip"
      :style="{ left: `${tooltip.left}px`, top: `${tooltip.top}px` }"
    >
      <div class="chart-tooltip-x">{{ tooltip.xText }}</div>
      <div>
        <span>{{ model.seriesLabel }}：</span>
        <strong class="chart-tooltip-val">{{ tooltip.valueText }}</strong>
      </div>
    </div>
  </div>
</template>
