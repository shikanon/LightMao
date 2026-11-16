import { z } from "zod";
import type { Store } from "../../packages/shared/store.ts";
import type { SubAgentTask } from "../../packages/shared/collaboration.ts";
import type {
  AgentGoal,
  Run,
} from "../../packages/shared/types.ts";
import {
  subagentDispositionArtifactSchema,
  subagentDispositionScopeSchema,
  type SubagentDispositionRead,
  type SubagentDispositionScope,
} from "../../packages/shared/subagent-disposition.ts";
import type { SubagentDispositionService } from "./subagent-disposition.ts";
import { subagentDigest } from "./subagent-no-delivery.ts";
import { hasFrozenSourceImplementationContract } from "./subagent-source-contract.ts";
import { hasStoppedSubagentSource } from "./subagent-stopped-source.ts";

export const SUBAGENT_VERIFICATION_DISPOSITION_KIND =
  "subagent-verification-disposition";
const sha = z.string().regex(/^[a-f0-9]{64}$/u);
const proofSchema = z
  .object({
    version: z.literal("subagent-verification-disposition-v1"),
    id: sha,
    scope: subagentDispositionScopeSchema,
    artifact: subagentDispositionArtifactSchema,
    receiptRef: sha,
    receiptSha256: sha,
    headSha256: sha,
    beforeTask: z.record(z.string(), z.unknown()),
    beforeTaskSha256: sha,
    afterTaskSha256: sha,
    verification: z
      .object({
        runId: z.string().min(1).max(256),
        adopted: z.boolean(),
        evidenceId: z.string().min(1).max(256).optional(),
        verifiedAt: z.iso.datetime(),
        updatedAt: z.iso.datetime(),
        currentMainSha256: sha,
      })
      .strict(),
    previous: z.object({ id: sha, sha256: sha }).strict().nullable(),
    grantsAcceptance: z.literal(false),
    grantsPermissions: z.literal(false),
    filesApplied: z.literal(false),
    sha256: sha,
  })
  .strict();
type Proof = z.infer<typeof proofSchema>;
type Task = SubAgentTask & { ownerId: string };
const key = (
  scope: SubagentDispositionScope,
  taskId: string,
  afterTaskSha256: string,
) =>
  subagentDigest({
    version: "subagent-verification-disposition-v1",
    scope,
    taskId,
    afterTaskSha256,
  });
const same = (a: unknown, b: unknown) =>
  subagentDigest(a) === subagentDigest(b);
function scoped(store: Store, scope: SubagentDispositionScope, task: Task) {
  try {
    return (
      task.ownerId === scope.ownerId &&
      task.projectId === scope.projectId &&
      task.sessionId === scope.sessionId &&
      task.goalBinding?.goalId === scope.goalId &&
      task.goalBinding.contractHash === scope.contractHash &&
      (!task.cancellation || hasStoppedSubagentSource(store, scope.ownerId, task)) &&
      !task.userStop &&
      (["reported", "verified"].includes(task.status) || hasStoppedSubagentSource(store, scope.ownerId, task)) &&
      !!task.branchSha256 &&
      hasFrozenSourceImplementationContract(task) &&
      task.role.capabilities?.includes("project") &&
      task.role.capabilities.every((c) => c === "project" || c === "game")
    );
  } catch {
    return false;
  }
}
function projected(before: Task, v: Proof["verification"]): Task {
  return {
    ...before,
    ...(v.adopted ? { activeParentRunId: v.runId } : {}),
    status: "verified",
    evidenceId: v.evidenceId,
    verifiedRunId: v.runId,
    verifiedAt: v.verifiedAt,
    verifiedProjectSha256: v.currentMainSha256,
    updatedAt: v.updatedAt,
  };
}

/** A host verification transition, not a replacement Task identity. Each link
 * binds complete before/after hashes to the unchanged original decision.
 * It never closes an attempt, applies files, or grants acceptance/permission. */
export class SubagentVerificationDispositions {
  constructor(
    private store: Store,
    private ledger: SubagentDispositionService,
  ) {
    store.db.exec(`
      CREATE TRIGGER IF NOT EXISTS immutable_subagent_verification_disposition_update
      BEFORE UPDATE ON records WHEN OLD.kind='subagent-verification-disposition'
      BEGIN SELECT RAISE(ABORT,'immutable subagent verification disposition'); END;
      CREATE TRIGGER IF NOT EXISTS immutable_subagent_verification_disposition_delete
      BEFORE DELETE ON records WHEN OLD.kind='subagent-verification-disposition'
      BEGIN SELECT RAISE(ABORT,'immutable subagent verification disposition'); END;`);
  }

  private proof(scope: SubagentDispositionScope, task: Task) {
    const id = key(scope, task.id, subagentDigest(task));
    const raw = this.store.get<unknown>(
      SUBAGENT_VERIFICATION_DISPOSITION_KIND,
      id,
      scope.ownerId,
    );
    if (!raw) return;
    const p = proofSchema.parse(raw);
    const { sha256, ...body } = p;
    if (
      p.id !== id ||
      subagentDigest(body) !== sha256 ||
      !same(p.scope, scope) ||
      !scoped(this.store, scope, task) ||
      p.artifact.taskId !== task.id ||
      p.artifact.privateSourceSha256 !== task.branchSha256 ||
      subagentDigest(task) !== p.afterTaskSha256 ||
      subagentDigest(p.beforeTask) !== p.beforeTaskSha256 ||
      !scoped(this.store, scope, p.beforeTask as unknown as Task) ||
      !same(projected(p.beforeTask as unknown as Task, p.verification), task)
    )
      return;
    return p;
  }

  read(
    scope: SubagentDispositionScope,
    task: Task,
  ): SubagentDispositionRead | undefined {
    let cursor = task;
    const seen = new Set<string>();
    let newest: Proof | undefined,
      expected: Proof["previous"] = null;
    while (true) {
      const p = this.proof(scope, cursor);
      if (
        !p ||
        seen.has(p.id) ||
        (expected && (p.id !== expected.id || p.sha256 !== expected.sha256))
      )
        return;
      seen.add(p.id);
      newest ??= p;
      if (
        !same(p.artifact, newest.artifact) ||
        p.receiptRef !== newest.receiptRef ||
        p.receiptSha256 !== newest.receiptSha256 ||
        p.headSha256 !== newest.headSha256
      )
        return;
      if (p.beforeTaskSha256 === p.artifact.taskSha256) {
        if (p.previous !== null) return;
        break;
      }
      if (!p.previous) return;
      expected = p.previous;
      cursor = p.beforeTask as unknown as Task;
    }
    const state = this.ledger.read(scope, newest.artifact);
    return state.head?.sha256 === newest.headSha256 &&
      state.receipt?.id === newest.receiptRef &&
      state.receipt.sha256 === newest.receiptSha256 &&
      state.receipt.input.decision === "integrate_requested" &&
      !state.closed
      ? state
      : undefined;
  }

  /** Called only inside native verify's transaction after all ordinary checks.
   * The exact lifecycle projection cannot hide any changed role or obligation.
   * Failure rolls back native verification and never rewrites the old ledger. */
  record(
    scope: SubagentDispositionScope,
    before: Task,
    after: Task,
    state: SubagentDispositionRead | undefined,
    adopted: boolean,
  ) {
    if (
      !state?.receipt ||
      state.closed ||
      state.receipt.input.decision !== "integrate_requested"
    )
      return;
    const main = this.store.get<Run>(
      "run",
      after.verifiedRunId!,
      scope.ownerId,
    );
    const goal = this.store.get<AgentGoal>(
      "agent-goal",
      scope.goalId,
      scope.ownerId,
    );
    const original = state.receipt.artifact;
    const inherited =
      original.taskSha256 === subagentDigest(before)
        ? undefined
        : this.read(scope, before);
    const previous = inherited ? this.proof(scope, before) : undefined;
    const verification = {
      runId: after.verifiedRunId!,
      adopted,
      evidenceId: after.evidenceId,
      verifiedAt: after.verifiedAt!,
      updatedAt: after.updatedAt,
      currentMainSha256: after.verifiedProjectSha256!,
    };
    if (
      !scoped(this.store, scope, before) ||
      !scoped(this.store, scope, after) ||
      (original.taskSha256 !== subagentDigest(before) &&
        (!inherited || inherited.head?.sha256 !== state.head?.sha256)) ||
      !same(projected(before, verification), after) ||
      !same(this.store.get("subagent-task", after.id, scope.ownerId), after) ||
      main?.status !== "running" ||
      main.projectId !== scope.projectId ||
      main.sessionId !== scope.sessionId ||
      main.goalId !== scope.goalId ||
      goal?.status !== "active" ||
      goal.currentRunId !== main.id ||
      goal.projectId !== scope.projectId ||
      goal.sessionId !== scope.sessionId ||
      goal.contractHash !== scope.contractHash
    )
      throw Error("核验转换未绑定原交付与当前Main，未保留旧处置。");
    const latest = this.ledger.read(scope, original);
    if (
      latest.head?.sha256 !== state.head?.sha256 ||
      latest.receipt?.sha256 !== state.receipt.sha256
    )
      throw Error("核验期间原处置已变化。");
    const afterTaskSha256 = subagentDigest(after);
    const body = {
      version: "subagent-verification-disposition-v1" as const,
      id: key(scope, after.id, afterTaskSha256),
      scope,
      artifact: original,
      receiptRef: state.receipt.id,
      receiptSha256: state.receipt.sha256,
      headSha256: state.head!.sha256,
      beforeTask: before as unknown as Record<string, unknown>,
      beforeTaskSha256: subagentDigest(before),
      afterTaskSha256,
      verification,
      previous: previous ? { id: previous.id, sha256: previous.sha256 } : null,
      grantsAcceptance: false as const,
      grantsPermissions: false as const,
      filesApplied: false as const,
    };
    const proof = proofSchema.parse({ ...body, sha256: subagentDigest(body) });
    this.store.db
      .prepare("INSERT INTO records(kind,id,owner,data) VALUES(?,?,?,?)")
      .run(
        SUBAGENT_VERIFICATION_DISPOSITION_KIND,
        proof.id,
        scope.ownerId,
        JSON.stringify(proof),
      );
  }
}
