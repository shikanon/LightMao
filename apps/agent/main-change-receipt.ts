import { createHash } from 'node:crypto';
import { isAbsolute, resolve } from 'node:path';
import { projectDeliveryPath } from './delivery-files.ts';
import type { Store } from '../../packages/shared/store.ts';
import type { AgentGoal, Project, Run, ToolDetail } from '../../packages/shared/types.ts';
import type { GoalCheckpoint } from '../../packages/shared/long-horizon.ts';
import { safeDiagnosticText } from '../../packages/shared/provider-error.ts';
import { maxProjectTextBytes } from './sandbox.ts';

export const MAIN_CHANGE_RECEIPT_LIMITS = {
  chars: 6000, replacementChars: 1200, recentRuns: 10, toolsPerRun: 24,
} as const;
export interface MainChangeReceiptScope {
  ownerId: string;
  projectId: string;
  sessionId: string;
  runId: string;
  goalId: string;
  signal?: AbortSignal;
}
interface Fragment {
  sha256: string;
  chars: number;
  bytes: number;
  exactText?: string;
  textOmitted?: 'over_300_chars' | 'sensitive';
}
export interface MainChangeOperation {
  tool:
    | 'edit_file'
    | 'write_file'
    | 'import_generated_asset'
    | 'export_video_clip'
    | 'import_music'
    | 'import_reference_frame'
    | 'prepare_game_asset'
    | 'apply_subagent_changes';
  archiveRef: string;
  payloadSha256: string;
  at: string;
  path: string;
  bytes?: number;
  sha256?: string;
  previousSha256?: string;
  mergedFile?: {
    taskId: string;
    checkpointId: string;
    beforeSha256: string | null;
    afterSha256: string | null;
    totalFiles: number;
  };
  old?: Fragment;
  new?: Fragment;
  replacement?: {
    scope: 'complete-replacement-fragments';
    oldText: string;
    newText: string;
  };
  jobId?: string;
  assetId?: string;
  manifestSha256?: string;
  sourceAssetSha256?: string;
  committedFileCount?: number;
  technicalPassed?: boolean;
  animationFrameCount?: number;
  frameSize?: { width: number; height: number };
  fps?: number;
  qaIssueCounts?: Record<string, number>;
  sourceKind?: 'model-generated' | 'model-generated-layer' | 'original-video-frame' | 'video-clip' | 'official-music';
  originalReference?: boolean;
  layerZIndex?: number;
  reference?: {
    referenceId: string;
    frameId: string;
    sourceSha256: string;
    frameSha256: string;
    seconds: number;
    resolution: 'sample' | 'native';
    outputSha256: string;
    crop: { x: number; y: number; width: number; height: number } | null;
  };
}
interface ChangeBatch {
  runId: string;
  sourceVersion?: string;
  validity: 'recorded_only' | 'historical_not_current';
  operations: MainChangeOperation[];
}
export interface MainChangeReceipt {
  protocol: 'main-change-receipt-v1';
  status: 'available' | 'unavailable';
  reason?: 'scope_unavailable';
  binding?: { goalId: string; contractHash: string; projectId: string; sessionId: string };
  current?: ChangeBatch;
  recent: ChangeBatch[];
  omitted: number;
  damaged: number;
  unknown: number;
  failed: number;
  excludedRuns: number;
  olderRunsOmitted: number;
  diagnosticOnly: true;
  grantsAcceptance: false;
}
const hash = (text: string) => createHash('sha256').update(text).digest('hex');
const digest = (value: unknown) => hash(JSON.stringify(value));
const sha = (value: unknown): value is string =>
  typeof value === 'string' && /^[a-f0-9]{64}$/u.test(value);
const object = (value: unknown): Record<string, unknown> | undefined =>
  value !== null && typeof value === 'object' && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : undefined;
const integer = (value: unknown): value is number =>
  Number.isSafeInteger(value) && (value as number) >= 0;
const stamp = (value: unknown): value is string =>
  typeof value === 'string' && Number.isFinite(Date.parse(value));
const identifier = (value: unknown): value is string =>
  typeof value === 'string' && /^[\w.-]{1,180}$/u.test(value);
const uuid = (value: unknown): value is string =>
  typeof value === 'string' && /^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/iu.test(value);
const sensitivePath = (value: string) =>
  /(?:^|\/)(?:\.env(?:\.|$)|credentials?(?:\.|\/|$)|secrets?(?:\.|\/|$)|password(?:\.|$)|id_(?:rsa|ed25519)(?:\.|$))/iu.test(
    value,
  );
function path(value: unknown, secrets: readonly string[]): value is string {
  return (
    typeof value === 'string' &&
    value.length > 0 &&
    value.length <= 400 &&
    !/[\\\u0000-\u001f\u007f]/u.test(value) &&
    value.split('/').every((part) => part && part !== '.' && part !== '..') &&
    !sensitivePath(value) &&
    safeDiagnosticText(value, 1200, secrets) === value
  );
}
function sealed(value: Record<string, unknown>) {
  const { sha256, ...body } = value;
  return sha(sha256) && digest(body) === sha256;
}
function fragment(value: string, secrets: readonly string[]): Fragment {
  const result: Fragment = {
    sha256: hash(value),
    chars: value.length,
    bytes: Buffer.byteLength(value),
  };
  if (value.length > 300) result.textOmitted = 'over_300_chars';
  else if (
    (value.trim() && safeDiagnosticText(value, 1200, secrets) !== value.trim()) ||
    /-----BEGIN [A-Z ]*PRIVATE KEY-----/u.test(value)
  )
    result.textOmitted = 'sensitive';
  else result.exactText = value;
  return result;
}
function replacement(oldText: string, newText: string, secrets: readonly string[]) {
  if (oldText.length <= 300 && newText.length <= 300) return;
  const pair = { scope: 'complete-replacement-fragments' as const, oldText, newText };
  // Never split a replacement or leak the safe half of a sensitive pair.
  if (JSON.stringify(pair).length > MAIN_CHANGE_RECEIPT_LIMITS.replacementChars ||
    [oldText, newText].some((text) =>
      (text.trim() && safeDiagnosticText(text, 1200, secrets) !== text.trim()) ||
      /-----BEGIN [A-Z ]*PRIVATE KEY-----/u.test(text))) return;
  return pair;
}
function mergedOperations(
  store: Store,
  goal: AgentGoal,
  detail: ToolDetail,
  raw: Record<string, unknown>,
  secrets: readonly string[],
): MainChangeOperation[] | undefined {
  const args = object(raw.arguments), result = object(raw.result),
    metadata = object(result?.details), content = result?.content;
  if (!args || !result || result.isError || metadata?.failed ||
    metadata?.outcome === 'unknown' || !Array.isArray(content) || content.length !== 1 ||
    object(content[0])?.type !== 'text' || typeof object(content[0])?.text !== 'string') return;
  const value = object(JSON.parse(object(content[0])!.text as string));
  if (!value || value.status !== 'merged' || !uuid(args.taskId) || value.id !== args.taskId ||
    value.agentId !== args.taskId || value.projectId !== detail.projectId ||
    value.sessionId !== detail.sessionId || value.verifiedRunId !== detail.runId ||
    object(value.goalBinding)?.goalId !== goal.id ||
    object(value.goalBinding)?.contractHash !== goal.contractHash ||
    !uuid(value.checkpointId) || !stamp(value.verifiedAt) ||
    Date.parse(value.verifiedAt) > Date.parse(detail.at) ||
    !sha(value.verifiedProjectSha256) || !Array.isArray(value.changes) ||
    !value.changes.length || value.changes.length > 256) return;
  const checkpoint = store.get<Record<string, unknown>>(
    'shared-checkpoint', value.checkpointId, detail.ownerId,
  );
  if (!checkpoint || checkpoint.id !== value.checkpointId ||
    checkpoint.ownerId !== detail.ownerId || checkpoint.projectId !== detail.projectId ||
    checkpoint.taskId !== args.taskId || checkpoint.status !== 'applied' ||
    !stamp(checkpoint.createdAt) || !stamp(checkpoint.updatedAt) ||
    Date.parse(checkpoint.createdAt) < Date.parse(value.verifiedAt) ||
    Date.parse(checkpoint.updatedAt) < Date.parse(checkpoint.createdAt) ||
    Date.parse(checkpoint.updatedAt) > Date.parse(detail.at) ||
    !Array.isArray(checkpoint.files) || checkpoint.files.length !== value.changes.length) return;
  const changes = value.changes.map(object), files = checkpoint.files.map(object);
  if (changes.some((change) => !change || !path(change.path, secrets) ||
    (change.before !== null && !sha(change.before)) ||
    (change.after !== null && !sha(change.after))) ||
    new Set(changes.map((change) => change!.path)).size !== changes.length ||
    files.some((file) => !file || !path(file.path, secrets)) ||
    new Set(files.map((file) => file!.path)).size !== files.length) return;
  const operations: MainChangeOperation[] = [];
  for (const change of changes) {
    const file = files.find((file) => file!.path === change!.path);
    // The rollback checkpoint attests precisely what the successful CAS wrote.
    // Validate its old bytes without ever projecting those bytes or child prose.
    if (!file || file.beforeSha256 !== change!.before || file.afterSha256 !== change!.after ||
      (change!.before === null ? file.before !== null
        : typeof file.before !== 'string' || hash(file.before) !== change!.before)) return;
    const deleted = change!.after === null;
    operations.push({
      tool: 'apply_subagent_changes', archiveRef: detail.id, payloadSha256: detail.sha256,
      at: detail.at, path: change!.path as string,
      // Deletes have no post-image sha; record the pre-image for audit instead.
      ...(deleted
        ? { previousSha256: change!.before as string }
        : { sha256: change!.after as string }),
      mergedFile: {
        taskId: args.taskId, checkpointId: value.checkpointId,
        beforeSha256: change!.before as string | null, afterSha256: change!.after as string | null,
        totalFiles: changes.length,
      },
    });
  }
  return operations;
}
function operation(
  detail: ToolDetail,
  raw: Record<string, unknown>,
  secrets: readonly string[],
  projectRoot: string,
): MainChangeOperation | undefined {
  const args = object(raw.arguments),
    result = object(raw.result),
    metadata = object(result?.details);
  if (!args || !result || !Array.isArray(result.content)) return;
  if (metadata?.failed || metadata?.outcome === 'unknown' || result.isError) return;
  if (
    result.content.length !== 1 ||
    object(result.content[0])?.type !== 'text' ||
    typeof object(result.content[0])?.text !== 'string'
  )
    return;
  const value = object(JSON.parse((result.content[0] as { text: string }).text));
  if (
    !value ||
    value.error ||
    value.notStarted === true ||
    ['unknown', 'failed', 'not_started'].includes(String(value.outcome)) ||
    ['unknown', 'failed', 'interrupted'].includes(String(value.status))
  )
    return;
  const name = detail.name as MainChangeOperation['tool'];
  const base = { tool: name, archiveRef: detail.id, payloadSha256: detail.sha256, at: detail.at };
  if (name === 'prepare_game_asset') {
    if (args.mode === 'three-runtime') {
      if (value.protocol !== 'lightmao-three-atlas-v1' ||
          !path(args.sourcePath, secrets) || value.manifestPath !== args.sourcePath ||
          !path(args.outputDir, secrets) || value.path !== args.outputDir + '/three-atlas.mjs' ||
          !path(value.path, secrets) || !sha(value.sha256) ||
          value.manifestSha256 !== args.expectedSourceSha256 || !sha(value.manifestSha256) ||
          !integer(value.bytes) || value.bytes <= 0 || value.grantsAcceptance !== false)
        return;
      return { ...base, path: value.path, bytes: value.bytes, sha256: value.sha256,
        sourceAssetSha256: value.manifestSha256 };
    }
    if (args.mode === 'web-audio-runtime') {
      if (
        value.protocol !== 'lightmao-web-audio-v1' ||
        !path(args.outputDir, secrets) || value.path !== args.outputDir + '/web-audio.mjs' ||
        !path(value.path, secrets) || !sha(value.sha256) ||
        !integer(value.bytes) || value.bytes <= 0
      ) return;
      return { ...base, path: value.path, bytes: value.bytes, sha256: value.sha256 };
    }
    if (args.mode === 'event-audio') {
      if (
        !path(args.sourcePath, secrets) || value.sourcePath !== args.sourcePath ||
        !path(args.outputDir, secrets) || value.path !== args.outputDir + '/event.wav' ||
        !path(value.path, secrets) || !sha(value.sha256) ||
        !sha(value.sourceSha256) || value.sourceSha256 !== args.expectedSourceSha256 ||
        !integer(value.bytes) || value.bytes <= 44
      ) return;
      return { ...base, path: value.path, bytes: value.bytes, sha256: value.sha256, sourceAssetSha256: value.sourceSha256 };
    }
    if (
      !path(args.sourcePath, secrets) ||
      !path(args.outputDir, secrets) ||
      value.manifestPath !== args.outputDir + '/manifest.json' ||
      !path(value.manifestPath, secrets) ||
      !sha(value.manifestSha256) ||
      !sha(value.sourceSha256) ||
      typeof value.technicalPassed !== 'boolean' ||
      !Array.isArray(value.committedFiles)
    )
      return;
    const files = value.committedFiles.map(object);
    if (
      !files.length ||
      files.some(
        (f) =>
          !f ||
          !path(f.path, secrets) ||
          !f.path.startsWith(args.outputDir + '/') ||
          !sha(f.sha256) ||
          !integer(f.bytes),
      ) ||
      new Set(files.map((f) => f!.path)).size !== files.length ||
      !files.some((f) => f!.path === value.manifestPath && f!.sha256 === value.manifestSha256)
    )
      return;
    return {
      ...base,
      path: value.manifestPath,
      manifestSha256: value.manifestSha256,
      sourceAssetSha256: value.sourceSha256,
      committedFileCount: files.length,
      technicalPassed: value.technicalPassed,
      ...(integer(value.frameCount) && value.frameCount > 0 && value.frameCount < files.length
        ? {
            animationFrameCount: value.frameCount,
            qaIssueCounts: Object.fromEntries(
              ['emptyFrames', 'edgeTouchFrames', 'clippedFrames', 'opaqueFrames'].flatMap(
                (name) => {
                  const indices = object(value.qaSummary)?.[name];
                  return Array.isArray(indices) &&
                    indices.every((i) => integer(i) && i < (value.frameCount as number))
                    ? [[name, new Set(indices).size]]
                    : [];
                },
              ),
            ),
          }
        : {}),
      ...(object(value.frameSize) &&
      ['width', 'height'].every(
        (k) =>
          integer(object(value.frameSize)![k]) &&
          (object(value.frameSize)![k] as number) > 0 &&
          (object(value.frameSize)![k] as number) <= 4096,
      )
        ? {
            frameSize: {
              width: object(value.frameSize)!.width as number,
              height: object(value.frameSize)!.height as number,
            },
          }
        : {}),
      ...(typeof value.fps === 'number' &&
      Number.isFinite(value.fps) &&
      value.fps > 0 &&
      value.fps <= 120
        ? { fps: value.fps }
        : {}),
    };
  }
  // The archive preserves the original absolute tool argument. The project
  // worker returns its root-relative name. Match both against this project's
  // root only; external files and noncanonical aliases are not project writes.
  if ((name === 'write_file' || name === 'edit_file') && typeof args.path === 'string' &&
      isAbsolute(args.path)) {
    if (!isAbsolute(projectRoot) || resolve(args.path) !== args.path) return;
    const local = projectDeliveryPath(projectRoot, args.path);
    if (!local || (value.path !== local && value.path !== args.path)) return;
    args.path = local;
    value.path = local;
  }
  if (!path(args.path, secrets) || value.path !== args.path || !integer(value.bytes)) return;
  if (name === 'import_music') {
    if (value.sourceKind !== 'official-music' || !sha(value.sha256) ||
        args.sha256 !== value.sha256 || !identifier(args.id) || args.id !== value.id) return;
    return { ...base, path: args.path, bytes: value.bytes, sha256: value.sha256,
      sourceKind: 'official-music', sourceAssetSha256: value.sha256 };
  }
  if (name === 'export_video_clip') {
    const source = object(value.provenance);
    if (!source || !sha(args.sourceId) || source.sourceId !== args.sourceId ||
        !sha(source.sha256) || !sha(value.sha256) || value.muted !== true ||
        typeof args.startSeconds !== 'number' || typeof args.endSeconds !== 'number' ||
        args.startSeconds < 0 || args.endSeconds <= args.startSeconds ||
        value.startSeconds !== args.startSeconds || value.endSeconds !== args.endSeconds) return;
    return {
      ...base, path: args.path, bytes: value.bytes, sha256: value.sha256,
      sourceKind: 'video-clip', sourceAssetSha256: source.sha256,
    };
  }
  if (name === 'import_reference_frame') {
    const reference = object(value.reference),
      crop = object(reference?.crop);
    if (
      !reference ||
      reference.kind !== 'original-video-frame' ||
      reference.generated !== false ||
      !uuid(args.referenceId) ||
      reference.referenceId !== args.referenceId ||
      !identifier(args.frameId) ||
      reference.frameId !== args.frameId ||
      !sha(value.sha256) ||
      reference.outputSha256 !== value.sha256 ||
      !sha(reference.sourceSha256) ||
      !sha(reference.frameSha256) ||
      reference.resolution !== (args.resolution ?? 'native') ||
      !['sample', 'native'].includes(String(reference.resolution)) ||
      typeof reference.seconds !== 'number' ||
      !Number.isFinite(reference.seconds) ||
      reference.seconds < 0 ||
      (reference.crop !== null &&
        (!crop ||
          !['x', 'y', 'width', 'height'].every((key) => integer(crop[key])) ||
          (crop.width as number) < 1 ||
          (crop.height as number) < 1)) ||
      digest(reference.crop) !== digest(args.crop ?? null)
    )
      return;
    return {
      ...base,
      path: args.path,
      bytes: value.bytes,
      sha256: value.sha256,
      sourceKind: 'original-video-frame',
      originalReference: true,
      reference: {
        referenceId: args.referenceId,
        frameId: args.frameId,
        sourceSha256: reference.sourceSha256,
        frameSha256: reference.frameSha256,
        seconds: reference.seconds,
        resolution: reference.resolution as 'sample' | 'native',
        outputSha256: value.sha256,
        crop:
          reference.crop === null
            ? null
            : {
                x: crop!.x as number,
                y: crop!.y as number,
                width: crop!.width as number,
                height: crop!.height as number,
              },
      },
    };
  }
  if (name === 'edit_file') {
    if (
      typeof args.oldText !== 'string' ||
      !args.oldText.length ||
      args.oldText.length > 8000 ||
      typeof args.newText !== 'string' ||
      args.newText.length > 32000 ||
      !sha(value.previousSha256) ||
      !sha(value.sha256) ||
      (args.expectedSha256 !== undefined && args.expectedSha256 !== value.previousSha256)
    )
      return;
    return {
      ...base,
      path: args.path,
      previousSha256: value.previousSha256,
      sha256: value.sha256,
      old: fragment(args.oldText, secrets),
      new: fragment(args.newText, secrets),
      replacement: replacement(args.oldText, args.newText, secrets),
    };
  }
  if (name === 'write_file') {
    if (typeof args.content !== 'string') return;
    const bytes = Buffer.byteLength(args.content);
    if (
      bytes > maxProjectTextBytes ||
      bytes !== value.bytes ||
      (value.sha256 !== undefined && value.sha256 !== hash(args.content))
    )
      return;
    return { ...base, path: args.path, bytes: value.bytes, sha256: hash(args.content) };
  }
  if (
    name === 'import_generated_asset' &&
    uuid(args.jobId) &&
    args.jobId === value.jobId &&
    uuid(value.assetId) &&
    sha(value.sha256)
  )
    return {
      ...base,
      path: args.path,
      bytes: value.bytes,
      sha256: value.sha256,
      jobId: args.jobId,
      assetId: value.assetId,
      sourceKind:
        integer(args.layerZIndex) &&
        args.layerZIndex <= 16 &&
        object(value.layer)?.zIndex === args.layerZIndex
          ? 'model-generated-layer'
          : 'model-generated',
      originalReference: false,
      ...(integer(args.layerZIndex) &&
      args.layerZIndex <= 16 &&
      object(value.layer)?.zIndex === args.layerZIndex
        ? { layerZIndex: args.layerZIndex }
        : {}),
    };
}

/** Read-only host projection, not model-configurable, source verification,
 * acceptance or a plan-step classifier. Raw history and archives stay intact. */
export function readMainChangeReceipt(
  store: Store,
  scope: MainChangeReceiptScope,
  secrets: readonly string[] = [],
): MainChangeReceipt {
  const receipt: MainChangeReceipt = {
    protocol: 'main-change-receipt-v1',
    status: 'unavailable',
    reason: 'scope_unavailable',
    recent: [],
    omitted: 0,
    damaged: 0,
    unknown: 0,
    failed: 0,
    excludedRuns: 0,
    olderRunsOmitted: 0,
    diagnosticOnly: true,
    grantsAcceptance: false,
  };
  scope.signal?.throwIfAborted();
  if (
    ![scope.ownerId, scope.projectId, scope.sessionId, scope.runId, scope.goalId].every(identifier)
  )
    return receipt;
  const goal = store.get<AgentGoal>('agent-goal', scope.goalId, scope.ownerId),
    project = store.get<Project & { internalTaskId?: string }>(
      'project',
      scope.projectId,
      scope.ownerId,
    ),
    current = store.get<Run>('run', scope.runId, scope.ownerId);
  if (
    !goal ||
    goal.id !== scope.goalId ||
    goal.projectId !== scope.projectId ||
    goal.sessionId !== scope.sessionId ||
    goal.currentRunId !== scope.runId ||
    !['active', 'reviewing'].includes(goal.status) ||
    !sha(goal.contractHash) ||
    !project ||
    project.id !== scope.projectId ||
    project.status === 'archived' ||
    project.access === 'revoked' ||
    project.internalTaskId ||
    !current ||
    current.id !== scope.runId ||
    current.status !== 'running'
  )
    return receipt;
  const contract = store.get<Record<string, unknown>>(
    'goal-contract',
    `${goal.id}:v${goal.contractVersion || 1}`,
    scope.ownerId,
  );
  if (
    !contract ||
    !sealed(contract) ||
    contract.sha256 !== goal.contractHash ||
    contract.goalId !== goal.id ||
    contract.projectId !== scope.projectId ||
    contract.sessionId !== scope.sessionId ||
    contract.objective !== goal.objective
  )
    return receipt;
  const bound = (run: Run) => {
    if (
      run.projectId !== scope.projectId ||
      run.sessionId !== scope.sessionId ||
      run.goalId !== goal.id ||
      run.workMode !== 'goal' ||
      run.taskId ||
      !stamp(run.startedAt)
    )
      return;
    const checkpoints = store.db
      .prepare(
        "SELECT data FROM records WHERE kind='goal-checkpoint' AND owner=? AND json_extract(data,'$.runId')=? ORDER BY rowid",
      )
      .all(scope.ownerId, run.id)
      .map((row) => JSON.parse(row.data as string) as GoalCheckpoint);
    if (
      !checkpoints.length ||
      checkpoints.some(
        (c) =>
          c.goalId !== goal.id ||
          c.projectId !== scope.projectId ||
          c.sessionId !== scope.sessionId ||
          c.contractHash !== goal.contractHash ||
          !sealed(c as unknown as Record<string, unknown>),
      )
    )
      return;
    return checkpoints.at(-1)!;
  };
  const first = bound(current);
  if (!first) return receipt;
  receipt.status = 'available';
  delete receipt.reason;
  receipt.binding = {
    goalId: goal.id,
    contractHash: goal.contractHash,
    projectId: scope.projectId,
    sessionId: scope.sessionId,
  };
  const totalHistory = store.db
    .prepare(
      "SELECT COUNT(*) n FROM records WHERE kind='run' AND owner=? AND json_extract(data,'$.projectId')=? AND json_extract(data,'$.sessionId')=? AND json_extract(data,'$.goalId')=? AND id<>? AND json_extract(data,'$.status') IN ('completed','failed','interrupted','cancelled')",
    )
    .get(scope.ownerId, scope.projectId, scope.sessionId, scope.goalId, scope.runId) as {
    n: number;
  };
  receipt.olderRunsOmitted = Math.max(0, totalHistory.n - MAIN_CHANGE_RECEIPT_LIMITS.recentRuns);
  const history = store.db
    .prepare(
      "SELECT data FROM records WHERE kind='run' AND owner=? AND json_extract(data,'$.projectId')=? AND json_extract(data,'$.sessionId')=? AND json_extract(data,'$.goalId')=? AND id<>? AND json_extract(data,'$.status') IN ('completed','failed','interrupted','cancelled') ORDER BY json_extract(data,'$.startedAt') DESC LIMIT ?",
    )
    .all(
      scope.ownerId,
      scope.projectId,
      scope.sessionId,
      scope.goalId,
      scope.runId,
      MAIN_CHANGE_RECEIPT_LIMITS.recentRuns,
    )
    .map((row) => JSON.parse(row.data as string) as Run);
  for (const run of [current, ...history]) {
    scope.signal?.throwIfAborted();
    const checkpoint = run.id === current.id ? first : stamp(run.endedAt) && bound(run);
    if (!checkpoint) {
      receipt.excludedRuns++;
      continue;
    }
    const batch: ChangeBatch = {
      runId: run.id,
      ...(sha(checkpoint.runtime.sourceVersion)
        ? { sourceVersion: checkpoint.runtime.sourceVersion }
        : {}),
      validity: run.id === current.id ? 'recorded_only' : 'historical_not_current',
      operations: [],
    };
    if (run.id === current.id) receipt.current = batch;
    const rows = store.db
      .prepare(
        "SELECT data FROM records WHERE kind='tool-detail' AND owner=? AND json_extract(data,'$.runId')=? AND json_extract(data,'$.name') IN ('edit_file','write_file','import_generated_asset','import_music','export_video_clip','import_reference_frame','prepare_game_asset','apply_subagent_changes') ORDER BY json_extract(data,'$.at') DESC",
      )
      .all(scope.ownerId, run.id);
    receipt.omitted += Math.max(0, rows.length - MAIN_CHANGE_RECEIPT_LIMITS.toolsPerRun);
    for (const row of rows.slice(0, MAIN_CHANGE_RECEIPT_LIMITS.toolsPerRun).reverse()) {
      scope.signal?.throwIfAborted();
      try {
        const d = JSON.parse(row.data as string) as ToolDetail,
          payload = store.get<{ id: string; text: string }>('tool-payload', d.id, scope.ownerId);
        if (
          d.version !== 1 ||
          d.ownerId !== scope.ownerId ||
          d.projectId !== scope.projectId ||
          d.sessionId !== scope.sessionId ||
          d.runId !== run.id ||
          !identifier(d.toolCallId) ||
          d.id !== hash(`${scope.projectId}\0${run.id}\0${d.toolCallId}`) ||
          !stamp(d.at) ||
          Date.parse(d.at) < Date.parse(run.startedAt) ||
          (run.endedAt && Date.parse(d.at) > Date.parse(run.endedAt)) ||
          !payload ||
          payload.id !== d.id ||
          typeof payload.text !== 'string' ||
          payload.text.length !== d.payloadChars ||
          hash(payload.text) !== d.sha256
        )
          throw Error('archive binding');
        const raw = object(JSON.parse(payload.text));
        if (!raw) throw Error('outcome binding');
        const metadata = object(object(raw.result)?.details);
        if (d.state === 'running' || d.state === 'unknown' || metadata?.outcome === 'unknown') {
          receipt.unknown++;
          continue;
        }
        if (raw.isError !== d.isError) throw Error('outcome binding');
        if (
          d.state !== 'completed' ||
          d.isError ||
          metadata?.failed ||
          metadata?.outcome === 'failed'
        ) {
          receipt.failed++;
          continue;
        }
        const items = d.name === 'apply_subagent_changes'
          ? mergedOperations(store, goal, d, raw, secrets) : [operation(d, raw, secrets, project.root)];
        if (!items?.length || items.some((item) => !item)) throw Error('operation binding');
        for (const item of items as MainChangeOperation[]) {
          if (run.id !== current.id && !receipt.recent.includes(batch)) receipt.recent.push(batch);
          batch.operations.push(item);
          if (item.replacement && JSON.stringify(receipt).length > MAIN_CHANGE_RECEIPT_LIMITS.chars - 32)
            delete item.replacement; // Retain the operation identity before extra source context.
          // Keep whole structured entries, never clip JSON or a source fragment.
          if (JSON.stringify(receipt).length > MAIN_CHANGE_RECEIPT_LIMITS.chars - 32) {
            batch.operations.pop();
            receipt.omitted++;
            if (!batch.operations.length && run.id !== current.id) receipt.recent.pop();
          }
        }
      } catch {
        receipt.damaged++;
      }
    }
  }
  return receipt;
}
