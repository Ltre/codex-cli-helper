<script setup lang="ts">
import RechargeRentBreakdown from './RechargeRentBreakdown.vue';
import { onMounted, ref } from 'vue';
import { displayTime } from './display-time';
import { readRechargeImage } from './recharge-image';
import { pendingRechargeProjects } from '../../../packages/recharge-projects';
import { priceGroups, type BillingPrices } from '../../../packages/billing-prices';

const props = defineProps<{ mode: 'operations' | 'tickets'; request: (url: string, method?: string, body?: unknown) => Promise<any> }>();
const info = ref<any>(), rows = ref<any[]>([]), ticket = ref<any>();
const qr = ref<string | null>(), token = ref(''), chat = ref(''), note = ref(''), error = ref(''), pending = ref(false);
const rentalTarget = ref<number>();
const rentQuote = ref<{ slots: number; minimum: number; maximum: number; total: number; yuan: number; milkPerYuan: number; currentSlots: number; details: { month: number; starts: number; before: number; slots: number; amount: number }[] }>(), received = ref<number>();
const projectQuote = ref<any>(), receivedProject = ref<number>();
type RewardPolicy = { hours: number; amount: number };
type RewardSettings = { options: number[]; current: RewardPolicy; next: (RewardPolicy & { starts: number }) | null };
const rewards = ref<RewardSettings>(), rewardHours = ref<number>(), rewardAmount = ref<number>();
const billing = ref<{ version: number; prices: BillingPrices }>();
const projects = [
  { key: 'monthly', selected: 'monthly', label: '基础月费' },
  { key: 'exchange', selected: 'exchange', label: '奶粉兑换' },
  { key: 'parallel', selected: 'taskSlots', label: '并行任务槽位租用' },
];
const statuses: Record<string, string> = { pending: '待处理', processed: '已处理', returned: '已退单' };
async function act(work: () => Promise<void>) {
  if (pending.value) return;
  pending.value = true; error.value = '';
  try { await work(); } catch (reason: any) { error.value = reason.message; }
  finally { pending.value = false; }
}
async function load() {
  if (props.mode === 'operations') {
    const [infoResult, rewardResult, priceResult] = await Promise.all([
      props.request('/admin/operations'), props.request('/admin/operations/activity-rewards'), props.request('/admin/operations/prices'),
    ]);
    info.value = infoResult;
    showRewards(rewardResult);
    billing.value = priceResult;
    chat.value = info.value.chat ?? '';
    qr.value = undefined; token.value = '';
  } else rows.value = await props.request('/admin/recharge-tickets');
}
async function savePrices() {
  await act(async () => { billing.value = await props.request('/admin/operations/prices', 'PUT', billing.value); });
}
function showRewards(value: RewardSettings) {
  rewards.value = value;
  rewardHours.value = (value.next ?? value.current).hours;
  rewardAmount.value = (value.next ?? value.current).amount;
}
async function saveRewards() {
  await act(async () => {
    const value = await props.request('/admin/operations/activity-rewards', 'PUT', { hours: rewardHours.value, amount: rewardAmount.value });
    showRewards(value);
  });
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
    rentalTarget.value = undefined; rentQuote.value = undefined; received.value = undefined;
    projectQuote.value = undefined;
  });
}
async function quoteRental() {
  await act(async () => {
    const path = '/admin/recharge-tickets/' + ticket.value.id + '/runtime-quote';
    const quote = await props.request(path + (rentalTarget.value === undefined ? '' : '?slots=' + rentalTarget.value));
    rentQuote.value = quote;
    rentalTarget.value = quote.slots;
    received.value = undefined;
  });
}
async function fulfillRental() {
  if (!rentQuote.value) return;
  const { total, details, slots } = rentQuote.value, id = ticket.value.id;
  if (slots !== rentalTarget.value) return;
  await act(async () => {
    await props.request('/admin/recharge-tickets/' + id + '/runtime', 'POST',
      { slots, expected: total, expectedDetails: details, yuan: received.value, note: note.value });
    ticket.value = await props.request('/admin/recharge-tickets/' + id);
    rentQuote.value = undefined;
  });
}
async function quoteProject(kind: string) {
  await act(async () => {
    projectQuote.value = await props.request('/admin/recharge-tickets/' + ticket.value.id + '/projects/' + kind);
    receivedProject.value = undefined;
  });
}
async function fulfillProject() {
  const quote = projectQuote.value;
  if (!quote || receivedProject.value !== quote.yuan) return;
  await act(async () => {
    ticket.value = await props.request('/admin/recharge-tickets/' + ticket.value.id + '/projects/' + quote.kind, 'POST',
      { yuan: receivedProject.value, starts: quote.starts, note: note.value });
    projectQuote.value = undefined;
  });
}
async function resolve(status: 'processed' | 'returned') {
  await act(async () => {
    const missing = pendingRechargeProjects(ticket.value.items, ticket.value.results ?? {});
    if (status === 'processed' && missing.length) throw new Error(`请先核对并完成代办：${missing.join('、')}`);
    ticket.value = await props.request('/admin/recharge-tickets/' + ticket.value.id, 'PUT', { status, note: note.value });
    await load();
  });
}
</script>
<template>
  <section class="admin-panel">
    <div class="table-heading"><h2>{{ mode === 'operations' ? '运营信息配置' : '充值工单' }}</h2><el-button text :loading="pending" @click="act(load)">刷新</el-button></div>
    <el-alert v-if="error && !ticket" :title="error" type="error" />
    <template v-if="mode === 'operations'">
    <el-form label-position="top" @submit.prevent="save()">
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
    <section v-if="rewards" class="reward-policy">
      <h3>活跃奖励发放策略</h3>
      <p>当前每 {{ rewards.current.hours }} 小时一个时段，每次发放 {{ rewards.current.amount }}g 奶粉。</p>
      <p v-if="rewards.next" role="status">{{ displayTime(rewards.next.starts) }}（新加坡时间）起，每 {{ rewards.next.hours }} 小时一个时段，每次发放 {{ rewards.next.amount }}g。</p>
      <p v-else>设置于新加坡时间次日 00:00 生效。</p>
      <el-form label-position="top" class="reward-policy-form" @submit.prevent="saveRewards">
        <el-form-item label="发放间隔">
          <el-select v-model="rewardHours" aria-label="发放间隔"><el-option v-for="hours in rewards.options" :key="hours" :label="hours + ' 小时'" :value="hours" /></el-select>
        </el-form-item>
        <el-form-item label="每次发放（g）">
          <el-input-number v-model="rewardAmount" aria-label="每次发放克数" :min="1" :max="1000000000" :precision="0" />
        </el-form-item>
        <el-button type="primary" native-type="submit" :disabled="!rewardHours || !rewardAmount" :loading="pending">保存活跃奖励策略</el-button>
      </el-form>
    </section>
    <section v-if="billing" class="billing-price-settings">
      <h3>计费参数</h3>
      <el-form label-position="top" @submit.prevent="savePrices">
        <fieldset v-for="group in priceGroups" :key="group.title">
          <legend>{{ group.title }}</legend>
          <div class="billing-price-fields">
            <el-form-item v-for="[key, label] in group.fields" :key="key" :label="label">
              <el-input-number v-model="billing.prices[key]" :min="key === 'debt' ? 0 : 1" :max="1000000" :precision="0" :aria-label="label" />
            </el-form-item>
          </div>
        </fieldset>
        <el-button type="primary" native-type="submit" :loading="pending">保存计费参数</el-button>
      </el-form>
    </section>
    </template>
    <el-table v-else :data="rows" v-loading="pending" empty-text="暂无充值工单">
      <el-table-column prop="username" label="客户" />
      <el-table-column label="提交时间" min-width="160"><template #default="{ row }">{{ displayTime(row.created) }}</template></el-table-column>
      <el-table-column label="申报金额" width="110"><template #default="{ row }">{{ row.yuan }} 元</template></el-table-column>
      <el-table-column label="状态" width="105"><template #default="{ row }"><span :class="{ 'recharge-pending': row.status === 'pending' }" :style="{ color: row.status === 'returned' ? '#a95a10' : undefined }">{{ statuses[row.status] }}</span></template></el-table-column>
      <el-table-column label="通知" width="100"><template #default="{ row }">{{ row.notified ? '已发送' : '待发送' }}</template></el-table-column>
      <el-table-column label="操作" width="90"><template #default="{ row }"><el-button text @click="read(row.id)">查看</el-button></template></el-table-column>
    </el-table>
  </section>
  <el-dialog :model-value="!!ticket" append-to-body title="充值工单详情" width="min(700px, 95vw)" @close="ticket = undefined">
    <template v-if="ticket">
      <p>{{ ticket.username }} · {{ statuses[ticket.status] }} · 申报合计 {{ ticket.yuan }} 元</p>
      <p>运行环境槽位租用 {{ ticket.items.slotYuan ?? 0 }} 元 · 基础月费 {{ ticket.items.monthlyYuan ?? 0 }} 元 · 奶粉兑换 {{ ticket.items.exchange }} 元（{{ ticket.items.exchangeMilk ?? 0 }}g） · 并行任务槽位租用 {{ ticket.items.taskYuan ?? 0 }} 元</p>
      <p v-if="ticket.items.slots">申请租用 {{ ticket.items.slots }} 个运行环境槽位 · {{ ticket.items.slotMonths }} 个月</p>
      <p v-if="ticket.items.monthly">基础月费 {{ ticket.items.monthly }} 元/月 · {{ ticket.items.months }} 个月</p>
      <p v-if="ticket.note">{{ ticket.note }}</p>
      <div class="admin-payment-proof"><el-image v-for="image in ticket.proof" :key="image" :src="image" :preview-src-list="ticket.proof" preview-teleported fit="cover" alt="支付凭证" /></div>
      <el-alert v-if="error" :title="error" type="error" />
      <template v-for="item in projects" :key="item.key">
        <div v-if="ticket.items[item.selected]" class="recharge-project">
          <strong>{{ item.label }}</strong>
          <template v-if="ticket.results?.[item.key]">
            <p>已登记 {{ ticket.results[item.key].yuan }} 元 · {{ displayTime(ticket.results[item.key].occurred) }}</p>
            <p v-if="item.key === 'monthly'">套餐 {{ ticket.items.monthly }} 元/月 · {{ ticket.items.months }} 个月 · 到期 {{ displayTime(ticket.results.monthly.end_at) }}</p>
            <p v-else-if="item.key === 'exchange'">到账 {{ ticket.results.exchange.issued }}g</p>
            <div v-else><p>已租用 {{ ticket.results.parallel.quantity }} 个 · {{ ticket.results.parallel.months }} 个月</p>
              <p v-for="(date, index) in JSON.parse(ticket.results.parallel.expires)" :key="index">槽位 {{ Number(index) + 1 }} 到期 {{ displayTime(date) }}</p>
            </div>
            <p v-if="ticket.projectNotes?.[item.key]">{{ ticket.projectNotes[item.key] }}</p>
          </template>
          <el-button v-else-if="ticket.status === 'pending'" :loading="pending" @click="quoteProject(item.key)">核对并代办{{ item.label }}</el-button>
        </div>
      </template>
      <template v-if="ticket.items.slots">
        <div v-if="ticket.runtimeFulfilled" class="recharge-project">
          <strong>运行环境槽位租用已办理</strong>
          <p>{{ ticket.results.runtime.slots }} 个 · 新增 {{ ticket.results.runtime.months }} 个月</p>
          <RechargeRentBreakdown v-if="ticket.actualRent" :quote="ticket.actualRent" :milk-per-yuan="ticket.milkPerYuan" />
          <p v-if="ticket.projectNotes?.runtime">{{ ticket.projectNotes.runtime }}</p>
        </div>
        <template v-else-if="ticket.status === 'pending'">
          <el-button :loading="pending" @click="quoteRental">核算并代办运行环境槽位租用</el-button>
          <el-form v-if="rentQuote" label-position="top" @submit.prevent="fulfillRental">
            <el-form-item :label="'附加槽位总数（基础槽位另计 1 个，当前 ' + rentQuote.currentSlots + ' 个）'">
              <el-input-number v-model="rentalTarget" :min="rentQuote.minimum" :max="rentQuote.maximum" :precision="0"
                :disabled="pending" @change="received = undefined" />
              <el-button :disabled="!rentalTarget" :loading="pending" @click="quoteRental">重新核算</el-button>
            </el-form-item>
            <el-alert v-if="rentalTarget !== rentQuote.slots" type="warning" title="数量已调整，请重新核算。" :closable="false" />
            <el-alert v-else-if="rentQuote.slots !== ticket.items.slots" type="warning" :closable="false"
              :title="'工单原申请 ' + ticket.items.slots + ' 个，现按 ' + rentQuote.slots + ' 个核算。请与客户核对数量及实收金额。'" />
            <RechargeRentBreakdown :quote="rentQuote" :milk-per-yuan="rentQuote.milkPerYuan" />
            <el-form-item label="槽位租用实收（元）"><el-input-number v-model="received" :min="0" :step="0.01" :precision="2" /></el-form-item>
            <el-button type="primary" native-type="submit" :loading="pending" :disabled="rentalTarget !== rentQuote.slots || received !== rentQuote.yuan || rentQuote.yuan <= 0">确认到账并开通槽位</el-button>
          </el-form>
        </template>
      </template>
      <el-form label-position="top"><el-form-item label="处理备注"><el-input v-model="note" maxlength="1500" type="textarea" :readonly="ticket.status !== 'pending'" /></el-form-item></el-form>
      <div v-if="ticket.status === 'pending'"><el-button type="primary" :loading="pending" @click="resolve('processed')">已处理</el-button><el-button type="danger" plain :loading="pending" @click="resolve('returned')">已退单</el-button></div>
    </template>
  </el-dialog>
  <el-dialog :model-value="!!projectQuote" append-to-body title="登记收款" width="min(520px, 94vw)" :close-on-click-modal="false" @close="projectQuote = undefined">
    <el-form v-if="projectQuote" label-position="top" @submit.prevent="fulfillProject">
      <el-form-item label="收款用途">{{ projectQuote.kind === 'monthly' ? '基础月费开通或续费' : projectQuote.kind === 'exchange' ? '普通充值' : '并行任务槽位租用' }}</el-form-item>
      <p v-if="projectQuote.kind === 'monthly'">{{ projectQuote.tier }} 元/月 · {{ projectQuote.months }} 个月 · 到期 {{ displayTime(projectQuote.ends) }}</p>
      <p v-else-if="projectQuote.kind === 'exchange'">{{ projectQuote.yuan }} 元兑换 {{ projectQuote.milk }}g</p>
      <p v-else>{{ projectQuote.quantity }} 个槽位 · {{ projectQuote.months }} 个月</p>
      <el-form-item label="转账参考号"><el-input :model-value="projectQuote.reference" readonly /></el-form-item>
      <el-form-item :label="'实收人民币（请核对 ' + projectQuote.yuan + ' 元）'"><el-input-number v-model="receivedProject" :min="0" :step="0.01" :precision="2" /></el-form-item>
      <el-form-item label="处理备注"><el-input v-model="note" maxlength="1500" type="textarea" /></el-form-item>
      <el-alert v-if="error" :title="error" type="error" />
      <el-button type="primary" native-type="submit" :disabled="receivedProject !== projectQuote.yuan" :loading="pending">确认到账并办理</el-button>
    </el-form>
  </el-dialog>
</template>
<style scoped>
.recharge-pending { color: var(--app-status-blue); }
.reward-policy { border-top: 1px solid var(--app-line); margin-top: 22px; padding-top: 12px; }
.reward-policy h3 { margin: 0 0 6px; }
.reward-policy p { margin: 0 0 8px; color: var(--app-muted); }
.reward-policy-form { display: flex; flex-wrap: wrap; gap: 12px; align-items: end; }
.reward-policy-form :deep(.el-form-item) { margin: 0; }
.reward-policy-form :deep(.el-select) { width: 128px; }
.operations-qr, .admin-payment-proof { display: flex; flex-wrap: wrap; align-items: center; gap: 10px; }
.operations-qr img, .admin-payment-proof .el-image { width: 110px; height: 110px; border-radius: 6px; }
.recharge-project { padding: 12px 0; border-bottom: 1px solid var(--app-line); }
.recharge-project .el-button { margin-inline-start: 12px; }
</style>
