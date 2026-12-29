<script setup lang="ts">
import { computed, onBeforeUnmount, reactive, ref, watch } from 'vue';
import { displayTime } from './display-time';

type Request = (url: string, method?: string, body?: any, signal?: AbortSignal) => Promise<any>;
type Row = Record<string, any>;
const props = defineProps<{ request: Request; environment?: string; admin?: boolean; active?: boolean }>();
const day = 86_400_000, offset = 8 * 3_600_000;
const dateInput = (millis: number) => new Date(millis + offset).toISOString().slice(0, 16);
const parseInput = (value: string) => Date.parse(value + ':00+08:00');
const from = ref(dateInput(Date.now() - 7 * day)), to = ref(dateInput(Date.now() + 60_000));
const bucket = ref('day'), group = ref('customer'), metric = ref('tokens'), page = ref(1);
const section = ref('usage'), expanded = ref(false), busy = ref(false), error = ref('');
const report = ref<Row>(), official = ref<Row>(), rates = ref<Row[]>([]), subject = ref('');
const allSessions = ':all:';
const session = ref(allSessions), sessionChoices = ref<{ nativeId: string; title: string }[]>([]);
const catalog = ref<{ model: string; label: string }[]>([]);
const dimensions = { customer: 'Web 客户', environment: '运行环境', account: 'OpenAI 账号', session: '会话',
  task: '任务', model: '模型', effort: '推理强度', speed: '速度', status: '任务状态', workspace: '工作区', plan: '套餐', profile: '服务器', source: '来源' };
const filters = reactive<Record<string, string>>({});
const filterKind = ref('model'), filterText = ref('');
const detail = ref(false), rateOpen = ref(false), rateBusy = ref(false);
const currentRange = computed(() => parseInput(to.value) + 60_000 >= Date.now());
const modelNames = computed(() => currentRange.value ? new Map(catalog.value.map(row => [row.model, row.label])) : new Map<string,string>());
const modelName = (key: string, stored?: string) => modelNames.value.get(key) || stored || key || '待核对';
const rate = reactive({ currency: 'credits', model: '', speed: 'standard', context: 'all', plans: '*',
  effective: dateInput(Date.now()), input: '', cached: '', output: '', note: '' });
const officialSources = { credits: 'https://help.openai.com/en/articles/12642688-chatgpt-rate-card-for-plus-pro-and-business',
  usd: 'https://developers.openai.com/api/docs/pricing' };
const metrics = { tokens: 'TOKEN', credits: 'Credits 等价值', usd: 'API 美元等价值' };
const metricLabel = computed(() => metrics[metric.value as keyof typeof metrics]);
const numbers = new Intl.NumberFormat('zh-CN', { maximumFractionDigits: 6 });
const fmt = (value: unknown) => value == null ? '—' : numbers.format(Number(value));
const amount = (currency: string, value: unknown) => value == null ? '待计价' : (currency === 'usd' ? '$' : '') + fmt(value);
const accessPoint = computed(() => props.admin ? '/admin/codex-usage' : '/codex/usage');
let gen = 0, abort: AbortController | undefined;
const track = computed(() => report.value?.trend ?? []);
const trendValue = (row: Row) => row[metric.value] ?? row[metric.value + '_reference'] ?? 0;
const peak = computed(() => Math.max(1, ...track.value.map((row: Row) => Number(trendValue(row)))));
const scopeMax = computed(() => Math.max(1, ...(official.value?.samples ?? []).map((row: Row) => Number(row.used))));
const tokens = [
  { key: 'tokens', label: '总 TOKEN' }, { key: 'input', label: '总输入' },
  { key: 'uncached', label: '非缓存输入' }, { key: 'cached', label: '缓存输入' },
  { key: 'output', label: '总输出' }, { key: 'reasoning', label: '推理输出' },
  { key: 'plain_output', label: '非推理输出' }, { key: 'cache_write', label: '缓存写入' },
];
const levels = ['customer', 'environment', 'session', 'task'];
const statusLabels: Record<string,string> = { started: '已开始', completed: '已完成', failed: '失败', interrupted: '已中断', unknown: '状态缺失' };
const displayKey = (kind: string, key: string) => key ? kind === 'status' ? statusLabels[key] || key : key : '待核对';
const deletedSession = '~~~~被删除的会话~~~~';
function selectWindow(days: number, today = false) {
  const now = Date.now();
  from.value = dateInput(today ? Math.floor((now + offset) / day) * day - offset : now - days * day);
  to.value = dateInput(now + 60_000); page.value = 1; void fetchReport();
}
function filter() {
  if (filterText.value.trim()) filters[filterKind.value] = filterText.value.trim();
  filterText.value = ''; page.value = 1; void fetchReport();
}
function drill(row: Row) {
  if (detail.value) return;
  filters[group.value] = row.key;
  const next = levels.indexOf(group.value) + 1;
  if (group.value === 'task') detail.value = true;
  else group.value = next > 0 ? levels[next] : 'environment';
  page.value = 1;
  void fetchReport();
}
async function fetchReport() {
  if (!props.admin && (!props.environment || !props.active)) return;
  abort?.abort();
  abort = new AbortController();
  const current = ++gen, signal = abort.signal;
  error.value = '';
  const start = parseInput(from.value), end = parseInput(to.value);
  if (section.value !== 'rates' && (!Number.isFinite(start) || !Number.isFinite(end) || end <= start)) {
    busy.value = false; error.value = '请选择有效的起止时间'; return;
  }
  busy.value = true;
  const query = new URLSearchParams({ from: String(start), to: String(end), bucket: bucket.value, page: String(page.value),
    names: currentRange.value ? 'current' : 'historical' });
  if (props.admin) {
    query.set('metric', metric.value); query.set('group', group.value);
    if (detail.value) query.set('detail', '1');
    for (const key of Object.keys(filters)) query.set(key, filters[key]);
    if (subject.value) query.set('subject', subject.value);
  } else {
    query.set('environment', props.environment!);
    if (session.value !== allSessions) query.set('session', session.value);
  }
  try {
    if (props.admin && section.value === 'rates') {
      const response = await props.request(accessPoint.value + '/rates', 'GET', undefined, signal);
      if (current === gen) rates.value = response.rates;
    } else if (props.admin && section.value === 'official') {
      const response = await props.request(accessPoint.value + '/official?' + query, 'GET', undefined, signal);
      if (current === gen) official.value = response;
    } else {
      catalog.value = [];
      if (currentRange.value) {
        const modelQuery = new URLSearchParams();
        if (props.admin) {
          if (filters.customer) modelQuery.set('customer', filters.customer);
          if (filters.environment) modelQuery.set('environment', filters.environment);
        } else modelQuery.set('environment', props.environment!);
        const endpoint = props.admin ? accessPoint.value + '/models' : '/models';
        void props.request(endpoint + '?' + modelQuery, 'GET', undefined, signal).then(result => {
          if (current === gen && Array.isArray(result?.models)) catalog.value = result.models;
        }).catch(() => {});
      }
      const response = await props.request(accessPoint.value + '?' + query, 'GET', undefined, signal);
      if (current === gen) report.value = response;
    }
  } catch (cause) {
    if (current === gen && !signal.aborted) error.value = cause instanceof Error ? cause.message : '读取用量失败';
  } finally { if (current === gen) busy.value = false; }
}
async function saveRate() {
  if (!props.admin || rateBusy.value) return;
  rateBusy.value = true;
  try {
    await props.request(accessPoint.value + '/rates', 'POST', { ...rate, effective: parseInput(rate.effective),
      source: officialSources[rate.currency as keyof typeof officialSources] });
    rateOpen.value = false; await fetchReport();
  } catch (cause) { error.value = cause instanceof Error ? cause.message : '保存费率失败'; }
  finally { rateBusy.value = false; }
}
watch(() => [props.environment, props.active], () => {
  if (props.admin) return;
  gen++; abort?.abort(); report.value = undefined; page.value = 1; error.value = ''; busy.value = false;
  void fetchReport();
}, { immediate: true });
let sessionsRequest: AbortController | undefined;
watch(() => [props.environment, props.active, expanded.value], () => {
  sessionsRequest?.abort();
  if (!props.environment || !props.active || !expanded.value || props.admin) return;
  const controller = sessionsRequest = new AbortController();
  void props.request('/sessions?environment=' + encodeURIComponent(props.environment), 'GET', undefined, controller.signal).then(result => {
    if (!controller.signal.aborted) sessionChoices.value = (result.sessions ?? []).filter((row: Row) => row.nativeId);
  }).catch(() => {});
});
watch(() => props.environment, () => { session.value = allSessions; sessionChoices.value = []; }, { flush: 'sync' });
const refresh = props.admin ? undefined : setInterval(() => {
  if (!props.active || busy.value || document.hidden || !currentRange.value) return;
  to.value = dateInput(Date.now() + 60_000);
  void fetchReport();
}, 15_000);
if (props.admin) void fetchReport();
onBeforeUnmount(() => { gen++; abort?.abort(); sessionsRequest?.abort(); clearInterval(refresh); });
</script>

<template>
  <section class="codex-usage" :class="{ 'usage-admin': admin }">
    <template v-if="admin">
      <h2>Codex 用量计量与成本分析</h2>
      <div class="usage-toolbar">
        <el-button v-for="[key,label] in [['usage','用量统计'],['official','官方额度对照'],['rates','官方费率维护']]" :key="key"
          :type="section === key ? 'primary' : ''" @click="section=key; page=1; fetchReport()">{{ label }}</el-button>
      </div>
    </template>
    <button v-else class="usage-summary" type="button" :aria-expanded="expanded" @click="expanded = !expanded">
      <span>当前环境消耗明细</span><strong>{{ busy && !report ? '读取中…' : report?.total?.tokens == null ? '暂无记录' : fmt(report.total.tokens) + ' TOKEN' }}</strong><span aria-hidden="true">{{ expanded ? '▴' : '▾' }}</span>
    </button>
    <div v-if="admin || expanded" class="usage-body">
      <p v-if="error" role="alert">{{ error }}</p>
      <div v-if="!admin" class="usage-toolbar usage-session">
        <label for="codex-usage-session">选择会话</label>
        <el-select id="codex-usage-session" v-model="session" aria-label="选择会话" filterable @change="page=1; fetchReport()">
          <el-option label="全部会话" :value="allSessions" />
          <el-option v-for="item in sessionChoices" :key="item.nativeId" :label="item.title" :value="item.nativeId" />
          <el-option :label="deletedSession" :value="deletedSession" />
        </el-select>
      </div>
      <div v-if="section !== 'rates'" class="usage-toolbar">
        <label>开始 <input v-model="from" type="datetime-local"></label>
        <label>结束 <input v-model="to" type="datetime-local"></label>
        <label v-if="section === 'usage'">粒度 <select v-model="bucket" @change="page=1; fetchReport()"><option value="hour">小时</option><option value="day">天</option><option value="month">月</option></select></label>
        <el-button :loading="busy" @click="page=1; fetchReport()">查询</el-button>
        <span>新加坡时间</span>
      </div>
      <div v-if="section === 'usage'" class="usage-toolbar">
        <el-button @click="selectWindow(1, true)">今天</el-button><el-button @click="selectWindow(1)">近 24 小时</el-button>
        <el-button @click="selectWindow(7)">近 7 天</el-button><el-button @click="selectWindow(30)">近 30 天</el-button>
      </div>
      <template v-if="section === 'usage'">
        <div v-if="admin" class="usage-toolbar">
          <label>口径 <select v-model="metric" @change="page=1; fetchReport()"><option v-for="(name,key) in metrics" :key="key" :value="key">{{ name }}</option></select></label>
          <label>查看 <select v-model="group" @change="page=1; detail=false; fetchReport()"><option v-for="(name,key) in dimensions" :key="key" :value="key">{{ name }}</option></select></label>
          <label>筛选 <select v-model="filterKind"><option v-for="(name,key) in dimensions" :key="key" :value="key">{{ name }}</option></select></label>
          <input v-model="filterText" :list="filterKind==='model' ? 'usage-model-options' : undefined" aria-label="筛选值" @keydown.enter="filter">
          <datalist id="usage-model-options">
            <option v-for="item in currentRange ? catalog : report?.modelShare ?? []"
              :key="(item.model || item.key) + ':' + item.label" :value="item.model || item.key">{{ item.label }}</option>
          </datalist>
          <el-button type="primary" :loading="busy" @click="filter">{{ busy ? '加载中…' : '应用' }}</el-button>
          <el-button @click="detail=!detail; page=1; fetchReport()">{{ detail ? '返回汇总' : '查看用量事件' }}</el-button>
        </div>
        <div v-if="admin && Object.keys(filters).length" class="usage-toolbar">
          <el-button v-for="(value,key) in filters" :key="key" @click="delete filters[key]; page=1; fetchReport()">{{ dimensions[key as keyof typeof dimensions] }} {{ displayKey(key,value) }} ×</el-button>
        </div>
        <template v-if="report">
          <dl class="usage-cards">
            <template v-if="admin && metric !== 'tokens'">
              <div><dt>{{ metricLabel }}</dt><dd>{{ amount(metric, report.total[metric]) }}</dd></div>
              <div v-if="report.total[metric + '_reference'] != null"><dt>待计价记录参考值</dt><dd>约 {{ amount(metric, report.total[metric + '_reference']) }}</dd></div>
              <div><dt>已计价事件</dt><dd>{{ report.total[metric + '_events'] }} / {{ report.total.events }}</dd></div>
            </template>
            <template v-if="!admin || metric === 'tokens'"><div v-for="item in tokens" :key="item.key"><dt>{{ item.label }}</dt><dd>{{ fmt(report.total[item.key]) }}</dd></div></template>
            <div v-if="admin"><dt>任务 / 缺少用量</dt><dd>{{ report.total.tasks }} / {{ report.total.missing_tasks }}</dd></div>
          </dl>
          <p v-if="!report.total.events">所选期间暂无已采集的用量记录。</p>
          <p v-else-if="admin && metric !== 'tokens' && report.total[metric + '_events'] < report.total.events">待计价记录有完整 TOKEN 和模型时，按当前公开费率另列参考值。速度缺失时按标准速率参考。</p>
          <p v-else>最新记录 {{ displayTime(report.total.updated) }}<span v-if="report.total.partial"> · {{ report.total.partial }} 条只确认了部分计量字段</span></p>
          <p v-if="admin && report.coverageStart">历史采集最早记录 {{ displayTime(report.coverageStart) }}。Credits 与美元为估算值。</p>
          <div v-if="track.length" class="usage-trend" aria-label="用量趋势">
            <div v-for="row in track" :key="row.label" :title="row.label + ' · ' + fmt(row[metric])">
              <span>{{ row.label }}</span><progress :value="trendValue(row)" :max="peak"></progress><strong>{{ metric === 'tokens' ? fmt(row[metric]) : row[metric] == null && row[metric + '_reference'] != null ? '约 ' + amount(metric, row[metric + '_reference']) : amount(metric, row[metric]) }}</strong>
            </div>
          </div>
          <div v-if="!detail" class="usage-table">
            <table>
              <thead><tr><th>{{ admin ? dimensions[group as keyof typeof dimensions] : '模型' }}</th><th v-if="admin && group === 'environment'">别名</th><th v-if="admin && group === 'account'">邮箱/账号名</th><th v-if="admin && metric !== 'tokens'">{{ metricLabel }}</th><template v-else><th v-for="item in tokens" :key="item.key">{{ item.label }}</th></template></tr></thead>
              <tbody><tr v-for="row in report.rows" :key="row.key + ':' + row.label"><td><el-button v-if="admin" link @click="drill(row)">{{ group === 'model' ? modelName(row.key,row.label) : row.label || displayKey(group,row.key) }}</el-button><template v-else>{{ modelName(row.key,row.label) }}</template></td>
                <td v-if="admin && group === 'environment'">{{ row.environmentAlias || '—' }}</td><td v-if="admin && group === 'account'">{{ row.accountLabel || '—' }}</td>
                <td v-if="admin && metric !== 'tokens'">{{ amount(metric, row[metric]) }}<small v-if="row[metric + '_reference'] != null"><br>另有参考 {{ amount(metric, row[metric + '_reference']) }}</small></td><template v-else><td v-for="item in tokens" :key="item.key">{{ fmt(row[item.key]) }}</td></template></tr></tbody>
            </table>
          </div>
          <div v-else-if="admin" class="usage-table">
            <table>
              <thead><tr><th>时间</th><th>任务 / 回合</th><th>模型 / 请求模型</th><th>推理 / 速度</th><th>输入 / 缓存 / 输出 / 推理</th><th>Credits / 美元</th><th>费率版本</th><th>来源 / 状态</th></tr></thead>
              <tbody><tr v-for="(row,index) in report.detail" :key="index">
                <td>{{ displayTime(row.at) }}</td><td>{{ row.task }}<br>{{ row.turn }}<br><small v-if="row.session === deletedSession">{{ deletedSession }}</small><small v-else-if="row.parent">子代理 · {{ row.parent }}</small></td>
                <td>{{ row.model_label || row.model || '待核对' }} / {{ row.requested || '—' }}</td><td>{{ row.effort || '—' }} / {{ row.speed || '待核对' }}</td>
                <td>{{ [row.input,row.cached,row.output,row.reasoning].map(fmt).join(' / ') }}</td>
                <td>{{ fmt(row.credits) }} / {{ fmt(row.usd) }}<small v-if="row.credits_reference != null || row.usd_reference != null"><br>参考 {{ fmt(row.credits_reference) }} / {{ fmt(row.usd_reference) }}</small></td><td>{{ row.credits_rate ?? '—' }} / {{ row.usd_rate ?? '—' }}</td>
                <td>{{ row.source }} · {{ statusLabels[row.status] || row.status }}<br><small v-if="row.partial">部分字段</small></td>
              </tr></tbody>
            </table>
          </div>
          <div class="usage-toolbar">
            <el-button :disabled="page===1" @click="page--; fetchReport()">上一页</el-button><span>第 {{ page }} 页</span>
            <el-button :disabled="!(detail ? report.moreDetail : report.more)" @click="page++; fetchReport()">下一页</el-button>
          </div>
          <div v-if="admin && report.modelShare?.length" class="usage-table">
            <h3>模型用量构成</h3>
            <table><thead><tr><th>模型</th><th>TOKEN 占比</th><th>Credits 占比</th><th>API 美元占比</th></tr></thead>
              <tbody><tr v-for="row in report.modelShare" :key="row.key + ':' + row.label"><td>{{ modelName(row.key,row.label) }}</td>
                <td v-for="view in ['tokens','credits','usd']" :key="view">{{ row[view] && Number(report.total[view]) ? fmt(100 * Number(row[view]) / Number(report.total[view])) + '%' : '—' }}</td></tr></tbody>
            </table>
          </div>
        </template>
        <p v-else-if="busy" role="status">正在读取用量…</p>
      </template>
      <template v-else-if="admin && section === 'official' && official">
        <label>OpenAI 账号 / 额度池 <select v-model="subject" @change="fetchReport()"><option value="">选择额度池</option><option v-for="row in official.subjects" :key="row.subject" :value="row.subject">{{ row.plan || '套餐待核对' }} · {{ row.subject }}</option></select></label>
        <p>同池采样独立展示。外部使用、并发、重置和上游延迟均可能影响比例。</p>
        <p v-if="!official.subjects.length">暂无官方额度样本。</p>
        <div v-if="official.usage" class="usage-table">
          <h3>同一额度账号在本系统的 TOKEN 趋势</h3>
          <table><thead><tr><th>时间</th><th>TOKEN</th></tr></thead>
            <tbody><tr v-for="row in official.usage.trend" :key="row.label"><td>{{ row.label }}</td><td>{{ fmt(row.tokens) }}</td></tr></tbody>
          </table>
        </div>
        <div v-if="official.samples?.length" class="usage-table"><table><thead><tr><th>采样时间</th><th>额度池</th><th>窗口 / 已用</th><th>重置</th><th>余额</th></tr></thead>
          <tbody><tr v-for="(row,index) in official.samples" :key="index"><td>{{ displayTime(row.at) }}</td><td>{{ row.pool }}</td><td>{{ row.window }} 分钟 / <progress :value="row.used" :max="Math.max(100,scopeMax)"></progress> {{ fmt(row.used) }}%</td><td>{{ displayTime(row.resets) }}</td><td>{{ row.balance ?? '—' }}</td></tr></tbody></table></div>
        <div v-if="official.history?.length" class="usage-table"><h3>额度账号观测历史</h3><table><thead><tr><th>运行环境</th><th>套餐</th><th>首次观测</th><th>最后观测</th></tr></thead>
          <tbody><tr v-for="(row,index) in official.history" :key="index"><td>{{ row.environment }}</td><td>{{ row.plan || '—' }}</td><td>{{ displayTime(row.first) }}</td><td>{{ displayTime(row.last) }}</td></tr></tbody></table></div>
      </template>
      <template v-else-if="admin && section === 'rates'">
        <div class="usage-toolbar"><a :href="officialSources.credits" target="_blank" rel="noopener">Credits 官方费率</a><a :href="officialSources.usd" target="_blank" rel="noopener">API 官方费率</a><el-button @click="rateOpen=!rateOpen">新增费率版本</el-button></div>
        <form v-if="rateOpen" class="usage-toolbar" @submit.prevent="saveRate">
          <label>计价 <select v-model="rate.currency"><option value="credits">Credits</option><option value="usd">美元</option></select></label>
          <label>模型 ID <input v-model="rate.model" required></label>
          <label>速度 <select v-model="rate.speed"><option>standard</option><option>fast</option><option>ultrafast</option></select></label>
          <label>上下文 <select v-model="rate.context"><option value="all">通用</option><option value="short">短</option><option value="long">长</option></select></label>
          <label>套餐 <input v-model="rate.plans" placeholder="* 或逗号分隔套餐 ID"></label>
          <label>生效时间 <input v-model="rate.effective" type="datetime-local" required></label>
          <label>每百万非缓存输入 <input v-model="rate.input" required></label>
          <label>每百万缓存输入 <input v-model="rate.cached" required></label>
          <label>每百万输出 <input v-model="rate.output" required></label>
          <label>适用规则 <input v-model="rate.note"></label>
          <el-button native-type="submit" :loading="rateBusy">保存版本</el-button>
        </form>
        <div class="usage-table"><table><thead><tr><th>版本</th><th>计价</th><th>模型</th><th>速度 / 上下文</th><th>输入 / 缓存 / 输出</th><th>生效时间</th><th>规则及来源</th></tr></thead>
          <tbody><tr v-for="row in rates" :key="row.id"><td>{{ row.id }}</td><td>{{ row.currency }}</td><td>{{ row.model }}</td><td>{{ row.speed }} / {{ row.context }}</td><td>{{ [row.input,row.cached,row.output].map(n => fmt(n/1e6)).join(' / ') }}</td><td>{{ displayTime(row.effective) }}</td><td><a :href="row.source" target="_blank" rel="noopener">官方</a> {{ row.plans }} {{ row.note }}</td></tr></tbody></table></div>
      </template>
    </div>
  </section>
</template>

<style scoped>
.codex-usage { min-width:0; }
.usage-admin { padding-block:12px; }
.usage-summary { display:flex; width:100%; align-items:center; gap:.65rem; border:1px solid var(--el-border-color); border-radius:9px; padding:.65rem .8rem; background:var(--el-fill-color-light); color:inherit; text-align:start; cursor:pointer; font:inherit; }
.usage-summary strong { margin-inline-start:auto; }
.usage-body { padding-block:10px; }
.usage-toolbar { display:flex; flex-wrap:wrap; align-items:center; gap:.55rem .7rem; margin-block:.6rem; }
.usage-toolbar .el-button { margin-inline-start:0; }
.usage-session .el-select { width:min(100%, 360px); }
label { display:inline-flex; gap:.35rem; align-items:center; max-width:100%; }
input,select { max-width:100%; min-width:0; padding:.32rem; color:inherit; background:var(--el-bg-color); border:1px solid var(--el-border-color); border-radius:5px; font:inherit; }
.usage-cards { display:grid; grid-template-columns:repeat(auto-fit,minmax(min(100%,115px),1fr)); gap:.6rem; margin:.85rem 0; }
.usage-cards div { padding:.65rem; background:var(--el-fill-color-light); border:1px solid var(--el-border-color-lighter); border-radius:8px; }
.usage-cards dd { margin:.2rem 0 0; font-size:1.15em; font-weight:650; }
.usage-trend { display:grid; gap:.3rem; max-height:230px; overflow:auto; padding:.4rem 0; }
.usage-trend div { display:grid; grid-template-columns:minmax(90px,145px) minmax(50px,1fr) minmax(65px,max-content); gap:.6rem; align-items:center; }
.usage-trend progress { width:100%; accent-color:var(--el-color-primary); }
.usage-table { overflow:auto; }
table { width:100%; border-collapse:collapse; font-variant-numeric:tabular-nums; }
td,th { padding:.52rem .65rem; border-bottom:1px solid var(--el-border-color-lighter); text-align:start; white-space:nowrap; }
</style>
