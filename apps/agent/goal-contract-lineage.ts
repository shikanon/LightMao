import { MAX_REQUEST_CHARS } from '../../packages/shared/task-requirements.ts';
import { createHash } from 'node:crypto';
import { z } from 'zod';
import type { Store } from '../../packages/shared/store.ts';
import type { AgentGoal } from '../../packages/shared/types.ts';

const sha = z.string().regex(/^[a-f0-9]{64}$/u);
const identifier = z.string().min(1).max(256);
const constraint = z.object({
  text: z.string().min(1).max(MAX_REQUEST_CHARS),
  at: z.iso.datetime({ offset: true }),
  sourceMessageId: identifier.optional(),
}).strict();
const contract = z.object({
  id: identifier,
  goalId: identifier,
  sessionId: identifier,
  projectId: identifier,
  objective: z.string().min(1),
  evidencePolicy: z.enum(['artifact', 'runtime', 'playtest']),
  visualMinScore: z.number().int().min(0).max(100),
  version: z.number().int().min(1).max(33),
  previousHash: sha.optional(),
  provenance: z.enum(['user-request', 'legacy-baseline']),
  createdAt: z.iso.datetime({ offset: true }),
  userConstraints: z.array(constraint).max(32),
  sha256: sha,
}).strict();
const input = z.object({
  goalId: identifier,
  sessionId: identifier,
  projectId: identifier,
  originalHash: sha,
  currentHash: sha,
}).strict();
const outlineSchema = z.object({
  id: identifier,
  goalId: identifier,
  objective: z.string().min(1),
  anchors: z.array(z.object({
    id: identifier, text: z.string().min(1), acceptance: z.string().min(1),
  }).strict()),
  provenance: z.enum(['approved-plan', 'initial-model-plan']),
  at: z.iso.datetime({ offset: true }),
  sha256: sha,
}).strict();

export type NormativeGoalContract = z.infer<typeof contract>;
export type GoalContractLineageInput = z.infer<typeof input>;
const digest = (value: unknown) => createHash('sha256').update(JSON.stringify(value)).digest('hex');
function requireProof(value: unknown, reason: string): asserts value {
  if (!value) throw Object.assign(Error(reason), { code: 'GOAL_CONTRACT_LINEAGE_INVALID', statusCode: 409 });
}
const normativeIdentity = (value: NormativeGoalContract) => ({
  goalId: value.goalId, projectId: value.projectId, sessionId: value.sessionId,
  objective: value.objective, evidencePolicy: value.evidencePolicy,
  visualMinScore: value.visualMinScore, provenance: value.provenance,
});
function parse<S extends z.ZodType>(schema: S, value: unknown): z.infer<S> {
  const result = schema.safeParse(value);
  requireProof(result.success, '目标规范链的记录或作用域格式不完整。');
  // These schemas have no transforms/defaults. Retain the original property
  // order: existing goalDigest authenticates JSON.stringify of stored data,
  // and parsing must not normalize damaged bytes back into a valid hash.
  return value as z.infer<S>;
}

/** Read original immutable normative bytes and every predecessor. This is
 * lineage evidence only: no task compatibility, update acknowledgement,
 * execution permission, evidence migration, or full-game acceptance.
 * Safe with a read-only Store; never constructs records from mutable caches. */
export function readGoalContractLineage(
  store: Pick<Store, 'get' | 'list'>,
  owner: string,
  raw: GoalContractLineageInput,
) {
  requireProof(typeof owner === 'string' && owner.length > 0, '目标规范链缺少已认证用户作用域。');
  const scope = parse(input, raw);
  const currentGoal = store.get<AgentGoal>('agent-goal', scope.goalId, owner);
  requireProof(currentGoal &&
    currentGoal.id === scope.goalId && currentGoal.projectId === scope.projectId &&
    currentGoal.sessionId === scope.sessionId && currentGoal.contractHash === scope.currentHash &&
    Number.isSafeInteger(currentGoal.contractVersion), '当前Goal身份或完整规范版本已变化。');
  const records = store.list<unknown>('goal-contract', owner).filter(value =>
    value && typeof value === 'object' && 'goalId' in value && value.goalId === scope.goalId)
    .map(value => parse(contract, value)).sort((a, b) => a.version - b.version);
  requireProof(records.length > 0 && records.length === currentGoal.contractVersion,
    '完整目标规范链缺失、过期或有额外版本；不能由Goal缓存补造。');
  const first = records[0], latest = records.at(-1)!;
  for (const [index, record] of records.entries()) {
    const { sha256, ...body } = record;
    requireProof(digest(body) === sha256 &&
      record.version === index + 1 && record.id === `${scope.goalId}:v${index + 1}` &&
      record.previousHash === records[index - 1]?.sha256,
    '目标规范链的原始字节、版本或前驱SHA不匹配。');
    requireProof(record.goalId === scope.goalId && record.projectId === scope.projectId &&
      record.sessionId === scope.sessionId &&
      digest(normativeIdentity(record)) === digest(normativeIdentity(first)),
    '历史目标、验收策略或作用域被替换；不能据此证明局部修订。');
    if (index) {
      const previous = records[index - 1].userConstraints;
      requireProof(record.userConstraints.length === previous.length + 1 &&
        digest(record.userConstraints.slice(0, previous.length)) === digest(previous),
      '目标修订必须保留每项完整原约束，并且每版只追加一项原文。');
    }
    const messageIds = record.userConstraints.flatMap(value =>
      value.sourceMessageId === undefined ? [] : [value.sourceMessageId]);
    requireProof(new Set(messageIds).size === messageIds.length,
      '同一用户消息身份被重复用于不同规范修订。');
  }
  requireProof(latest.sha256 === scope.currentHash &&
    latest.objective === currentGoal.objective &&
    latest.evidencePolicy === currentGoal.evidencePolicy &&
    latest.visualMinScore === (currentGoal.visualMinScore ?? 70) &&
    digest(latest.userConstraints) === digest(currentGoal.userConstraints ?? []),
  '当前Goal缓存偏离已认证的完整规范原文。');
  const original = records.find(value => value.sha256 === scope.originalHash);
  requireProof(original, '原任务的完整Goal规范不在当前不可变前驱链中。');
  const rawOutline = store.get<unknown>('goal-outline', scope.goalId, owner);
  let outline: z.infer<typeof outlineSchema> | undefined;
  if (rawOutline || currentGoal.outlineHash || currentGoal.acceptanceAnchors?.length) {
    outline = parse(outlineSchema, rawOutline);
    const { sha256, ...body } = outline;
    requireProof(outline.id === scope.goalId && outline.goalId === scope.goalId &&
      digest(body) === sha256 && currentGoal.outlineHash === sha256 &&
      digest(outline.anchors) === digest(currentGoal.acceptanceAnchors ?? []),
    '完整目标验收大纲的原文、哈希或当前约束缓存不匹配。');
  }
  const body = {
    protocol: 'goal-contract-lineage-v1' as const,
    ownerId: owner,
    scope,
    original,
    current: latest,
    contracts: records,
    appendedContracts: records.slice(original.version),
    ...(outline ? { outline } : {}),
    grantsPermissions: false as const,
    grantsAcceptance: false as const,
  };
  return { ...body, sha256: digest(body) };
}

/** Original lineage projection, authenticated against the complete actual
 * current chain first. Never substitutes a historical Goal for the live cache.
 * A historical prefix proves provenance only, not current task applicability. */
export function readHistoricalGoalContractLineage(
  store: Pick<Store, 'get' | 'list'>, owner: string, scope: GoalContractLineageInput,
  historicalHash: string,
) {
  const actual = readGoalContractLineage(store, owner, scope);
  const historical = actual.contracts.find(value => value.sha256 === historicalHash);
  requireProof(historical && historical.version >= actual.original.version,
    '历史规范版本不在实际当前Goal的原始前驱链中。');
  const { sha256: _, ...body } = actual;
  const contracts = actual.contracts.slice(0, historical.version);
  const prefix = { ...body, scope: { ...scope, currentHash: historicalHash },
    current: historical, contracts, appendedContracts: contracts.slice(actual.original.version) };
  return { ...prefix, sha256: digest(prefix) };
}
