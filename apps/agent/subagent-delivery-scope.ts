import { createHash } from 'node:crypto';
import { posix } from 'node:path';
import { z } from 'zod';
import {
  collaborationCapabilities,
  type SubAgentTask,
  type SubagentFileChange,
} from '../../packages/shared/collaboration.ts';
import type { SubagentExecutionMethod } from './subagent-no-delivery.ts';

export type SubagentDeliveryObligation =
  | 'source-files'
  | 'supporting-runtime-validation'
  | 'cloud-media'
  | 'runtime-media'
  | 'perception-report'
  | 'review-report'
  | 'test-report'
  | 'other';

/** Trusted host input only. A current plugin snapshot is insufficient to certify
 * a historical attempt: the tool scope must cover that task's whole execution.
 * requiredDeliverables must come from a frozen host delivery contract, never a
 * model's claim that it produced nothing. This object is not a model tool schema. */
export interface HostSubagentDeliveryScope {
  taskId: string;
  roleId: string;
  source: 'sealed-execution-method' | 'host-authorization';
  executionCoverage: 'whole-attempt';
  completeToolScope: true;
  sourceContractSha256: string;
  requiredDeliverables: readonly SubagentDeliveryObligation[];
  executionMethod: Readonly<SubagentExecutionMethod>;
}
export type SubagentDeliveryScopeReason =
  | 'invalid_task'
  | 'not_implementer'
  | 'legacy_delivery_scope_unknown'
  | 'media_or_perception_declared'
  | 'source_write_scope_unknown'
  | 'host_execution_scope_unverified'
  | 'host_scope_mismatch'
  | 'source_contract_mismatch'
  | 'non_source_delivery_required'
  | 'source_delivery_not_required'
  | 'media_or_perception_tool_authorized'
  | 'unknown_tool_delivery_scope'
  | 'tool_outside_declared_capabilities'
  | 'source_write_not_authorized'
  | 'source_implementation_only';
export interface SubagentDeliveryScopeClassification {
  version: 1;
  eligible: boolean;
  coverage: 'source-delta-only';
  cloudArtifacts: 'not-assessed';
  /** This helper implements no paid/cloud artifact or full-delivery ledger. */
  artifactLedgerComplete: false;
  reasonCode: SubagentDeliveryScopeReason;
  reason: string;
  /** Existing cancellation, live-role/lock, source SHA, payment and CAS fences
   * must still pass; eligibility is a scope classification, not settlement. */
  settlementAuthorized: false;
  taskId?: string;
  roleId?: string;
  proof?: {
    sha256: string;
    sourceContractSha256: string;
    authorizedToolsSha256: string;
    requiredDeliverables: SubagentDeliveryObligation[];
    source: HostSubagentDeliveryScope['source'];
  };
}

const id = z
  .string()
  .min(1)
  .max(256)
  .regex(/^[^\u0000-\u001f\u007f]+$/u);
const sha = z.string().regex(/^[a-f0-9]{64}$/u);
const capabilities = z.enum(collaborationCapabilities);
const obligation = z.enum([
  'source-files',
  'supporting-runtime-validation',
  'cloud-media',
  'runtime-media',
  'perception-report',
  'review-report',
  'test-report',
  'other',
]);
const paths = z.array(z.string().min(1).max(400)).max(32);
const taskSchema = z
  .object({
    id,
    role: z
      .object({
        id,
        kind: z.enum(['implementer', 'reviewer', 'tester']),
        writePaths: paths,
        capabilities: z.array(capabilities).min(1).max(collaborationCapabilities.length).optional(),
      })
      .strip(),
    writePaths: paths,
    sourceBinding: z
      .object({
        contractPath: z.literal('docs/game-contract.json'),
        contractSha256: sha,
        sourceSha256: sha,
      })
      .strict()
      .optional(),
  })
  .strip();
const hostSchema = z
  .object({
    taskId: id,
    roleId: id,
    source: z.enum(['sealed-execution-method', 'host-authorization']),
    executionCoverage: z.literal('whole-attempt'),
    completeToolScope: z.literal(true),
    sourceContractSha256: sha,
    requiredDeliverables: z.array(obligation).min(1).max(8),
    executionMethod: z
      .object({
        version: z.literal(1),
        projectSearchProtocol: z.literal('project-search-v1'),
        tools: z.array(id).min(1).max(256),
      })
      .strict(),
  })
  .strict();
const hash = (value: unknown) => createHash('sha256').update(JSON.stringify(value)).digest('hex');
const sourceWriters = new Set(['write_file', 'edit_file', 'delete_file']);
const sourceReaders = new Set([
  'list_files',
  'read_file',
  'search_project',
  'inspect_module_links',
  'inspect_godot_integration',
  'search_web_guidance',
  'read_web_guidance',
  'read_game_version',
  'inspect_project',
  'check_private_workspace',
  'asset_inventory',
  'read_skill_resource', 'search_capabilities',
  'read_tool_result',
  'read_subagent_memory',
  'read_subagent_task_context',
  'update_subagent_memory',
  'submit_subagent_source',
]);
// Installs only the host's pinned offline JS library, license and manifest.
// It is scoped project setup, and never substitutes for a real source writer.
const sourceSetup = new Set(['prepare_frontend_engine']);
// Actual game capability in collaboration-policy.ts is diagnostics/playtesting,
// not image/video generation. Diagnostic artifacts are outside this coverage.
const gameDiagnostics = new Set([
  'run_godot',
  'read_engine_log',
  'start_game_preview',
  'list_game_previews',
  'close_game_preview',
  'run_browser_playtest',
  'run_godot_playtest',
  'read_playtest_log',
]);
const mediaAndPerception = new Set([
  'generate_image',
  'generate_video',
  'generate_audio',
  'decompose_reference_image',
  'get_media_job',
  'wait_media_job',
  'import_generated_asset',
  'export_video_clip',
  'import_reference_frame',
  'prepare_game_asset',
  'inspect_game_asset_pixels',
  'list_references',
  'analyze_reference',
  'analyze_attachment',
  'export_reference_frame',
  'export_reference_foreground',
  'get_perception_result',
  'evaluate_game_visuals',
  'inspect_playtest_capture',
]);
function safePath(path: string) {
  if (path.startsWith('/') || /[\\*?\[\]{}\u0000-\u001f\u007f]/u.test(path)) return false;
  const parts = (path.endsWith('/') ? path.slice(0, -1) : path).split('/');
  return parts.every((part) => !!part && part !== '.' && part !== '..' && !part.startsWith('.'));
}
const covers = (rolePath: string, taskPath: string) =>
  rolePath === taskPath || (rolePath.endsWith('/') && taskPath.startsWith(rolePath));

/** Pure, conservative classification. It reads no reports or external state and
 * cannot conclude that cloud media, reviews, or diagnostic artifacts are empty.
 * No status/change-count/model prose can substitute for the trusted host scope. */
export function classifySubagentDeliveryScope(
  input: Pick<SubAgentTask, 'id' | 'role' | 'writePaths' | 'sourceBinding'>,
  host?: HostSubagentDeliveryScope,
): SubagentDeliveryScopeClassification {
  const parsed = taskSchema.safeParse(input);
  const result = (
    eligible: boolean,
    reasonCode: SubagentDeliveryScopeReason,
    reason: string,
  ): SubagentDeliveryScopeClassification => ({
    version: 1,
    eligible,
    coverage: 'source-delta-only',
    cloudArtifacts: 'not-assessed',
    artifactLedgerComplete: false,
    settlementAuthorized: false,
    reasonCode,
    reason,
    ...(parsed.success ? { taskId: parsed.data.id, roleId: parsed.data.role.id } : {}),
  });
  if (!parsed.success)
    return result(
      false,
      'invalid_task',
      '角色或源码写入范围无效，保留原任务与交付记录，需人工或主Agent核验。',
    );
  const task = parsed.data,
    role = task.role;
  if (role.kind !== 'implementer')
    return result(
      false,
      'not_implementer',
      '评审或测试可以没有源码变化；其报告和运行证据不在源码增量结算范围。',
    );
  if (!role.capabilities)
    return result(
      false,
      'legacy_delivery_scope_unknown',
      '旧任务缺少显式能力声明，无法证明只有源码交付；不得据此推断没有产物。',
    );
  if (role.capabilities.some((c) => ['image', 'video', 'audio', 'perception'].includes(c)))
    return result(
      false,
      'media_or_perception_declared',
      '原角色含素材或感知交付范围；插件后来停用或源码无变化，均不能证明其未交付媒体/分析。',
    );
  if (
    !role.capabilities.includes('project') ||
    !role.writePaths.length ||
    !task.writePaths.length ||
    ![...role.writePaths, ...task.writePaths].every(safePath) ||
    task.writePaths.some((path) => !role.writePaths.some((rolePath) => covers(rolePath, path)))
  )
    return result(
      false,
      'source_write_scope_unknown',
      '无法证明该实施任务有受限且获授权的源码交付路径。',
    );
  const authorized = hostSchema.safeParse(host);
  if (!authorized.success)
    return result(
      false,
      'host_execution_scope_unverified',
      '需要覆盖整个任务执行期的真实宿主授权/封存方法及冻结交付合同；当前声明或模型文字不足。',
    );
  const scope = authorized.data;
  if (scope.taskId !== task.id || scope.roleId !== role.id)
    return result(
      false,
      'host_scope_mismatch',
      '宿主方法不属于此任务与角色，不能复用其他角色的无媒体证明。',
    );
  if (task.sourceBinding && task.sourceBinding.contractSha256 !== scope.sourceContractSha256)
    return result(
      false,
      'source_contract_mismatch',
      '宿主交付合同SHA与任务冻结合同不同，先核对真实原件。',
    );
  if (
    scope.requiredDeliverables.some(
      (value) => !['source-files', 'supporting-runtime-validation'].includes(value),
    )
  )
    return result(
      false,
      'non_source_delivery_required',
      '该合同还要求媒体、运行产物、感知、评审或测试报告；仅源码无增量不能结算这些义务。',
    );
  if (!scope.requiredDeliverables.includes('source-files'))
    return result(
      false,
      'source_delivery_not_required',
      '任务没有明确源码文件交付义务，不能用源码增量作为全部交付判断。',
    );
  const tools = [...new Set(scope.executionMethod.tools)].sort();
  if (tools.some((tool) => mediaAndPerception.has(tool)))
    return result(
      false,
      'media_or_perception_tool_authorized',
      '实际执行方法含媒体/感知工具；源码增量不能覆盖其云端或非源码产物。',
    );
  if (
    tools.some(
      (tool) => !sourceWriters.has(tool) && !sourceReaders.has(tool) &&
        !sourceSetup.has(tool) && !gameDiagnostics.has(tool),
    )
  )
    return result(
      false,
      'unknown_tool_delivery_scope',
      '存在未审定或扩展工具，无法排除非源码交付；保留人工核验路径。',
    );
  if (tools.some((tool) => gameDiagnostics.has(tool)) && !role.capabilities.includes('game'))
    return result(
      false,
      'tool_outside_declared_capabilities',
      '实际方法的游戏执行权限超出原角色声明，不能视作已证明的源码专用任务。',
    );
  if (!tools.some((tool) => sourceWriters.has(tool)))
    return result(
      false,
      'source_write_not_authorized',
      '真实完整方法中没有源码写入工具；不能将读取/受限执行误判为源码实施后的零交付。',
    );
  const requiredDeliverables = [...new Set(scope.requiredDeliverables)].sort(),
    authorizedToolsSha256 = hash(tools),
    proofBody = {
      version: 1,
      taskId: task.id,
      roleId: role.id,
      roleKind: role.kind,
      capabilities: [...new Set(role.capabilities)].sort(),
      roleWritePaths: [...role.writePaths].sort(),
      writePaths: [...task.writePaths].sort(),
      source: scope.source,
      executionCoverage: scope.executionCoverage,
      sourceContractSha256: scope.sourceContractSha256,
      requiredDeliverables,
      authorizedToolsSha256,
    };
  return {
    ...result(
      true,
      'source_implementation_only',
      '仅适用于宿主证明的源码实施增量；支持性试玩不扩大此结算范围，不能推断云端素材、报告或诊断产物为空。',
    ),
    proof: {
      sha256: hash(proofBody),
      sourceContractSha256: scope.sourceContractSha256,
      authorizedToolsSha256,
      requiredDeliverables,
      source: scope.source,
    },
  };
}

/**
 * Normalize a project-relative path for scope matching. Backslashes and leading
 * `./` are folded; absolute paths, NUL bytes and any `..` escape are rejected.
 * Returns null when the path cannot safely stay inside the project root.
 * Trailing slashes are preserved by the caller via the raw input when needed.
 */
export function normalizeSubagentScopePath(raw: unknown): string | null {
  if (typeof raw !== 'string' || !raw.length || raw.includes('\0')) return null;
  const slash = raw.replaceAll('\\', '/');
  const hadTrailingSlash = slash.endsWith('/');
  const collapsed = posix.normalize(slash.replace(/\/+$/, '') || '.');
  if (
    collapsed === '.' ||
    collapsed === '..' ||
    collapsed.startsWith('../') ||
    collapsed.startsWith('/')
  )
    return null;
  return hadTrailingSlash ? `${collapsed}/` : collapsed;
}

/**
 * Strict writePaths authorization shared by write_file/edit_file/delete_file.
 * A scope entry matches the target when it is the exact file or a trailing-slash
 * directory prefix. Both sides are normalized so `./src/a.ts` and `src/a.ts`,
 * or `src\\a.ts` and `src/a.ts`, compare equal without allowing `..` escape.
 */
export function isPathAllowedByWritePaths(rawPath: unknown, writePaths: readonly string[]): boolean {
  const target = normalizeSubagentScopePath(rawPath);
  if (!target || target.endsWith('/') || target.split('/').some(part =>
    ['node_modules', '.venv', '.git'].includes(part.toLowerCase()))) return false;
  return writePaths.some((rawScope) => {
    const scope = normalizeSubagentScopePath(rawScope);
    if (!scope) return false;
    if (target === scope) return true;
    return scope.endsWith('/') && target.startsWith(scope);
  });
}

/**
 * Fold base-vs-final snapshot hashes into the authoritative net change set.
 *
 * This is the seal-time Net-Effect Folding boundary. Every path is classified
 * solely by its presence/hash in the immutable base and the final private
 * snapshot, so intermediate tool sequences cannot leak contradictory diffs:
 *
 *  - write(new) -> delete : absent in both base and final  => No-op (omitted).
 *    It must not become a text diff nor a delete record (apply would otherwise
 *    unlink a file that never existed in the main tree, or race a same-named
 *    file created concurrently).
 *  - edit(existing) -> delete : present in base, absent final => {after:null}.
 *  - delete(existing) -> write same name : present in both with a new hash =>
 *    a plain Modify/Replace; the path is removed from the delete list so apply
 *    never writes then unlinks it.
 */
export function foldSubagentNetChanges(
  base: ReadonlyMap<string, string>,
  current: ReadonlyMap<string, string>,
): SubagentFileChange[] {
  const paths = new Set<string>([...base.keys(), ...current.keys()]);
  return [...paths]
    .sort((a, b) => (a < b ? -1 : a > b ? 1 : 0))
    .flatMap((path) => {
      const before = base.get(path) ?? null;
      const after = current.get(path) ?? null;
      if (before === after) return [];
      return [{ path, before, after }];
    });
}

export type SubagentMutationEvent =
  | { kind: 'write' | 'edit'; path: string; sha256: string }
  | { kind: 'delete'; path: string };

/**
 * Operation-sequence view of {@link foldSubagentNetChanges}. Replays ordered
 * write/edit/delete events onto the base snapshot, then folds the resulting
 * final state. This makes the same net-effect guarantees testable directly
 * against the high-frequency attempt/cleanup sequences without depending on
 * snapshot plumbing.
 */
export function foldSubagentMutationEvents(
  base: ReadonlyMap<string, string>,
  events: readonly SubagentMutationEvent[],
): SubagentFileChange[] {
  const current = new Map(base);
  for (const event of events) {
    if (event.kind === 'delete') current.delete(event.path);
    else if (typeof event.sha256 === 'string') current.set(event.path, event.sha256);
  }
  return foldSubagentNetChanges(base, current);
}

/** Net changes that delete a pre-existing base file. */
export function selectDeletedSubagentChanges(
  changes: readonly SubagentFileChange[],
): Array<{ path: string; expectedBaseSha256: string }> {
  return changes.flatMap((change) =>
    change.after === null && typeof change.before === 'string'
      ? [{ path: change.path, expectedBaseSha256: change.before }]
      : [],
  );
}

/**
 * Physical line count for a deleted file's recovered text. Counts a trailing
 * newline as terminating the last line (so `"a\n"` is 1 line, `""` is 0).
 */
export function countSubagentFileLines(content: string): number {
  if (!content) return 0;
  const newlines = (content.match(/\n/g) ?? []).length;
  return newlines + (content.endsWith('\n') ? 0 : 1);
}
