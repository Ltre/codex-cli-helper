<script setup lang="ts">
import { computed, ref, watch } from 'vue';
import { ElMessageBox } from 'element-plus';
import { displayTime } from './display-time';
import { generalTicketTextLimit, generalTicketTitles } from '../../../packages/general-tickets';

const props = defineProps<{ endpoint: string; customerName?: string; allowApplication?: boolean;
  request: (url: string, method?: string, body?: unknown) => Promise<any> }>();
const emit = defineEmits<{ changed: [] }>();
type Environment = { id: string; label: string; username?: string; slot: number | null };
type Plan = { environments: Environment[]; current: number; leases: { slot: number; expires: number }[]; periods: { month: number; starts: number }[]; fees: number[]; idleDaily: number; cancellableFrom: number };
type QuoteRow = { month: number; starts: number; before: number; slots: number; amount: number; cancelled?: boolean };
type Quote = { total: number; details: QuoteRow[]; cancelFrom?: number };
type SettlementQuote = Quote & { slots: number; months: number; operation: string };
const page = ref<'overview' | 'purchase'>();
const plan = ref<Plan>(), quote = ref<SettlementQuote>(), error = ref(''), pending = ref(false);
const count = ref(1), months = ref(1), disabledSlots = computed(() => plan.value?.environments.filter(row => row.slot === null).length ?? 0);
const review = ref<SettlementQuote>(), reviewOpen = ref(false), reviewError = ref('');
const cancelFrom = ref<number>();
const applicationOpen = ref(false), applicationBusy = ref(false);
const applicationReason = ref(''), applicationError = ref(''), applicationSent = ref(false);
let applicationAttempt: { id: string; reason: string } | undefined;
function showApplication() {
  applicationError.value = '';
  applicationOpen.value = true;
}
async function submitApplication() {
  const reason = applicationReason.value.trim();
  if (!reason || applicationBusy.value) return;
  if (applicationAttempt?.reason !== reason) applicationAttempt = { id: crypto.randomUUID(), reason };
  applicationBusy.value = true;
  applicationError.value = '';
  try {
    await props.request(props.endpoint + '/application', 'POST', applicationAttempt);
    applicationReason.value = '';
    applicationAttempt = undefined;
    applicationOpen.value = false;
    applicationSent.value = true;
  } catch (error) {
    applicationError.value = error instanceof Error ? error.message : '提交失败，请重试';
  } finally { applicationBusy.value = false; }
}
const term = computed(() => cancelFrom.value === undefined ? months.value : 0);
const readyQuote = computed(() => {
  const current = quote.value;
  if (current && current.slots === count.value && current.months === term.value && current.cancelFrom === cancelFrom.value) return current;
});
const amountLabel = computed(() => {
  const total = review.value?.total ?? 0;
  if (total > 0) return '本次应付';
  if (total < 0) return '本次应退';
  return '本次结算';
});
const monthText = new Intl.DateTimeFormat('zh-CN', { timeZone: 'Asia/Singapore', year: 'numeric', month: 'long' });
const compactMonth = (month: number) => String(Math.floor(month / 12)) + String(month % 12 + 1).padStart(2, '0');
const formatAmount = new Intl.NumberFormat('zh-CN');
const activeCount = computed(() => (plan.value?.environments.length ?? 0) - disabledSlots.value);
async function load() {
  const result: Plan = await props.request(props.endpoint);
  plan.value = result;
  return result;
}
async function open(kind: 'overview' | 'purchase') {
  page.value = kind; error.value = ''; plan.value = undefined; quote.value = undefined; cancelFrom.value = undefined;
  try {
    const latest = await load();
    if (kind === 'purchase') { count.value = latest.current || 1; months.value = 1; }
  } catch (reason: any) { error.value = reason.message; }
}
function openPurchase() { return open('purchase'); }
function openOverview() { return open('overview'); }
defineExpose({ openOverview });
watch([page, plan, count, term, cancelFrom], ([tab, data, slots, duration, cancellation], _, cleanup) => {
  if (tab !== 'purchase' || !data) return;
  let current = true;
  const timer = setTimeout(async () => {
    try {
      const result = await props.request(props.endpoint + '/quote', 'POST', { slots, months: duration, cancelFrom: cancellation });
      if (current) {
        quote.value = { ...result, slots, months: duration, operation: crypto.randomUUID() };
        error.value = '';
      }
    } catch (reason: any) { if (current) error.value = reason.message; }
  }, 180);
  quote.value = undefined;
  cleanup(() => { current = false; clearTimeout(timer); });
});
function canCancel(row: QuoteRow) {
  return !!plan.value && row.month >= plan.value.cancellableFrom && plan.value.periods.some(period => period.month === row.month);
}
async function markCancellation(row: QuoteRow) {
  const later = plan.value?.periods.filter(period => period.month > row.month).map(period => compactMonth(period.month)) ?? [];
  try {
    await ElMessageBox.confirm(later.length ?
      `退订此月（${compactMonth(row.month)}）租用，将连带退订后续 ${later.join('、')} 月份的租用，是否确定？` :
      `将 ${compactMonth(row.month)} 标记为待退订，是否确定？`,
      '核对退订月份', { confirmButtonText: '确定', cancelButtonText: '返回' });
    cancelFrom.value = row.month;
  } catch { /* Dismissal leaves the quote unchanged. */ }
}
async function assign(environment: Environment, slot: number) {
  if (slot > (plan.value?.current ?? 0)) { await open('purchase'); count.value = slot; return; }
  pending.value = true; error.value = '';
  try {
    await props.request(props.endpoint + '/' + environment.id, 'PUT', { slot: slot < 0 ? null : slot });
    await load(); emit('changed');
  } catch (reason: any) { error.value = reason.message; }
  finally { pending.value = false; }
}
function reviewPurchase() {
  if (!readyQuote.value || pending.value || reviewOpen.value) return;
  review.value = readyQuote.value;
  reviewError.value = '';
  reviewOpen.value = true;
}
async function purchase() {
  const confirmed = review.value;
  if (!reviewOpen.value || !confirmed || pending.value) return;
  pending.value = true; reviewError.value = '';
  try {
    const { operation, slots, months, total, cancelFrom: cancellation, details } = confirmed;
    await props.request(props.endpoint + '/purchase', 'POST', { operation, slots, months, expected: total, cancelFrom: cancellation,
      ...(cancellation === undefined ? {} : { expectedDetails: details }) });
    reviewOpen.value = false;
    await open('overview'); emit('changed');
  } catch (reason: any) { reviewError.value = reason.message; }
  finally { pending.value = false; }
}
</script>
<template>
  <div class="runtime-slot-buttons">
    <el-button @click="openOverview">槽位总览与管理</el-button>
    <el-button @click="openPurchase">购买与升降级</el-button>
  </div>
  <el-dialog :model-value="!!page" append-to-body fullscreen :title="page === 'purchase' ? '购买 / 调整运行环境槽位' : '运行环境槽位'"
    :close-on-press-escape="!reviewOpen && !applicationOpen" @close="page = undefined">
    <div class="runtime-slots">
      <el-alert v-if="error" :title="error" type="error" />
      <template v-if="plan && page === 'overview'">
        <div class="runtime-slot-kpis">
          <article>实际运行环境<strong>{{ plan.environments.length }} 个</strong><small>含闲置环境</small></article>
          <article>槽位总数<strong>{{ activeCount }} / {{ plan.current + 1 }}</strong><small>已占用 / 可用总数</small></article>
          <article>永久保留槽位<strong>1 个</strong><small>永久有效</small></article>
          <article>附加租用槽位<strong>{{ plan.current }} 个</strong><small>租用中</small></article>
        </div>
        <div class="runtime-slot-columns">
          <article><h3>运行环境列表</h3>
            <el-table :data="plan.environments" empty-text="暂无运行环境">
              <el-table-column label="运行环境" min-width="125"><template #default="{ row }">{{ row.label }} <small v-if="row.username">{{ row.username }}</small></template></el-table-column>
              <el-table-column label="选定占用槽位" min-width="190"><template #default="{ row }">
                <el-select :model-value="row.slot ?? -1" :disabled="pending" @change="(slot: number) => assign(row, slot)">
                  <el-option label="永久保留槽位" :value="0" />
                  <el-option v-for="slot in plan!.fees.length - 1" :key="slot" :label="'附加租用槽位 ' + slot + (slot > (plan?.current ?? 0) ? '（需租用）' : '')" :value="slot" />
                  <el-option label="未分配槽位（闲置）" :value="-1" />
                </el-select>
              </template></el-table-column>
            </el-table>
            <div v-if="allowApplication" class="runtime-application-row">
              <el-button text type="primary" @click="showApplication">{{ generalTicketTitles.environment }}</el-button>
              <span v-if="applicationSent" role="status">已提交，等待管理员处理</span>
            </div>
          </article>
          <aside>
            <article><h3>槽位有效期</h3><p>永久保留槽位 · 永久有效</p><p v-for="lease in plan.leases" :key="lease.slot">附加租用槽位 {{ lease.slot }} · {{ displayTime(lease.expires) }}</p></article>
            <article><h3>闲置环境及费用</h3><p>闲置运行环境 {{ disabledSlots }} 个</p><p>每日闲置费用 <strong>{{ disabledSlots * plan.idleDaily }}g 奶粉</strong></p></article>
          </aside>
        </div>
        <div class="runtime-slot-footer"><span v-if="activeCount >= plan.current + 1">所有槽位已占用，无法创建新运行环境。</span><el-button type="primary" @click="open('purchase')">购买 / 调整槽位</el-button></div>
      </template>
      <template v-else-if="plan && page === 'purchase'">
        <p>按月计算升降级差价与新增租期费用。永久保留槽位不计费。</p>
        <div class="runtime-slot-kpis purchase">
          <article>当前附加租用槽位<strong>{{ plan.current }} 个</strong></article>
          <article>剩余已付费月份（含当月）<strong>{{ plan.periods.length }} 个月</strong></article>
          <article>永久保留槽位<strong>1 个</strong></article>
        </div>
        <div class="runtime-slot-columns purchase">
          <article><h3>调整方案</h3><p>目标附加租用槽位数量</p>
            <el-radio-group v-model="count" :disabled="pending || reviewOpen || cancelFrom !== undefined" class="runtime-slot-rates">
              <el-radio v-for="slot in plan.fees.length - 1" :key="slot" :value="slot" border>{{ slot }} 个附加槽位 · {{ plan.fees[slot] }}g / 月</el-radio>
            </el-radio-group>
            <p>新增租用月数</p><el-input-number v-model="months" :min="plan.periods.length ? 0 : 1" :max="1200" :precision="0" :disabled="pending || reviewOpen || cancelFrom !== undefined" />
          </article>
          <article><h3>费用结算明细</h3>
            <el-table class="runtime-quote-table" :data="quote?.details ?? []" :row-class-name="({ row }: { row: QuoteRow }) => row.cancelled ? 'rental-cancelled' : ''" max-height="420" empty-text="等待有效报价">
              <el-table-column label="月份" min-width="115"><template #default="{ row }">{{ monthText.format(row.starts) }}</template></el-table-column>
              <el-table-column label="原槽位" prop="before" /><el-table-column label="调整后" prop="slots" />
              <el-table-column label="差额"><template #default="{ row }">{{ row.amount > 0 ? '+' : '' }}{{ row.amount }}g</template></el-table-column>
              <el-table-column label="租期操作" min-width="135"><template #default="{ row }">
                <span v-if="row.cancelled">待退订</span>
                <el-button v-else-if="canCancel(row)" text type="danger" :disabled="pending || reviewOpen" @click="markCancellation(row)">撤销此月租用</el-button>
              </template></el-table-column>
            </el-table>
            <div class="runtime-quote-narrow">
              <p v-if="!quote?.details.length">等待有效报价</p>
              <div v-for="row in quote?.details" :key="row.month" class="runtime-quote-row" :class="{ 'rental-cancelled': row.cancelled }">
                <strong>{{ monthText.format(row.starts) }}</strong>
                <span>槽位 {{ row.before }} → {{ row.slots }}</span>
                <span>差额 {{ row.amount > 0 ? '+' : '' }}{{ row.amount }}g</span>
                <span v-if="row.cancelled">待退订</span>
                <el-button v-else-if="canCancel(row)" text type="danger" :disabled="pending || reviewOpen" @click="markCancellation(row)">撤销此月租用</el-button>
              </div>
            </div>
            <el-button v-if="cancelFrom !== undefined" :disabled="pending || reviewOpen" text @click="cancelFrom = undefined">取消待退订</el-button>
            <p v-if="quote"><strong>{{ quote.total < 0 ? '合计应退' : '合计应付' }} {{ Math.abs(quote.total) }}g</strong></p>
          </article>
        </div>
        <div class="runtime-slot-footer">
          <el-button @click="open('overview')">返回总览</el-button>
          <el-button type="primary" :disabled="!readyQuote || pending || reviewOpen" @click="reviewPurchase">确认结算</el-button>
        </div>
      </template>
      <p v-else-if="!error" role="status">正在读取槽位…</p>
    </div>
  </el-dialog>
  <el-dialog v-if="allowApplication" v-model="applicationOpen" append-to-body align-center :title="generalTicketTitles.environment"
    width="min(480px, 92vw)" :close-on-click-modal="false" :close-on-press-escape="!applicationBusy" :show-close="!applicationBusy">
    <el-form label-position="top" @submit.prevent="submitApplication">
      <el-form-item label="申请理由" required>
        <el-input v-model="applicationReason" type="textarea" :rows="4" :maxlength="generalTicketTextLimit" show-word-limit
          :disabled="applicationBusy" placeholder="请说明创建新运行环境的用途" />
      </el-form-item>
      <el-alert v-if="applicationError" :title="applicationError" type="error" :closable="false" show-icon />
    </el-form>
    <template #footer>
      <el-button :disabled="applicationBusy" @click="applicationOpen = false">取消</el-button>
      <el-button type="primary" :disabled="!applicationReason.trim()" :loading="applicationBusy" @click="submitApplication">提交工单</el-button>
    </template>
  </el-dialog>
  <el-dialog v-model="reviewOpen" append-to-body align-center title="确认槽位结算" width="min(480px, 92vw)"
    class="runtime-settlement-dialog" :show-close="false" :close-on-click-modal="false" :close-on-press-escape="!pending">
    <div v-if="review" class="runtime-settlement">
      <div class="runtime-settlement-total" :class="{ refund: review.total < 0 }">
        <span>{{ amountLabel }}</span>
        <strong>{{ formatAmount.format(Math.abs(review.total)) }} <small>g 奶粉</small></strong>
      </div>
      <dl class="runtime-settlement-details">
        <div v-if="customerName"><dt>客户账号</dt><dd>{{ customerName }}</dd></div>
        <div v-if="review.cancelFrom !== undefined"><dt>退订月份</dt><dd>{{ review.details.filter(row => row.cancelled).map(row => compactMonth(row.month)).join('、') }}</dd></div>
        <template v-else><div><dt>调整后附加租用槽位</dt><dd>{{ review.slots }} 个</dd></div>
          <div><dt>新增租期</dt><dd>{{ review.months ? review.months + ' 个月' : '不延长' }}</dd></div></template>
      </dl>
      <el-alert v-if="reviewError" :title="reviewError" type="error" :closable="false" show-icon />
    </div>
    <template #footer>
      <div class="runtime-settlement-actions">
        <el-button :disabled="pending" @click="reviewOpen = false">返回修改</el-button>
        <el-button type="primary" :loading="pending" @click="purchase">{{ (review?.total ?? 0) > 0 ? '确认支付' : '确认调整' }}</el-button>
      </div>
    </template>
  </el-dialog>
</template>
<style scoped>
.runtime-quote-narrow { display: none; }
@media (max-width: 640px) {
  .runtime-quote-table { display: none; }
  .runtime-quote-narrow { display: block; max-height: 420px; overflow: auto; }
  .runtime-quote-row { display: grid; grid-template-columns: repeat(2, minmax(0, 1fr)); align-items: center; gap: 4px 8px; padding: 8px 0; border-bottom: 1px solid var(--app-line); font-size: 13px; }
  .runtime-quote-row .el-button { justify-self: start; padding-inline: 0; }
}
.runtime-slots { max-width: 1120px; margin-inline: auto; }
.runtime-slot-kpis, .runtime-slot-columns { display: grid; gap: 16px; margin-block: 16px; }
.runtime-slot-kpis { grid-template-columns: repeat(4, minmax(0, 1fr)); }
.runtime-slot-kpis.purchase { grid-template-columns: repeat(3, minmax(0, 1fr)); }
.runtime-slot-columns { grid-template-columns: 2fr 1fr; }
.runtime-slot-columns.purchase { grid-template-columns: 1fr 2fr; }
.runtime-slots article { min-width: 0; padding: 16px 20px; border: 1px solid var(--el-border-color-light); border-radius: 10px; }
.runtime-slots aside article + article { margin-top: 16px; }
.runtime-slot-kpis strong { display: block; margin-block: 10px; font-size: 24px; }
.runtime-slot-rates { display: grid; gap: 8px; max-height: min(42dvh, 380px); overflow-y: auto; }
.runtime-slot-footer { display: flex; flex-wrap: wrap; align-items: center; justify-content: flex-end; gap: 12px; }
.runtime-slot-buttons { display: flex; flex-wrap: wrap; gap: 8px; }
.runtime-application-row { display: flex; flex-wrap: wrap; align-items: center; gap: 4px 12px; padding-block: 4px; border-bottom: 1px solid var(--el-border-color-lighter); }
.runtime-application-row .el-button { text-decoration: underline; text-underline-offset: 3px; }
.runtime-application-row [role="status"] { color: var(--el-color-success); font-size: 13px; }
:global(.runtime-settlement-dialog) { --el-dialog-border-radius: 16px; --el-dialog-padding-primary: 22px; }
.runtime-settlement { max-height: calc(100dvh - 145px); overflow-y: auto; }
.runtime-settlement-total {
  display: grid; gap: 6px; padding: 16px 18px; border: 1px solid var(--app-line); border-radius: 10px;
  background: var(--app-subtle);
}
.runtime-settlement-total strong { color: var(--app-ink); font-size: 30px; line-height: 1.2; font-variant-numeric: tabular-nums; }
.runtime-settlement-total.refund strong { color: var(--el-color-success); }
.runtime-settlement-total small { font-size: 13px; font-weight: 500; }
.runtime-settlement-details { margin: 10px 0 0; }
.runtime-settlement-details > div {
  display: flex; align-items: baseline; justify-content: space-between; gap: 14px;
  padding: 10px 0; border-bottom: 1px solid var(--app-line);
}
.runtime-settlement-details dd { margin: 0; color: var(--app-ink); font-weight: 600; text-align: right; overflow-wrap: anywhere; }
.runtime-settlement .el-alert { margin-top: 12px; }
.runtime-settlement-actions { display: flex; justify-content: flex-end; gap: 10px; }
.runtime-settlement-actions .el-button { margin: 0; }
.runtime-slots :deep(.rental-cancelled .cell) { color: #b62938; text-decoration: line-through; }
@media (max-width: 680px) {
  .runtime-slot-kpis, .runtime-slot-kpis.purchase { grid-template-columns: repeat(2, minmax(0, 1fr)); }
  .runtime-slot-columns, .runtime-slot-columns.purchase { grid-template-columns: 1fr; }
}
</style>
