import type { AgentPlan, GoalEvidence, PlanStep } from '../../packages/shared/types.ts';
import type { GoalReadCoverage } from '../../packages/shared/long-horizon.ts';
import { textDigest, type AppliedTextChange } from './file-change-journal.ts';
import { inspectionSchema, mergeReadCoverage } from './read-coverage.ts';
import { mentionsPlanFile } from './plan-progress.ts';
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
  reviewCandidates?: Set<string>;
  waitingOn?: string[];
  needsEdit?: boolean;
  inputRead?: string;
} & ({ owner: string; candidates?: never } | { owner?: never; candidates: Set<string> });
const plain = (step: PlanStep) => !step.action && !step.editTarget;
function requires(
  step: PlanStep,
  predecessor: PlanStep,
  steps: PlanStep[],
  seen = new Set<string>(),
): boolean {
  if (seen.has(step.id)) return false;
  seen.add(step.id);
  return !!step.dependsOn?.some((id) => {
    const dep = steps.find((s) => s.id === id);
    return dep === predecessor || (!!dep && requires(dep, predecessor, steps, seen));
  });
}
const full = (read: GoalReadCoverage) =>
  read.totalChars === 0 ||
  (read.ranges.length === 1 && read.ranges[0][0] === 0 && read.ranges[0][1] === read.totalChars);

// An observed operation can acquire a stricter checksum requirement. Never
// transfer a receipt to a replacement pin, path, action or dependency graph.
function canPin(old: PlanStep, step: PlanStep) {
  const [expected] = step.expectedEvidence ?? [];
  return (
    old.expectedEvidence?.length === 1 &&
    step.expectedEvidence?.length === 1 &&
    old.expectedEvidence[0].kind === 'file' &&
    !old.expectedEvidence[0].sha256 &&
    expected?.kind === 'file' &&
    expected.ref === old.expectedEvidence[0].ref &&
    !!expected.sha256 &&
    planStepDefinitionHash({ ...old, expectedEvidence: step.expectedEvidence }) ===
      planStepDefinitionHash(step)
  );
}

// Per ordinary Act run. Store digests and ranges only. An existing file alone
// cannot demonstrate that the requested read, creation or edit took place.
export class ActPlanFiles {
  private reads = new Map<string, GoalReadCoverage>();
  private writes = new Map<string, Write>();
  private unboundReads = new Map<string, { page: GoalReadCoverage; candidates: Set<string> }>();

  observe(plan: AgentPlan | undefined, inspection: unknown, change?: AppliedTextChange) {
    if (!plan || plan.goalId) return;
    const pending = plan.steps.filter((s) => s.status === 'pending' || s.status === 'in_progress');
    // Observe read chains before the model submits the whole batch. These
    // observations never release the scheduler or replace final host checks.
    const observed = (s: PlanStep, depth = 0): boolean =>
      depth < plan.steps.length &&
      (planDependenciesReady(s, plan.steps) ||
        !!s.dependsOn?.every((id) => {
          const dep = pending.find((candidate) => candidate.id === id);
          if (!dep || dep.action !== 'read' || !observed(dep, depth + 1)) return false;
          const sha = this.observedDigest(dep);
          return (
            !!sha &&
            dep.expectedEvidence?.length === 1 &&
            (!dep.expectedEvidence[0].sha256 || dep.expectedEvidence[0].sha256 === sha)
          );
        }));
    const ready = pending.filter((s) => observed(s));
    // Do not attribute one change to two steps, but allow an independent
    // pending target while the model is working on a different step.
    const matching = (path: string, read: boolean) => {
      const matches = ready.filter(
        (s) =>
          s.target?.path === path &&
          !(read && this.writes.get(path)?.inputRead === planStepDefinitionHash(s)) &&
          (read ? s.action === 'read' : s.action === 'create' || s.action === 'edit'),
      );
      return matches.length === 1 ? matches[0] : matches.find((s) => s.status === 'in_progress');
    };
    const page = inspectionSchema.safeParse(inspection);
    if (page.success && (!page.data.origin || page.data.origin === 'project-file')) {
      const { path, fileSha256 } = page.data;
      const merge = (prior?: GoalReadCoverage) =>
        mergeReadCoverage(prior?.fileSha256 === fileSha256 ? [prior] : [], page.data).coverage[0];
      const write = this.writes.get(path);
      // The model can submit the writer and its readback in one update. Record
      // pages only *after* this exact predecessor actually wrote the bytes.
      // The host still verifies both steps and dependencies before committing.
      const waiting = write?.owner
        ? pending.filter(
            (s) =>
              s.action === 'read' &&
              s.target?.path === path &&
              s.dependsOn?.length === 1 &&
              pending.some(
                (w) => w.id === s.dependsOn![0] && planStepDefinitionHash(w) === write.owner,
              ),
          )
        : [];
      const step =
        matching(path, true) ??
        (waiting.length === 1 && !ready.some((s) => s.action === 'read' && s.target?.path === path)
          ? waiting[0]
          : undefined);
      if (step) {
        const key = planStepDefinitionHash(step);
        this.reads.set(key, merge(this.reads.get(key)));
      } else if (
        !write &&
        !plan.steps.some((s) => s.target?.path === path || s.editTarget?.path === path)
      ) {
        // The approved text may name a source that only gets a structured
        // target at the next progress update. Keep only pending named files.
        const prior = this.unboundReads.get(path);
        const candidates = ready
          .filter((s) => plain(s) && mentionsPlanFile(s, path))
          .map(planStepDefinitionHash)
          .filter(
            (id) => !prior || prior.page.fileSha256 !== fileSha256 || prior.candidates.has(id),
          );
        if (candidates.length && (prior || this.unboundReads.size < 12)) {
          this.unboundReads.set(path, {
            page: merge(prior?.page),
            candidates: new Set(candidates),
          });
        }
      }
      // A shell edit may change a file after its journaled creation. Require
      // complete readback of the new version AND a fresh verifier hash. A
      // read without a committed change can never establish write provenance.
      if (write) {
        // A plain step may later declare the read target. All pages must be
        // unclaimed, observed while that step was pending, and post-write.
        const prior = write.review?.fileSha256 === fileSha256 ? write.reviewCandidates : undefined;
        write.reviewCandidates = new Set(
          plan.steps.some((s) => s.action === 'read' && s.target?.path === path)
            ? []
            : ready
                .filter(plain)
                .map(planStepDefinitionHash)
                .filter((id) => !prior || prior.has(id)),
        );
        write.review = merge(write.review);
        if (full(write.review)) write.sha = fileSha256;
      }
    }
    if (change?.status !== 'applied') return;
    const unbound = ready.filter(plain).map(planStepDefinitionHash);
    for (const file of change.files) {
      if (file.before === file.after) continue;
      const { path } = file;
      const editor = matching(path, false);
      const inputRead =
        editor?.action === 'edit' && file.before !== null
          ? plan.steps.find(
              (s) =>
                s.action === 'read' &&
                s.target?.path === path &&
                s.expectedEvidence?.length === 1 &&
                s.expectedEvidence[0].sha256 === textDigest(file.before) &&
                this.observedDigest(s) === s.expectedEvidence[0].sha256 &&
                requires(editor, s, plan.steps),
            )
          : undefined;
      // Delete/recreate can produce the same hash. A read from before that
      // replacement cannot be the readback of the new write.
      for (const [id, read] of this.reads) if (read.path === path) this.reads.delete(id);
      this.unboundReads.delete(path);
      const prior = this.writes.get(path);
      this.writes.delete(path);
      if (file.after === null) continue;
      const before = textDigest(file.before);
      const sha = textDigest(file.after)!;
      // A model may report the input checks and output in one transaction.
      // Journal an unambiguous write before status calibration, but never
      // release it without full post-write readback AND every original input
      // read verified in the same update. No new tool becomes executable.
      const writers = pending.filter(
        (s) => s.target?.path === path && (s.action === 'create' || s.action === 'edit'),
      );
      const waiting =
        writers.length === 1 &&
        writers[0].dependsOn?.length &&
        writers[0].dependsOn.every((id) =>
          plan.steps.some(
            (s) =>
              s.id === id &&
              s.action === 'read' &&
              !!s.target?.path &&
              s.target.path !== path &&
              !s.dependsOn?.length,
          ),
        )
          ? writers[0]
          : undefined;
      const step = editor ?? waiting;
      if (step) {
        const owner = planStepDefinitionHash(step);
        const original = prior?.owner === owner && prior.sha === before ? prior.before : before;
        // Record an already-authorized overwrite for a possible correction
        // of the plan. It can never prove creation or authorize a new write.
        if (step.action === 'create' || original !== null)
          this.writes.set(path, {
            before: original,
            sha,
            owner,
            inputRead: inputRead
              ? planStepDefinitionHash(inputRead)
              : prior?.owner === owner && prior.sha === before
                ? prior.inputRead
                : undefined,
            ...(step.action === 'create' && original !== null && { needsEdit: true }),
            ...(!ready.includes(step) && {
              waitingOn: step.dependsOn!.map((id) =>
                planStepDefinitionHash(plan.steps.find((s) => s.id === id)!),
              ),
            }),
          });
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
      const pins = new Map<string, string>();
      for (const step of input.steps) {
        const old = previous.steps.find((s) => s.id === step.id);
        if (old && canPin(old, step))
          pins.set(planStepDefinitionHash(old), planStepDefinitionHash(step));
      }
      for (const [key, read] of this.reads) {
        const id = pins.get(key) ?? key;
        if (retained.has(id)) next.reads.set(id, read);
      }
      for (const [path, unbound] of this.unboundReads) {
        const targets = input.steps.filter(
          (s) => s.target?.path === path || s.editTarget?.path === path,
        );
        if (!targets.length) {
          const candidates = new Set([...unbound.candidates].filter((id) => retained.has(id)));
          if (candidates.size) next.unboundReads.set(path, { ...unbound, candidates });
          continue;
        }
        const [step] = targets;
        const old = previous.steps.find((s) => s.id === step.id);
        if (
          targets.length !== 1 ||
          !old ||
          !plain(old) ||
          step.action !== 'read' ||
          step.dependsOn?.length ||
          old.text !== step.text ||
          old.acceptance !== step.acceptance ||
          !unbound.candidates.has(planStepDefinitionHash(old))
        )
          continue;
        next.reads.set(planStepDefinitionHash(step), unbound.page);
      }
      for (const [path, write] of this.writes) {
        if (!write.candidates) {
          let owner = pins.get(write.owner) ?? write.owner;
          let needsEdit = write.needsEdit;
          if (needsEdit && write.before !== null) {
            const old = previous.steps.find((s) => planStepDefinitionHash(s) === write.owner);
            const update = input.steps.find((s) => s.id === old?.id);
            if (
              old?.action === 'create' &&
              update?.action === 'edit' &&
              update.status === 'completed' &&
              old.text === update.text &&
              old.acceptance === update.acceptance &&
              !update.editTarget
            ) {
              const corrected: PlanStep = { ...old, action: 'edit' };
              if (
                planStepDefinitionHash(corrected) === planStepDefinitionHash(update) ||
                canPin(corrected, update)
              ) {
                owner = planStepDefinitionHash(update);
                needsEdit = false;
              }
            }
          }
          if (!retained.has(owner)) continue;
          const waitingOn = write.waitingOn?.map((id) => pins.get(id) ?? id);
          if (waitingOn?.some((id) => !retained.has(id))) continue;
          next.writes.set(path, { ...write, owner, waitingOn, needsEdit });
          continue;
        }
        const targets = input.steps.filter(
          (s) => (s.action !== 'read' && s.target?.path === path) || s.editTarget?.path === path,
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
      for (const write of next.writes.values()) {
        if (!write.waitingOn) continue;
        const writer = input.steps.find((s) => planStepDefinitionHash(s) === write.owner);
        if (writer?.status !== 'completed') continue;
        for (const key of write.waitingOn) {
          const dependency = input.steps.find((s) => planStepDefinitionHash(s) === key);
          if (!dependency || dependency.status !== 'completed')
            throw Error(`步骤 ${writer.id} 须先完整回读并提交前置文件的完成证据。`);
          next.assertCompletion(dependency, evidence);
        }
        if (!write.review || !full(write.review) || write.sha !== write.review.fileSha256)
          throw Error(
            `步骤 ${writer.id} 的前置读取与写入同时提交，请先用 read_file 完整回读产物，勿重复写入。`,
          );
        write.waitingOn = undefined;
      }
      for (const [path, write] of next.writes) {
        if (!write.owner || !write.review || !write.reviewCandidates?.size) continue;
        const readers = input.steps.filter((s) => s.action === 'read' && s.target?.path === path);
        if (readers.length !== 1) continue;
        const [reader] = readers;
        const old = previous.steps.find((s) => s.id === reader.id);
        const writer = input.steps.find((s) => planStepDefinitionHash(s) === write.owner);
        if (
          !old ||
          !writer ||
          !plain(old) ||
          !write.reviewCandidates.has(planStepDefinitionHash(old)) ||
          old.text !== reader.text ||
          old.acceptance !== reader.acceptance ||
          reader.dependsOn?.some((id) => id !== writer.id)
        )
          continue;
        next.reads.set(planStepDefinitionHash(reader), write.review);
        write.reviewCandidates = new Set();
      }
    }
    const inputs = new Map<string, GoalEvidence>();
    for (const step of input.steps) {
      const historical = next.beforeEdit(step, input.steps, evidence);
      if (historical) inputs.set(step.id, historical);
      else next.assertCompletion(step, evidence);
    }
    return Object.assign(
      () => {
        this.writes = next.writes;
        this.reads = next.reads;
        this.unboundReads = next.unboundReads;
      },
      { inputs },
    );
  }

  private beforeEdit(
    step: PlanStep,
    steps: PlanStep[],
    evidence: GoalEvidence[],
  ): GoalEvidence | undefined {
    const path = step.target?.path;
    if (step.action !== 'read' || step.status !== 'completed' || !path) return;
    const write = this.writes.get(path);
    if (
      !write?.before ||
      write.inputRead !== planStepDefinitionHash(step) ||
      write.before === write.sha ||
      write.waitingOn
    )
      return;
    const editor = steps.find(
      (s) =>
        s.action === 'edit' &&
        s.status === 'completed' &&
        planStepDefinitionHash(s) === write.owner &&
        requires(s, step, steps),
    );
    const current = evidence.find(
      (e) => e.kind === 'file' && (e.projectRef ?? e.ref) === path && e.sha256 === write.sha,
    );
    if (!editor || !current) return;
    return {
      kind: 'file',
      ref: current.ref,
      projectRef: current.projectRef,
      sha256: write.before,
      summary: '本轮编辑前完整读取，已与实际变更的旧版本核对。仅证明旧版读取。',
    };
  }

  private observedDigest(step: PlanStep) {
    const key = planStepDefinitionHash(step);
    if (step.action === 'read') {
      const read = this.reads.get(key);
      return read && full(read) ? read.fileSha256 : undefined;
    }
    const write = this.writes.get(step.target!.path!);
    if (write?.owner === key && !write.waitingOn && !write.needsEdit && write.before !== write.sha)
      return write.sha;
  }

  /** Apply the same operation check when update_plan explicitly asks to finish.
   * Hashing an existing file by itself proves neither a read nor a write. */
  assertCompletion(step: PlanStep, evidence: GoalEvidence[]) {
    if (step.status !== 'completed' || !step.target?.path) return;
    const proof = evidence.find(
      (e) => e.kind === 'file' && (e.projectRef ?? e.ref) === step.target!.path,
    );
    if (proof?.sha256 && this.observedDigest(step) === proof.sha256) {
      if (
        step.expectedEvidence?.some(
          (e) => e.kind === 'file' && e.ref === step.target!.path && !planEvidenceMatches(e, proof),
        )
      )
        throw Error(
          `步骤 ${step.id} 的指定 sha256 与当前文件不符。请用 read_file 核对当前版本和原校验要求。`,
        );
      return;
    }
    const key = planStepDefinitionHash(step);
    const write = this.writes.get(step.target.path);
    if (write?.owner === key && write.needsEdit)
      throw Error(
        `步骤 ${step.id} 宿主已记录对现有文件的修改，不能作为 create 的证据。若覆盖符合原要求，保留步骤 ID、路径、依赖和验收要求，改为 action=edit 后提交 completed。不要重复写入。`,
      );
    const read = step.action === 'read' ? this.reads.get(key) : write?.review;
    const offset =
      read?.fileSha256 === proof?.sha256 && read?.ranges[0]?.[0] === 0 ? read.ranges[0][1] : 0;
    const reason =
      step.action === 'read'
        ? `尚未完整读取当前版本，请用 read_file 回读目标文件，下一处未读 offset=${offset}。命令输出和文件哈希不能替代回读`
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
        if (
          fresh?.ref === proof.ref &&
          this.beforeEdit(step, steps, [fresh])?.sha256 === proof.sha256
        )
          continue;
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
    // A real write and its subsequent readback can arrive together. Work in
    // dependency order while leaving the user's display order untouched.
    const order = new Set<number>();
    const visit = (i: number, path: number[]) => {
      if (i < 0 || path.includes(i) || order.has(i)) return;
      for (const id of steps[i].dependsOn || [])
        visit(
          steps.findIndex((s) => s.id === id),
          [...path, i],
        );
      order.add(i);
    };
    steps.forEach((_, i) => visit(i, []));
    for (const i of order) {
      const step = steps[i];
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
