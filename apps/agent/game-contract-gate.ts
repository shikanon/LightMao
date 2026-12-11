import type { AgentGoal, AgentPlan, WorkMode } from '../../packages/shared/types.ts';
import type { GameCollaborationResult } from './game-collaboration-orchestrator.ts';
import { collaborationIntent, collaborationOptOut } from './collaboration-policy.ts';
import { gameReferenceRequired } from './game-reference-policy.ts';
import { normalizeReadPath } from './read-coverage.ts';
import { gameContractFormatGuide } from './game-contract-format.ts';

const contractPath = 'docs/game-contract.json' as const;
type CanonicalGoal = Pick<AgentGoal, 'objective' | 'userConstraints'> & {
  goalId: string;
  contractHash: string;
};
export interface GameContractGateInput {
  /** Only the host supplies this canonical WorkflowService policy, never model JSON. */
  goal?: CanonicalGoal;
  referenceIds: readonly string[];
  workMode?: WorkMode;
  collaborationEnabled: boolean;
  automatic?: {
    goalId: string;
    contractHash: string;
    result: Pick<
      GameCollaborationResult,
      'status' | 'reason' | 'nextAction' | 'contractValidation'
    >;
  };
  hasPlan: boolean;
  taskCount: number;
}
export interface GameContractNotExecuted {
  code:
    | 'GAME_CONTRACT_REQUIRED'
    | 'GAME_CONTRACT_REVIEW_UNAVAILABLE'
    | 'GAME_CONTRACT_IN_USE'
    | 'GAME_MAIN_SCOPE_MISMATCH'
    | 'GAME_VISUAL_PRODUCTION_OWNED';
  status: 'not_executed';
  not_executed: true;
  contractPath: typeof contractPath;
  reason: string;
  nextSteps: string[];
  nextAction?:
    | 'correct_contract'
    | 'gather_evidence'
    | 'reconcile_review'
    | 'continue_frozen_contract'
    | 'reconcile_role_ownership';
  allowedMainPaths?: string[];
  taskIds?: string[];
  error?: string;
  contractValidation?: GameCollaborationResult['contractValidation'];
}

/** The caller has checked actual unsettled bindings. A protected rewrite is
 * not evidence that the existing contract, permissions or workers are broken. */
export function gameContractInUseNotice(): GameContractNotExecuted {
  const reason =
    '开发契约正供尚未结算的协作角色使用。本次重写未执行，现有契约未被本调用改变。占用本身不能证明缓存过期、写权限失效或角色失败，不应为解锁而取消正常任务。';
  return {
    code: 'GAME_CONTRACT_IN_USE',
    status: 'not_executed',
    not_executed: true,
    contractPath,
    reason,
    error: reason,
    nextAction: 'continue_frozen_contract',
    nextSteps: [
      '读取当前冻结契约，继续主Agent负责的唯一入口、接线与集成；不另建第二套接口。',
      '用get_subagent_result核对真实活动和交付；仅需知道进度时不取消或重派。',
      '确有来源可核对的接口矛盾时，先记录具体冲突，再协调受影响角色及其交付后修订契约；保护拒绝不是矛盾证据。',
    ],
  };
}

/** A typed correction remains an ordinary guarded Main write. Settled
 * collaboration is not a reason to silently discard the planned document
 * edit; pending evidence/review and actual unsettled bindings still block it. */
export function gameContractRepairFocusAllowed(
  input: GameContractGateInput | undefined,
  step: AgentPlan['steps'][number] | undefined,
  inUse: boolean,
) {
  if (!input?.goal || input.workMode === 'plan' || inUse ||
    step?.status !== 'in_progress' || step.editTarget?.path !== contractPath) return false;
  const automatic = input.automatic;
  if (automatic && (automatic.goalId !== input.goal.goalId ||
    automatic.contractHash !== input.goal.contractHash ||
    ['gather_evidence', 'reconcile_review'].includes(automatic.result.nextAction ?? ''))) return false;
  return !gameContractWriteGuard(input, {
    name: 'edit_file', arguments: { path: contractPath },
  });
}
const smallRepair = (text: string) =>
  /^(?:(?:请|帮我|麻烦|只要|仅需|只|仅|先只)\s*)?(?:修改|修复|调整|改成|fix\b|change\b)/i.test(
    text.trim(),
  ) && /一个|一处|单个|按钮|文案|颜色|\bone\b|\ba button\b/i.test(text);

/** This is a workflow prerequisite, not read-only mode, new authority or user approval. */
export function gameContractPrerequisite(input: GameContractGateInput) {
  const goal = input.goal;
  return !!(
    goal &&
    input.workMode !== 'plan' &&
    input.collaborationEnabled &&
    !input.hasPlan &&
    input.taskCount === 0 &&
    input.automatic?.goalId === goal.goalId &&
    input.automatic.contractHash === goal.contractHash &&
    (input.automatic.result.status === 'waiting_contract' ||
      input.automatic.result.nextAction === 'reconcile_review') &&
    !smallRepair(goal.objective) &&
    ![goal.objective, ...(goal.userConstraints || []).map((c) => c.text)].some(
      collaborationOptOut,
    ) &&
    collaborationIntent(goal.objective, { goal: true, autoOnly: true }) === 'complex_game' &&
    gameReferenceRequired(goal, new Set(input.referenceIds))
  );
}

export function gameContractDocumentationPath(raw: unknown) {
  if (typeof raw !== 'string') return false;
  try {
    const path = normalizeReadPath(raw);
    if (path === contractPath) return true;
    // Observation notes can live beside existing project documentation. JSON
    // outside docs can be executable game state/config and is not exempt.
    return (
      /\.(?:md|markdown|txt|rst)$/i.test(path) ||
      (path.startsWith('docs/') && /\.(?:json|csv|tsv)$/i.test(path))
    );
  } catch {
    return false;
  }
}

const prerequisiteWrites = new Set([
  'import_generated_asset',
  'import_reference_frame',
  'prepare_game_asset',
  'prepare_frontend_engine',
  'edit_game_asset_slot',
  'delete_file',
  'plan_subagents',
  'delegate_subagent',
]);

/** Keep whole tools that cannot proceed out of the request. File editors still accept notes. */
export function gameContractBlocksWholeTool(name: string, externalWrite = false) {
  return externalWrite || prerequisiteWrites.has(name);
}

export function gameContractWriteGuard(
  input: GameContractGateInput,
  call: { name: string; arguments: unknown; externalWrite?: boolean },
): GameContractNotExecuted | undefined {
  if (!gameContractPrerequisite(input)) return;
  const fileEditor = call.name === 'write_file' || call.name === 'edit_file';
  if (!fileEditor && !gameContractBlocksWholeTool(call.name, call.externalWrite)) return;
  const check = input.automatic!.result;
  const reviewUnavailable = check.nextAction === 'reconcile_review';
  let writesContract = false;
  try {
    writesContract =
      normalizeReadPath(String((call.arguments as { path?: unknown } | null)?.path || '')) ===
      contractPath;
  } catch {
    /* Invalid paths are never documentation exemptions. */
  }
  if (
    fileEditor &&
    gameContractDocumentationPath((call.arguments as { path?: unknown } | null)?.path) &&
    !(reviewUnavailable && writesContract)
  )
    return;
  if (reviewUnavailable)
    return {
      code: 'GAME_CONTRACT_REVIEW_UNAVAILABLE',
      status: 'not_executed',
      not_executed: true,
      contractPath,
      nextAction: 'reconcile_review',
      reason:
        '本次工具未执行。宿主校核过程尚待调和，没有形成实际合同缺陷结论；保留当前合同，不用改合同来绕过校核格式错误，也不能提前实现。',
      nextSteps: [
        '可继续只读查询实际参考、已保存原回复及现有文件，或记录观察笔记。',
        '等待宿主对完整原回复做本地重解析或明确的格式恢复；未知提交保留原请求，不重放收费。',
        '只有有效校核发现真实矛盾时才据原始证据修订合同；不要把解析字段错误写进开发契约。',
      ],
    };
  if (check.nextAction === 'correct_contract' || check.nextAction === 'gather_evidence') {
    const correct = check.nextAction === 'correct_contract';
    return {
      code: 'GAME_CONTRACT_REQUIRED',
      status: 'not_executed',
      not_executed: true,
      contractPath,
      nextAction: check.nextAction,
      reason: '本次工具未执行。开发契约仍待校核。' + (check.reason?.slice(0, 2000) || ''),
      nextSteps: [
        correct
          ? '按校核指出的实际矛盾和原始参考修订现有契约，保留用户约束和互不重叠的角色分工。'
          : '先按校核提示补齐实际参考证据。仅将用户允许且原片未证明的细节记为实现假设。',
        '同文件有关联定义时，先回读同一SHA的原文，再用edit_file的edits:[{oldText,newText},...]及expectedSha256一次更新事实、类型、素材槽和接口。全部原文须来自该版本且互不重叠；整批完成后仍须原语义校核，不把成功编辑当作契约批准。',
        '保留已经生成的素材。契约通过校核后可查询、验证并导入原任务的产物。',
      ],
    };
  }
  return {
    code: 'GAME_CONTRACT_REQUIRED',
    status: 'not_executed',
    not_executed: true,
    contractPath,
    ...(input.automatic?.result.contractValidation
      ? { contractValidation: input.automatic.result.contractValidation }
      : {}),
    reason:
      '本次工具未执行，项目未因本调用改变。当前只是开发契约尚未冻结；缺失契约的宿主探测是只读检查，不是写入失败，也不是只读模式或等待用户批准。' +
      (input.automatic?.result.contractValidation
        ? ' 当前格式问题：' +
          input.automatic.result.contractValidation.issues
            .map((issue) => `${issue.path}: ${issue.detail}`)
            .join('；')
        : ''),
    nextSteps: [
      '先实际理解所选参考，区分观察事实、未知和用户约束；可继续读取参考、技能及现有文件，并写观察文档。',
      '用 write_file 保存 docs/game-contract.json，明确事实、未知、模块/API、目录职责、素材接口和唯一入口。write_file 会自动创建父目录。',
      ...gameContractFormatGuide,
      '保存后下一轮由宿主独立校核契约并自动分派角色；已有分工后主 Agent 继续唯一入口与整合，不代写子角色模块。',
    ],
  };
}
