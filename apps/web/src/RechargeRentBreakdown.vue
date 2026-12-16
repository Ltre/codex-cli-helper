<script setup lang="ts">
import { computed } from 'vue';

const props = defineProps<{ quote: { currentSlots: number; total: number; details: { month: number; starts: number; before: number; slots: number; amount: number }[] }; milkPerYuan: number }>();
const month = new Intl.DateTimeFormat('zh-CN', { timeZone: 'Asia/Singapore', year: 'numeric', month: 'long' });
const number = new Intl.NumberFormat('zh-CN', { maximumFractionDigits: 2 });
const yuan = (grams: number) => number.format(Math.abs(grams) / props.milkPerYuan) + ' 元';
const totals = computed(() => {
  let added = 0, supplement = 0, refund = 0;
  for (const row of props.quote.details) {
    if (!row.before) added += row.amount;
    else if (row.amount < 0) refund -= row.amount;
    else supplement += row.amount;
  }
  return { added, supplement, refund };
});
</script>

<template>
  <el-table :data="quote.details" max-height="330" aria-label="运行环境槽位逐月费用">
    <el-table-column label="月份" min-width="115"><template #default="{ row }">{{ month.format(row.starts) }}</template></el-table-column>
    <el-table-column label="槽位" min-width="85"><template #default="{ row }">{{ row.before }} → {{ row.slots }}</template></el-table-column>
    <el-table-column label="变更" min-width="75"><template #default="{ row }">{{ !row.before ? (quote.currentSlots ? '续租' : '新增') : row.before < row.slots ? '升级' : row.before > row.slots ? '降级' : '已付' }}</template></el-table-column>
    <el-table-column label="费用" min-width="104"><template #default="{ row }">{{ row.amount < 0 ? '退费 ' : row.amount && row.before ? '补费 ' : '' }}{{ yuan(row.amount) }}</template></el-table-column>
  </el-table>
  <p>新增租期 {{ yuan(totals.added) }} · 补费 {{ yuan(totals.supplement) }} · 退费 {{ yuan(totals.refund) }}<br><strong>{{ quote.total < 0 ? '净退' : '应付' }} {{ yuan(quote.total) }}（{{ Math.abs(quote.total) }}g）</strong></p>
</template>
