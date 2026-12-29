import { strict as assert } from 'node:assert';
import test from 'node:test';
import { DatabaseSync } from 'node:sqlite';
import { Accounts } from '../apps/server/accounts.js';
import { CodexUsageLedger, lowestCostModel } from '../apps/server/codex-usage-ledger.js';
import { readUsageRow, WorkerCodexUsage, type UsageEvent } from '../apps/server/codex-usage-source.js';

const start = Date.parse('2026-12-23T13:05:00+08:00');
const envA = 'a'.repeat(32), envB = 'b'.repeat(32), envReassigned = 'c'.repeat(32);
const look = { from: start - 100, to: start + 10_000 };
const customer = { environment: envA, uid: 1001, customer: 1, username: 'web-a', since: start - 1000 };
const record = (patch: Partial<UsageEvent> = {}): UsageEvent => ({
  key: 'call-a', at: start, kind: 'usage', account: 'upstream-a', workspace: 'workspace-a', plan: 'plus',
  owner: envA, thread: 'thread-a', parent: '', turn: 'turn-a', rootTurn: 'turn-a', model: 'gpt-6.2-sol',
  requested: 'gpt-6.2-sol', modelLabel: '历史模型名', effort: 'high', speed: 'standard', source: 'rollout:0.174.0',
  tokens: { input: 10_000, cached: 2_000, output: 1_000, reasoning: 500, cacheWrite: 0 }, ...patch,
});

test('default model uses available standard rates and respects model restrictions', () => {
  const models = ['gpt-6.3-astra', 'gpt-6.1-terra', 'gpt-6-luna', 'unknown'].map(model => ({
    model, isDefault: model.endsWith('astra'), defaultEffort: 'medium',
  }));
  assert.equal(lowestCostModel(models, []), 'gpt-6-luna');
  assert.equal(lowestCostModel(models, [{ model: 'gpt-6-luna', effort: '*' }]), 'gpt-6.1-terra');
  assert.equal(lowestCostModel(models.slice(0, 2), []), 'gpt-6.1-terra');
  assert.equal(lowestCostModel(models.slice(-1), []), undefined);
});

test('Rollout counters count each increment once and preserve observed turn metadata', () => {
  const cursor = {};
  const wrap = (type: string, payload: unknown, increment = 0) => ({ type, payload, timestamp: new Date(start + increment).toISOString() });
  const values = (input: number, cached: number, output: number, reasoning: number) => ({
    input_tokens: input, cached_input_tokens: cached, output_tokens: output, reasoning_output_tokens: reasoning, total_tokens: input + output,
  });
  const meta = () => undefined;
  readUsageRow(wrap('session_meta', { id: 'thread-1', cli_version: '0.174.0' }), cursor, meta);
  readUsageRow(wrap('event_msg', { type: 'task_started', turn_id: 'one' }), cursor, meta);
  readUsageRow(wrap('turn_context', { turn_id: 'one', model: 'gpt-6.2-sol', effort: 'high', service_tier: 'default' }), cursor, meta);
  const first = values(10, 2, 5, 2);
  const event = (last: any, total: any, at: number) => readUsageRow(wrap('event_msg', {
    type: 'token_count', info: { last_token_usage: last, total_token_usage: total },
  }, at), cursor, meta);
  assert.deepEqual(event(first, first, 1)?.tokens, { input: 10, cached: 2, output: 5, reasoning: 2 });
  assert.equal(event(first, first, 2), undefined);
  const second = values(20, 8, 9, 5);
  const mixed = event(values(9, 1, 3, 1), second, 3);
  assert.equal(mixed?.partial, true);
  assert.equal(mixed?.model, '');
  assert.deepEqual(mixed?.tokens, { input: 10, cached: 6, output: 4, reasoning: 3 });
});

test('ledger preserves old attribution and fee version through account changes, replays and rebindings', () => {
  const accounts = new Accounts(':memory:'), db = accounts.db;
  db.exec(`INSERT INTO accounts(id,username,hash) VALUES(1,'web-a','hash'),(2,'web-b','hash');
    INSERT INTO environment_bindings(id,account_id,uid,usage_bound_at) VALUES('${envA}',1,1001,${start-1000}),('${envB}',2,1002,${start-1000});`);
  try {
    const ledger = new CodexUsageLedger(db);
    ledger.importBatch(customer, 'SG_TX', [{ cursor: 1, event: record({ accountLabel: 'alpha@example.test' }) },
      { cursor: 2, event: record({ key: 'missing', kind: 'status', status: 'interrupted', at: start+1, rootTurn: 'missing', turn: 'missing', tokens: undefined }) },
      { cursor: 3, event: record({ key: 'child', parent: 'thread-a', thread: 'child-id', turn: 'child-turn', at: start+2,
        tokens: { input: 120, cached: 30, output: 30, reasoning: 5 }, speed: '' }) }]);
    const other = { ...customer, environment: envB, uid: 1002, customer: 2, username: 'web-b' };
    ledger.importBatch(other, 'SG_TX', [{ cursor: 1, event: record({ owner: envB }) }]);
    const scoped = ledger.query({ ...look, customer: '2', metric: 'usd' }, { environment: envA, account: 1 });
    assert.equal(scoped.total.tokens, 11_150);
    assert.equal(scoped.total.missing_tasks, 1);
    assert.equal(scoped.total.tasks, 2);
    assert.ok(!JSON.stringify(scoped).includes('credits') && !JSON.stringify(scoped).includes('usd'));
    assert.ok(!JSON.stringify(scoped).includes('alpha@example.test'));
    assert.equal(ledger.accountLabel('upstream-a'), 'alpha@example.test');
    assert.equal(ledger.query({ ...look, session: 'thread-a' }, { environment: envA, account: 1 }).total.tokens, 11_150);
    assert.equal(ledger.query({ ...look, session: 'child-id' }, { environment: envA, account: 1 }).total.tokens, null);
    const original = ledger.query({ ...look, environment: envA, detail: '1' });
    assert.equal(original.total.credits, '0.655000');
    assert.equal(original.total.usd, '0.026200');
    assert.equal(original.total.credits_reference, '0.012075');
    assert.equal(original.total.usd_reference, '0.000483');
    assert.equal(original.total.usd_reference_events, 1);
    assert.equal(ledger.query({ ...look, group: 'model' }).modelShare?.find(row => row.key === 'gpt-6.2-sol')?.label, '历史模型名');
    assert.equal(ledger.query({ ...look, group: 'model', names: 'current' }).modelShare?.find(row => row.key === 'gpt-6.2-sol')?.label, 'gpt-6.2-sol');
    ledger.addRate({ currency: 'credits', model: 'gpt-6.2-sol', speed: 'standard', context: 'all', plans: '*',
      effective: start + 3, input: '100', cached: '5', output: '500', note: 'fixture',
      source: 'https://help.openai.com/en/articles/12642688-chatgpt-rate-card-for-plus-pro-and-business' });
    ledger.importBatch(customer, 'SG_TX', [{ cursor: 4, event: record({ key: 'call-new', at: start+4, account: 'upstream-new' }) },
      { cursor: 5, event: record({ key: 'late', at: start+2, turn: 'late', rootTurn: 'late' }) },
      { cursor: 6, event: record() }]);
    assert.equal(ledger.query({ ...look, environment: envA, account: 'upstream-new' }).total.credits, '1.310000');
    assert.equal(ledger.query({ ...look, environment: envA, account: 'upstream-a' }).total.credits, '1.310000');
    db.prepare('DELETE FROM environment_bindings WHERE id=?').run(envA);
    db.prepare('INSERT INTO environment_bindings(id,account_id,uid,usage_bound_at) VALUES(?,?,?,?)').run(envReassigned,2,1001,start+9);
    ledger.importBatch({ ...other, uid: 1001, environment: envReassigned, since: start+9 }, 'SG_TX',
      [{ cursor: 1, event: record() }, { cursor: 2, event: record({ owner:'', key:'old-cli', at:start+5 }) }]);
    assert.equal(ledger.query(look,{ environment: envReassigned,account:2 }).total.tokens, null);
    assert.equal(ledger.query({ ...look, environment: envA, account:'upstream-a' }).total.tokens, 33_150);
  } finally { accounts.close(); }
});

test('finished Free and Plus turns publish confirmed TOKEN counts before any Rollout scan', async () => {
  const db = new DatabaseSync(':memory:');
  const worker = new WorkerCodexUsage({ homeDir: '.', sessionsDir: 'unavailable-rollout-fixture', uid: 1000,
    socket: '', uploadDir: '.', trashDir: '.', stateDir: '.' }, db, () => undefined);
  try {
    for (const plan of ['free', 'plus']) {
      const tokens = { inputTokens: 10, cachedInputTokens: 2, outputTokens: 5, reasoningOutputTokens: 1, totalTokens: 15 };
      worker.observe('thread', plan, { owner: envA, account: '', workspace: '', plan, requested: '', speed: '', effort: '', rerouted: false }, { last: tokens, total: tokens });
      worker.finish(plan);
    }
    const rows = await worker.pull(0);
    assert.deepEqual(rows.map(row => [row.event.plan, row.event.tokens?.input, row.event.tokens?.output, row.event.partial]),
      [['free', 10, 5, true], ['plus', 10, 5, true]]);
  } finally { await worker.close(); db.close(); }
});

test('late Rollout data replaces a notification fallback without counting it twice', () => {
  const accounts = new Accounts(':memory:');
  try {
    const ledger = new CodexUsageLedger(accounts.db);
    ledger.importBatch(customer, 'SG_TX', [{ cursor: 1, event: record({ key: 'fallback', source: 'app-server:turn-fallback', partial: true }) }]);
    assert.equal(ledger.query(look).total.tokens, 11_000);
    assert.equal(ledger.query(look).total.credits, null);
    ledger.importBatch(customer, 'SG_TX', [{ cursor: 2, event: record() }]);
    assert.equal(ledger.query(look).total.tokens, 11_000);
    assert.equal(ledger.query(look).total.credits, '0.655000');
  } finally { accounts.close(); }
});

test('deleted sessions aggregate under one label without altering totals or exposing other environments', () => {
  const accounts = new Accounts(':memory:');
  try {
    const ledger = new CodexUsageLedger(accounts.db), label = '~~~~被删除的会话~~~~';
    const scope = { environment: envA, account: 1 };
    ledger.importBatch(customer, 'SG_TEST', [
      { cursor: 1, event: record() },
      { cursor: 2, event: record({ key: 'call-b', thread: 'thread-b', turn: 'turn-b', rootTurn: 'turn-b' }) },
      { cursor: 3, event: record({ key: 'call-c', thread: 'thread-c', turn: 'turn-c', rootTurn: 'turn-c' }) },
    ]);
    const previous = ledger.query(look, scope).total;
    ledger.importBatch(customer, 'SG_TEST', [
      { cursor: 4, event: record({ key: 'tombstone-a', kind: 'deleted', tokens: undefined }) },
      { cursor: 5, event: record({ key: 'tombstone-b', kind: 'deleted', thread: 'thread-b', tokens: undefined }) },
    ]);
    assert.deepEqual(ledger.query(look, scope).total, previous);
    assert.equal(ledger.query({ ...look, session: label }, scope).total.tokens, 22_000);
    assert.equal(ledger.query({ ...look, session: 'thread-a' }, scope).total.tokens, null);
    assert.equal(ledger.query({ ...look, group: 'session', detail: '1' }).rows.find(row => row.key === label)?.tokens, 22_000);
    assert.equal(ledger.query({ ...look, session: label }, { environment: envB, account: 2 }).total.tokens, null);
  } finally { accounts.close(); }
});
