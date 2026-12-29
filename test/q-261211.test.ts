import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { test } from 'node:test';
import { Accounts } from '../apps/server/accounts.js';
import { CodexAccount } from '../apps/server/codex-account.js';
import type { Codex } from '../apps/server/codex.js';
import { totpCode } from '../apps/server/totp.js';
import { applyProgress, completedProgress, type Progress } from '../apps/server/turn-progress.js';
import { UserInputs } from '../apps/server/user-input.js';
import { localReferenceLink } from '../apps/web/src/conversation-content.js';

test('remembered MFA proofs are revoked on password or TOTP changes while login sessions remain active', async t => {
  t.mock.method(Date, 'now', () => 1_798_499_040_000);
  const db = new Accounts(':memory:');
  try {
    const originalPassword = 'fixture original password';
    const newPassword = 'fixture replacement password';
    const first = await db.create('fixture-first', originalPassword);
    const second = await db.create('fixture-second', originalPassword);
    const step = Math.floor(Date.now() / 30_000);
    async function bind(username: string, id: number, previousStep: number, password: string) {
      const session = await db.login(username, password);
      const binding = db.beginTotp(id, session.token, true);
      db.confirmTotp(id, session.token, totpCode(binding.secret, previousStep), true);
      return binding.secret;
    }
    async function verify(username: string, password: string, secret: string) {
      const challenge = await db.login(username, password, true);
      assert.ok('challenge' in challenge);
      return db.loginClientTotp(challenge.challenge, totpCode(secret, step));
    }
    const secret = await bind('fixture-first', first, step - 1, originalPassword);
    await bind('fixture-second', second, step - 1, originalPassword);
    assert.ok(db.totpInfo(first).boundAt);
    const verified = await verify('fixture-first', originalPassword, secret);
    const expiry = () => db.db.prepare('SELECT expires FROM client_totp_devices WHERE account_id=?').get(first)?.expires;
    const originalExpiry = expiry();
    db.logout(verified.token);
    assert.ok('token' in await db.login('fixture-first', originalPassword, true, verified.device));
    assert.ok('challenge' in await db.login('fixture-second', originalPassword, true, verified.device));
    await assert.rejects(db.login('fixture-first', newPassword, true, verified.device), /密码错误/);
    assert.equal(expiry(), originalExpiry);
    db.db.prepare('UPDATE client_totp_devices SET expires=? WHERE account_id=?').run(Date.now() - 1, first);
    assert.ok('challenge' in await db.login('fixture-first', originalPassword, true, verified.device));
    await db.update(first, undefined, newPassword);
    assert.equal(expiry(), undefined);
    db.unbindTotp(first, undefined, true);
    assert.deepEqual(db.totpInfo(first), { enabled: false, boundAt: null });
    const replacement = await bind('fixture-first', first, step - 1, newPassword);
    const fresh = await verify('fixture-first', newPassword, replacement);
    assert.ok('challenge' in await db.login('fixture-first', newPassword, true, verified.device));
    assert.throws(() => db.unbindTotp(first, 'not an OTP'));
    db.unbindTotp(first, totpCode(replacement, step + 1));
    assert.equal(expiry(), undefined);
    assert.deepEqual(db.totpInfo(first), { enabled: false, boundAt: null });
    assert.equal(db.session(fresh.token)?.id, first);
  } finally { db.close(); }
});

test('automatic reserve cap rounds up per ten customers and stops at five; an override can exceed it', () => {
  const db = new Accounts(':memory:');
  try {
    const count = (n: number) => {
      db.db.exec('DELETE FROM accounts');
      if (n) db.db.prepare(`WITH RECURSIVE numbers(n) AS (SELECT 1 UNION ALL SELECT n+1 FROM numbers WHERE n<?)
        INSERT INTO accounts(username,hash) SELECT 'fixture-' || n,'' FROM numbers`).run(n);
      return db.milkBilling.reserveSlotCap().automatic;
    };
    assert.deepEqual([0, 1, 10, 11, 50, 51].map(count), [0, 1, 1, 2, 5, 5]);
    assert.deepEqual(db.milkBilling.setReserveSlotCap(12), { override: 12, automatic: 5 });
    assert.deepEqual(db.milkBilling.setReserveSlotCap(null), { override: null, automatic: 5 });
  } finally { db.close(); }
});

test('wallet and admin statements retain matching amounts and do not disclose a previous customer’s history', async () => {
  const db = new Accounts(':memory:');
  try {
    const first = await db.create('milk-customer', 'fixture milk password');
    db.adjustMilk(first, 5, 'staff note');
    const operation = randomUUID();
    db.milkBilling.hold(first, operation, 'message', 1);
    db.milkBilling.settle(first, operation, 1);
    const view = db.milkBilling.statement(first);
    assert.deepEqual(view.map(row => row.delta).sort(), [-1, 5]);
    assert.ok(view.every(row => !Object.hasOwn(row, 'note')));
    assert.equal(db.milkEntries(1, 150).total, 2);
    db.db.prepare('DELETE FROM accounts WHERE id=?').run(first);
    const next = await db.create('milk-customer', 'fixture milk password');
    assert.ok(next > first);
    assert.deepEqual(db.milkBilling.statement(next), []);
    assert.equal(db.milkEntries(1, 150).total, 2);
  } finally { db.close(); }
});

test('a live Codex connection provides the status without falling back to process discovery', async () => {
  const account = new CodexAccount(() => { throw new Error('no extra App Server expected'); });
  const client = { ready: Promise.resolve(), async request(method: string) {
    assert.equal(method, 'account/read');
    return { account: { type: 'chatgpt' } };
  } } as unknown as Codex;
  assert.equal(await account.inspect(async () => { throw new Error('process scan should be skipped'); }, client), 'signed_in');
  assert.equal(await account.inspect(async () => false), 'stopped');
});

test('native progress keeps file, custom tool, image and collaboration details without exposing reasoning content', () => {
  const steps: Progress[] = [];
  const progress = (item: object, method = 'item/completed') => applyProgress(steps, method, { item });
  progress({ type: 'fileChange', id: 'create', status: 'completed', changes: [{ path: 'a.txt', kind: { type: 'add' }, diff: '+hello' }] });
  progress({ type: 'fileChange', id: 'edit', status: 'completed', changes: [{ path: 'b.txt', kind: { type: 'update' } }] });
  progress({ type: 'fileChange', id: 'failed', status: 'failed', changes: [{ path: 'c.txt', kind: { type: 'add' } }] });
  progress({ type: 'dynamicToolCall', id: 'tool', tool: '临时目录整理', title: '核对结果' }, 'item/started');
  progress({ type: 'dynamicToolCall', id: 'tool', tool: '临时目录整理', title: '核对结果', contentItems: [{ type: 'inputText', text: '操作已完成' }] });
  progress({ type: 'imageView', id: 'image', path: '/fixture/upload/view.png' });
  progress({ type: 'subAgentActivity', id: 'spawn', agentThreadId: 'child', kind: 'started', agentPath: 'Araq' });
  progress({ type: 'collabAgentToolCall', id: 'message', tool: 'sendMessage', receiverThreadIds: ['child'], prompt: '请汇报', agentsStates: { child: { status: 'completed', message: '已校对' } } });
  progress({ type: 'reasoning', id: 'summary', summary: ['正在核对'], content: ['nonpublic content'] });
  assert.deepEqual(steps.slice(0, 4).map(item => item.label), ['已创建', '已编辑', '文件变更', '核对结果']);
  assert.match(steps[0].text!, /a\.txt\n\+hello/);
  assert.equal(steps[3].output, '操作已完成');
  assert.equal(steps[4].image, '/fixture/upload/view.png');
  assert.deepEqual(steps[5].agent, { id: 'child', name: 'Araq', state: '开始执行' });
  assert.match(steps[6].text!, /请汇报[\s\S]+已校对/);
  assert.match(JSON.stringify(steps), /正在核对/);
  assert.doesNotMatch(JSON.stringify(steps), /nonpublic content/);
  assert.equal(completedProgress({ type: 'item_completed', item: { type: 'FileChange', id: 'historic', status: 'completed',
    changes: { 'history.txt': { type: 'add', content: '记录' } } } })?.label, '已创建');
});

test('replying to Codex supports choice, free text and supplement without storing submitted answers', () => {
  const requests = new UserInputs();
  assert.equal(requests.add({ method: 'item/tool/requestUserInput', id: 31, params: { questions: [
    { id: 'choice', question: '选择方式', options: [{ label: '继续' }] },
    { id: 'supplement', question: '补充内容', isOther: true, options: [{ label: '默认' }] },
    { id: 'free', question: '填写内容', isSecret: true },
  ] } }), true);
  const [prompt] = requests.views();
  assert.throws(() => requests.answer(prompt.id, { choice: '无效选项', supplement: '其他内容', free: '内容' }));
  assert.deepEqual(requests.answer(prompt.id, { choice: '继续', supplement: '其他内容', free: '内容' }), {
    id: 31, answers: { choice: { answers: ['继续'] }, supplement: { answers: ['其他内容'] }, free: { answers: ['内容'] } },
  });
  assert.deepEqual(requests.views(), []);
  assert.throws(() => requests.answer(prompt.id, {}));
});

test('links under HOME retain line anchors and reject traversal before building a preview URL', () => {
  const scope = 'https://test.invalid';
  const url = localReferenceLink('~/mydir/codex/rules/AGENTS.md:12', '/home/customer/upload', 'fixture', scope);
  assert.match(url ?? '', /source=home/);
  assert.match(url ?? '', /line=12/);
  assert.equal(localReferenceLink('~/../other/notes.md', '/home/customer/upload', 'fixture', scope), undefined);
  assert.equal(localReferenceLink('~/.ssh/id_ed25519', '/home/customer/upload', 'fixture', scope), undefined);
});
