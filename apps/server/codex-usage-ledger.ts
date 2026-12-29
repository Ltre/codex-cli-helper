import type { DatabaseSync } from 'node:sqlite';
import { requireValue } from './common.js';
import type { UsageEvent } from './codex-usage-source.js';

const day = 86_400_000;
const rateStart = Date.parse('2026-12-23T00:00:00+08:00');
const promotionEnd = Date.parse('2027-03-01T00:00:00-08:00');
const creditsSource = 'https://help.openai.com/en/articles/12642688-chatgpt-rate-card-for-plus-pro-and-business';
const apiSource = 'https://developers.openai.com/api/docs/pricing';
type Currency = 'credits' | 'usd';
type Triplet = readonly [input: number, cached: number, output: number];
type Rate = { id: number; currency: Currency; model: string; speed: string; plans: string; effective: number; source: string;
  context: 'all' | 'short' | 'long'; input: number; cached: number; output: number; note: string };
const standardCredits: Record<string, Triplet> = {
  'gpt-6.3-astra': [200,10,1000], 'gpt-6.2-astra': [200,10,1000], 'gpt-6.2-sol':[50,2.5,250],
  'gpt-6.1-sol':[50,2.5,250], 'gpt-6.1-terra':[25,1.25,125], 'gpt-6-astra':[250,25,1250],
  'gpt-6-sol':[50,5,250], 'gpt-6-luna':[2.5,0.25,12.5], 'gpt-5.6-sol':[125,12.5,750],
  'gpt-5.6-terra':[50,5,300], 'gpt-5.6-luna':[5,0.5,30], 'gpt-5.3-codex':[43.75,4.375,350], 'gpt-5.2':[43.75,4.375,350],
};
// Compare the same standard-speed token mix across the models actually offered by the account.
export function lowestCostModel(models: { model: string; defaultEffort?: string; isDefault: boolean }[], disabled: { model: string; effort: string }[]) {
  const floor = standardCredits['gpt-6-luna'];
  const available = models.filter(row => !disabled.some(pair =>
    pair.model === row.model && (pair.effort === '*' || pair.effort === row.defaultEffort)));
  let best: string | undefined;
  let cost = Infinity;
  for (const row of available) {
    const key = row.model.toLowerCase();
    const prices = standardCredits[aliases[key] ?? key];
    if (!prices || prices.some((price, index) => price < floor[index])) continue;
    const total = prices[0] + prices[1] + prices[2];
    if (total < cost) { cost = total; best = row.model; }
  }
  return best;
}
const standardAPI: Record<string, [Triplet, Triplet]> = {
  'gpt-6.3-astra': [[8,0.4,40],[16,0.8,60]],
  'gpt-6.2-astra': [[8,0.4,40],[16,0.8,60]],
  'gpt-6.2-sol': [[2,0.1,10],[4,0.2,15]],
  'gpt-6.1-sol': [[2,0.1,10],[4,0.2,15]],
  'gpt-6.1-terra': [[1,0.05,5],[2,0.1,7.5]],
  'gpt-6-astra': [[10,1,50],[20,2,75]],
  'gpt-6-sol': [[2,0.2,10],[4,0.4,15]],
  'gpt-6-luna': [[0.1,0.01,0.5],[0.2,0.02,0.75]],
  'gpt-5.6-luna': [[0.20,0.02,1.20],[0.40,0.04,1.80]],
};
const aliases: Record<string, string> = { 'gpt-6.2-sol-work': 'gpt-6.2-sol' };
const deletedSession = '~~~~被删除的会话~~~~';
const dimensions = { customer: 'customer', environment: 'environment', account: 'account', session: 'visible_session', task: 'task', model: 'model',
  effort: 'effort', speed: 'speed', status: 'status', workspace: 'workspace', plan: 'plan', profile: 'profile', source: 'source' } as const;
type Dimension = keyof typeof dimensions;
type Binding = { environment: string; uid: number; customer: number; username: string; since: number };
const readDimension = (value: unknown, fallback: Dimension = 'model'): Dimension =>
  typeof value === 'string' && Object.hasOwn(dimensions, value) ? value as Dimension : fallback;
const rateValue = (v: unknown) => typeof v === 'string' && /^\d{1,5}(?:\.\d{1,6})?$/.test(v) ? Math.round(Number(v) * 1_000_000) : undefined;
const decimal = (value: bigint | null | undefined) => {
  if (value == null) return null;
  const units = (value + 500_000n) / 1_000_000n;
  return (units / 1_000_000n).toString() + '.' + (units % 1_000_000n).toString().padStart(6, '0');
};
const tokenSummary = `count(event) AS events,count(DISTINCT CASE WHEN task<>'' THEN environment || ':' || task END) AS tasks,
  count(CASE WHEN event IS NULL THEN 1 END) AS missing_tasks,
  sum(input+output) AS tokens,sum(input) AS input,sum(input-cached) AS uncached,sum(cached) AS cached,
  sum(output) AS output,sum(reasoning) AS reasoning,sum(output-reasoning) AS plain_output,sum(cache_write) AS cache_write,
  coalesce(sum(partial),0) AS partial,min(at) AS first,max(at) AS updated`;
const moneySummary = `,sum(credits) AS credits,sum(usd) AS usd,
  sum(credits_reference) AS credits_reference,sum(usd_reference) AS usd_reference,
  count(credits_reference) AS credits_reference_events,count(usd_reference) AS usd_reference_events,
  count(credits) AS credits_events,count(usd) AS usd_events,
  coalesce(sum(CASE WHEN credits IS NOT NULL THEN input+output END),0) AS credits_tokens,
  coalesce(sum(CASE WHEN usd IS NOT NULL THEN input+output END),0) AS usd_tokens`;
type Summary = Record<string, bigint | string | null>;

function referenceCost(currency: Currency) {
  return `CASE WHEN ${currency} IS NULL AND partial=0 AND model<>'' ${currency === 'usd' ? 'AND NOT coalesce(cache_write,0)' : ''} THEN (
    SELECT (dated.input-dated.cached)*r.input + dated.cached*r.cached + dated.output*r.output
    FROM codex_usage_rates r WHERE r.currency='${currency}'
    AND r.model=CASE dated.model WHEN 'gpt-6.2-sol-work' THEN 'gpt-6.2-sol' ELSE dated.model END
    AND r.speed=coalesce(nullif(dated.speed,''),'standard') AND r.effective<=unixepoch('now')*1000
    AND r.context IN ('all',CASE WHEN dated.input>272000 THEN 'long' ELSE 'short' END)
    AND (r.plans='*' OR instr(','||r.plans||',',','||dated.plan||',')>0)
    ORDER BY r.effective DESC,r.context='all',r.id DESC LIMIT 1) END AS ${currency}_reference`;
}

export class CodexUsageLedger {
  constructor(private db: DatabaseSync) {
    db.exec(`CREATE TABLE IF NOT EXISTS codex_usage_imports(environment TEXT PRIMARY KEY,cursor INTEGER NOT NULL);
      CREATE TABLE IF NOT EXISTS codex_usage_seen(uid INTEGER NOT NULL,event TEXT NOT NULL,PRIMARY KEY(uid,event));
      CREATE TABLE IF NOT EXISTS codex_usage_deleted(uid INTEGER NOT NULL,session TEXT NOT NULL,environment TEXT NOT NULL,PRIMARY KEY(uid,session));
      CREATE TABLE IF NOT EXISTS codex_usage_rates(
        id INTEGER PRIMARY KEY,currency TEXT NOT NULL,model TEXT NOT NULL,speed TEXT NOT NULL,plans TEXT NOT NULL,
        effective INTEGER NOT NULL,source TEXT NOT NULL,context TEXT NOT NULL,input INTEGER NOT NULL,
        cached INTEGER NOT NULL,output INTEGER NOT NULL,note TEXT NOT NULL,
        UNIQUE(currency,model,speed,plans,context,effective));
      CREATE TABLE IF NOT EXISTS codex_usage_tasks(
        environment TEXT NOT NULL,task TEXT NOT NULL,at INTEGER NOT NULL,status TEXT NOT NULL,customer INTEGER,username TEXT NOT NULL,
        account TEXT NOT NULL,workspace TEXT NOT NULL,plan TEXT NOT NULL,session TEXT NOT NULL,profile TEXT NOT NULL,source TEXT NOT NULL,
        PRIMARY KEY(environment,task));
      CREATE TABLE IF NOT EXISTS codex_usage_events(
        environment TEXT NOT NULL,event TEXT NOT NULL,at INTEGER NOT NULL,customer INTEGER,username TEXT NOT NULL,
        account TEXT NOT NULL,workspace TEXT NOT NULL,plan TEXT NOT NULL,session TEXT NOT NULL,task TEXT NOT NULL,turn TEXT NOT NULL,
        parent TEXT NOT NULL,model TEXT NOT NULL,requested TEXT NOT NULL,effort TEXT NOT NULL,speed TEXT NOT NULL,profile TEXT NOT NULL,
        source TEXT NOT NULL,partial INTEGER NOT NULL,input INTEGER NOT NULL,cached INTEGER NOT NULL,output INTEGER NOT NULL,
        reasoning INTEGER NOT NULL,cache_write INTEGER,credits INTEGER,usd INTEGER,credits_rate INTEGER,usd_rate INTEGER,
        PRIMARY KEY(environment,event));
      CREATE INDEX IF NOT EXISTS codex_usage_at ON codex_usage_events(at);
      CREATE INDEX IF NOT EXISTS codex_usage_environment_at ON codex_usage_events(environment,customer,at);
      CREATE INDEX IF NOT EXISTS codex_usage_account_at ON codex_usage_events(account,workspace,at);
      CREATE INDEX IF NOT EXISTS codex_usage_task ON codex_usage_events(environment,task);
      CREATE INDEX IF NOT EXISTS codex_usage_task_at ON codex_usage_tasks(at);
      CREATE TABLE IF NOT EXISTS codex_usage_account_labels(account TEXT PRIMARY KEY,label TEXT NOT NULL, at INTEGER NOT NULL);
      CREATE TABLE IF NOT EXISTS codex_usage_quota(
        subject TEXT NOT NULL,pool TEXT NOT NULL,window INTEGER NOT NULL,at INTEGER NOT NULL,used REAL NOT NULL,resets INTEGER NOT NULL,
        balance TEXT,plan TEXT NOT NULL,environment TEXT NOT NULL,
        PRIMARY KEY(subject,pool,window,at));
      CREATE INDEX IF NOT EXISTS codex_usage_quota_time ON codex_usage_quota(at);`);
    if (!db.prepare('PRAGMA table_info(codex_usage_events)').all().some(row => row.name === 'model_label'))
      db.exec("ALTER TABLE codex_usage_events ADD COLUMN model_label TEXT NOT NULL DEFAULT ''");
    this.seed();
  }
  private seed() {
    const add = this.db.prepare(`INSERT OR IGNORE INTO codex_usage_rates
      (currency,model,speed,plans,effective,source,context,input,cached,output,note) VALUES (?,?,?,?,?,?,?,?,?,?,?)`);
    const insert = (currency: Currency, model: string, speed: string, prices: Triplet, context = 'all', plans = '*', effective = rateStart, note = '') =>
      add.run(currency, model, speed, plans, effective, currency === 'credits' ? creditsSource : apiSource, context,
        ...prices.map(price => Math.round(price * 1_000_000)), note);
    for (const [model, prices] of Object.entries(standardCredits)) {
      insert('credits', model, 'standard', prices);
      if (['gpt-6.3-astra','gpt-6.2-astra','gpt-6.2-sol','gpt-6.1-sol','gpt-6.1-terra','gpt-6-astra','gpt-6-sol','gpt-6-luna'].includes(model)) {
        insert('credits', model, 'fast', prices.map(n => n * 2) as unknown as Triplet, 'all', 'plus,pro,pro_100,pro_200,pro_500');
      }
      if (model === 'gpt-6.2-astra' || model === 'gpt-6.2-sol') {
        insert('credits', model, 'ultrafast', prices.map(n => n * 3) as unknown as Triplet, 'all', 'pro,pro_200,pro_500', rateStart, '购买 Credits 优惠期');
        insert('credits', model, 'ultrafast', prices.map(n => n * 6) as unknown as Triplet, 'all', 'pro,pro_200,pro_500', promotionEnd);
      }
    }
    for (const [model, columns] of Object.entries(standardAPI)) {
      for (const [index, rates] of columns.entries()) {
        const context = index === 0 ? 'short' : 'long';
        const effective = model === 'gpt-5.6-luna' ? Date.parse('2026-12-25T00:00:00+08:00') : rateStart;
        insert('usd', model, 'standard', rates, context, '*', effective, '公开标准 API，长上下文阈值 272,000 输入 TOKEN');
        if (model !== 'gpt-5.6-luna') insert('usd', model, 'fast', rates.map(n => n * 2) as unknown as Triplet, context);
        if (model === 'gpt-6.2-astra' || model === 'gpt-6.2-sol') {
          insert('usd', model, 'ultrafast', rates.map(n => n * 3) as unknown as Triplet, context);
          insert('usd', model, 'ultrafast', rates.map(n => n * 6) as unknown as Triplet, context, '*', promotionEnd);
        }
      }
    }
  }
  after(environment: string) {
    return Number(this.db.prepare('SELECT cursor FROM codex_usage_imports WHERE environment=?').get(environment)?.cursor ?? 0);
  }
  importBatch(binding: Binding, profile: string, rows: { cursor: number; event: UsageEvent }[]) {
    this.db.exec('BEGIN');
    try {
      const after = this.after(binding.environment);
      let position = after;
      for (const { cursor, event } of rows) {
        if (!Number.isSafeInteger(cursor) || cursor <= position) continue;
        this.ingest(binding, profile, event);
        position = cursor;
      }
      if (position > after) this.db.prepare(`INSERT INTO codex_usage_imports VALUES(?,?)
        ON CONFLICT(environment) DO UPDATE SET cursor=excluded.cursor`).run(binding.environment, position);
      this.db.exec('COMMIT');
    } catch (error) { this.db.exec('ROLLBACK'); throw error; }
  }
  private ingest(binding: Binding, profile: string, event: UsageEvent) {
    if (!event || typeof event.key !== 'string' || !Number.isSafeInteger(event.at)) return;
    if (event.kind === 'deleted') {
      if (/^[\w-]{1,128}$/.test(event.thread)) this.db.prepare('INSERT OR IGNORE INTO codex_usage_deleted VALUES(?,?,?)')
        .run(binding.uid, event.thread.toLowerCase(), binding.environment);
      return;
    }
    const historical = this.db.prepare(`SELECT environment,customer,username FROM codex_usage_owners
      WHERE uid=? AND (bound_at IS NULL OR bound_at<=?) AND (unbound_at IS NULL OR unbound_at>=?)
      AND ((?<>'' AND environment=?) OR (?='' AND bound_at IS NOT NULL))
      ORDER BY bound_at DESC LIMIT 1`).get(binding.uid,event.at,event.at,event.owner,event.owner,event.owner);
    const environment = String(historical?.environment ?? binding.environment);
    if (!this.db.prepare('INSERT OR IGNORE INTO codex_usage_seen VALUES(?,?)').run(binding.uid,event.key).changes) return;
    const currentOwner = !historical && event.owner === binding.environment && event.at >= binding.since;
    const customer = historical ? Number(historical.customer) : currentOwner ? binding.customer : null;
    const username = historical ? String(historical.username) : currentOwner ? binding.username : '';
    const session = event.parent || event.thread;
    const source = event.owner ? event.source : '环境/CLI · ' + event.source;
    const scope = event.account && event.workspace ? event.account + '/' + event.workspace : event.account || event.workspace;
    if (event.account && typeof event.accountLabel === 'string' && /^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(event.accountLabel)) {
      this.db.prepare(`INSERT INTO codex_usage_account_labels VALUES(?,?,?) ON CONFLICT(account)
        DO UPDATE SET label=excluded.label,at=excluded.at WHERE excluded.at>=at`)
        .run(event.account,event.accountLabel.slice(0,150),event.at);
    }
    if (event.quota && scope) {
      const write = this.db.prepare('INSERT OR IGNORE INTO codex_usage_quota VALUES(?,?,?,?,?,?,?,?,?)');
      for (const point of event.quota)
        write.run(scope, point.pool, point.window, event.at, point.used, point.resets, point.balance ?? null, event.plan, environment);
    }
    if (event.kind === 'status' && event.status && event.rootTurn && !event.parent && event.turn === event.rootTurn) {
      this.db.prepare(`INSERT INTO codex_usage_tasks VALUES(?,?,?,?,?,?,?,?,?,?,?,?)
        ON CONFLICT(environment,task) DO UPDATE SET status=excluded.status,
          at=min(at,excluded.at) WHERE excluded.status<>'started' OR status='started'`).run(
        environment,event.rootTurn,event.at,event.status,customer,username,event.account,event.workspace,event.plan,session,profile,source);
      return;
    }
    const tokens = event.tokens;
    if (!tokens || event.kind !== 'usage') return;
    const fallback = 'app-server:turn-fallback';
    if (event.source === fallback) {
      if (this.db.prepare('SELECT 1 FROM codex_usage_events WHERE environment=? AND task=? AND turn=? AND source<>?').get(environment,event.rootTurn,event.turn,fallback)) return;
    } else {
      this.db.prepare('DELETE FROM codex_usage_events WHERE environment=? AND task=? AND turn=? AND source=?')
        .run(environment,event.rootTurn,event.turn,fallback);
    }
    const credits = this.cost('credits', event), api = this.cost('usd', event);
    this.db.prepare(`INSERT OR IGNORE INTO codex_usage_events VALUES(?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)`).run(
      environment,event.key,event.at,customer,username,event.account,event.workspace,event.plan,session,event.rootTurn,event.turn,
      event.parent,event.model,event.requested,event.effort,event.speed,profile,source,Number(!!event.partial),tokens.input,tokens.cached,
      tokens.output,tokens.reasoning,tokens.cacheWrite ?? null,credits?.value ?? null,api?.value ?? null,credits?.id ?? null,api?.id ?? null,
      typeof event.modelLabel === 'string' ? event.modelLabel.slice(0,150) : '');
  }
  private cost(currency: Currency, event: UsageEvent) {
    const tokens = event.tokens!;
    if (event.partial || !event.model || !event.speed || (currency === 'usd' && tokens.cacheWrite)) return;
    const context = tokens.input > 272_000 ? 'long' : 'short';
    const model = aliases[event.model] ?? event.model;
    const modelRates = this.db.prepare(`SELECT * FROM codex_usage_rates WHERE currency=? AND model=? AND speed=? AND effective<=?
      AND context IN ('all',?) ORDER BY effective DESC,context='all',id DESC`).all(currency,model,event.speed,event.at,context) as Rate[];
    const rate = modelRates.find(row => row.plans === '*' || row.plans.split(',').includes(event.plan));
    if (!rate) return;
    return { id: rate.id, value: BigInt(tokens.input - tokens.cached) * BigInt(rate.input) +
      BigInt(tokens.cached) * BigInt(rate.cached) + BigInt(tokens.output) * BigInt(rate.output) };
  }
  rates() {
    return this.db.prepare('SELECT * FROM codex_usage_rates ORDER BY effective DESC,currency,model,speed,context LIMIT 500').all();
  }
  addRate(body: any) {
    const { currency, model, speed, context, effective, source, note } = body ?? {};
    const official = currency === 'credits' ? creditsSource : apiSource;
    const prices = [rateValue(body?.input), rateValue(body?.cached), rateValue(body?.output)];
    const plans = typeof body?.plans === 'string' ? body.plans.trim().toLowerCase() : '*';
    requireValue((currency === 'credits' || currency === 'usd') && typeof model === 'string' && /^[a-z\d.-]{1,90}$/.test(model) &&
      ['standard','fast','ultrafast'].includes(speed) && ['all','short','long'].includes(context) &&
      Number.isSafeInteger(effective) && effective >= 0 && (source === official || (currency === 'usd' &&
      typeof source === 'string' && source.startsWith('https://developers.openai.com/api/docs/models/') && source.length <= 240)) &&
      (plans === '*' || /^[a-z0-9_,-]{1,120}$/.test(plans)) &&
      prices.every(price => price !== undefined) && typeof note === 'string' && note.trim().length <= 230, '请提供可核对的官方费率及生效时间');
    const add = this.db.prepare(`INSERT OR IGNORE INTO codex_usage_rates
      (currency,model,speed,plans,effective,source,context,input,cached,output,note) VALUES (?,?,?,?,?,?,?,?,?,?,?)`);
    requireValue(add.run(currency,model,speed,plans,effective,source,context,...prices as number[],note.trim()).changes, '同一费率版本已存在', 409);
    return { ok: true };
  }

  query(raw: Record<string, unknown>, client?: { environment: string; account: number }) {
    const now = Date.now(), from = raw.from === undefined ? now - 7 * day : Number(raw.from), to = raw.to === undefined ? now + 1 : Number(raw.to);
    const bucket = raw.bucket === 'hour' ? 'hour' : raw.bucket === 'month' ? 'month' : 'day';
    const group = client ? 'model' : readDimension(raw.group);
    const page = raw.page === undefined ? 1 : Number(raw.page);
    const metric = !client && raw.metric === 'credits' ? 'credits' : !client && raw.metric === 'usd' ? 'usd' : 'tokens';
    requireValue(Number.isSafeInteger(from) && from >= 0 && Number.isSafeInteger(to) && to > from && to - from <= 366 * day &&
      (bucket !== 'hour' || to - from <= 31 * day) && Number.isSafeInteger(page) && page >= 1 && page <= 10000,
      '时间范围最多一年，按小时最多 31 天');
    const timeFormat = { hour: '%Y-%m-%d %H:00', day: '%Y-%m-%d', month: '%Y-%m' }[bucket];
    const scoped = client ? ' AND logs.environment=? AND logs.customer=?' : '';
    const args = client ? [from,to,client.environment,client.account] : [from,to];
    const predicates: string[] = [];
    const filters: string[] = [];
    for (const [name, column] of Object.entries(dimensions)) {
      if (client && name !== 'session') continue;
      const value = raw[name];
      if (value === undefined) continue;
      requireValue(typeof value === 'string' && value.length <= 300, '筛选值无效');
      predicates.push('coalesce(CAST(' + column + ' AS TEXT),\'\')=?');
      filters.push(value);
    }
    const selection = `WITH logs AS (
      SELECT e.*,coalesce(t.status,'unknown') AS status FROM codex_usage_events e
      LEFT JOIN codex_usage_tasks t ON e.environment=t.environment AND e.task=t.task
      UNION ALL
      SELECT t.environment,NULL,t.at,t.customer,t.username,t.account,t.workspace,t.plan,t.session,t.task,t.task,
        '','','','','',t.profile,t.source,NULL,NULL,NULL,NULL,NULL,NULL,NULL,NULL,NULL,NULL,'',t.status
      FROM codex_usage_tasks t WHERE NOT EXISTS(SELECT 1 FROM codex_usage_events e WHERE e.environment=t.environment AND e.task=t.task)
    ), dated AS (SELECT *, CASE WHEN EXISTS(SELECT 1 FROM codex_usage_deleted d
      WHERE d.session=lower(logs.session) AND (d.environment=logs.environment OR d.uid=(SELECT uid FROM codex_usage_owners WHERE environment=logs.environment)))
      THEN '${deletedSession}' ELSE session END AS visible_session FROM logs WHERE at>=? AND at<?${scoped}),
      selected AS (SELECT *${client ? '' : ', ' + referenceCost('credits') + ', ' + referenceCost('usd')} FROM dated ${predicates.length ? 'WHERE ' + predicates.join(' AND ') : ''}) `;
    const sums = tokenSummary + (client ? '' : moneySummary);
    const all = (query: string, ...rest: (string | number)[]) => {
      const stmt = this.db.prepare(selection + query);
      stmt.setReadBigInts(true);
      return stmt.all(...args, ...filters, ...rest).map(row => {
        const normalized = row as Summary;
        return Object.fromEntries(Object.entries(normalized).map(([key, value]) => [key,
          ['credits','usd','credits_reference','usd_reference'].includes(key) ? decimal(value as bigint | null) : typeof value === 'bigint' ? Number(value) : value]));
      });
    };
    const total = all('SELECT ' + sums + ' FROM selected')[0];
    const trend = all(`SELECT strftime('${timeFormat}',at/1000,'unixepoch','+8 hours') AS label,${sums}
      FROM selected GROUP BY label ORDER BY label`);
    const column = dimensions[group];
    const historicalModels = raw.names !== 'current';
    const modelGrouping = group === 'model' && historicalModels ? ", coalesce(nullif(model_label,''),model)" : '';
    const rows = all(`SELECT coalesce(CAST(${column} AS TEXT),'') AS key,
      ${group === 'customer' ? 'max(username)' : group === 'model' ? historicalModels ? "coalesce(nullif(model_label,''),model)" : 'model' : "''"} AS label,${sums}
      FROM selected GROUP BY ${column}${modelGrouping} ORDER BY ${metric === 'tokens' ? metric : `coalesce(${metric},${metric}_reference)`} DESC,key,label LIMIT 31 OFFSET ?`, (page - 1) * 30);
    if (client) return { from, to, bucket, total, trend, rows: rows.slice(0,30), more: rows.length > 30 };
    const detailed = raw.detail === '1' ? all(`SELECT environment,event,at,customer,username,account,workspace,plan,visible_session AS session,task,turn,parent,model,
      model_label,requested,effort,speed,profile,source,status,partial,input,cached,output,reasoning,cache_write,credits,usd,credits_rate,usd_rate,credits_reference,usd_reference
      FROM selected ORDER BY at DESC,environment,event LIMIT 31 OFFSET ?`, (page - 1) * 30) : [];
    return { from, to, bucket, total, trend, rows: rows.slice(0,30), more: rows.length > 30, detail: detailed.slice(0,30),
      moreDetail: detailed.length > 30,
      modelShare: all(`SELECT model AS key,${historicalModels ? "coalesce(nullif(model_label,''),model)" : 'model'} AS label,${sums}
        FROM selected GROUP BY model,label ORDER BY ${metric} DESC,key,label LIMIT 20`),
      coverageStart: this.db.prepare('SELECT min(at) AS start FROM codex_usage_events').get()?.start };
  }
  accountLabel(account: string) {
    return this.db.prepare('SELECT label FROM codex_usage_account_labels WHERE account=?').get(account)?.label;
  }
  official(raw: Record<string, unknown>) {
    const subject = typeof raw.subject === 'string' ? raw.subject : '';
    requireValue(subject.length <= 160, '额度池无效');
    const subjects = this.db.prepare('SELECT subject,max(at) AS sampled,max(plan) AS plan FROM codex_usage_quota GROUP BY subject ORDER BY sampled DESC LIMIT 100').all();
    if (!subject) return { subjects, samples: [], history: [] };
    const from = Number(raw.from ?? Date.now() - 7 * day), to = Number(raw.to ?? Date.now() + 1);
    requireValue(Number.isSafeInteger(from) && Number.isSafeInteger(to) && from >= 0 && to > from && to - from <= 366 * day, '时间范围无效');
    const samples = this.db.prepare(`SELECT subject,pool,window,at,used,resets,balance,plan FROM codex_usage_quota
      WHERE subject=? AND at>=? AND at<? ORDER BY at DESC LIMIT 240`).all(subject,from,to);
    const history = this.db.prepare(`SELECT environment,plan,min(at) AS first,max(at) AS last
      FROM codex_usage_quota WHERE subject=? GROUP BY environment,plan ORDER BY first`).all(subject);
    const conditions = subject.includes('/') ? subject.split('/') : [];
    const filters = conditions.length === 2 ? { account: conditions[0], workspace: conditions[1] } :
      subject.startsWith('workspace:') ? { workspace: subject } : { account: subject, workspace: '' };
    const usage = this.query({ from, to, ...filters, group: 'environment' });
    return { subjects,samples,history,usage };
  }
}
