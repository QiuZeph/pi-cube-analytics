<script setup lang="ts">
import { computed } from 'vue';
import type { ResultColumn } from '../types/contracts';
import { formatCellValue, isNumericDisplayValue } from '../lib/formatting';

const props = defineProps<{
  columns: ResultColumn[];
  rows: Record<string, unknown>[];
}>();

const colIsNum = computed(() =>
  props.columns.map((col) => {
    const nonNulls = props.rows
      .map((r) => (r && typeof r === 'object' ? r[col.key] : undefined))
      .filter((v) => v !== null && v !== undefined);
    return nonNulls.length > 0 && nonNulls.every((v) => isNumericDisplayValue(v));
  })
);

const formattedRows = computed(() =>
  props.rows.map((row) =>
    props.columns.map((col, idx) => {
      const rawVal = row && typeof row === 'object' ? row[col.key] : null;
      const cell = formatCellValue(rawVal);
      return {
        key: col.key,
        text: cell.text,
        isNull: cell.isNull,
        isNum: colIsNum.value[idx] || cell.isNum,
      };
    })
  )
);
</script>

<template>
  <div class="table-wrap thin-scroll">
    <table class="data-table">
      <thead>
        <tr>
          <th
            v-for="(col, idx) in columns"
            :key="col.key || idx"
            scope="col"
            :class="{ 'is-num': colIsNum[idx] }"
          >
            {{ col.title || col.key || '' }}
          </th>
        </tr>
      </thead>
      <tbody>
        <tr v-if="formattedRows.length === 0">
          <td :colspan="Math.max(1, columns.length)" class="table-empty">暂无返回数据。</td>
        </tr>
        <tr v-for="(cells, rowIdx) in formattedRows" v-else :key="rowIdx">
          <td
            v-for="cell in cells"
            :key="cell.key"
            :class="{ 'is-num': cell.isNum, 'cell-null': cell.isNull }"
          >
            {{ cell.text }}
          </td>
        </tr>
      </tbody>
    </table>
  </div>
</template>
