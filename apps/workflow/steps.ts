import type { Batch, Artifact, Task, WorkflowStore } from './store.js';
import type { Step } from './config.js';

const versionOf = (item: Artifact) => JSON.stringify([item.outputVersion, item.digest, ...(item.original ? ['original'] : [])]);
const membership = (id: string, version: string) => id + ':' + version;

export function eligible(step: Step, sources: Map<string, Set<string>>, artifacts: Artifact[], selected: Set<string>, ended: boolean,
  approvals = new Map<string, Set<string>>()) {
  const available = step.inputs.map(input => sources.get(input) ?? new Set<string>());
  if (step.trigger === 'complete' && !ended || available.length > 1 && available.some(input => !input.size)) return [];
  const merged = new Set(available.flatMap(set => [...set]));
  const remaining = artifacts.filter(item => merged.has(item.id) && !selected.has(membership(item.id, versionOf(item))) &&
    (step.trigger !== 'match' || (!step.extension || item.source.toLowerCase().endsWith(step.extension.toLowerCase())) &&
      (!step.approval || approvals.get(item.task)?.has(step.approval))));
  if (step.trigger !== 'count' || ended) return remaining;
  return remaining.slice(0, Math.floor(remaining.length / step.every!) * step.every!);
}

export async function applySteps(batch: Batch, tasks: Task[], pieces: Artifact[], ended: boolean, store: WorkflowStore, verify: (item: Artifact) => Promise<void>) {
  const useful = pieces.filter(item => ['processed', 'available'].includes(item.state) && item.digest && item.output && item.outputVersion);
  const current = new Map(useful.map(item => [item.id, versionOf(item)]));
  const memberships = store.members(batch.id);
  const approvals = new Map(tasks.map(task => [task.id, new Set(task.approvals.map(item => item.result))]));
  const sources = new Map([['images', new Set(useful.map(item => item.id))]]);
  const checks = new Set(batch.config.steps.filter(step => step.action === 'verify').map(step => step.id));
  const checked = new Set(memberships.filter(row => checks.has(row.step) && current.get(row.artifact) === row.version).map(row => row.artifact));
  for (const step of batch.config.steps) {
    const used = memberships.filter(row => row.step === step.id);
    const prior = new Set(used.map(row => membership(row.artifact, row.version)));
    const output = new Set(used.filter(row => current.get(row.artifact) === row.version).map(row => row.artifact));
    for (const item of eligible(step, sources, useful, prior, ended, approvals)) {
      const task = tasks.find(value => value.id === item.task);
      if (!task?.session) continue;
      if (step.action === 'verify' || !checked.has(item.id)) {
        try {
          await verify(item);
          if (item.stepError === step.id || item.checkPending) {
            item.stepError = undefined;
            item.checkPending = undefined;
            store.saveArtifact(item);
          }
        } catch {
          item.stepError = step.id;
          item.checkPending = undefined;
          store.saveArtifact(item);
          continue;
        }
        checked.add(item.id);
      }
      const session = task.session;
      store.transaction(() => {
        if (step.action === 'deliver') {
          const prior = store.delivery(batch.customer, item.id);
          if (prior?.state !== 'available' || prior.digest !== item.digest || prior.version !== item.outputVersion ||
              prior.path !== item.output || Boolean(prior.original) !== Boolean(item.original)) {
            store.saveDelivery({ id: item.id, batch: batch.id, environment: batch.environment, session, directory: task.directory,
              path: item.output!, bytes: item.bytes!, digest: item.digest!, version: item.outputVersion!, state: 'available', original: item.original }, batch.customer);
          }
          store.saveArtifact({ ...item, state: 'available' });
        }
        store.markStep(batch.id, step.id, item.id, versionOf(item));
      });
      output.add(item.id);
    }
    sources.set(step.id, output);
  }
}
