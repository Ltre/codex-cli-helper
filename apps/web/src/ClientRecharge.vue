<script setup lang="ts">
import { computed, onBeforeUnmount, reactive, ref, useId, watch } from 'vue';
import { ElMessageBox, ElNotification } from 'element-plus';
import { readRechargeImage } from './recharge-image';
import ComposerGlow from './ComposerGlow.vue';
const props = defineProps<{ request: (url: string, method?: string, body?: unknown) => Promise<any> }>();
type Prices = { currentSlots?: number; qr: string | null; monthly: [number, number][]; recharge: [number, number][]; slotPrices: number[]; slotYuanPrices: number[]; taskSlotYuan: number; version: number };
type SlotQuote = {
  slots: number; months: number; currentSlots: number; yuan: number; milkPerYuan: number;
  details: { month: number; starts: number; before: number; slots: number; amount: number }[];
};
const show = ref(false), waiting = ref(false), sent = ref(false), error = ref(''), prices = ref<Prices>(), proof = ref<string[]>([]);
const form = reactive({ plan: false, rent: false, exchange: false, parallel: false, monthly: 30, months: 1, slots: 1, slotMonths: 1,
  taskSlots: 1, taskMonths: 1, exchangeYuan: 10, note: '' });
let operation = '';
const quotedRent = ref<SlotQuote>(), quoteError = ref('');
const membershipMonthsId = useId(), rentalMonthsId = useId(), taskMonthsId = useId();
const proofArea = ref<HTMLElement>(), proofGlow = ref(false), reviewing = ref(false);
let proofTimer: ReturnType<typeof setTimeout> | undefined, proofRequest = 0;
const monthText = new Intl.DateTimeFormat('zh-CN', { timeZone: 'Asia/Singapore', year: 'numeric', month: 'long' });
const amountText = new Intl.NumberFormat('zh-CN', { maximumFractionDigits: 2 });
const quote = computed(() => {
  const result = quotedRent.value;
  if (form.rent && result && result.slots === form.slots && result.months === form.slotMonths) return result;
});
const breakdown = computed(() => {
  const result = quote.value;
  if (!result || (result.currentSlots === result.slots &&
      !result.details.some(row => row.before > 0 && (row.before !== row.slots || row.amount !== 0)))) return;
  let supplement = 0, refund = 0, renewal = 0;
  for (const row of result.details) {
    if (row.before === 0) renewal += row.amount;
    else if (row.amount < 0) refund -= row.amount;
    else supplement += row.amount;
  }
  return { supplement, refund, renewal };
});
const monthlyYuan = computed(() => form.plan ? form.monthly * form.months : 0);
const slotYuan = computed(() => quote.value?.yuan ?? 0);
const exchangeYuan = computed(() => form.exchange ? form.exchangeYuan : 0);
const exchangeMilk = computed(() => prices.value?.recharge.find(([price]) => price === exchangeYuan.value)?.[1] ?? 0);
const taskYuan = computed(() => form.parallel ? form.taskSlots * form.taskMonths * (prices.value?.taskSlotYuan ?? 0) : 0);
const total = computed(() => monthlyYuan.value + slotYuan.value + exchangeYuan.value + taskYuan.value);
const payable = computed(() => !form.rent || !!quote.value && slotYuan.value > 0);
function slotAmount(amount: number) { return amountText.format(Math.abs(amount) / quote.value!.milkPerYuan); }
watch(() => [show.value, form.rent, form.slots, form.slotMonths] as const, ([active, rent, slots, months], _, cleanup) => {
  quotedRent.value = undefined; quoteError.value = '';
  if (!active || !rent) return;
  let current = true;
  const timer = setTimeout(async () => {
    try {
      const result = await props.request('/account/recharge/slot-quote', 'POST', { slots, months });
      if (current) {
        quotedRent.value = { ...result, slots, months };
      }
    } catch (reason: any) { if (current) quoteError.value = reason.message; }
  }, 150);
  cleanup(() => { current = false; clearTimeout(timer); });
});
async function open() {
  if (waiting.value) return;
  waiting.value = true; error.value = '';
  try {
    prices.value = await props.request('/account/recharge');
    if (!prices.value?.qr) { window.alert('该功能未开放'); return; }
    if (sent.value || !operation) {
      operation = crypto.randomUUID(); sent.value = false; proof.value = [];
      form.slots = Math.min((prices.value.currentSlots ?? 0) + 1, prices.value.slotPrices.length - 1);
      Object.assign(form, { plan: false, rent: false, exchange: false, parallel: false, months: 1, slotMonths: 1, taskSlots: 1, taskMonths: 1, note: '' });
    }
    show.value = true;
  } catch (reason: any) { error.value = reason.message; }
  finally { waiting.value = false; }
}
async function selectProof(event: Event) {
  const input = event.target as HTMLInputElement;
  const files = Array.from(input.files ?? []);
  input.value = '';
  if (proof.value.length + files.length > 4) { error.value = '每张工单最多附 4 张截图。'; return; }
  try { proof.value = [...proof.value, ...await Promise.all(files.map(readRechargeImage))]; error.value = ''; }
  catch (reason: any) { error.value = reason.message; }
}
async function focusProof() {
  const area = proofArea.value, panel = area?.closest('.el-dialog__body');
  if (!(panel instanceof HTMLElement) || !area) return;
  const revision = ++proofRequest;
  proofGlow.value = false;
  clearTimeout(proofTimer);
  const target = Math.max(0, Math.min(panel.scrollHeight - panel.clientHeight,
    panel.scrollTop + area.getBoundingClientRect().top - panel.getBoundingClientRect().top - 12));
  panel.scrollTo({ top: target, behavior: matchMedia('(prefers-reduced-motion: reduce)').matches ? 'instant' : 'smooth' });
  const deadline = performance.now() + 850;
  while (show.value && revision === proofRequest && Math.abs(panel.scrollTop - target) > 2 && performance.now() < deadline)
    await new Promise(requestAnimationFrame);
  if (!show.value || revision !== proofRequest) return;
  if (Math.abs(panel.scrollTop - target) > 2) panel.scrollTo({ top: target, behavior: 'instant' });
  proofGlow.value = true;
  proofTimer = setTimeout(() => { proofGlow.value = false; }, 3000);
}
onBeforeUnmount(() => { proofRequest++; clearTimeout(proofTimer); });
async function submit() {
  if (waiting.value || reviewing.value || sent.value) return;
  if (!proof.value.length) { await focusProof(); return; }
  if (!total.value || !payable.value) { error.value = '请先选择充值项目并核对金额。'; return; }
  const amount = total.value;
  const payload = { id: operation, version: prices.value?.version, monthly: form.plan ? form.monthly : 0,
    months: form.months, slots: form.rent ? form.slots : 0, slotMonths: form.slotMonths, exchange: exchangeYuan.value,
    expectedSlotYuan: slotYuan.value, taskSlots: form.parallel ? form.taskSlots : 0, taskMonths: form.taskMonths,
    note: form.note, proof: proof.value.map(image => image.slice(image.indexOf(',') + 1)) };
  const summary = [
    monthlyYuan.value && `基础月费：${form.monthly} 元/月 × ${form.months} 个月`,
    slotYuan.value && `运行环境槽位：${form.slots} 个，新增 ${form.slotMonths} 个月，应付 ${amountText.format(slotYuan.value)} 元`,
    exchangeYuan.value && `奶粉兑换：${exchangeYuan.value} 元兑 ${exchangeMilk.value}g`,
    taskYuan.value && `并行任务槽位：${form.taskSlots} 个 × ${form.taskMonths} 个月，应付 ${amountText.format(taskYuan.value)} 元`,
    `支付凭证 ${proof.value.length} 张 · 合计 ${amountText.format(amount)} 元`,
    form.note.trim() && '备注：' + form.note.trim(),
  ].filter(Boolean).join('\n');
  reviewing.value = true;
  try { await ElMessageBox.confirm(summary, '核对充值工单', { confirmButtonText: '确认提交', cancelButtonText: '返回修改',
    customClass: 'recharge-confirmation' }); }
  catch { return; }
  finally { reviewing.value = false; }
  if (!show.value) return;
  waiting.value = true; error.value = '';
  try {
    const result = await props.request('/account/recharge', 'POST', payload);
    sent.value = true;
    show.value = false;
    ElNotification({ title: '充值工单已提交', message: '工单 ' + result.id + ' · 等待人工核对', type: 'success', position: 'bottom-right' });
  } catch (reason: any) { error.value = reason.message; }
  finally { waiting.value = false; }
}
</script>
<template>
  <el-button :loading="waiting && !show" @click="open">扫码充值</el-button>
  <el-alert v-if="error && !show" :title="error" type="error" />
  <el-dialog v-model="show" append-to-body class="recharge-dialog" title="扫码充值" width="min(820px, 95vw)" top="5dvh" :close-on-click-modal="false">
    <template v-if="prices?.qr">
      <div class="recharge-top">
        <div class="recharge-qr"><img :src="prices.qr" alt="微信收款二维码"><strong>微信扫码支付</strong></div>
        <div class="recharge-prices">
          <h3>奶粉兑换</h3><ul><li v-for="[yuan, milk] in prices.recharge" :key="yuan">{{ yuan }} 元 · {{ milk }}g</li></ul>
          <h3>基础月费</h3><ul><li v-for="([yuan, milk], index) in prices.monthly" :key="yuan">{{ yuan }} 元/月 · {{ milk }}g · 1 个永久保留运行环境槽位 · 每环境 {{ index + 1 }} 个基础并行任务槽位</li></ul>
          <h3>附加运行环境槽位</h3><ul><li v-for="slot in prices.slotPrices.length - 1" :key="slot">{{ slot }} 个 · {{ prices.slotYuanPrices[slot] }} 元/月（{{ prices.slotPrices[slot] }}g）</li></ul>
        </div>
      </div>
      <el-form label-position="top" @submit.prevent="submit">
        <el-form-item label="充值渠道">微信</el-form-item>
        <div ref="proofArea" class="recharge-proof-area"><ComposerGlow :active="proofGlow" :cycle="1000" :fade-out="0" />
        <el-form-item label="支付凭证（带订单号的支付成功截图）">
          <input type="file" multiple accept="image/png,image/jpeg,image/webp" @change="selectProof">
          <div class="recharge-proof"><div v-for="(image, index) in proof" :key="index"><img :src="image" :alt="'支付凭证 ' + (index + 1)"><el-button text @click="proof.splice(index, 1)">移除</el-button></div></div>
        </el-form-item></div>
        <div class="recharge-line">
          <el-checkbox v-model="form.plan">月费</el-checkbox>
          <template v-if="form.plan"><el-select v-model="form.monthly" aria-label="月费档位"><el-option v-for="[price] in prices.monthly" :key="price" :value="price" :label="price + ' 元/月'" /></el-select>
            <div class="recharge-months">
              <label :for="membershipMonthsId">选择月数</label>
              <el-input-number :id="membershipMonthsId" v-model="form.months" :min="1" :max="1200" :precision="0" aria-label="月费月数" />
            </div>
          </template>
        </div>
        <div class="recharge-line">
          <el-checkbox v-model="form.rent">运行环境槽位租用</el-checkbox>
          <template v-if="form.rent"><span>附加槽位总数</span><el-input-number v-model="form.slots" :min="1" :max="prices.slotPrices.length - 1" :precision="0" aria-label="槽位数量" />
            <div class="recharge-months">
              <label :for="rentalMonthsId">选择月数</label>
              <el-input-number :id="rentalMonthsId" v-model="form.slotMonths" :min="1" :max="1200" :precision="0" aria-label="租用月数" />
            </div>
          </template>
        </div>
        <div class="recharge-line">
          <el-checkbox v-model="form.exchange">兑换奶粉</el-checkbox>
          <el-select v-if="form.exchange" v-model="form.exchangeYuan" aria-label="奶粉兑换档位"><el-option v-for="[price, milk] in prices.recharge" :key="price" :value="price" :label="price + ' 元兑 ' + milk + 'g'" /></el-select>
        </div>
        <div class="recharge-line">
          <el-checkbox v-model="form.parallel">并行任务槽位租用</el-checkbox>
          <template v-if="form.parallel">
            <el-input-number v-model="form.taskSlots" :min="1" :max="16" :precision="0" aria-label="并行任务槽位数量" />
            <div class="recharge-months"><label :for="taskMonthsId">选择月数</label>
              <el-input-number :id="taskMonthsId" v-model="form.taskMonths" :min="1" :max="1200" :precision="0" />
            </div>
          </template>
        </div>
        <section v-if="quote && breakdown" class="recharge-slot-breakdown" aria-label="槽位结算明细">
          <h3>槽位结算明细 <span>{{ quote.currentSlots }} 个 → {{ quote.slots }} 个</span></h3>
          <div class="recharge-slot-totals">
            <span>已付月份补差 {{ slotAmount(breakdown.supplement) }} 元</span>
            <span>已付月份退差 {{ slotAmount(breakdown.refund) }} 元</span>
            <span>新增租期 {{ slotAmount(breakdown.renewal) }} 元</span>
          </div>
          <div class="recharge-slot-months" tabindex="0" role="region" aria-label="按月查阅槽位差额">
            <table aria-label="每月槽位结算明细">
              <thead><tr><th scope="col">月份</th><th scope="col">附加槽位</th><th scope="col">结算明细</th></tr></thead>
              <tbody>
                <tr v-for="(row, index) in quote.details" :key="row.month">
                  <td>{{ monthText.format(row.starts) }}</td>
                  <td>{{ row.before }} → {{ row.slots }}</td>
                  <td v-if="row.before === 0">新增 {{ slotAmount(row.amount) }} 元</td>
                  <td v-else-if="row.amount > 0">补差 {{ slotAmount(row.amount) }} 元</td>
                  <td v-else-if="row.amount < 0">退差 {{ slotAmount(row.amount) }} 元</td>
                  <td v-else>{{ index === 0 && row.before > row.slots ? '当月不退差' : '无差额' }}</td>
                </tr>
              </tbody>
            </table>
          </div>
          <p class="recharge-slot-net"><strong>{{ slotYuan < 0 ? '槽位净应退' : '槽位净应付' }} {{ amountText.format(Math.abs(slotYuan)) }} 元</strong></p>
        </section>
        <p>运行环境槽位租用 {{ form.rent && !quote ? '待核算' : amountText.format(slotYuan) + ' 元' }} · 基础月费 {{ monthlyYuan }} 元 · 奶粉兑换 {{ exchangeYuan }} 元（{{ exchangeMilk }}g） · 并行任务槽位租用 {{ taskYuan }} 元</p>
        <p v-if="form.rent && !quote && !quoteError" role="status">正在核算槽位费用…</p>
        <el-alert v-if="quoteError" :title="quoteError" type="error" />
        <el-alert v-if="quote && !payable" title="当前方案没有应收槽位费用，请到「购买与升降级」调整。" type="info" :closable="false" />
        <p v-if="payable"><strong>应充值合计 {{ amountText.format(total) }} 元</strong></p>
        <el-form-item label="备注"><el-input v-model="form.note" type="textarea" maxlength="1500" placeholder="买月费会员几个月；租用运行环境槽位几个；选择哪个档位充值奶粉或要求得到多少奶粉；其它要求" /></el-form-item>
        <el-alert v-if="error" :title="error" type="error" />
        <el-button type="primary" native-type="submit" :loading="waiting" :disabled="reviewing">提交充值工单</el-button>
      </el-form>
    </template>
  </el-dialog>
</template>
<style scoped>
:global(.recharge-dialog) { max-height: 90dvh; display: flex; flex-direction: column; }
:global(.recharge-dialog .el-dialog__body) { min-height: 0; overflow-y: auto; }
:global(.recharge-confirmation .el-message-box__message) { white-space: pre-wrap; overflow-wrap: anywhere; }
.recharge-proof-area { position: relative; border-radius: 8px; }
.recharge-top { display: grid; grid-template-columns: minmax(160px, .85fr) 1.15fr; margin-block-end: 20px; }
.recharge-qr { display: grid; align-content: start; justify-items: center; gap: 8px; padding: 16px; }
.recharge-qr img { width: min(100%, 260px); height: auto; }
.recharge-prices { border-inline-start: 1px solid var(--el-border-color); box-shadow: -5px 0 12px -11px #526072; padding-inline-start: 20px; }
.recharge-prices h3 { margin-block: 6px; }
.recharge-prices ul { padding-inline-start: 20px; margin-block: 6px 12px; }
.recharge-line, .recharge-proof { display: flex; flex-wrap: wrap; align-items: center; gap: 8px; margin-block: 8px; }
.recharge-line .el-select { width: min(200px, 100%); }
.recharge-months { display: flex; flex-wrap: wrap; align-items: center; gap: 8px; }
.recharge-months label { white-space: nowrap; }
.recharge-slot-breakdown { margin-block: 16px; padding: 12px; border: 1px solid var(--app-line); border-radius: 10px; background: var(--app-subtle); }
.recharge-slot-breakdown h3 { margin: 0 0 8px; font-size: 15px; }
.recharge-slot-breakdown h3 span { margin-inline-start: 8px; font-size: 13px; font-weight: 500; }
.recharge-slot-totals { display: flex; flex-wrap: wrap; gap: 6px 16px; margin-bottom: 8px; }
.recharge-slot-months { max-height: 180px; overflow: auto; }
.recharge-slot-months table { width: 100%; border-collapse: collapse; text-align: start; font-variant-numeric: tabular-nums; }
.recharge-slot-months th, .recharge-slot-months td { padding: 6px; text-align: start; border-bottom: 1px solid var(--app-line); }
.recharge-slot-months th { position: sticky; top: 0; background: var(--app-subtle); }
.recharge-slot-net { margin: 10px 0 0; color: var(--app-ink); }
.recharge-proof img { display: block; width: 60px; height: 60px; object-fit: cover; border-radius: 5px; }
@media (max-width: 510px) { .recharge-top { grid-template-columns: 1fr; } .recharge-prices { border-inline-start: 0; padding-inline-start: 0; box-shadow: none; } }
</style>
