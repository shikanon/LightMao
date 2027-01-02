import type { AgentPlan, GoalEvidence, PlanStep } from '../../packages/shared/types.ts';
import type { GoalReadCoverage } from '../../packages/shared/long-horizon.ts';
import { textDigest, type AppliedTextChange } from './file-change-journal.ts';
import { inspectionSchema, mergeReadCoverage } from './read-coverage.ts';
import {
  planDependenciesReady,
  planEvidenceMatches,
  planStepDefinitionHash,
  planTargetEvidenceMatches,
  validPlanCompletion,
} from './structured-plan.ts';

// A receipt has a single owner once bound. Until then the model must bind an
// original, unstructured step to this exact project path and operation.
type Write = {
  before: string | null;
  sha: string;
  review?: GoalReadCoverage;
} & ({ owner: string; candidates?: never } | { owner?: never; candidates: Set<string> });
const plain = (step: PlanStep) => !step.action && !step.editTarget;
const full = (read: GoalReadCoverage) =>
  read.totalChars === 0 ||
  (read.ranges.length === 1 && read.ranges[0][0] === 0 && read.ranges[0][1] === read.totalChars);

// Per ordinary Act run. Store digests and ranges only. An existing file alone
// cannot demonstrate that the requested read, creation or edit took place.
export class ActPlanFiles {
  private reads = new Map<string, GoalReadCoverage>();
  private writes = new Map<string, Write>();

  observe(plan: AgentPlan | undefined, inspection: unknown, change?: AppliedTextChange) {
    if (!plan || plan.goalId) return;
    const ready = plan.steps.filter(
      (s) =>
        (s.status === 'pending' || s.status === 'in_progress') &&
        planDependenciesReady(s, plan.steps),
    );
    // Do not attribute one change to two steps, but allow an independent
    // pending target while the model is working on a different step.
    const matching = (path: string, read: boolean) => {
      const matches = ready.filter(
        (s) =>
          s.target?.path === path &&
          (read ? s.action === 'read' : s.action === 'create' || s.action === 'edit'),
      );
      return matches.length === 1 ? matches[0] : matches.find((s) => s.status === 'in_progress');
    };
    const page = inspectionSchema.safeParse(inspection);
    if (page.success && (!page.data.origin || page.data.origin === 'project-file')) {
      const { path, fileSha256 } = page.data;
      const merge = (prior?: GoalReadCoverage) =>
        mergeReadCoverage(prior?.fileSha256 === fileSha256 ? [prior] : [], page.data).coverage[0];
      const step = matching(path, true);
      if (step) {
        const key = planStepDefinitionHash(step);
        this.reads.set(key, merge(this.reads.get(key)));
      }
      // A shell edit may change a file after its journaled creation. Require
      // complete readback of the new version AND a fresh verifier hash. A
      // read without a committed change can never establish write provenance.
      const write = this.writes.get(path);
      if (write) {
        write.review = merge(write.review);
        if (full(write.review)) write.sha = fileSha256;
      }
    }
    if (change?.status !== 'applied') return;
    const unbound = ready.filter(plain).map(planStepDefinitionHash);
    for (const file of change.files) {
      if (file.before === file.after) continue;
      const { path } = file;
      const prior = this.writes.get(path);
      this.writes.delete(path);
      if (file.after === null) continue;
      const before = textDigest(file.before);
      const sha = textDigest(file.after)!;
      const step = matching(path, false);
      if (step) {
        const owner = planStepDefinitionHash(step);
        const original = prior?.owner === owner && prior.sha === before ? prior.before : before;
        if ((step.action === 'create') === (original === null))
          this.writes.set(path, { before: original, sha, owner });
      } else if (
        unbound.length &&
        !plan.steps.some((s) => s.target?.path === path || s.editTarget?.path === path)
      ) {
        const original = prior?.candidates && prior.sha === before ? prior.before : before;
        this.writes.set(path, { before: original, sha, candidates: new Set(unbound) });
      }
    }
  }

  // Stage late bindings locally. A failed plan submission must leave both the
  // stored plan and these receipts intact so the model can correct it.
  prepareUpdate(
    previous: AgentPlan | undefined,
    input: Pick<AgentPlan, 'objective' | 'steps'>,
    evidence: GoalEvidence[],
  ) {
    const next = new ActPlanFiles();
    if (previous && !previous.goalId && previous.objective === input.objective) {
      const retained = new Set(input.steps.map(planStepDefinitionHash));
      for (const [key, read] of this.reads) if (retained.has(key)) next.reads.set(key, read);
      for (const [path, write] of this.writes) {
        if (!write.candidates) {
          if (retained.has(write.owner)) next.writes.set(path, write);
          continue;
        }
        const targets = input.steps.filter(
          (s) => s.target?.path === path || s.editTarget?.path === path,
        );
        if (!targets.length) {
          const candidates = new Set([...write.candidates].filter((id) => retained.has(id)));
          if (candidates.size) next.writes.set(path, { ...write, candidates });
          continue;
        }
        const [step] = targets;
        const old = previous.steps.find((s) => s.id === step.id);
        if (
          targets.length !== 1 ||
          !old ||
          !plain(old) ||
          !write.candidates.has(planStepDefinitionHash(old)) ||
          old.text !== step.text ||
          old.acceptance !== step.acceptance ||
          step.action !== (write.before === null ? 'create' : 'edit') ||
          step.target?.symbol ||
          step.target?.contextPaths ||
          step.editTarget ||
          step.dependsOn?.length
        )
          continue;
        next.writes.set(path, {
          ...write,
          owner: planStepDefinitionHash(step),
          candidates: undefined,
        });
      }
    }
    for (const step of input.steps) next.assertCompletion(step, evidence);
    return () => {
      this.writes = next.writes;
      this.reads = next.reads;
    };
  }

  private observedDigest(step: PlanStep) {
    const key = planStepDefinitionHash(step);
    if (step.action === 'read') {
      const read = this.reads.get(key);
      return read && full(read) ? read.fileSha256 : undefined;
    }
    const write = this.writes.get(step.target!.path!);
    if (write?.owner === key && write.before !== write.sha) return write.sha;
  }

  /** Apply the same operation check when update_plan explicitly asks to finish.
   * Hashing an existing file by itself proves neither a read nor a write. */
  assertCompletion(step: PlanStep, evidence: GoalEvidence[]) {
    if (step.status !== 'completed' || !step.target?.path) return;
    const proof = evidence.find((e) => e.kind === 'file' && (e.projectRef ?? e.ref) === step.target!.path);
    if (proof?.sha256 && this.observedDigest(step) === proof.sha256) return;
    const key = planStepDefinitionHash(step);
    const write = this.writes.get(step.target.path);
    const read = step.action === 'read' ? this.reads.get(key) : write?.review;
    const offset =
      read?.fileSha256 === proof?.sha256 && read?.ranges[0]?.[0] === 0 ? read.ranges[0][1] : 0;
    const reason =
      step.action === 'read'
        ? `尚未完整读取当前版本，下一处未读 offset=${offset}`
        : write?.owner === key && proof?.sha256 !== write.sha
          ? `写入后文件有变化，请用 read_file 完整回读当前版本，从 offset=${offset} 继续`
          : '缺少本轮匹配的实际文件变更，请核对目标和操作类型，不要重复写入已有内容';
    throw Error(`步骤 ${step.id} ${reason}。保留原计划，取得证据后再提交 completed。`);
  }

  async reconcile(
    plan: AgentPlan,
    verify: (path: string) => Promise<GoalEvidence | undefined>,
    at: () => string,
  ) {
    if (plan.goalId) return;
    const steps = plan.steps.slice();
    let changed = false;
    const cache = new Map<string, GoalEvidence | undefined>();
    const current = async (path: string) => {
      if (!cache.has(path)) cache.set(path, await verify(path).catch(() => undefined));
      return cache.get(path);
    };
    // Recheck bound files even when the model submitted "completed" before its last edit.
    for (const [i, step] of steps.entries()) {
      if (step.status !== 'completed' || !step.completion) continue;
      for (const proof of step.completion.evidence) {
        if (proof.kind !== 'file') continue;
        const fresh = await current(proof.ref);
        if (!fresh?.sha256 || fresh.sha256 !== proof.sha256 || fresh.ref !== proof.ref) {
          steps[i] = { ...step, status: 'pending', completion: undefined };
          changed = true;
          break;
        }
      }
    }
    // Dependencies can point forward in the array.
    for (let pass = 0; pass < steps.length && changed; pass++) {
      let reset = false;
      for (const [i, step] of steps.entries()) {
        if (step.status !== 'pending' && !planDependenciesReady(step, steps)) {
          steps[i] = { ...step, status: 'pending', completion: undefined };
          reset = true;
        }
      }
      if (!reset) break;
    }
    for (const [i, step] of steps.entries()) {
      if (
        (step.status !== 'in_progress' && step.status !== 'pending') ||
        !step.action ||
        !['read', 'create', 'edit'].includes(step.action) ||
        !step.target?.path ||
        step.target.symbol ||
        step.target.contextPaths ||
        step.editTarget ||
        step.expectedEvidence?.length !== 1 ||
        step.expectedEvidence[0].kind !== 'file' ||
        step.expectedEvidence[0].ref !== step.target.path
      )
        continue;
      const sha = this.observedDigest(step);
      if (!sha || !planDependenciesReady(step, steps)) continue;
      const proof = await current(step.target!.path!);
      if (
        !proof ||
        proof.sha256 !== sha ||
        !planEvidenceMatches(step.expectedEvidence![0], proof) ||
        !planTargetEvidenceMatches(step, proof)
      )
        continue;
      const updated: PlanStep = {
        ...step,
        status: 'completed',
        completion: {
          definitionHash: planStepDefinitionHash(step),
          at: at(),
          evidence: [proof],
        },
      };
      if (!validPlanCompletion(updated)) continue;
      steps[i] = updated;
      changed = true;
    }
    return changed ? steps : undefined;
  }
}
