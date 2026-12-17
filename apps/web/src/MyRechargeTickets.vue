<script setup lang="ts">
import { computed, ref } from 'vue';
import { displayTime } from './display-time';
import RechargeRentBreakdown from './RechargeRentBreakdown.vue';

const props = defineProps<{ request: (url: string) => Promise<any> }>();
const visible = ref(false), pending = ref(false), error = ref(''), data = ref<any>(), ticket = ref<any>();
const statuses: Record<string, string> = { pending: '待处理', processed: '已处理', returned: '已退单' };
const projects = [{ key: 'monthly', label: '基础月费' }, { key: 'exchange', label: '奶粉兑换' },
  { key: 'runtime', label: '运行环境槽位租用' }, { key: 'parallel', label: '并行任务槽位租用' }] as const;
const items = computed(() => ticket.value && projectItems(ticket.value));
async function load(page = 1, id?: string) {
  if (pending.value) return;
  visible.value = true; pending.value = true; error.value = '';
  try {
    if (id) ticket.value = await props.request('/account/recharge-tickets/' + encodeURIComponent(id));
    else data.value = await props.request('/account/recharge-tickets?page=' + page);
  } catch (reason: any) { error.value = reason.message; }
  finally { pending.value = false; }
}
function projectItems(value: any) {
  const i = value.items;
  return { monthly: i.monthly && `${i.monthly} 元/月 × ${i.months} 个月 · ${i.monthlyYuan} 元`,
    exchange: i.exchange && `${i.exchange} 元（${i.exchangeMilk}g）`,
    runtime: i.slots && `${i.slots} 个 · 新增 ${i.slotMonths} 个月 · ${i.slotYuan} 元`,
    parallel: i.taskSlots && `${i.taskSlots} 个 × ${i.taskMonths} 个月 · ${i.taskYuan} 元` };
}
</script>

<template>
  <el-button @click="ticket = undefined; load()">我的充值单</el-button>
  <el-dialog v-model="visible" append-to-body title="我的充值单" width="min(760px, 94vw)">
    <template #header="{ titleId, titleClass }">
      <div class="recharge-ticket-heading">
        <span :id="titleId" :class="titleClass">我的充值单</span>
        <el-button v-if="ticket" text @click="ticket = undefined; error = ''">返回列表</el-button>
      </div>
    </template>
    <el-alert v-if="error" :title="error" type="error" />
    <div v-loading="pending">
      <template v-if="ticket">
        <p><span :class="{ 'ticket-returned': ticket.status === 'returned' }">{{ statuses[ticket.status] }}</span> · 申报合计 {{ ticket.yuan }} 元 · {{ displayTime(ticket.created) }}</p>
        <small>工单 {{ ticket.id }}</small>
        <p v-if="ticket.note">申报备注 · {{ ticket.note }}</p>
        <template v-for="item in projects" :key="item.key">
          <section v-if="items[item.key]">
            <h3>{{ item.label }}</h3>
            <p>{{ items[item.key] }} · <span :class="ticket.results[item.key] ? 'ticket-handled' : 'ticket-unhandled'">{{ ticket.results[item.key] ? '已办理' : '未办理' }}</span></p>
            <p v-if="ticket.results[item.key]?.yuan != null">实收 {{ ticket.results[item.key].yuan }} 元</p>
            <p v-if="item.key === 'monthly' && ticket.results.monthly">套餐奶粉 {{ ticket.results.monthly.issued }}g · 到期 {{ displayTime(ticket.results.monthly.end_at) }}</p>
            <p v-if="item.key === 'exchange' && ticket.results.exchange">到账 {{ ticket.results.exchange.issued }}g</p>
            <template v-if="item.key === 'parallel' && ticket.results.parallel">
              <p v-for="(date, index) in JSON.parse(ticket.results.parallel.expires)" :key="index">槽位 {{ Number(index) + 1 }} 到期 {{ displayTime(date) }}</p>
            </template>
            <template v-if="item.key === 'runtime'">
              <template v-if="ticket.items.slotQuote"><h4>提交时的报价</h4><RechargeRentBreakdown :quote="ticket.items.slotQuote" :milk-per-yuan="ticket.milkPerYuan" /></template>
              <template v-if="ticket.actualRent"><h4>实际代办结算</h4><RechargeRentBreakdown :quote="ticket.actualRent" :milk-per-yuan="ticket.milkPerYuan" /></template>
              <p v-if="!ticket.items.slotQuote && !ticket.actualRent">历史工单未保存逐月报价。</p>
            </template>
            <p v-if="ticket.projectNotes[item.key]">代办备注 · {{ ticket.projectNotes[item.key] }}</p>
          </section>
        </template>
        <p v-if="ticket.handling">处理备注 · {{ ticket.handling }}</p>
      </template>
      <template v-else-if="data">
        <el-table :data="data.rows" empty-text="还没有充值工单">
          <el-table-column label="提交时间" min-width="145"><template #default="{ row }">{{ displayTime(row.created) }}</template></el-table-column>
          <el-table-column label="申报金额" min-width="90"><template #default="{ row }">{{ row.yuan }} 元</template></el-table-column>
          <el-table-column label="状态" min-width="82"><template #default="{ row }"><span :class="{ 'ticket-returned': row.status === 'returned' }">{{ statuses[row.status] }}</span></template></el-table-column>
          <el-table-column width="70"><template #default="{ row }"><el-button text @click="load(data.page, row.id)">详情</el-button></template></el-table-column>
        </el-table>
        <el-pagination v-if="data.total > data.size" :total="data.total" :page-size="data.size" :current-page="data.page" layout="prev, pager, next" @current-change="load" />
      </template>
    </div>
  </el-dialog>
</template>
<style scoped>
.recharge-ticket-heading { display: flex; justify-content: space-between; align-items: center; gap: 12px; padding-inline-end: 32px; }
.ticket-handled { color: #257641; }
.ticket-unhandled { color: #a95a10; }
.ticket-returned { color: #b62938; }
</style>
