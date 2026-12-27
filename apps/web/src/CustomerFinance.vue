<script setup lang="ts">
import { computed, ref, shallowRef, watch } from 'vue';
import { displayTime } from './display-time';
import { milkRecordLabel } from './milk-records';
import { mebibyte } from '../../../packages/storage-units';

const props = defineProps<{ id: number; request: (url: string, method?: string, body?: any) => Promise<any> }>();
const emit = defineEmits<{ close: [] }>();
const data = ref<any>(), error = ref(''), pending = ref(false), detail = shallowRef<any>();
const start = ref(''), end = ref(''), kind = ref(''), purpose = ref(''), period = ref('月'), page = ref(1);
const spendPeriod = ref('日');
const endpoint = '/admin/accounts/' + props.id + '/finance';
const filters = computed(() => new URLSearchParams({ start: start.value, end: end.value, kind: kind.value, purpose: purpose.value }));
watch([start, end, kind, purpose], () => { page.value = 1; });
watch([filters, page, period, spendPeriod], async (_, __, cleanup) => {
  let active = true;
  cleanup(() => { active = false; });
  pending.value = true; error.value = '';
  try {
    const next = await props.request(endpoint + '?' + filters.value + '&' + new URLSearchParams({ page: String(page.value), period: period.value, spendPeriod: spendPeriod.value }));
    if (active) data.value = next;
  } catch (reason: any) { if (active) error.value = reason.message; }
  finally { if (active) pending.value = false; }
}, { immediate: true });
const fmt = (value: number | undefined | null) => value == null ? '—' : new Intl.NumberFormat('zh-CN').format(value) + 'g';
const monthLabel = new Intl.DateTimeFormat('zh-CN', { timeZone: 'Asia/Singapore', year: 'numeric', month: 'long' });
type RentalSettlement = { source: 'recorded' | 'reconciled'; periods: { starts: number; before: number; slots: number; amount: number }[] };
const settlement = ref<RentalSettlement | null>();
const settlementPending = ref(false), settlementError = ref('');
const isRuntimeRental = (row: { id: string; purpose: string }) => row.purpose.startsWith('运行环境槽位租用') && row.id.startsWith('manual:');
async function openDetail(row: { id: string; purpose: string }) {
  detail.value = row;
  settlement.value = undefined; settlementError.value = ''; settlementPending.value = false;
  if (!isRuntimeRental(row)) return;
  settlementPending.value = true;
  try {
    const result = await props.request(endpoint + '/runtime-settlement/' + row.id.slice('manual:'.length));
    if (detail.value === row) settlement.value = result.settlement;
  } catch (reason: any) {
    if (detail.value === row) settlementError.value = reason.message;
  } finally {
    if (detail.value === row) settlementPending.value = false;
  }
}
const formatStorageMB = (value: number) => new Intl.NumberFormat('zh-CN').format(value / mebibyte) + ' MB';
const colors = ['#1b6eae', '#25a084', '#696abb', '#e19440', '#b15f91', '#4e8caf'];
const compositionTotal = computed(() => (data.value?.composition ?? [])
  .reduce((total: number, row: { net: number }) => total + Math.max(0, row.net), 0));
const compositionHasRefund = computed(() => (data.value?.composition ?? []).some((row: { net: number }) => row.net < 0));
const spendTable = computed(() => {
  const idle = '闲置运行环境存储费', rental = '运行环境槽位租用';
  const purposes = new Set<string>(), periods = new Map<string, Record<string, number>>();
  for (const entry of (data.value?.spend ?? []) as { period: string; purpose: string; amount: number }[]) {
    purposes.add(entry.purpose);
    let amounts = periods.get(entry.period);
    if (!amounts) { amounts = Object.create(null) as Record<string, number>; periods.set(entry.period, amounts); }
    amounts[entry.purpose] = (amounts[entry.purpose] ?? 0) + entry.amount;
  }
  const columns = [...purposes].filter(item => item !== idle);
  if (!purposes.has(rental)) columns.push(rental);
  columns.splice(columns.indexOf(rental), 0, idle);
  const rows = Array.from(periods, ([period, amounts]) => ({
    period, amounts, total: Object.values(amounts).reduce((sum, amount) => sum + amount, 0),
  }));
  return { columns, rows, idle };
});
const ring = computed(() => {
  if (!compositionTotal.value) return '';
  let cursor = 0;
  const steps = (data.value?.composition ?? []).flatMap((row: {net: number}, index: number) => {
    if (!(row.net > 0)) return [];
    const from = cursor;
    cursor += 100 * row.net / compositionTotal.value;
    return [colors[index % colors.length] + ' ' + from + '% ' + cursor + '%'];
  });
  return 'conic-gradient(' + steps.join(',') + ')';
});
const peak = computed(() => Math.max(1, ...(data.value?.trend ?? []).flatMap((row: any) => [Math.abs(row.net), row.recharge])));
const balancePlot = computed(() => {
  const rows = data.value?.balance ?? [], values = rows.map((row: any) => row.balance);
  if (!rows.length) return '';
  const min = Math.min(...values), max = Math.max(...values);
  const first = Date.parse(rows[0].day), last = Date.parse(rows.at(-1).day);
  return rows.map((row: any) => [
    12 + 576 * (Date.parse(row.day) - first) / Math.max(1, last - first),
    108 - 90 * (row.balance - min) / Math.max(1, max - min),
  ].join(',')).join(' ');
});
</script>

<template>
  <el-dialog :model-value="true" fullscreen append-to-body title="客户财务汇总" @close="emit('close')">
    <div class="finance-sheet" v-loading="pending">
      <div class="finance-top">
        <strong>{{ data?.customer.username }}</strong>
        <label>开始日期 <input v-model="start" type="date"></label>
        <label>结束日期 <input v-model="end" type="date"></label>
        <a :href="'/api' + endpoint + '.csv?' + filters">导出筛选范围内的完整流水 CSV</a>
      </div>
      <el-alert v-if="error" :title="error" type="error" />
      <template v-if="data">
        <div class="finance-metrics">
          <div v-for="[label, value] in [['当前余额', fmt(data.customer.milk)], ['累计充值', fmt(data.core.recharge)], ['累计净消费', fmt(data.core.net)],
            ['累计扣费', fmt(data.core.debit)], ['累计退款', fmt(data.core.refund)], ['累计人工调整', fmt(data.core.adjustments)],
            ['本月消费', fmt(data.core.monthNet)], ['预计下月固定续费', fmt(data.forecast.fixed)], ['预计余额可用天数', data.core.days ?? '—']]" :key="label">
            <span>{{ label }}</span><strong>{{ value }}</strong>
          </div>
        </div>
        <div class="finance-columns">
          <section><h3>消费构成</h3>
            <p v-if="!ring">当前范围没有可绘制的净消费占比。</p>
            <div class="finance-composition">
            <ul><li v-for="(row, index) in data.composition" :key="row.purpose">
              <i class="finance-key" :style="{ background: colors[Number(index) % colors.length] }"></i>{{ milkRecordLabel(row.purpose) }} · {{ fmt(row.net) }}
              <span v-if="ring && row.net > 0"> · {{ (row.net / compositionTotal * 100).toFixed(1) }}%</span>
              <small v-if="row.purpose === '客户额外运行环境月费'" class="finance-note">旧版登记基础月费时一并扣收</small>
              <small v-if="row.purpose === '运行环境槽位租用'" class="finance-note">新版独立租用，按实际结算时间入账</small>
            </li></ul>
            <div v-if="ring" class="finance-ring" :style="{ background: ring }" role="img" aria-label="消费构成占比"><strong>{{ fmt(compositionTotal) }}</strong></div>
            </div>
            <p v-if="ring && compositionHasRefund" class="finance-note">占比按正净消费计算，退款超过扣费的类别单独列出。</p>
          </section>
          <section><div class="finance-top"><h3>充值与消费趋势</h3><el-radio-group v-model="period" size="small">
            <el-radio-button v-for="unit in ['日','周','月','年']" :key="unit" :value="unit">{{ unit }}</el-radio-button>
          </el-radio-group></div>
            <p>绿色为充值，蓝色为净消费。</p>
            <div v-if="data.trend.length" class="finance-bars">
              <div v-for="row in data.trend" :key="row.period" :title="row.period + ' · 充值 ' + fmt(row.recharge) + ' · 净消费 ' + fmt(row.net)">
                <div class="finance-bar-pair"><i :style="{height: row.recharge / peak * 84 + '%'}"></i><i :class="{ negative: row.net < 0 }" :style="{height: Math.abs(row.net) / peak * 84 + '%'}"></i></div>
                <small>{{ row.period }}</small>
              </div>
            </div>
            <p v-else>暂无流水。</p>
          </section>
        </div>
        <section><h3>奶粉余额变化趋势 · 最近 30 天</h3>
          <template v-if="balancePlot">
            <svg viewBox="0 0 600 120" class="finance-balance" role="img" aria-label="按实际账本绘制的余额趋势">
              <polyline :points="balancePlot" fill="none" stroke="#1b6eae" stroke-width="2" />
              <circle v-for="point in balancePlot.split(' ')" :key="point" :cx="point.split(',')[0]" :cy="point.split(',')[1]" r="3" fill="#1b6eae" />
            </svg>
            <p>{{ data.balance[0].day }} · {{ fmt(data.balance[0].balance) }}　至　{{ data.balance.at(-1).day }} · {{ fmt(data.balance.at(-1).balance) }}</p>
          </template>
          <p v-else>暂无可核对的历史余额。</p>
        </section>
        <section><h3>已购资源及未来费用</h3>
          <el-table :data="[
            { label: '基础月费', spec: data.forecast.plan ? data.forecast.plan.tier + ' 元/月' : '—', until: data.forecast.plan?.ends,
              due: data.forecast.planDue, dueLabel: data.forecast.nextPlan ? '下月已有 ' + data.forecast.nextPlan.tier + ' 元套餐' : '下月未登记套餐' },
            { label: '附加运行环境槽位', spec: data.forecast.runtimeSlots + ' 个', until: data.forecast.runtimeUntil,
              due: data.forecast.runtimeDue, renewalNeeded: data.forecast.runtimeRenewalNeeded },
            ...data.forecast.rented.map((row: any) => ({ label: '附加并行任务槽位 #' + row.slot, spec: '1 个', until: row.expires })),
            { label: '网盘容量', spec: formatStorageMB(data.forecast.capacity), due: 0 },
          ]">
            <el-table-column prop="label" label="收费项目" /><el-table-column prop="spec" label="当前规格" />
            <el-table-column label="当前有效期"><template #default="{ row }">{{ row.until ? displayTime(row.until) : '—' }}</template></el-table-column>
            <el-table-column label="预计下月固定续费"><template #default="{ row }">
              {{ row.dueLabel ?? fmt(row.due) }} <small v-if="row.renewalNeeded">· 需确认续期</small>
            </template></el-table-column>
          </el-table>
          <p>并行任务槽位预计续费 {{ fmt(data.forecast.taskDue) }} · 闲置环境 {{ data.forecast.idle }} 个 · 每环境 {{ fmt(data.forecast.daily) }}/天</p>
          <p>预计下月闲置费用 {{ fmt(data.forecast.idleNext) }} · 预计下月合计 {{ fmt(data.forecast.fixed === null ? null : data.forecast.fixed + data.forecast.idleNext) }}</p>
          <small>按当前资源和预付有效期估算。附加并行槽位按当前 {{ data.forecast.taskRate }}g/月/个预测。余额可用天数按本月 {{ data.core.activeDays ?? 0 }} 个有扣费记录的日期计算日均净消费。</small>
        </section>
        <section>
          <div class="finance-top"><h3>各类消费汇总</h3><el-radio-group v-model="spendPeriod" size="small" aria-label="消费汇总周期">
            <el-radio-button v-for="unit in ['日','周','月']" :key="unit" :value="unit">{{ unit }}</el-radio-button>
          </el-radio-group></div>
          <el-table :data="spendTable.rows" empty-text="该日期范围没有消费记录" max-height="420">
            <el-table-column :label="spendPeriod === '周' ? '周起始日（周一）' : spendPeriod === '月' ? '月份' : '日期'" prop="period" min-width="155" fixed />
            <el-table-column label="合计" min-width="105">
              <template #default="{ row }">{{ fmt(row.total) }}</template>
            </el-table-column>
            <el-table-column v-for="item in spendTable.columns" :key="item"
              :label="item === spendTable.idle ? '运行环境闲置' : milkRecordLabel(item)" min-width="130">
              <template #default="{ row }">{{ fmt(row.amounts[item] ?? 0) }}</template>
            </el-table-column>
          </el-table>
        </section>
        <section v-if="data.rental?.periods.length" class="finance-rental-periods">
          <h3>运行环境槽位租期</h3>
          <p><strong>当月生效 {{ fmt(data.rental.active) }}</strong> · <strong>未来预付 {{ fmt(data.rental.prepaid) }}</strong></p>
          <p>金额按当前租约列示，包含旧版承接的租期。实际扣费见财务流水，可打开租用交易详情核对逐月结算。</p>
          <el-table :data="data.rental.periods" max-height="360">
            <el-table-column label="生效时间" min-width="145"><template #default="{ row }">{{ displayTime(row.starts) }}</template></el-table-column>
            <el-table-column label="到期时间" min-width="145"><template #default="{ row }">{{ displayTime(row.end) }}</template></el-table-column>
            <el-table-column label="槽位" prop="slots" width="72" />
            <el-table-column label="租约金额" min-width="95"><template #default="{ row }">{{ fmt(row.paid) }}</template></el-table-column>
            <el-table-column label="状态" prop="status" min-width="104" />
          </el-table>
        </section>
        <section><h3>财务流水</h3>
          <div class="finance-top">
            <el-select v-model="kind" clearable placeholder="交易类型" style="width: 9rem">
              <el-option v-for="item in ['充值','扣费','退款','人工调整','奖励']" :key="item" :value="item" />
            </el-select>
            <el-select v-model="purpose" clearable filterable placeholder="交易项目" style="width: 13rem">
              <el-option v-for="item in data.purposes" :key="item" :value="item" :label="milkRecordLabel(item)" />
            </el-select>
          </div>
          <el-table :data="data.ledger" empty-text="没有符合筛选条件的流水">
            <el-table-column label="时间" min-width="150"><template #default="{ row }">{{ displayTime(row.occurred) }}</template></el-table-column>
            <el-table-column prop="kind" label="交易类型" /><el-table-column label="交易项目" min-width="135"><template #default="{ row }">{{ milkRecordLabel(row.purpose) }}</template></el-table-column>
            <el-table-column label="变动"><template #default="{ row }">{{ row.delta > 0 ? '+' : '' }}{{ fmt(row.delta) }}</template></el-table-column>
            <el-table-column label="变动后余额"><template #default="{ row }">{{ fmt(row.balance) }}</template></el-table-column>
            <el-table-column label="操作"><template #default="{ row }"><el-button text @click="openDetail(row)">详情</el-button></template></el-table-column>
          </el-table>
          <el-pagination v-model:current-page="page" :page-size="data.size" :total="data.total" layout="prev, pager, next" />
        </section>
      </template>
    </div>
  </el-dialog>
  <el-dialog :model-value="!!detail" append-to-body title="交易详情" width="min(480px, 94vw)" @close="detail = undefined">
    <dl v-if="detail"><dt>交易编号</dt><dd>{{ detail.id }}</dd><dt>时间</dt><dd>{{ displayTime(detail.occurred) }}</dd>
      <dt>项目</dt><dd>{{ milkRecordLabel(detail.purpose) }}</dd><dt>变动</dt><dd>{{ fmt(detail.delta) }}</dd>
      <dt>变动前 / 后余额</dt><dd>{{ fmt(detail.balance == null ? null : detail.balance - detail.delta) }} / {{ fmt(detail.balance) }}</dd>
    </dl>
    <section v-if="detail && isRuntimeRental(detail)" aria-label="逐月结算">
      <h3>逐月结算</h3>
      <p v-if="settlementPending" role="status">正在读取逐月明细…</p>
      <el-alert v-else-if="settlementError" :title="settlementError" type="error" />
      <template v-else-if="settlement">
        <p v-if="settlement.source === 'reconciled'">根据历史流水及结算记录核对。</p>
        <el-table :data="settlement.periods" max-height="280">
          <el-table-column label="月份" min-width="115"><template #default="{ row }">{{ monthLabel.format(row.starts) }}</template></el-table-column>
          <el-table-column label="槽位调整" min-width="88"><template #default="{ row }">{{ row.before }} → {{ row.slots }}</template></el-table-column>
          <el-table-column label="本次结算" min-width="105"><template #default="{ row }">{{ row.amount < 0 ? '退款 ' : '扣费 ' }}{{ fmt(Math.abs(row.amount)) }}</template></el-table-column>
        </el-table>
      </template>
      <p v-else>这笔流水暂无可核对的逐月结算明细。</p>
    </section>
  </el-dialog>
</template>

<style scoped>
.finance-note { display: block; margin-inline-start: 16px; color: var(--app-muted); }
.finance-sheet { display: grid; grid-template-columns: minmax(0, 1fr); gap: 16px; min-height: 160px; width: 100%; max-width: 1380px; margin: auto; }
.finance-sheet > *, .finance-sheet section, .finance-sheet .el-table { min-width: 0; max-width: 100%; box-sizing: border-box; }
.finance-sheet .el-table { width: 100%; }
.finance-sheet :is(a, strong, p, small) { overflow-wrap: anywhere; }
.finance-sheet .finance-top > * { max-width: 100%; }
.finance-top, .finance-metrics, .finance-columns { display: flex; flex-wrap: wrap; align-items: center; gap: 12px; }
.finance-top a { margin-inline-start: auto; }
.finance-top h3 { margin: 0; }
.finance-sheet section, .finance-metrics>div { background: var(--app-surface); border: 1px solid var(--app-line); border-radius: 12px; padding: 16px; }
.finance-metrics>div { display: grid; grid-template-columns: minmax(0, 1fr); flex: 1 0 125px; min-width: 0; gap: 5px; }
.finance-metrics strong { color: #184d79; font-size: 19px; }
.finance-columns { align-items: stretch; }
.finance-columns>section { flex: 1; min-width: min(330px, 100%); }
.finance-composition { display: flex; align-items: center; gap: clamp(8px, 3vw, 24px); }
.finance-composition ul { flex: 1; min-width: 0; padding-inline-start: 18px; overflow-wrap: anywhere; }
.finance-ring { width: clamp(88px, 16vw, 132px); aspect-ratio: 1; flex: none; margin: 12px 0; display: grid; place-items: center; border-radius: 50%; }
.finance-ring strong { display: grid; place-items: center; border-radius: 50%; width: 76%; height: 76%; background: var(--app-surface); }
.finance-key { display: inline-block; width: 9px; height: 9px; border-radius: 50%; margin-inline-end: 8px; }
.finance-bars { display: flex; gap: 8px; overflow: auto; height: 190px; }
.finance-bars>div { flex: 1 0 52px; text-align: center; }
.finance-bar-pair { display: flex; height: 150px; align-items: end; justify-content: center; gap: 3px; border-bottom: 1px solid var(--app-line); }
.finance-bar-pair i { width: 13px; background: #25a084; border-radius: 3px 3px 0 0; }
.finance-bar-pair i + i { background: #1b6eae; }
.finance-bar-pair i.negative { background: #a54b6e; }
.finance-balance { width: 100%; max-height: 230px; }
</style>
