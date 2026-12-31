import type { ServerRequest } from './codex.js';
import { requireValue } from './common.js';

type Question = { id: string; header: string; question: string; isOther: boolean; isSecret: boolean; options: { label: string; description: string }[] };
export type InputPrompt = { id: string; questions: Question[]; blocking: boolean; native?: boolean; resolved?: boolean };
const key = (id: ServerRequest['id']) => typeof id + ':' + id;
const bounded = (value: unknown, length: number) => typeof value === 'string' ? value.slice(0, length) : '';

// Async requests arrive as agent messages. They have no RPC request ID to resolve.
export function asyncPrompt(item: any): InputPrompt | undefined {
  if (!['agentMessage', 'AgentMessage'].includes(item?.type) || typeof item.id !== 'string' || item.delivery !== 'async' || !Array.isArray(item.questions) || !item.questions.length) return;
  const questions: Question[] = item.questions.slice(0, 12).map((row: any, index: number) => ({
    id: String(index), header: '', question: bounded(row?.title, 4000), isOther: true, isSecret: false,
    options: Array.isArray(row?.options) ? row.options.slice(0, 20).filter((label: unknown) => typeof label === 'string' && label.trim())
      .map((label: string) => ({ label: bounded(label, 300), description: '' })) : [],
  }));
  if (questions.some(row => !row.question.trim())) return;
  return { id: item.id, questions, blocking: false };
}

export class UserInputs {
  private pending = new Map<string, { nativeId: ServerRequest['id']; prompt: InputPrompt }>();
  add(request: ServerRequest) {
    if (request.method !== 'item/tool/requestUserInput' || this.pending.size >= 8) return false;
    const raw = request.params?.questions;
    if (!Array.isArray(raw) || !raw.length || raw.length > 12) return false;
    const questions: Question[] = raw.map(item => ({ id: bounded(item?.id, 128), header: bounded(item?.header, 160), question: bounded(item?.question, 4000),
      isOther: item?.isOther === true, isSecret: item?.isSecret === true, options: Array.isArray(item?.options) ? item.options.slice(0, 20).map((option: any) =>
        ({ label: bounded(option?.label, 300), description: bounded(option?.description, 2000) })).filter((option: any) => option.label) : [] }));
    if (questions.some(item => !item.id || !item.question) || new Set(questions.map(item => item.id)).size !== questions.length) return false;
    const id = key(request.id);
    if (this.pending.has(id)) return false;
    this.pending.set(id, { nativeId: request.id, prompt: { id, questions, blocking: request.params.isBlocking !== false, native: true } });
    return true;
  }
  views() { return Array.from(this.pending.values(), item => item.prompt); }
  resolved(id: ServerRequest['id']) { this.pending.delete(key(id)); }
  answer(id: unknown, values: unknown) {
    const current = typeof id === 'string' ? this.pending.get(id) : undefined;
    requireValue(current, '问题已回答或不再有效', 409, 'QUESTION_RESOLVED');
    requireValue(values && typeof values === 'object' && !Array.isArray(values), '回答无效');
    const answers = Object.fromEntries(current.prompt.questions.map(question => {
      const answer = Object.hasOwn(values, question.id) ? (values as Record<string, unknown>)[question.id] : undefined;
      requireValue(typeof answer === 'string' && answer.trim() && answer.length <= 4000, '请完成所有问题');
      requireValue(!question.options.length || question.isOther || question.options.some(option => option.label === answer), '请选择有效答案');
      return [question.id, { answers: [answer] }];
    }));
    this.resolved(current.nativeId);
    return { id: current.nativeId, answers };
  }
}
