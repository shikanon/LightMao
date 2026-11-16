import { createHash } from 'node:crypto';
import { Type } from 'typebox';
import { z } from 'zod';
import type { AgentTool } from '@earendil-works/pi-agent-core';
import type { Store } from '../../packages/shared/store.ts';
import type { Run, ToolDetail } from '../../packages/shared/types.ts';
import type { SubAgentTask } from '../../packages/shared/collaboration.ts';
import type { EngineSnapshot } from './engine-snapshot.ts';
import type { IsolatedExecutor } from './isolation.ts';
import { readGameAssetDeclarations, type GameAssetDeclaration } from './game-asset-declarations.ts';
import { gameAssetHandoffCandidates, isGameAssetHandoffManifest } from './game-asset-handoff-format.ts';
import { gameAssetHandoffToolName } from './game-asset-handoff-tool.ts';
import { readGameMediaProductionBatches, type GameMediaProductionBatch } from './game-media-production-batch.ts';
import { resourcePath } from './resource-leases.ts';

export const gameAssetProductionToolName = 'submit_game_asset_production';
export const gameAssetProductionKind = 'subagent-asset-production';
export const gameAssetProductionPrerequisites = ['read_file', 'write_file'] as const;
const sha = (value: string) => createHash('sha256').update(value).digest('hex');
const digest = (value: unknown) => sha(JSON.stringify(value));
function must(value: unknown, message: string): asserts value { if (!value) throw Error(message); }
const covers = (task: SubAgentTask, path: string) =>
  task.writePaths.some(scope => scope === path || scope.endsWith('/') && path.startsWith(scope));
const slotClaim = z.discriminatedUnion('status', [
  z.object({ slot: z.string().min(1).max(100), status: z.literal('candidate'),
    manifestPath: z.string().max(400), assetId: z.uuid() }).strict(),
  z.object({ slot: z.string().min(1).max(100), status: z.literal('implementation'),
    modulePath: z.string().max(400) }).strict(),
  z.object({ slot: z.string().min(1).max(100), status: z.enum(['pending', 'unknown']),
    reason: z.string().trim().min(1).max(240) }).strict(),
]);
const input = z.object({
  summary: z.string().trim().min(1).max(800),
  remaining: z.array(z.string().trim().min(1).max(240)).max(8),
  slots: z.array(slotClaim).max(128).default([]),
}).strict();
type Input = z.infer<typeof input>;
type Receipt = NonNullable<SubAgentTask['assetProduction']>;
type Pack = {
  path: string; sha256: string; toolDetailRef: string; toolDetailSha256: string; runId: string;
  candidates: ReturnType<typeof gameAssetHandoffCandidates>;
};
type Slot = GameAssetDeclaration & z.infer<typeof slotClaim> & {
  candidateEvidence?: 'checked-visual-handoff' | 'audio-receipt-only';
};
const requiredMainWork = [
  '按原Goal和冻结契约逐项核对角色、场景、HUD、动作、独立特效与声音的制作、接入和剩余职责；可选文件不表示可省略对应表现。',
  '候选身份与实际游戏画面、连续动作、完整音轨及同步仍需真实验收；合并、空remaining或制作方法声明都不授予完成。',
] as const;
export interface GameAssetProductionRecord {
  id: string; sha256: string; version: 'game-asset-production-v1';
  ownerId: string; taskId: string; projectId: string; sessionId: string; attemptId: string;
  taskBindingSha256: string; contractSha256: string; baseSha256: string;
  sourceSha256: string; files: EngineSnapshot['files'];
  document: { path: string; sha256: string; bytes: number };
  report: {
    protocol: 'game-asset-production-declaration-v1';
    origin: 'explicit_submission' | 'host_terminal_fallback';
    taskId: string; attemptId: string; goalBinding: SubAgentTask['goalBinding'];
    contractSha256: string; baseSha256: string;
    responsibility: string; objective: string; acceptance: string;
    references: { id: string; sha256: string }[];
    summary: string; remaining: string[]; packs: Pack[]; slots: Slot[];
    mediaBatches?: GameMediaProductionBatch[];
    scopeReview: 'pending'; status: Receipt['status'];
    requiredMainWork: typeof requiredMainWork; grantsAcceptance: false;
  };
}
export type CommitGameAssetProduction = (
  record: GameAssetProductionRecord, receipt: Receipt, source: EngineSnapshot,
) => void;
const taskBinding = (task: SubAgentTask) => digest({
  id: task.id, projectId: task.projectId, sessionId: task.sessionId, parentRunId: task.parentRunId,
  role: task.role, objective: task.objective, acceptance: task.acceptance, writePaths: task.writePaths,
  goalBinding: task.goalBinding, sourceBinding: task.sourceBinding, baseSha256: task.baseSha256,
  assetHandoffProtocol: task.assetHandoffProtocol, assetHandoffRequirement: task.assetHandoffRequirement,
});
function bodyOf(record: GameAssetProductionRecord) {
  const { id: _, sha256: __, ...body } = record; return body;
}
export function readGameAssetProduction(
  store: Pick<Store, 'get'>, owner: string, task: SubAgentTask, receipt = task.assetProduction,
) {
  must(receipt, '缺少素材制作汇报');
  const record = store.get<GameAssetProductionRecord>(gameAssetProductionKind, receipt.ref, owner);
  must(record && record.id === receipt.ref && record.sha256 === receipt.sha256 &&
    digest(bodyOf(record)) === record.sha256 &&
    record.id === digest([gameAssetProductionKind, owner, record.sha256]),
  '素材制作汇报归档无法认证');
  must(task.assetHandoffProtocol === 'incremental-production-v1' && !task.assetHandoffRequirement &&
    record.version === 'game-asset-production-v1' && record.ownerId === owner &&
    record.taskId === task.id && record.projectId === task.projectId && record.sessionId === task.sessionId &&
    record.attemptId === task.runtimeAttempt?.id && record.taskBindingSha256 === taskBinding(task) &&
    record.contractSha256 === task.sourceBinding?.contractSha256 && record.baseSha256 === task.baseSha256 &&
    record.sourceSha256 === receipt.sourceSha256 && record.document.path === receipt.path &&
    record.document.sha256 === receipt.fileSha256 && record.report.status === receipt.status &&
    record.report.taskId === task.id && record.report.attemptId === record.attemptId &&
    digest(record.report.goalBinding) === digest(task.goalBinding) &&
    record.report.contractSha256 === record.contractSha256 && record.report.baseSha256 === record.baseSha256 &&
    record.report.responsibility === (task.role.responsibility ?? '') &&
    record.report.objective === task.objective && record.report.acceptance === task.acceptance &&
    record.report.protocol === 'game-asset-production-declaration-v1' &&
    record.report.scopeReview === 'pending' && record.report.grantsAcceptance === false &&
    digest(record.report.requiredMainWork) === digest(requiredMainWork) &&
    receipt.grantsAcceptance === false,
  '素材制作汇报不属于当前尝试或冻结职责');
  must(sha(JSON.stringify(record.report, null, 2) + '\n') === record.document.sha256 &&
    record.files.some(file => file.path === record.document.path &&
      file.sha256 === record.document.sha256 && file.bytes === record.document.bytes),
  '素材制作汇报文档与归档不一致');
  return record;
}
/** Receipt provenance and source bytes only; no inferred slot/behavior acceptance. */
export function assertGameAssetProduction(
  store: Pick<Store, 'get'>, owner: string, task: SubAgentTask, current?: EngineSnapshot,
) {
  if (!task.assetProduction) return;
  const record = readGameAssetProduction(store, owner, task);
  const base = store.get<{ snapshot: EngineSnapshot }>('subagent-base', task.id, owner)?.snapshot;
  must(base && base.sha256 === task.baseSha256 && digest(base.files) === base.sha256 &&
    record.sourceSha256 === task.branchSha256, '素材制作汇报与封存源码不一致');
  const before = new Map(base.files.map(file => [file.path, file.sha256]));
  const changes = record.files.filter(file => before.get(file.path) !== file.sha256)
    .map(file => ({ path: file.path, before: before.get(file.path) ?? null, after: file.sha256 }));
  must(digest(changes) === digest(task.changes), '素材制作汇报与实际变更不一致');
  if (current)
    must(digest(current.files) === current.sha256 && current.sha256 === record.sourceSha256 &&
      digest(current.files.filter(file => covers(task, file.path))) === digest(record.files),
    '汇报后私有文件已变化，未采用旧制作汇报');
  return record;
}
/** Reuse only actual successful native handoff archives from this child's
 * execution attempts. No manifest written by a model is silently promoted. */
async function handedPacks(options: {
  store: Store; owner: string; task: SubAgentTask; runs: ReadonlySet<string>;
  root: string; executor: Pick<IsolatedExecutor, 'file'>;
}, current: EngineSnapshot, signal?: AbortSignal): Promise<Pack[]> {
  const found = new Map<string, Pack>();
  const details = (options.store.db.prepare(`SELECT data FROM records WHERE kind='tool-detail'
    AND owner=? AND json_extract(data,'$.projectId')=? AND json_extract(data,'$.sessionId')=?
    AND json_extract(data,'$.name')=? ORDER BY rowid`)
    .all(options.owner, options.task.id, options.task.id, gameAssetHandoffToolName) as { data: string }[])
    .map(row => JSON.parse(row.data) as ToolDetail).filter(detail =>
    detail.ownerId === options.owner && detail.projectId === options.task.id && detail.sessionId === options.task.id &&
    options.runs.has(detail.runId) && detail.name === gameAssetHandoffToolName &&
    detail.state === 'completed' && !detail.isError);
  for (const detail of details) {
    signal?.throwIfAborted();
    const archived = options.store.get<{ text: string }>('tool-payload', detail.id, options.owner);
    must(archived && sha(archived.text) === detail.sha256 &&
      detail.id === sha(`${detail.projectId}\0${detail.runId}\0${detail.toolCallId}`),
    '原素材交接归档无法认证');
    const raw = JSON.parse(archived.text);
    const result = raw.result?.details;
    must(raw.isError === false && !result?.failed &&
      typeof result?.path === 'string' && typeof result.sha256 === 'string' &&
      isGameAssetHandoffManifest(result.path) && covers(options.task, result.path),
    '原素材交接不属于本任务');
    const file = current.files.find(file => file.path === result.path);
    must(file && file.sha256 === result.sha256, '已交接素材清单被修改或删除');
    const text = await options.executor.file<string>(
      options.root, false, 'read_file', { path: result.path }, signal);
    must(sha(text) === file.sha256 && Buffer.byteLength(text) === file.bytes,
      '素材交接清单读取期间变化');
    const candidates = gameAssetHandoffCandidates(text);
    must(candidates.length > 0 && candidates.length <= 4, '原素材交接候选不完整');
    const previous = found.get(result.path);
    must(!previous || previous.sha256 === result.sha256, '同批素材交接原回执冲突');
    if (!previous) found.set(result.path, {
      path: result.path, sha256: result.sha256, toolDetailRef: detail.id,
      toolDetailSha256: detail.sha256, runId: detail.runId, candidates,
    });
  }
  const packs = [...found.values()].sort((a, b) => a.path.localeCompare(b.path));
  return packs;
}
function modulePaths(contract: Record<string, any>) {
  const modules = contract.modules ?? contract.interfaces;
  return new Set(Object.entries(modules ?? {}).flatMap(([key, value]) => {
    const row = value as Record<string, unknown> | null;
    return row && typeof row === 'object'
      ? typeof row.path === 'string' ? [row.path] : Array.isArray(row.paths)
        ? row.paths.filter((path): path is string => typeof path === 'string') : []
      : /[/.]/u.test(key) ? [key] : [];
  }));
}
export function createGameAssetProduction(options: {
  store: Store; owner: string; task: SubAgentTask; root: string;
  executor: Pick<IsolatedExecutor, 'file'>; runs: ReadonlySet<string>;
  assertLive: () => Promise<void>; commit: CommitGameAssetProduction;
}) {
  const { task } = options;
  must(task.assetHandoffProtocol === 'incremental-production-v1' && !task.assetHandoffRequirement &&
    task.role.id === 'assets' && task.role.kind === 'implementer' &&
    task.sourceBinding && task.goalBinding && task.runtimeAttempt,
  '缺少初始素材制作宿主协议');
  const root = task.writePaths.find(path => path.startsWith('handoffs/assets/') && path.endsWith('/'));
  must(root, '素材制作汇报没有授权目录');
  const path = root + 'production-' + task.runtimeAttempt.id + '.json';
  resourcePath(path);
  const seal = async (declared: Input, origin: GameAssetProductionRecord['report']['origin'], signal?: AbortSignal) => {
    await options.assertLive(); signal?.throwIfAborted();
    const before = await options.executor.file<EngineSnapshot>(options.root, false, 'fingerprint_project', {}, signal);
    must(before.files.find(file => file.path === task.sourceBinding!.contractPath)?.sha256 ===
      task.sourceBinding!.contractSha256, '冻结契约已变化');
    const contractText = await options.executor.file<string>(options.root, false, 'read_file',
      { path: task.sourceBinding!.contractPath }, signal);
    must(sha(contractText) === task.sourceBinding!.contractSha256, '冻结契约读取期间变化');
    const contract = JSON.parse(contractText), declarations = readGameAssetDeclarations(contract);
    must(declarations.status !== 'invalid', '冻结契约素材声明无效');
    const base = options.store.get<{ snapshot: EngineSnapshot }>('subagent-base', task.id, options.owner)?.snapshot;
    must(base && base.sha256 === task.baseSha256 && digest(base.files) === base.sha256 &&
      base.files.every(file => before.files.some(value => value.path === file.path)),
    '素材制作汇报缺少原始基线或删除了文件');
    const packs = await handedPacks(options, before, signal);
    const mediaBatches = await readGameMediaProductionBatches(options, before, base,
      new Set(packs.map(pack => pack.path)), signal);
    const claims = new Map(declared.slots.map(slot => [slot.slot, slot]));
    const slots = declarations.status === 'declared' ? declarations.slots : [];
    must(claims.size === declared.slots.length && declared.slots.every(claim =>
      slots.some(slot => slot.slot === claim.slot)), '制作汇报槽位重复或不在冻结契约内');
    const modules = modulePaths(contract);
    const reported: Slot[] = slots.map(slot => {
      const claim = claims.get(slot.slot) ?? { slot: slot.slot, status: 'unknown' as const,
        reason: '本轮未交接此槽位的制作方法或候选' };
      let candidateEvidence: Slot['candidateEvidence'];
      if (claim.status === 'candidate') {
        const visual = packs.some(pack => pack.path === claim.manifestPath &&
          pack.candidates.some(candidate => candidate.assetId === claim.assetId));
        const audio = mediaBatches.some(batch => batch.path === claim.manifestPath &&
            batch.materials.some(material => material.kind === 'audio' &&
              material.status === 'completed' && material.assetId === claim.assetId));
        must((visual && !/\.(?:wav|mp3|ogg|flac|m4a|aac)$/iu.test(slot.path)) ||
          (audio && !/\.(?:png|jpe?g|webp|gif|svg|mp4|webm|mov)$/iu.test(slot.path)),
        '槽位候选不在本任务已检查视觉交接或已完成音频回执批次内');
        candidateEvidence = audio ? 'audio-receipt-only' : 'checked-visual-handoff';
      }
      if (claim.status === 'implementation')
        must(modules.has(claim.modulePath) && before.files.some(file => file.path === claim.modulePath),
        '程序化制作方法需指向冻结契约声明且实际存在的模块，方法仍待Main验收');
      return { ...slot, ...claim, ...(candidateEvidence ? { candidateEvidence } : {}) };
    });
    const parent = options.store.get<Run>('run', task.parentRunId, options.owner);
    must(parent?.sessionId === task.sessionId && parent.projectId === task.projectId &&
      parent.goalId === task.goalBinding!.goalId && parent.referenceIds?.length,
    '素材制作汇报缺少原委派参考');
    const references = parent.referenceIds.map(id => {
      const reference = options.store.get<{ projectId: string; sha256: string; status: string }>(
        'reference-media', id, options.owner);
      must(reference?.projectId === task.projectId && reference.status === 'ready', '原委派参考不可用');
      return { id, sha256: reference.sha256 };
    });
    const status = origin === 'host_terminal_fallback' || declared.remaining.length ||
      mediaBatches.some(batch => batch.materials.some(material =>
        material.status !== 'completed' || material.remaining.length)) ||
      reported.some(slot => slot.status === 'pending' || slot.status === 'unknown') ? 'needs_parent' : 'for_review';
    const report: GameAssetProductionRecord['report'] = {
      protocol: 'game-asset-production-declaration-v1', origin,
      taskId: task.id, attemptId: task.runtimeAttempt!.id, goalBinding: task.goalBinding,
      contractSha256: task.sourceBinding!.contractSha256, baseSha256: task.baseSha256!,
      responsibility: task.role.responsibility ?? '', objective: task.objective, acceptance: task.acceptance,
      references, summary: declared.summary, remaining: declared.remaining, packs, mediaBatches, slots: reported,
      scopeReview: 'pending', status, requiredMainWork, grantsAcceptance: false,
    };
    const content = JSON.stringify(report, null, 2) + '\n';
    const afterRead = await options.executor.file<EngineSnapshot>(options.root, false, 'fingerprint_project', {}, signal);
    must(digest(before) === digest(afterRead), '制作汇报期间私有工程已变化');
    const previousFile = before.files.find(file => file.path === path);
    const baseFiles = new Map(base.files.map(file => [file.path, file.sha256]));
    const prospective = before.files.filter(file => file.path !== path && baseFiles.get(file.path) !== file.sha256);
    must(prospective.length + 1 <= 16 && prospective.every(file => covers(task, file.path)),
      '制作汇报超出原角色范围或16文件交付预算，未写入汇报文件');
    if (previousFile) {
      const previous = await options.executor.file<string>(options.root, false, 'read_file', { path }, signal);
      must(previous === content, '当前尝试已有不同制作汇报，未覆盖');
    } else {
      await options.assertLive(); signal?.throwIfAborted();
      await options.executor.file(options.root, true, 'write_file', { path, content, createOnly: true }, signal);
    }
    const current = await options.executor.file<EngineSnapshot>(options.root, false, 'fingerprint_project', {}, signal);
    const document = { path, sha256: sha(content), bytes: Buffer.byteLength(content) };
    must(current.files.find(file => file.path === path)?.sha256 === document.sha256 &&
      digest(current.files.filter(file => file.path !== path)) === digest(before.files.filter(file => file.path !== path)),
    '制作汇报文档写入期间工程已变化');
    const changed = current.files.filter(file => baseFiles.get(file.path) !== file.sha256);
    must(changed.length <= 16 && changed.every(file => covers(task, file.path)),
      '制作汇报超出原角色范围或16文件交付预算');
    const body = {
      version: 'game-asset-production-v1' as const, ownerId: options.owner,
      taskId: task.id, projectId: task.projectId, sessionId: task.sessionId, attemptId: task.runtimeAttempt!.id,
      taskBindingSha256: taskBinding(task), contractSha256: task.sourceBinding!.contractSha256,
      baseSha256: task.baseSha256!, sourceSha256: current.sha256,
      files: current.files.filter(file => covers(task, file.path)), document, report,
    };
    const sha256 = digest(body), id = digest([gameAssetProductionKind, options.owner, sha256]);
    const record = { id, sha256, ...body };
    const receipt: Receipt = { ref: id, sha256, sourceSha256: current.sha256,
      path, fileSha256: document.sha256, status, grantsAcceptance: false };
    await options.assertLive(); signal?.throwIfAborted();
    options.commit(record, receipt, current);
    readGameAssetProduction(options.store, options.owner, task, receipt);
    return { receipt, report };
  };
  const tool: AgentTool = {
    name: gameAssetProductionToolName, label: '交回本轮素材制作职责', executionMode: 'sequential',
    description: '交回本轮初始素材职责。已检查PNG及已完成视频仍用write_game_asset_handoff。音频及其他未检查素材用write_file新建独立批次manifest.json，格式为{version:"game-media-production-batch-v1",grantsAcceptance:false,materials:[{name,kind,jobId,status,source,assetId,sha256,remaining:[]}]}；kind为audio/image/video，audio来源seed-audio-generation-task，其他为ark-generation-task；从本任务原generate/get/wait回执复制准确身份和当前已观察状态，有sourceReferenceAssetId/sourceReferenceSha256时一并复制。无产物时省略assetId/sha256，未知任务只查原ID。媒体批次只是回执，不授予视觉QA。summary写实际进展，remaining保留未完成/未知任务及原媒体ID。slots按冻结契约slot声明：candidate指向已检查视觉批次或已完成音频批次的manifestPath及assetId；implementation指向冻结契约声明且实际存在的modulePath；pending/unknown写reason。未填及可选槽位均保留unknown。宿主封存各批原回执和职责并结束本轮worker；实际游戏、动作与完整音轨同步仍待Main验收。',
    parameters: Type.Object({
      summary: Type.String({ minLength: 1, maxLength: 800 }),
      remaining: Type.Array(Type.String({ minLength: 1, maxLength: 240 }), { maxItems: 8 }),
      slots: Type.Optional(Type.Array(Type.Union([
        Type.Object({ slot: Type.String({ minLength: 1, maxLength: 100 }), status: Type.Literal('candidate'),
          manifestPath: Type.String({ maxLength: 400 }), assetId: Type.String({ format: 'uuid' }) }, { additionalProperties: false }),
        Type.Object({ slot: Type.String({ minLength: 1, maxLength: 100 }), status: Type.Literal('implementation'),
          modulePath: Type.String({ maxLength: 400 }) }, { additionalProperties: false }),
        Type.Object({ slot: Type.String({ minLength: 1, maxLength: 100 }),
          status: Type.Union([Type.Literal('pending'), Type.Literal('unknown')]),
          reason: Type.String({ minLength: 1, maxLength: 240 }) }, { additionalProperties: false }),
      ]), { maxItems: 128 })),
    }, { additionalProperties: false }),
    execute: async (_id, raw, signal) => {
      try {
        const { receipt, report } = await seal(input.parse(raw), 'explicit_submission', signal);
        return { content: [{ type: 'text', text: JSON.stringify({
          submitted: true, ...receipt, packs: report.packs.map(({ path, sha256 }) => ({ path, sha256 })),
          mediaBatches: (report.mediaBatches ?? []).map(({ path, sha256, materials }) => ({
            path, sha256, materials: materials.map(({ jobId, assetId, kind, status }) => ({ jobId, assetId, kind, status })),
            verification: 'receipt-only',
          })),
          unresolvedSlots: report.slots.filter(slot => ['pending', 'unknown'].includes(slot.status)).map(slot => slot.slot),
          scopeReview: report.scopeReview, requiredMainWork, readyToYield: true,
        }) }], details: { assetProduction: receipt } };
      } catch (error) {
        signal?.throwIfAborted();
        return { content: [{ type: 'text', text: JSON.stringify({
          submitted: false, error: error instanceof Error ? error.message : '制作汇报未提交', grantsAcceptance: false,
        }) }], details: { failed: true } };
      }
    },
  };
  return {
    tool,
    /** A natural model stop is an incomplete declaration, not a forged tool
     * call or evidence that all production obligations were met. */
    fallback: (summary: string, signal?: AbortSignal) => seal({
      summary: summary.trim().slice(0, 800) || '本轮现有素材记录已保留。',
      remaining: ['本轮未显式提交完整制作汇报；冻结职责及未报告槽位仍需Main逐项核对。'],
      slots: [],
    }, 'host_terminal_fallback', signal),
  };
}
