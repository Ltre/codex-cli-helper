<script setup lang="ts">
import { onMounted, ref } from 'vue';
import { generalTicketStatuses, generalTicketTextLimit, generalTicketTitles, type GeneralTicket } from '../../../packages/general-tickets';
import { cancelled } from './browser-state';
import { displayTime } from './display-time';

const props = defineProps<{ request: (url: string, method?: string, body?: unknown) => Promise<any> }>();
const page = ref<{ rows: GeneralTicket[]; total: number; page: number; size: number }>();
const loading = ref(false), error = ref('');
const ticket = ref<GeneralTicket>(), detailOpen = ref(false);
const note = ref(''), saving = ref(false), detailError = ref('');

async function load(requested = page.value?.page ?? 1) {
  if (loading.value) return;
  loading.value = true;
  error.value = '';
  try { page.value = await props.request('/admin/general-tickets?page=' + requested); }
  catch (reason: any) { if (!cancelled(reason)) error.value = reason.message || '无法读取通用工单，请重试'; }
  finally { loading.value = false; }
}
function open(row: GeneralTicket) {
  ticket.value = row;
  note.value = row.note;
  detailError.value = '';
  detailOpen.value = true;
}
async function resolve(status: 'processed' | 'returned') {
  if (!ticket.value || ticket.value.status !== 'pending' || saving.value) return;
  saving.value = true;
  detailError.value = '';
  try {
    const updated: GeneralTicket = await props.request('/admin/general-tickets/' + ticket.value.id, 'PUT', { status, note: note.value });
    ticket.value = updated;
    if (page.value) page.value.rows = page.value.rows.map(row => row.id === updated.id ? updated : row);
  } catch (reason: any) { if (!cancelled(reason)) detailError.value = reason.message || '无法保存处理结果'; }
  finally { saving.value = false; }
}
onMounted(() => { void load(); });
</script>

<template>
  <section class="general-tickets">
    <div class="panel-heading"><h2>通用工单</h2><el-button text :loading="loading" @click="load()">刷新</el-button></div>
    <el-alert v-if="error" :title="error" type="error" :closable="false" show-icon />
    <el-table v-loading="loading" :data="page?.rows ?? []" row-key="id" empty-text="暂无通用工单">
      <el-table-column prop="username" label="Web 客户账号" min-width="125" />
      <el-table-column label="工单类型" min-width="175"><template #default="{ row }">{{ generalTicketTitles[(row as GeneralTicket).kind] }}</template></el-table-column>
      <el-table-column label="状态" width="92">
        <template #default="{ row }"><span :class="'general-ticket-' + row.status">{{ generalTicketStatuses[(row as GeneralTicket).status] }}</span></template>
      </el-table-column>
      <el-table-column label="提交时间" min-width="164"><template #default="{ row }">{{ displayTime(row.created) }}</template></el-table-column>
      <el-table-column label="操作" width="80">
        <template #default="{ row }"><el-button text type="primary" @click="open(row)">详情</el-button></template>
      </el-table-column>
    </el-table>
    <el-pagination v-if="page && page.total > page.size" class="general-ticket-pages" small layout="prev, pager, next" :pager-count="5"
      :disabled="loading" :current-page="page.page" :page-size="page.size" :total="page.total" @current-change="load" />
  </section>
  <el-dialog v-model="detailOpen" append-to-body align-center title="通用工单详情" width="min(600px, 94vw)" :show-close="!saving"
    :close-on-press-escape="!saving" :close-on-click-modal="false">
    <template v-if="ticket">
      <p>{{ ticket.username }} · {{ generalTicketTitles[ticket.kind] }} · <span :class="'general-ticket-' + ticket.status">{{ generalTicketStatuses[ticket.status] }}</span></p>
      <p>提交时间 {{ displayTime(ticket.created) }}</p>
      <p v-if="ticket.handled">处理时间 {{ displayTime(ticket.handled) }}</p>
      <h3>申请理由</h3><p class="general-ticket-text">{{ ticket.reason }}</p>
      <el-form v-if="ticket.status === 'pending'" label-position="top">
        <el-form-item label="处理备注">
          <el-input v-model="note" type="textarea" :rows="3" :maxlength="generalTicketTextLimit" show-word-limit :disabled="saving" />
        </el-form-item>
      </el-form>
      <template v-else-if="ticket.note"><h3>处理备注</h3><p class="general-ticket-text">{{ ticket.note }}</p></template>
      <el-alert v-if="detailError" :title="detailError" type="error" :closable="false" show-icon />
    </template>
    <template #footer>
      <template v-if="ticket?.status === 'pending'">
        <el-button type="danger" plain :disabled="saving" @click="resolve('returned')">退单</el-button>
        <el-button type="primary" :loading="saving" @click="resolve('processed')">标记已处理</el-button>
      </template>
      <el-button v-else @click="detailOpen = false">关闭</el-button>
    </template>
  </el-dialog>
</template>

<style scoped>
.general-ticket-pending { color: #1764bd; font-weight: 600; }
.general-ticket-returned { color: #bc303a; font-weight: 600; }
.general-ticket-pages { justify-content: center; margin-top: 14px; }
.general-ticket-text { white-space: pre-wrap; overflow-wrap: anywhere; max-height: 26vh; overflow: auto; }
</style>
