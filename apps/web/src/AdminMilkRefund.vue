<script setup lang="ts">
import { onMounted, ref } from 'vue';
import { ElMessageBox } from 'element-plus';
import { displayTime } from './display-time';

const props = defineProps<{ account: number; request: (url: string, method?: string, body?: any) => Promise<any>; open: boolean }>();
const emit = defineEmits<{ close: []; changed: [] }>();
const endpoint = '/admin/accounts/' + props.account;
const data = ref<any>(), quote = ref<{ reference: string; period: number; grams: number; cents: number }>(), error = ref(''), busy = ref(false), result = ref('');
const yuan = (cents: number) => new Intl.NumberFormat('zh-CN', { maximumFractionDigits: 2 }).format(cents / 100) + ' 元';
async function load() { data.value = await props.request(endpoint + '/refund-records'); }
onMounted(() => { void run(load); });
async function run(action: () => Promise<void>) {
  if (busy.value) return;
  busy.value = true; error.value = '';
  try { await action(); }
  catch (reason: any) { if (reason !== 'cancel' && reason !== 'close') error.value = reason.message || '操作未完成'; }
  finally { busy.value = false; }
}
async function preview(reference: string, period: number) {
  quote.value = undefined; result.value = '';
  await run(async () => { quote.value = await props.request(endpoint + '/refund-quote', 'POST', { reference, period }); });
}
async function submit() {
  const selected = quote.value;
  if (!selected) return;
  await run(async () => {
    await ElMessageBox.confirm(`将收回 ${selected.grams}g 奶粉，登记 ${yuan(selected.cents)} 人民币退款${selected.period < 0 ? '。' : '并取消此套餐周期。'}人民币需人工退回。`,
      '确认登记退款', { confirmButtonText: '确认登记', cancelButtonText: '返回核对', type: 'warning' });
    const record = await props.request(endpoint + '/refund', 'POST', selected);
    quote.value = undefined;
    result.value = `已登记 ${yuan(record.cents)}，收回 ${record.grams}g。`;
    emit('changed');
    await load();
  });
}
</script>

<template>
  <el-dialog :model-value="open" append-to-body title="套餐取消与退款" width="min(760px, 95vw)" :close-on-click-modal="false" @close="emit('close')">
    <el-alert v-if="error" :title="error" type="error" />
    <el-alert v-if="result" :title="result" type="success" />
    <div v-if="data" v-loading="busy">
      <h3>基础月费</h3>
      <el-table :data="data.monthly" max-height="250" empty-text="没有可取消的套餐周期">
        <el-table-column label="生效日期" min-width="150"><template #default="{ row }">{{ displayTime(row.starts) }}</template></el-table-column>
        <el-table-column label="截止日期" min-width="150"><template #default="{ row }">{{ displayTime(row.ends) }}</template></el-table-column>
        <el-table-column label="套餐" min-width="95"><template #default="{ row }">{{ row.tier }} 元 · {{ row.milk }}g</template></el-table-column>
        <el-table-column width="115"><template #default="{ row }"><span v-if="row.cents != null">已登记 {{ yuan(row.cents) }}</span><el-button v-else text @click="preview(row.reference, row.period)">取消该月</el-button></template></el-table-column>
      </el-table>
      <h3>原充值记录</h3>
      <el-table :data="data.recharge" max-height="280" empty-text="没有充值记录">
        <el-table-column label="入账时间" min-width="150"><template #default="{ row }">{{ displayTime(row.occurred) }}</template></el-table-column>
        <el-table-column label="转账参考号" prop="reference" min-width="130" show-overflow-tooltip />
        <el-table-column label="实收及奶粉" min-width="98"><template #default="{ row }">{{ row.yuan }} 元 · {{ row.issued }}g</template></el-table-column>
        <el-table-column width="115"><template #default="{ row }"><span v-if="row.cents != null">已登记 {{ yuan(row.cents) }}</span><el-button v-else text @click="preview(row.reference, -1)">计算退款</el-button></template></el-table-column>
      </el-table>
    </div>
    <p v-if="quote">本次收回 {{ quote.grams }}g · 人工实际退款 {{ yuan(quote.cents) }} <el-button type="warning" :loading="busy" @click="submit">登记退款</el-button></p>
  </el-dialog>
</template>
