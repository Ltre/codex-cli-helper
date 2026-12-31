import { createHash, randomUUID } from 'node:crypto';
import { link, lstat, readdir, rename, unlink, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { AppError, privateDirectory, requireValue } from './common.js';
import { FileGuard, parts } from './guard.js';
import { ruleDirectoryGuide } from './rule-directory-guide.js';

type Scope = 'user' | 'session';
type Selection = { file: string; enabled: boolean; injectContent: boolean };
type Configuration = { schemaVersion: 1; scope: Scope; sessionId?: string; enabled: boolean; rules: Selection[]; outputRuleVersion?: 3 };
export type AppliedRule = { filename: string; path: string; scope: Scope | 'both'; injectContent: boolean; contentHash: string };
export type RuleSnapshot = { rule: AppliedRule; content?: string }[];
export type RuleMessage = { messageId: string; originalPrompt: string; composedPrompt: string; appliedRules: AppliedRule[]; changed: boolean };
const maxFileBytes = 64 * 1024;
const maxPromptBytes = 384 * 1024;
const sessionKey = /^[a-f0-9]{64}$/;
const digest = (text: string) => createHash('sha256').update(text).digest('hex');
const journalName = '.rules-operation.json';
const previousOutputRule = 'path-base-on-CODEX_UPLOAD v2.md';
export const defaultOutputRule = 'path-base-on-CODEX_UPLOAD v3.md';
const outputDirectoryHeading = '【本次任务的产物保存基准目录补充规则】';
// Match the serialized prompt of records written before output_directory_used existed.
// Keep the original v2 wording here even when new prompts use a different rule.
export const legacyOutputDirectoryMarker = JSON.stringify(outputDirectoryHeading + '\n\n' +
  '本规则是 `path-base-on-CODEX_UPLOAD v2.md` 的专项补充，仅在本次任务中生效，不替代或废止原有规则。').slice(1, -1);

function fileName(candidate: unknown) {
  const names = parts(candidate);
  const name = names[0];
  requireValue(names.length === 1 && !name.startsWith('.') && name.toLowerCase() !== 'agents.md' &&
    /^[^<>:"|?*]+\.md$/i.test(name) && name.normalize('NFC') === name, '请输入合法的 Markdown 文件名，AGENTS.md 为系统保留文件');
  return name;
}

function configuration(input: any, scope: Scope, sessionId?: string): Configuration {
  requireValue(input?.schemaVersion === 1 && input.scope === scope && input.sessionId === sessionId &&
    typeof input.enabled === 'boolean' && Array.isArray(input.rules) && input.rules.length <= 101, '规则配置格式或版本不兼容');
  const seen = new Set<string>();
  const rules = input.rules.map((item: any) => {
    const file = fileName(item?.file);
    requireValue(!seen.has(file) && typeof item.enabled === 'boolean' && typeof item.injectContent === 'boolean', '规则配置含重复名称或无效状态');
    seen.add(file);
    return { file, enabled: item.enabled, injectContent: item.injectContent };
  });
  // Adding the default output rule must not displace an existing selection.
  const otherRules = rules.filter((rule: Selection) => rule.file !== defaultOutputRule);
  requireValue(otherRules.length <= 100, '每个作用域最多配置 100 条自选规则');
  requireValue(otherRules.filter((rule: Selection) => rule.enabled).length <= 24, '每个作用域最多启用 24 条自选规则');
  return { schemaVersion: 1, scope, ...(sessionId ? { sessionId } : {}), enabled: input.enabled, rules,
    ...(scope === 'user' && input.outputRuleVersion === 3 ? { outputRuleVersion: 3 } : {}) };
}

export class Rules {
  readonly directory: string;
  private guard?: FileGuard;
  private pending = Promise.resolve();
  constructor(home: string, private uid: number) {
    this.directory = path.join(home, 'mydir', 'codex', 'rules');
  }
  async initializeGuide() { await this.init(); }
  installDefaultOutputRule(content: string) {
    return this.run(async () => {
      const config = (await this.config()).value;
      if (config.outputRuleVersion === 3) return;
      if (await this.read(defaultOutputRule, true) === undefined) await this.write(defaultOutputRule, content, true);
      for (const name of await this.files()) {
        if (!/^session-[a-f0-9]{64}\.json$/.test(name)) continue;
        const session = (await this.config(name.slice(8, -5))).value;
        const legacy = session.rules.find(rule => rule.file === previousOutputRule && rule.enabled);
        if (!legacy) continue;
        legacy.enabled = false;
        await this.write(name, JSON.stringify(session, null, 2));
      }
      const legacy = config.rules.find(rule => rule.file === previousOutputRule);
      if (legacy) legacy.enabled = false;
      if (!config.rules.some(rule => rule.file === defaultOutputRule))
        config.rules.push({ file: defaultOutputRule, enabled: true, injectContent: false });
      config.outputRuleVersion = 3;
      await this.write('user-rules.json', JSON.stringify(configuration(config, 'user'), null, 2));
    });
  }
  private async init() {
    if (!this.guard) {
      await privateDirectory(this.directory);
      const owner = await lstat(this.directory);
      requireValue(!process.getuid || owner.uid === this.uid && (owner.mode & 0o077) === 0, '规则目录的属主或权限不符', 403);
      this.guard = await new FileGuard(this.directory).init();
    }
    const exists = await this.guard.parent('AGENTS.md', async target => {
      return lstat(target).then(() => true, error => {
        if (error.code === 'ENOENT') return false;
        throw error;
      });
    });
    if (!exists) await this.write('AGENTS.md', ruleDirectoryGuide, true, 0o400);
  }
  private async read(name: string, optional = false) {
    const handle = await this.guard!.read(name).catch(error => {
      if (!optional || error.code !== 'ENOENT') throw error;
    });
    if (!handle) return;
    try {
      const stat = await handle.stat();
      requireValue((!process.getuid || stat.uid === this.uid) && stat.size <= maxFileBytes, '规则文件过大或属主不符', 413);
      const data = Buffer.alloc(maxFileBytes + 1);
      const { bytesRead } = await handle.read(data, 0, data.length, 0);
      requireValue(bytesRead <= maxFileBytes && bytesRead === stat.size, '规则已变化，请重试', 409);
      try { return new TextDecoder('utf-8', { fatal: true, ignoreBOM: true }).decode(data.subarray(0, bytesRead)); }
      catch { throw new AppError(415, '规则文件必须为 UTF-8'); }
    } finally { await handle.close(); }
  }
  private write(name: string, value: string, create = false, mode = 0o600) {
    requireValue(Buffer.byteLength(value) <= maxFileBytes, '规则或配置超过 64 KiB', 413);
    return this.guard!.parent(name, async target => {
      const tmp = path.join(path.dirname(target), '.rules-temp-' + randomUUID());
      await writeFile(tmp, value, { flag: 'wx', mode, flush: true });
      try { if (create) await link(tmp, target); else await rename(tmp, target); }
      finally { await unlink(tmp).catch(() => {}); }
    });
  }
  private run<T>(action: () => Promise<T>) {
    const result = this.pending.then(async () => { await this.init(); await this.recover(); return action(); });
    this.pending = result.then(() => {}, () => {});
    return result;
  }
  private async config(id?: string): Promise<{ value: Configuration; version: string }> {
    requireValue(id === undefined || sessionKey.test(id), '会话标识无效');
    const scope = id === undefined ? 'user' : 'session';
    const raw = await this.read(id === undefined ? 'user-rules.json' : 'session-' + id + '.json', true);
    if (raw === undefined) return { value: { schemaVersion: 1, scope, ...(id ? { sessionId: id } : {}), enabled: true, rules: [] }, version: '' };
    let input: unknown;
    try { input = JSON.parse(raw); } catch { throw new AppError(409, '规则配置 JSON 已损坏，请修复后再操作'); }
    return { value: configuration(input, scope, id), version: digest(raw) };
  }
  private async files() {
    return this.guard!.parent('', async directory => (await readdir(directory, { withFileTypes: true }))
      .filter(entry => entry.isFile()).map(entry => entry.name), true);
  }
  private async recover() {
    const raw = await this.read(journalName, true);
    if (!raw) return;
    let plan: any;
    try { plan = JSON.parse(raw); } catch { throw new AppError(409, '规则变更恢复记录已损坏'); }
    const source = fileName(plan?.source), target = plan.target === undefined ? undefined : fileName(plan.target);
    requireValue(source !== target && /^[a-f0-9]{64}$/.test(plan.hash), '规则变更恢复记录无效', 409);
    const sourceText = await this.read(source, true), targetText = target ? await this.read(target, true) : undefined;
    requireValue(sourceText === undefined || digest(sourceText) === plan.hash, '待处理规则已变化，请核对', 409);
    if (target) {
      if (targetText === undefined) {
        requireValue(sourceText !== undefined, '重命名源文件缺失，请核对', 409);
        await this.write(target, sourceText, true);
      } else requireValue(digest(targetText) === plan.hash, '重命名目标已变化，未覆盖', 409);
    }
    const configs = (await this.files()).filter(name => name === 'user-rules.json' || /^session-[a-f0-9]{64}\.json$/.test(name));
    for (const name of configs) {
      const records = (await this.config(name === 'user-rules.json' ? undefined : name.slice(8, -5))).value;
      if (records.rules.some(row => row.file === source)) {
        requireValue(!target || !records.rules.some(row => row.file === target), '配置已包含同名规则，请核对', 409);
        records.rules = target ? records.rules.map(row => row.file === source ? { ...row, file: target } : row) : records.rules.filter(row => row.file !== source);
        await this.write(name, JSON.stringify(records, null, 2));
      }
    }
    if (sourceText !== undefined) await this.guard!.parent(source, file => unlink(file));
    await this.guard!.parent(journalName, file => unlink(file));
  }
  private async collect(user: Configuration, session?: Configuration) {
    const chosen = new Map<string, { scope: Scope | 'both'; injectContent: boolean }>();
    for (const config of [user, session]) if (config?.enabled) {
      for (const rule of config.rules) if (rule.enabled) {
        chosen.set(rule.file, { scope: chosen.has(rule.file) ? 'both' : config.scope, injectContent: rule.injectContent });
      }
    }
    const result: RuleSnapshot = [];
    for (const [filename, selected] of chosen) {
      const content = await this.read(filename, true);
      requireValue(content !== undefined, '启用的规则文件已失效：' + filename, 409);
      result.push({ rule: { filename, path: path.join(this.directory, filename), contentHash: digest(content), ...selected },
        ...(selected.injectContent ? { content } : {}) });
    }
    return result;
  }
  snapshot(session: string) {
    return this.run(async () => this.collect((await this.config()).value, (await this.config(session)).value));
  }
  verify(snapshot: RuleSnapshot) {
    return this.run(async () => {
      for (const item of snapshot) if (!item.rule.injectContent) {
        const current = await this.read(item.rule.filename, true);
        requireValue(current !== undefined && digest(current) === item.rule.contentHash, '排队期间规则已变化，请清除该消息后重新发送：' + item.rule.filename, 409);
      }
    });
  }
  view(id?: string, file?: unknown) {
    return this.run(async () => {
      if (file !== undefined) return { file: fileName(file), text: await this.read(fileName(file)) };
      const names = (await this.files()).filter(name => {
        try { fileName(name); return true; } catch { return false; }
      }).sort((a, b) => a.localeCompare(b, 'zh-CN'));
      const user = await this.config(), session = id ? await this.config(id) : undefined;
      const effective = await this.collect(user.value, session?.value).then(items => items.map(item => item.rule), (error: Error) => ({ error: error.message }));
      return { files: names, user, session, effective };
    });
  }
  change(body: any, session?: string) {
    return this.run(async () => {
      if (body?.action === 'configure') {
        requireValue(body.scope === 'user' || body.scope === 'session' && session, '请选择有效的作用域与会话');
        const id = body.scope === 'session' ? session : undefined;
        const current = await this.config(id), next = configuration(body.config, body.scope, id);
        requireValue(body.version === current.version, '规则配置已被更新，请重新加载', 409);
        for (const rule of next.rules) if (rule.enabled) await this.read(rule.file);
        next.outputRuleVersion = current.value.outputRuleVersion;
        await this.write(id ? 'session-' + id + '.json' : 'user-rules.json', JSON.stringify(next, null, 2));
      } else {
        const file = fileName(body?.file);
        if (body.action === 'install' || body.action === 'edit') {
          requireValue(typeof body.text === 'string' && body.text.trim() && !/[\x00-\x08\x0b\x0c\x0e-\x1f]/.test(body.text), '请输入有效的 Markdown 正文');
          if (body.action === 'edit') requireValue(await this.read(file) === body.previous, '规则已被修改，请重新加载', 409);
          await this.write(file, body.text, body.action === 'install');
        } else if (body.action === 'rename' || body.action === 'delete') {
          const source = (await this.read(file))!;
          const target = body.action === 'rename' ? fileName(body.target) : undefined;
          requireValue(!target || await this.read(target, true) === undefined, '目标规则已存在', 409);
          await this.write(journalName, JSON.stringify({ source: file, target, hash: digest(source) }), true);
          await this.recover();
        } else throw new AppError(400, '未知规则操作');
      }
      return { ok: true };
    });
  }
  deleteSession(id: string) {
    requireValue(sessionKey.test(id), '会话标识无效');
    return this.run(() => this.guard!.parent('session-' + id + '.json', file => unlink(file).catch(error => { if (error.code !== 'ENOENT') throw error; })));
  }
  async close() { await this.pending; await this.guard?.close(); }
}

export function composeRules(snapshot: RuleSnapshot, previous: AppliedRule[], originalPrompt: string, messageText: string, baseDirectory?: string | null, cwd?: string,
  workspaceMigration?: { from: string; to: string }): RuleMessage | undefined {
  const active = new Set(snapshot.map(item => item.rule.filename));
  const changed = previous.some(rule => !active.has(rule.filename));
  if (!snapshot.length && !changed && baseDirectory === undefined && !workspaceMigration) return;
  const messageId = randomUUID();
  const explanation = changed ? '规则集合已变化。此前指定、但本次未列出的规则不再作为当前任务的额外约束。若无条目，则此前附加的规则已全部取消。' : '';
  const rules = snapshot.map(({ rule, content }) => {
    const lines = ['规则路径 ' + JSON.stringify(rule.path) + ' · ' + rule.scope];
    if (rule.filename === defaultOutputRule) {
      requireValue(cwd && path.isAbsolute(cwd), '未能确定当前会话的工作区，无法应用产物路径规则', 409);
      if (content === undefined) lines.push('该规则中的 `${WORKSPACE}` 使用当前会话实际工作目录 ' + JSON.stringify(cwd) + '。');
      else content = content.replaceAll('${WORKSPACE}', () => cwd);
    }
    if (content !== undefined) lines.push('【规则正文开始】', content, '【规则正文结束】');
    return lines.join('\n');
  }).join('\n\n');
  const composedPrompt = [
    '【本系统附加规则】', '[WEB_RULE_MESSAGE:' + messageId + ']',
    '此列表是当前生效的规则集合。路径条目需读取，带正文条目直接使用正文。',
    explanation, rules, '只读取明确指定的规则。任何时候均不得写入 ~/mydir/codex/rules 内的任何条目。',
    workspaceMigration ? `【本次会话工作区迁移说明】旧工作区 ${JSON.stringify(workspaceMigration.from)} 内的所有层级子目录和文件已迁移到 ${JSON.stringify(workspaceMigration.to)}。请在迁移后的目录查找旧工程和中间文件。` : '',
    '【用户原始请求】', messageText,
    baseDirectory === undefined ? '' : baseDirectory === null ? cancelOutputDirectorySupplement : outputDirectorySupplement(baseDirectory),
  ].filter(Boolean).join('\n');
  requireValue(Buffer.byteLength(composedPrompt) <= maxPromptBytes, '规则注入后消息超过 384 KiB，请减少全文注入规则', 413);
  return { messageId, originalPrompt, composedPrompt, appliedRules: snapshot.map(item => item.rule), changed };
}

const cancelOutputDirectorySupplement = [
  '\n【本次任务必须取消之前的产物保存基准目录补充规则】', '',
  '本次未指定产物保存基准目录。即使是继续之前的任务，也必须忽略历史消息、摘要和计划中的旧基准目录。',
  '本次交付的相对保存路径以 `~/mydir/codex/upload` 为基准，保留用户要求的子目录与文件名。',
  '本次明确指定的绝对路径或 `~` 路径、实际工作区以及读取和原位编辑，仍按当前规则处理。',
].join('\n');

export function historicalOutputDirectory(prompt: string): string | undefined {
  const start = prompt.lastIndexOf('\n' + outputDirectoryHeading + '\n');
  if (start < 0) return;
  const block = prompt.slice(start);
  const value = block.match(/\n客户端已显式指定本次任务的产物保存基准目录为：\n\n("[^\n]*")\n/)?.[1];
  if (!value) return;
  try {
    const directory: unknown = JSON.parse(value);
    if (typeof directory === 'string') return directory;
  } catch { /* A legacy message does not establish a usable directory. */ }
}

function outputDirectorySupplement(directory: string) {
  return [
    '\n' + outputDirectoryHeading, '', '本规则仅在本次任务中补充交付路径。', '',
    '客户端已显式指定本次任务的产物保存基准目录为：', '',
    JSON.stringify(directory).replace(/[`\u2028\u2029]/g, char => '\\u' + char.charCodeAt(0).toString(16).padStart(4, '0')), '',
    '1. 本次交付使用相对保存路径或未指定保存位置时，以此目录为交付基准。该保存基准优先于用户提示词中其他相对保存基准的约定。',
    '2. 用户明确指定以 `/` 或 `~` 开头的保存路径时，按用户指定的路径处理。',
    '3. 完整保留用户对产物子目录、目录层级、分类方式、拆分方式、文件命名规律、编号、格式及其他保存细节的要求。不得扁平化目录结构，不得重复拼接基准目录，不得擅自增加无关目录。',
    '4. 按当前基础路径规则使用工作区、读取及原位编辑。对于本次任务已生成的文件，后续操作应使用其实际保存路径。',
    '5. 对于相对保存路径，不得通过上级目录引用逃逸至指定基准目录之外。',
    '6. 任务结束前核实最终产物的实际保存位置，并按原有规则向用户展示解析后的完整路径。', '',
  ].join('\n');
}
