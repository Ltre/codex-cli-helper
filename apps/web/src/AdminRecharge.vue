<script setup lang="ts">
import { onMounted, ref } from 'vue';
import { displayTime } from './display-time';
import { readRechargeImage } from './recharge-image';

const props = defineProps<{ mode: 'operations' | 'tickets'; request: (url: string, method?: string, body?: unknown) => Promise<any> }>();
const info = ref<any>(), rows = ref<any[]>([]), ticket = ref<any>();
const qr = ref<string | null>(), token = ref(''), chat = ref(''), note = ref(''), error = ref(''), pending = ref(false);
const rentQuote = ref<{ total: number; yuan: number }>(), receiveReference = ref(''), received = ref<number>();
const statuses: Record<string, string> = { pending: '待处理', processed: '已处理', returned: '已退单' };
async function act(work: () => Promise<void>) {
  if (pending.value) return;
  pending.value = true; error.value = '';
  try { await work(); } catch (reason: any) { error.value = reason.message; }
  finally { pending.value = false; }
}
async function load() {
  if (props.mode === 'operations') {
    info.value = await props.request('/admin/operations');
    chat.value = info.value.chat ?? '';
    qr.value = undefined; token.value = '';
  } else rows.value = await props.request('/admin/recharge-tickets');
}
onMounted(() => act(load));
async function selectQr(event: Event) {
  const file = (event.target as HTMLInputElement).files?.[0];
  if (file) await act(async () => { qr.value = await readRechargeImage(file); });
}
async function save(removeToken = false) {
  await act(async () => {
    await props.request('/admin/operations', 'PUT', {
      ...(qr.value !== undefined ? { qr: qr.value === null ? null : qr.value.slice(qr.value.indexOf(',') + 1) } : {}),
      ...(removeToken ? { bot: null } : token.value.trim() ? { bot: token.value.trim() } : {}),
      chat: chat.value.trim() || null,
    });
    await load();
  });
}
async function read(id: string) {
  await act(async () => {
    ticket.value = await props.request('/admin/recharge-tickets/' + id); note.value = ticket.value.handling ?? '';
    rentQuote.value = undefined; receiveReference.value = ''; received.value = undefined;
  });
}
async function quoteRental() {
  await act(async () => {
    rentQuote.value = await props.request('/admin/recharge-tickets/' + ticket.value.id + '/runtime-quote');
  });
}
async function fulfillRental() {
  if (!rentQuote.value) return;
  const total = rentQuote.value.total, id = ticket.value.id;
  await act(async () => {
    await props.request('/admin/recharge-tickets/' + id + '/runtime', 'POST',
      { expected: total, reference: receiveReference.value, yuan: received.value });
    ticket.value = await props.request('/admin/recharge-tickets/' + id);
    rentQuote.value = undefined;
  });
}
async function resolve(status: 'processed' | 'returned') {
  await act(async () => {
    ticket.value = await props.request('/admin/recharge-tickets/' + ticket.value.id, 'PUT', { status, note: note.value });
    await load();
  });
}
</script>
<template>
  <section class="admin-panel">
    <div class="table-heading"><h2>{{ mode === 'operations' ? '运营信息配置' : '充值工单' }}</h2><el-button text :loading="pending" @click="act(load)">刷新</el-button></div>
    <el-alert v-if="error && !ticket" :title="error" type="error" />
    <el-form v-if="mode === 'operations'" label-position="top" @submit.prevent="save()">
      <el-form-item label="微信收款码">
        <div class="operations-qr"><img v-if="qr ?? (qr === undefined ? info?.qr : null)" :src="qr ?? info?.qr" alt="微信收款码"><input type="file" accept="image/png,image/jpeg,image/webp" @change="selectQr">
          <el-button v-if="qr || info?.qr && qr !== null" text @click="qr = null">移除收款码</el-button>
        </div>
      </el-form-item>
      <h3>Telegram 通知渠道</h3>
      <el-form-item label="Bot API Token"><el-input v-model="token" type="password" autocomplete="new-password" :placeholder="info?.telegramConfigured ? '已配置，留空保留' : '输入 Bot API Token'" /></el-form-item>
      <el-form-item label="Chat ID"><el-input v-model="chat" placeholder="输入接收会话的数字 ID" /></el-form-item>
      <el-button type="primary" native-type="submit" :loading="pending">保存配置</el-button>
      <el-button v-if="info?.telegramConfigured" text @click="save(true)">清除 Telegram Token</el-button>
    </el-form>
    <el-table v-else :data="rows" v-loading="pending" empty-text="暂无充值工单">
      <el-table-column prop="username" label="客户" />
      <el-table-column label="提交时间" min-width="160"><template #default="{ row }">{{ displayTime(row.created) }}</template></el-table-column>
      <el-table-column label="申报金额" width="110"><template #default="{ row }">{{ row.yuan }} 元</template></el-table-column>
      <el-table-column label="状态" width="105"><template #default="{ row }">{{ statuses[row.status] }}</template></el-table-column>
      <el-table-column label="通知" width="100"><template #default="{ row }">{{ row.notified ? '已发送' : '待发送' }}</template></el-table-column>
      <el-table-column label="操作" width="90"><template #default="{ row }"><el-button text @click="read(row.id)">查看</el-button></template></el-table-column>
    </el-table>
  </section>
  <el-dialog :model-value="!!ticket" append-to-body title="充值工单详情" width="min(700px, 95vw)" @close="ticket = undefined">
    <template v-if="ticket">
      <p>{{ ticket.username }} · {{ statuses[ticket.status] }} · 申报合计 {{ ticket.yuan }} 元</p>
      <p>运行环境槽位租用 {{ ticket.items.slotYuan ?? 0 }} 元 · 基础月费 {{ ticket.items.monthlyYuan ?? 0 }} 元 · 奶粉兑换 {{ ticket.items.exchange }} 元（{{ ticket.items.exchangeMilk ?? 0 }}g）</p>
      <p v-if="ticket.items.slots">申请租用 {{ ticket.items.slots }} 个运行环境槽位 · {{ ticket.items.slotMonths }} 个月</p>
      <p v-if="ticket.items.monthly">基础月费 {{ ticket.items.monthly }} 元/月 · {{ ticket.items.months }} 个月</p>
      <p v-if="ticket.note">{{ ticket.note }}</p>
      <div class="admin-payment-proof"><el-image v-for="image in ticket.proof" :key="image" :src="image" :preview-src-list="ticket.proof" preview-teleported fit="cover" alt="支付凭证" /></div>
      <el-alert v-if="error" :title="error" type="error" />
      <template v-if="ticket.items.slots">
        <p v-if="ticket.runtimeFulfilled">管理员已代办运行环境槽位租用。</p>
        <template v-else-if="ticket.status === 'pending'">
          <el-button :loading="pending" @click="quoteRental">核算并代办槽位租用</el-button>
          <el-form v-if="rentQuote" label-position="top" @submit.prevent="fulfillRental">
            <p>当前差价 {{ rentQuote.total }}g，槽位部分应收 {{ rentQuote.yuan }} 元。</p>
            <el-form-item label="槽位租用实收（元）"><el-input-number v-model="received" :min="0" :precision="2" /></el-form-item>
            <el-form-item label="转账参考号（3～100 位英文字母、数字或 _.:-）"><el-input v-model="receiveReference" maxlength="100" /></el-form-item>
            <el-button type="primary" native-type="submit" :loading="pending" :disabled="!receiveReference || received !== rentQuote.yuan || rentQuote.yuan <= 0">确认到账并开通槽位</el-button>
          </el-form>
        </template>
      </template>
      <el-form label-position="top"><el-form-item label="处理备注"><el-input v-model="note" maxlength="1500" type="textarea" :readonly="ticket.status !== 'pending'" /></el-form-item></el-form>
      <div v-if="ticket.status === 'pending'"><el-button type="primary" :loading="pending" @click="resolve('processed')">已处理</el-button><el-button type="danger" plain :loading="pending" @click="resolve('returned')">已退单</el-button></div>
    </template>
  </el-dialog>
</template>
<style scoped>
.operations-qr, .admin-payment-proof { display: flex; flex-wrap: wrap; align-items: center; gap: 10px; }
.operations-qr img, .admin-payment-proof .el-image { width: 110px; height: 110px; border-radius: 6px; }
</style>
