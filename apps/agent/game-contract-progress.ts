import { createHash } from 'node:crypto';
import type { AgentGoal } from '../../packages/shared/types.ts';
import { safeDiagnosticText } from '../../packages/shared/provider-error.ts';
import type { EngineSnapshot } from './engine-snapshot.ts';
import type { GameContractGateInput } from './game-contract-gate.ts';

export type GameContractPreparationObservation =
  NonNullable<GameContractGateInput['automatic']> & {
    sourceVersion?: string;
    runId: string;
    /** Host-computed gameContractPrerequisite at this exact observation. This
     * explains scope; it never replaces the execution-time permission check. */
    implementationPrerequisite?: boolean;
  };

/** In-process host observation, not model prose or a persisted permission.
 * A successful file write cannot imply structural or semantic approval. */
export function gameContractProgress(
  goal: AgentGoal,
  runId: string,
  source: Readonly<EngineSnapshot> | undefined,
  observation: GameContractPreparationObservation | undefined,
  secrets: readonly string[] = [],
) {
  if (!observation || observation.result.status === 'skipped') return;
  const current =
    observation.goalId === goal.id &&
    observation.contractHash === goal.contractHash &&
    observation.runId === runId &&
    goal.currentRunId === runId &&
    !!source &&
    source.sha256 === goal.runtime?.sourceVersion &&
    createHash('sha256').update(JSON.stringify(source.files)).digest('hex') === source.sha256 &&
    observation.sourceVersion === source.sha256;
  const common = {
    protocol: 'lightmao-game-contract-progress-v1',
    path: 'docs/game-contract.json',
    grantsAcceptance: false,
    grantsPermissions: false,
  };
  if (!current)
    return {
      ...common,
      state: 'not_currently_verified',
      instruction: '当前源码或Goal与上次宿主契约检查不一致。保留未知，不能把旧问题或一次成功写入说成当前契约已通过、已冻结或协作已就绪。此状态仅表示本次汇报缺少当前检查，不是当前契约拒绝，也不要求重新审批。没有当前宿主拦截时继续原目标内的合法操作，由原执行门禁核验前置；不要仅为刷新汇报而反复检查或重写契约。',
    };
  const result = observation.result;
  const state = result.status === 'waiting_contract' ? 'not_ready'
    : result.status === 'needs_reconcile' ? 'needs_reconcile'
      : 'collaboration_established';
  return {
    ...common,
    sourceVersion: source.sha256,
    state,
    hostStatus: result.status,
    implementationPrerequisite: typeof observation.implementationPrerequisite === 'boolean'
      ? observation.implementationPrerequisite : undefined,
    reason: safeDiagnosticText(result.reason, 700, secrets),
    nextAction: result.nextAction,
    issues: result.contractValidation?.issues.slice(0, 6).map((issue) => ({
      path: safeDiagnosticText(issue.path, 240, secrets),
      detail: safeDiagnosticText(issue.detail, 350, secrets),
    })),
    instruction: state === 'collaboration_established'
      ? '宿主已经建立或发现协作。这个状态本身不是领域校核批准或最终验收；无当前契约缺陷时继续不冲突的入口、集成与实际验收，不为每轮交接重写契约。'
      : observation.implementationPrerequisite === false
        ? '当前自动分工或续派仍待处理，按reason/issues/nextAction报告具体范围。宿主确认本次初始实现前置不适用；Main按已有分工继续合法接线、素材处理与实际核验，每次操作仍由原权限、租约和未知请求门禁校验。保留原校核及待调和项，不重放未知提交，不以此状态宣称合同批准或新角色已分派。'
      : '宿主当前契约前置尚未就绪。按实际reason/issues/nextAction说明缺失、格式问题、待补证据或待调和项；成功写入和回读不代表冻结通过。下一步先解决此具体前置，不能把受阻实现说成已可执行，也不能称契约已获批准。',
  };
}
