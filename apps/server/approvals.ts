import { secret, requireValue } from './common.js';
import type { ServerRequest } from './codex.js';

export type ApprovalView = { id: string; title: string; details: string; canAccept: boolean; canAcceptForSession?: boolean };

export class Approvals {
  private pending = new Map<string, { request: ServerRequest; view: ApprovalView; accept: unknown; decline: unknown }>();

  views() { return [...this.pending.values()].map(item => item.view); }

  add(request: ServerRequest) {
    if (this.pending.size >= 12) return false;
    const p = request.params || {};
    const id = secret().slice(0, 32);
    let title: string, details: unknown, accept: unknown, decline: unknown;
    let canAccept = true, canAcceptForSession = false;
    switch (request.method) {
      case 'item/commandExecution/requestApproval': {
        title = '执行命令';
        details = p.command ?? p.commandActions ?? p.networkApprovalContext;
        const choices = p.availableDecisions;
        const allowed = !Array.isArray(choices) || choices.includes('accept') ? 'accept' : undefined;
        canAcceptForSession = Array.isArray(choices) && choices.includes('acceptForSession');
        const rejected = Array.isArray(choices) && !choices.includes('decline') && choices.includes('cancel') ? 'cancel' : 'decline';
        canAccept = !!allowed;
        accept = { decision: allowed };
        decline = { decision: rejected };
        break;
      }
      case 'item/fileChange/requestApproval':
        title = '修改文件'; details = p.grantRoot;
        accept = { decision: 'accept' }; decline = { decision: 'decline' };
        break;
      case 'item/permissions/requestApproval':
        title = '请求权限'; details = p.permissions;
        if (!p.permissions || typeof p.permissions !== 'object') return false;
        accept = { permissions: p.permissions, scope: 'turn' }; decline = { permissions: {}, scope: 'turn' };
        break;
      default:
        return false;
    }
    const description = [typeof p.reason === 'string' ? p.reason : '',
      typeof p.cwd === 'string' ? p.cwd : '', typeof details === 'string' ? details : JSON.stringify(details)].filter(Boolean).join('\n');
    this.pending.set(id, { request, view: { id, title, details: description.slice(0, 12000), canAccept,
      ...(canAcceptForSession && { canAcceptForSession }) }, accept, decline });
    return true;
  }

  answer(id: unknown, decision: unknown) {
    requireValue(typeof id === 'string' && (decision === 'accept' || decision === 'decline' || decision === 'acceptForSession'), '审批参数无效');
    const entry = this.pending.get(id);
    requireValue(entry, '审批已处理或已过期', 409);
    requireValue(decision !== 'accept' || entry.view.canAccept, 'Codex 未提供这一批准选项', 409);
    requireValue(decision !== 'acceptForSession' || entry.view.canAcceptForSession, 'Codex 未提供本会话批准选项', 409);
    this.pending.delete(id);
    return { id: entry.request.id, result: decision === 'accept' ? entry.accept : decision === 'acceptForSession' ? { decision } : entry.decline };
  }

  resolved(requestId: unknown) {
    for (const [id, entry] of this.pending) if (entry.request.id === requestId) this.pending.delete(id);
  }
}
