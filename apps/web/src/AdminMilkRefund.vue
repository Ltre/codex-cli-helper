<script setup lang="ts">
import { onMounted, ref } from 'vue';
import { ElMessageBox } from 'element-plus';
import { displayTime } from './display-time';

const props = defineProps<{ account: number; request: (url: string, method?: string, body?: any) => Promise<any>; open: boolean }>();
const emit = defineEmits<{ close: []; changed: [] }>();
const endpoint = '/admin/accounts/' + props.account;
type Refund = { reference: string; period: number; grams: number; cents: number; verified?: number };
const data = ref<any>(), quote = ref<Refund>(), error = ref(''), busy = ref(false), result = ref('');
const reviewOpen = ref(false), receiptLabel = ref('');
const amount = (cents: number) => new Intl.NumberFormat('zh-CN', { maximumFractionDigits: 2 }).format(cents / 100);
async function load() { data.value = await props.request(endpoint + '/refund-records'); }
onMounted(() => { void run(load); });
async function run(action: () => Promise<void>) {
  if (busy.value) return;
  busy.value = true; error.value = '';
  try { await action(); }
  catch (reason: any) { if (reason !== 'cancel' && reason !== 'close') error.value = reason.message || '操作未完成'; }
  finally { busy.value = false; }
}
async function preview(row: any, period: number) {
  quote.value = undefined; result.value = '';
  receiptLabel.value = period < 0 ? row.reference : displayTime(row.starts) + ' ～ ' + displayTime(row.ends);
  reviewOpen.value = true;
  await run(async () => { quote.value = await props.request(endpoint + '/refund-quote', 'POST', { reference: row.reference, period }); });
}
async function submit() {
  const selected = quote.value;
  if (!selected) return;
  await run(async () => {
    const record = await props.request(endpoint + '/refund', 'POST', selected);
    reviewOpen.value = false;
    quote.value = undefined;
    result.value = `已收回 ${record.grams}g。待人工退款 ${amount(record.cents)} 元。`;
    await load();
    emit('changed');
  });
}
async function verify(row: Refund, period: number) {
  await run(async () => {
    await ElMessageBox.confirm(`确认已在线下核实退款 ${amount(row.cents)} 元？`, '核实人工退款',
      { confirmButtonText: '已核实退款', cancelButtonText: '返回', type: 'warning' });
    await props.request(endpoint + '/refund/verify', 'POST', { reference: row.reference, period, cents: row.cents });
    result.value = `已核实退款${amount(row.cents)}元`;
    await load();
  });
}
</script>

<template>
  <el-dialog :model-value="open" append-to-body title="套餐取消与退款" width="min(760px, 95vw)" :close-on-click-modal="false" @close="emit('close')">
    <el-alert v-if="error && !reviewOpen" :title="error" type="error" />
    <el-alert v-if="result" :title="result" type="success" />
    <div v-if="data" v-loading="busy">
      <h3>基础月费</h3>
      <el-table :data="data.monthly" max-height="250" empty-text="没有可取消的套餐周期">
        <el-table-column label="生效日期" min-width="150"><template #default="{ row }">{{ displayTime(row.starts) }}</template></el-table-column>
        <el-table-column label="截止日期" min-width="150"><template #default="{ row }">{{ displayTime(row.ends) }}</template></el-table-column>
        <el-table-column label="套餐" min-width="95"><template #default="{ row }">{{ row.tier }} 元 · {{ row.milk }}g</template></el-table-column>
        <el-table-column label="退款处理" min-width="165"><template #default="{ row }">
          <span v-if="row.verified">已核实退款{{ amount(row.cents) }}元</span>
          <div v-else-if="row.cents != null"><span class="refund-pending">待人工退款 {{ amount(row.cents) }} 元</span><el-button text @click="verify(row, row.period)">已核实退款</el-button></div>
          <el-button v-else text @click="preview(row, row.period)">取消该月</el-button>
        </template></el-table-column>
      </el-table>
      <h3>原充值记录</h3>
      <el-table :data="data.recharge" max-height="280" empty-text="没有充值记录">
        <el-table-column label="入账时间" min-width="150"><template #default="{ row }">{{ displayTime(row.occurred) }}</template></el-table-column>
        <el-table-column label="转账参考号" prop="reference" min-width="130" show-overflow-tooltip />
        <el-table-column label="实收及奶粉" min-width="98"><template #default="{ row }">{{ row.yuan }} 元 · {{ row.issued }}g</template></el-table-column>
        <el-table-column label="退款处理" min-width="165"><template #default="{ row }">
          <span v-if="row.verified">已核实退款{{ amount(row.cents) }}元</span>
          <div v-else-if="row.cents != null"><span class="refund-pending">待人工退款 {{ amount(row.cents) }} 元</span><el-button text @click="verify(row, -1)">已核实退款</el-button></div>
          <el-button v-else text @click="preview(row, -1)">计算退款</el-button>
        </template></el-table-column>
      </el-table>
    </div>
  </el-dialog>
  <el-dialog v-model="reviewOpen" append-to-body align-center title="核对退款" width="min(460px, 92vw)"
    :close-on-click-modal="false" :close-on-press-escape="!busy" :show-close="!busy">
    <el-alert v-if="error" :title="error" type="error" />
    <p v-if="busy && !quote" role="status">正在核算…</p>
    <div v-if="quote">
      <p class="refund-reference">{{ receiptLabel }}</p>
      <dl class="refund-quote">
        <div><dt>人工应退</dt><dd>{{ amount(quote.cents) }} 元</dd></div>
        <div><dt>收回奶粉</dt><dd>{{ quote.grams }}g</dd></div>
      </dl>
      <p>确认后进入「待人工退款」。线下退款后，可回来核实结果。</p>
    </div>
    <template #footer>
      <el-button :disabled="busy" @click="reviewOpen = false">返回</el-button>
      <el-button type="primary" :disabled="!quote" :loading="busy" @click="submit">{{ quote?.period === -1 ? '确定执行退款' : '确定执行退订' }}</el-button>
    </template>
  </el-dialog>
</template>
<style scoped>
.refund-reference { color: var(--app-muted); overflow-wrap: anywhere; }
.refund-pending { display: block; color: #9c5618; }
.refund-quote { display: grid; grid-template-columns: 1fr 1fr; gap: 12px; }
.refund-quote > div { padding: 12px; border: 1px solid var(--app-line); border-radius: 10px; background: var(--app-subtle); }
.refund-quote dd { margin: 6px 0 0; color: var(--app-ink); font-size: 22px; font-weight: 650; }
</style>
