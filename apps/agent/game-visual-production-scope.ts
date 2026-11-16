import { createHash } from 'node:crypto';
import { z } from 'zod';
import type { SubAgentTask } from '../../packages/shared/collaboration.ts';
import { normalizeReadPath } from './read-coverage.ts';

const sha = z.string().regex(/^[a-f0-9]{64}$/u);
const schema = z.object({
  version: z.literal(1),
  coverage: z.literal('initial_selected_reference_visuals'),
  roleId: z.literal('assets'),
  contractSha256: sha,
  sourceSha256: sha,
  references: z.array(z.object({ id: z.uuid(), sha256: sha }).strict()).min(1).max(16),
  writePaths: z.array(z.string().min(1)).min(1).max(128),
}).strict();
export type GameVisualProductionScope = z.infer<typeof schema> & { sha256: string };
const digest = (value: unknown) =>
  createHash('sha256').update(JSON.stringify(value)).digest('hex');

/** Only the initial host-created, reference-wide art delegation owns this
 * scope. A later single-asset repair/motion task must never inherit it. */
export function freezeGameVisualProductionScope(
  input: Omit<GameVisualProductionScope, 'version' | 'coverage' | 'roleId' | 'sha256'>,
): GameVisualProductionScope {
  const value = schema.parse({
    version: 1, coverage: 'initial_selected_reference_visuals', roleId: 'assets',
    contractSha256: input.contractSha256, sourceSha256: input.sourceSha256,
    references: [...input.references].sort((a, b) => a.id.localeCompare(b.id)),
    writePaths: [...new Set(input.writePaths)].sort(),
  });
  if (new Set(value.references.map(row => row.id)).size !== value.references.length)
    throw Error('素材制作职责参考重复');
  for (const path of value.writePaths) {
    const suffix = path.endsWith('/') ? '/' : '';
    if (normalizeReadPath(suffix ? path.slice(0, -1) : path) + suffix !== path)
      throw Error('素材制作职责路径无效');
  }
  return { ...value, sha256: digest(value) };
}

export function verifyGameVisualProductionScope(scope: GameVisualProductionScope) {
  try { return freezeGameVisualProductionScope(scope).sha256 === scope.sha256; }
  catch { return false; }
}

/** Match actual reference anchor IDs, not names or model-written subject
 * descriptions. Audio, polling, intake, preparation and gameplay stay free. */
export function gameVisualProductionAnchors(call: { name: string; arguments: unknown }) {
  if (!['generate_image', 'generate_video', 'decompose_reference_image'].includes(call.name))
    return [];
  const args = call.arguments as Record<string, unknown> | null;
  if (!args || typeof args !== 'object') return [];
  return [...new Set([
    args.referenceAssetId,
    ...(call.name === 'generate_image' && Array.isArray(args.additionalReferenceAssetIds)
      ? args.additionalReferenceAssetIds : []),
    ...(call.name === 'generate_video' ? [args.lastFrameAssetId] : []),
  ].filter((id): id is string => typeof id === 'string' && z.uuid().safeParse(id).success))];
}

export function gameVisualProductionTask(
  scope: GameVisualProductionScope,
  task: SubAgentTask,
) {
  return verifyGameVisualProductionScope(scope) &&
    ['queued', 'running'].includes(task.status) &&
    !task.cancellation && !task.assetHandoffRequirement &&
    task.role.id === scope.roleId &&
    task.sourceBinding?.contractSha256 === scope.contractSha256 &&
    task.sourceBinding.sourceSha256 === scope.sourceSha256 &&
    JSON.stringify([...task.writePaths].sort()) === JSON.stringify(scope.writePaths);
}

export function gameVisualProductionSummary(scope: GameVisualProductionScope) {
  return {
    protocol: 'game-visual-production-scope-v1',
    appliesWhile: 'initial_asset_task_queued_or_running',
    references: scope.references,
    contractSha256: scope.contractSha256,
    sha256: scope.sha256,
    instruction:
      '这些原片来源的视觉素材由初始assets角色制作。该任务正常排队或运行时，Main继续冻结契约中的入口、玩法、渲染与声音接线，不再并行提交同来源的图片、拆层或视频候选。用get_subagent_result核对交付，用原jobId查询已提交媒体；导入、加工与真实试玩仍由Main完成。先核对实际失败或交付差距，再安排接管或修订，不能为解锁取消健康任务。此范围不覆盖其他参考、独立素材任务或之后的局部返工。',
  };
}
