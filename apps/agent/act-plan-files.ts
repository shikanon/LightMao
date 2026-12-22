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

// Per ordinary Act run. Store digests and ranges only. An existing file alone
// cannot demonstrate that the requested read, creation or edit took place.
export class ActPlanFiles {
  private readonly observations = new Map<string, { sha: string; read?: GoalReadCoverage }>();

  observe(plan: AgentPlan | undefined, inspection: unknown, change?: AppliedTextChange) {
    if (!plan || plan.goalId) return;
    const page = inspectionSchema.safeParse(inspection);
    const active = plan.steps.find((s) => s.status === 'in_progress');
    // Approved drafts may have only pending steps. Attribute an operation
    // only when it unambiguously matches one ready target.
    const candidates = active
      ? [active]
      : plan.steps.filter(
          (s) =>
            s.status === 'pending' &&
            s.target?.path &&
            planDependenciesReady(s, plan.steps) &&
            (s.action === 'read'
              ? page.success && s.target.path === page.data.path
              : change?.files.some((f) => s.target?.path === f.path)),
        );
    if (candidates.length !== 1) return;
    const [step] = candidates;
    if (!step.target?.path) return;
    const key = planStepDefinitionHash(step);
    const path = step.target.path;
    if (step.action === 'read') {
      if (
        !page.success ||
        page.data.path !== path ||
        (page.data.origin && page.data.origin !== 'project-file')
      )
        return;
      const sha = page.data.fileSha256;
      const prior = this.observations.get(key);
      const [read] = mergeReadCoverage(
        prior?.sha === sha && prior.read ? [prior.read] : [],
        page.data,
      ).coverage;
      this.observations.set(key, { sha, read });
    } else if (change?.status === 'applied') {
      const file = change.files.find((f) => f.path === path);
      if (!file || file.after === null || file.after === file.before) return;
      const previous = this.observations.get(key);
      if (
        step.action === 'create' &&
        file.before !== null &&
        previous?.sha !== textDigest(file.before)
      )
        return;
      if (step.action === 'edit' && file.before === null) return;
      if (step.action !== 'create' && step.action !== 'edit') return;
      this.observations.set(key, { sha: textDigest(file.after)! });
    }
    if (this.observations.size > 64)
      this.observations.delete(this.observations.keys().next().value!);
  }

  private observedDigest(step: PlanStep) {
    const observed = this.observations.get(planStepDefinitionHash(step));
    if (!observed) return;
    const read = observed.read;
    if (
      step.action === 'read' &&
      (!read ||
        (read.totalChars > 0 &&
          !(
            read.ranges.length === 1 &&
            read.ranges[0][0] === 0 &&
            read.ranges[0][1] === read.totalChars
          )))
    )
      return;
    return observed.sha;
  }

  /** Apply the same operation check when update_plan explicitly asks to finish.
   * Hashing an existing file by itself proves neither a read nor a write. */
  assertCompletion(step: PlanStep, evidence: GoalEvidence[]) {
    if (step.status !== 'completed' || !step.target?.path) return;
    const proof = evidence.find((e) => e.kind === 'file' && e.ref === step.target!.path);
    if (proof?.sha256 && this.observedDigest(step) === proof.sha256) return;
    const read = this.observations.get(planStepDefinitionHash(step))?.read;
    const offset =
      read?.fileSha256 === proof?.sha256 && read?.ranges[0]?.[0] === 0 ? read.ranges[0][1] : 0;
    const reason =
      step.action === 'read'
        ? `尚未完整读取当前版本，下一处未读 offset=${offset}`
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
