import { createHash } from 'node:crypto';
import { expectedWorkspaceRoot, dispatchBaseline } from './subagent-workspace.ts';
import { constants, lstatSync, realpathSync } from 'node:fs';
import { lstat, open, realpath } from 'node:fs/promises';
import { isAbsolute, join, relative, resolve, sep } from 'node:path';
import { TextDecoder } from 'node:util';
import { z } from 'zod';
import type { Store } from '../../packages/shared/store.ts';
import type { Project } from '../../packages/shared/types.ts';
import type { SubAgentTask } from '../../packages/shared/collaboration.ts';
import type {
  SubagentChangeBeforeSource,
  SubagentChangeFile,
  SubagentChangesInput,
  SubagentChangesPage,
} from '../../packages/shared/subagent-changes.ts';
import type { IsolatedExecutor } from './isolation.ts';
import type { ProjectService } from './projects.ts';
import type { EngineSnapshot } from './engine-snapshot.ts';
import { projectPath } from './sandbox.ts';
import { boundedUnifiedDiff } from './bounded-unified-diff.ts';
import { assertSubagentSubmittedSource } from './subagent-source-submission.ts';
import { assertGameAssetProduction } from './game-asset-production.ts';
import { assertPreparedGameTask } from './game-dependency-wait.ts';
import { readConsumedDependencies } from './subagent-dependency-delivery.ts';

export const SUBAGENT_CHANGE_LIMITS = { pageChars: 4000, textFileBytes: 2 * 1024 * 1024 } as const;
type StoredTask = SubAgentTask & {
  ownerId: string;
  branchProjectId?: string;
  baselineRoot?: string;
};
type SnapshotFile = EngineSnapshot['files'][number];
/** Host callback only. It must prove ownership of its original immutable source.
 * This module additionally verifies location, full snapshot and selected bytes. */
export interface SubagentChangeBaseline {
  root: string;
  source: 'host-owned-immutable-source';
  referenceId: string;
}
export interface SubagentChangesOptions {
  store: Store;
  dataDir: string;
  projects: Pick<ProjectService, 'get' | 'identity'>;
  executor: Pick<IsolatedExecutor, 'file'>;
  resolveBaseline?: (
    input: {
      ownerId: string;
      projectId: string;
      sessionId: string;
      taskId: string;
      baseSha256: string;
    },
    signal?: AbortSignal,
  ) => Promise<SubagentChangeBaseline | undefined>;
}
const sha = z.string().regex(/^[a-f0-9]{64}$/u);
const identifier = z
  .string()
  .min(1)
  .max(256)
  .regex(/^[^\u0000-\u001f\u007f]+$/u);
const segment = z.string().regex(/^[a-zA-Z0-9][a-zA-Z0-9._-]{0,127}$/u);
const filePath = z
  .string()
  .min(1)
  .max(400)
  .refine(
    (p) =>
      !isAbsolute(p) &&
      !/[\\\u0000-\u001f\u007f]/u.test(p) &&
      p.split('/').every((part) => part && part !== '.' && part !== '..'),
  );
const inputSchema = z
  .object({
    ownerId: segment,
    projectId: identifier,
    sessionId: identifier,
    taskId: segment,
    path: filePath.optional(),
    view: z.enum(['manifest', 'diff', 'before', 'after']).optional(),
    offset: z.number().int().nonnegative().safe().default(0),
    limit: z.number().int().min(1).max(SUBAGENT_CHANGE_LIMITS.pageChars).default(4000),
    ref: sha.optional(),
  })
  .strict();
const toolInputSchema = inputSchema
  .omit({ ownerId: true, projectId: true, sessionId: true })
  .extend({ taskId: z.uuid() });

/** Validate the original model object before Pi converts optional nulls,
 * strings or fractions. Defaults belong to the service, not the raw call. */
export function validateSubagentChangesToolArguments(input: unknown): void {
  toolInputSchema.parse(input);
}

const snapshotSchema = z
  .object({
    files: z
      .array(
        z
          .object({
            path: filePath,
            bytes: z
              .number()
              .int()
              .min(0)
              .max(64 * 1024 * 1024),
            sha256: sha,
          })
          .strict(),
      )
      .max(4096),
    totalBytes: z
      .number()
      .int()
      .min(0)
      .max(512 * 1024 * 1024),
    sha256: sha,
    excluded: z.array(z.string()).max(100),
    excludedCount: z.number().int().nonnegative(),
  })
  .strict();
const finalStates = new Set<SubAgentTask['status']>([
  'reported',
  'verified',
  'stale',
  'contradicted',
  'merged',
]);
const hash = (value: string | Uint8Array) => createHash('sha256').update(value).digest('hex');
const digest = (value: unknown) => hash(JSON.stringify(value));
function fail(code: string, message: string, statusCode = 409): never {
  throw Object.assign(Error(message), { code, statusCode });
}
function abort(signal?: AbortSignal) {
  signal?.throwIfAborted();
}
function parse<S extends z.ZodType>(schema: S, input: unknown): z.infer<S> {
  const result = schema.safeParse(input);
  if (!result.success)
    fail('SUBAGENT_CHANGES_INVALID', '子任务变更审阅参数或可信元数据不合法。', 422);
  return result.data;
}
function snapshot(value: unknown): EngineSnapshot {
  const parsed = parse(snapshotSchema, value);
  if (
    digest(parsed.files) !== parsed.sha256 ||
    parsed.totalBytes !== parsed.files.reduce((n, f) => n + f.bytes, 0) ||
    parsed.files.some((f, i) => i > 0 && parsed.files[i - 1].path >= f.path)
  )
    fail('SUBAGENT_CHANGES_INTEGRITY', '冻结源码清单的哈希、顺序或长度不匹配。');
  return parsed;
}
const relation = (main: string | null, before: string | null, after: string | null) =>
  main === before
    ? ('matches_before' as const)
    : main === after
      ? ('matches_after' as const)
      : ('conflict' as const);
const allowedPath = (task: SubAgentTask, path: string) =>
  task.writePaths.some(
    (scope) => path === scope || (scope.endsWith('/') && path.startsWith(scope)),
  );
function changes(
  base: EngineSnapshot,
  current: EngineSnapshot,
  main: EngineSnapshot,
): SubagentChangeFile[] {
  const old = new Map(base.files.map((f) => [f.path, f]));
  const now = new Map(current.files.map((f) => [f.path, f]));
  const actualMain = new Map(main.files.map((f) => [f.path, f]));
  return [...new Set([...old.keys(), ...now.keys()])].sort().flatMap((path) => {
    const before = old.get(path),
      after = now.get(path);
    if (before?.sha256 === after?.sha256) return [];
    const beforeSha256 = before?.sha256 ?? null,
      afterSha256 = after?.sha256 ?? null,
      mainSha256 = actualMain.get(path)?.sha256 ?? null;
    return [
      {
        path,
        kind: before ? (after ? ('modified' as const) : ('deleted' as const)) : ('added' as const),
        beforeSha256,
        afterSha256,
        beforeBytes: before?.bytes ?? null,
        afterBytes: after?.bytes ?? null,
        mainSha256,
        mainRelation: relation(mainSha256, beforeSha256, afterSha256),
      },
    ];
  });
}
type TextContent =
  { status: 'text'; text: string } | { status: 'binary' | 'invalid_utf8' | 'too_large'; text: '' };
function decoded(bytes: Buffer): TextContent {
  if (
    bytes.includes(0) ||
    bytes.subarray(0, 8).equals(Buffer.from([137, 80, 78, 71, 13, 10, 26, 10])) ||
    bytes.subarray(0, 3).equals(Buffer.from([255, 216, 255]))
  )
    return { status: 'binary', text: '' };
  try {
    return {
      status: 'text',
      text: new TextDecoder('utf-8', { fatal: true, ignoreBOM: true }).decode(bytes),
    };
  } catch {
    return { status: 'invalid_utf8', text: '' };
  }
}

/** Read-only review of real source deltas. A reported status, diff or matching
 * version is never game quality evidence, permission, verification or a merge. */
export class SubagentChangesService {
  private readonly root: string;
  private readonly rootIdentity: string;
  constructor(private readonly o: SubagentChangesOptions) {
    this.root = realpathSync(o.dataDir);
    const stat = lstatSync(this.root);
    if (!stat.isDirectory() || stat.isSymbolicLink())
      fail('SUBAGENT_CHANGES_PATH_UNSAFE', '私有数据根目录不可用。');
    this.rootIdentity = `${stat.dev}:${stat.ino}`;
  }
  private task(input: { ownerId: string; projectId: string; sessionId: string; taskId: string }) {
    const task = this.o.store.get<StoredTask>('subagent-task', input.taskId, input.ownerId);
    if (
      !task ||
      task.id !== input.taskId ||
      task.ownerId !== input.ownerId ||
      task.projectId !== input.projectId ||
      task.sessionId !== input.sessionId
    )
      fail('SUBAGENT_CHANGES_SCOPE', '子任务不属于当前所有者、项目或会话。', 403);
    if (
      ![
        'queued',
        'running',
        'reported',
        'verified',
        'stale',
        'contradicted',
        'merged',
        'cancelled',
        'interrupted',
      ].includes(task.status) ||
      !Array.isArray(task.writePaths) ||
      !Array.isArray(task.changes)
    )
      fail('SUBAGENT_CHANGES_INTEGRITY', '子任务元数据缺失或损坏。');
    return task;
  }
  private async project(owner: string, id: string) {
    const project = this.o.projects.get(id, owner);
    if (!project.rootIdentity)
      fail(
        'SUBAGENT_CHANGES_PROJECT_IDENTITY_REQUIRED',
        '项目缺少可信目录身份；只读审阅不会迁移或自动授权。',
      );
    if (project.status === 'archived' || project.access === 'revoked')
      fail('SUBAGENT_CHANGES_PERMISSION', '项目已归档或目录授权已撤销。', 403);
    const identity = await this.o.projects.identity(project.root);
    if (
      identity.root !== project.root ||
      identity.rootIdentity.dev !== project.rootIdentity.dev ||
      identity.rootIdentity.ino !== project.rootIdentity.ino
    )
      fail('SUBAGENT_CHANGES_ROOT_CHANGED', '项目目录已被移动、替换或重定向。');
    return project;
  }
  private async privateRoot(path: string) {
    const root = await lstat(this.root);
    if (root.isSymbolicLink() || `${root.dev}:${root.ino}` !== this.rootIdentity)
      fail('SUBAGENT_CHANGES_ROOT_CHANGED', '私有数据根目录已变化。');
    const rel = relative(this.root, resolve(path));
    if (!rel || rel === '..' || rel.startsWith('..' + sep) || isAbsolute(rel))
      fail('SUBAGENT_CHANGES_PATH_UNSAFE', '源码快照不属于私有数据目录。');
    let cursor = this.root;
    for (const part of rel.split(sep)) {
      cursor = join(cursor, part);
      const stat = await lstat(cursor);
      if (!stat.isDirectory() || stat.isSymbolicLink())
        fail('SUBAGENT_CHANGES_PATH_UNSAFE', '源码目录包含符号链接或非法目录。');
    }
    if ((await realpath(path)) !== resolve(path))
      fail('SUBAGENT_CHANGES_PATH_UNSAFE', '源码快照目录被重定向。');
    return resolve(path);
  }
  private async fingerprint(root: string, signal?: AbortSignal) {
    abort(signal);
    const result = snapshot(
      await this.o.executor.file(root, false, 'fingerprint_project', {}, signal),
    );
    abort(signal);
    return result;
  }
  private async bytes(
    root: string,
    metadata: SnapshotFile,
    signal?: AbortSignal,
  ): Promise<TextContent> {
    abort(signal);
    if (metadata.bytes > SUBAGENT_CHANGE_LIMITS.textFileBytes)
      return { status: 'too_large', text: '' };
    const path = await projectPath(root, metadata.path);
    const before = await lstat(path);
    if (
      !before.isFile() ||
      before.isSymbolicLink() ||
      before.nlink !== 1 ||
      before.size !== metadata.bytes
    )
      fail('SUBAGENT_CHANGES_PATH_UNSAFE', '文件含链接、被替换或长度不匹配。');
    const file = await open(path, constants.O_RDONLY | constants.O_NOFOLLOW);
    try {
      const initial = await file.stat();
      if (
        !initial.isFile() ||
        initial.nlink !== 1 ||
        initial.dev !== before.dev ||
        initial.ino !== before.ino ||
        initial.size !== metadata.bytes
      )
        fail('SUBAGENT_CHANGES_PATH_UNSAFE', '文件在打开时已变化。');
      const result = Buffer.alloc(metadata.bytes);
      let offset = 0;
      while (offset < result.length) {
        abort(signal);
        const { bytesRead } = await file.read(
          result,
          offset,
          Math.min(128 * 1024, result.length - offset),
          offset,
        );
        if (!bytesRead) break;
        offset += bytesRead;
      }
      const after = await file.stat();
      if (
        offset !== result.length ||
        after.size !== initial.size ||
        after.mtimeMs !== initial.mtimeMs ||
        after.ctimeMs !== initial.ctimeMs ||
        hash(result) !== metadata.sha256
      )
        fail('SUBAGENT_CHANGES_STALE', '文件字节与该源码版本不匹配，未返回旧页。');
      await projectPath(root, metadata.path);
      abort(signal);
      return decoded(result);
    } finally {
      await file.close();
    }
  }
  private async baseline(
    input: SubagentChangesInput,
    task: StoredTask,
    base: EngineSnapshot,
    signal?: AbortSignal,
  ): Promise<{ root: string; source: SubagentChangeBeforeSource; assertStable?: () => void } | undefined> {
    if (task.orchestrationId || task.baselineRoot || task.dependencyPreparation) {
      if (
        !task.orchestrationId ||
        !/^[a-f0-9]{64}$/u.test(task.orchestrationId) ||
        !task.baselineRoot ||
        !task.sourceBinding ||
        !task.goalBinding
      )
        fail('SUBAGENT_CHANGES_BASELINE_INVALID', '宿主编排基线绑定不完整。');
      const dispatchRoot = join(
        this.root,
        'collaboration-baselines',
        encodeURIComponent(input.ownerId),
        task.orchestrationId,
        'project',
      );
      let prepared: ReturnType<typeof assertPreparedGameTask> | undefined;
      let consumption: ReturnType<typeof readConsumedDependencies> | undefined;
      if (task.dependencyPreparation) {
        try {
          prepared = assertPreparedGameTask(this.o.store, input.ownerId, task);
          consumption = readConsumedDependencies(this.o.store, input.ownerId, task);
        } catch {
          fail('SUBAGENT_CHANGES_BASELINE_INVALID', '下游原始等待、准备快照或实际依赖消费无法认证。');
        }
        if (
          task.parentRunId !== prepared.preparation.preparedByRunId ||
          task.sourceBinding.contractPath !== 'docs/game-contract.json' ||
          digest(snapshot(prepared.preparation.snapshot)) !== digest(base)
        )
          fail('SUBAGENT_CHANGES_BASELINE_INVALID', '下游准备运行或完整冻结基线不一致。');
      }
      const expected = prepared
        ? join(this.root, 'collaboration-baselines', encodeURIComponent(input.ownerId),
            task.orchestrationId, 'dependencies', prepared.wait.id,
            prepared.preparation.baselineId, 'project')
        : dispatchRoot;
      if (resolve(task.baselineRoot) !== expected)
        fail('SUBAGENT_CHANGES_BASELINE_INVALID', '宿主基线不属于当前任务的调度意图。');
      const records = [
        'game-collaboration-dispatch',
        'game-collaboration-remaining-dispatch',
      ].flatMap((kind) => {
        const value = this.o.store.get<Record<string, unknown>>(
          kind,
          task.orchestrationId!,
          input.ownerId,
        );
        return value ? [value] : [];
      });
      if (records.length !== 1)
        fail('SUBAGENT_CHANGES_BASELINE_INVALID', '宿主编排基线缺失或有歧义。');
      const record = records[0];
      if (
        record.id !== task.orchestrationId ||
        record.parentRunId !== (prepared?.wait.parentRunId ?? task.parentRunId) ||
        record.projectId !== input.projectId ||
        record.sessionId !== input.sessionId ||
        record.goalId !== task.goalBinding.goalId ||
        record.goalContractHash !== task.goalBinding.contractHash ||
        record.sourceSha256 !== (prepared?.wait.originalSourceSha256 ?? base.sha256) ||
        record.baselineRoot !== dispatchRoot ||
        (prepared && (!Array.isArray(record.dependencyWaits) ||
          record.dependencyWaits.filter(pointer =>
            digest(pointer) === digest(prepared!.preparation.wait)).length !== 1)) ||
        !Array.isArray(record.taskIds) ||
        !record.taskIds.includes(task.id) ||
        task.sourceBinding.sourceSha256 !== base.sha256 ||
        record.contractSha256 !== task.sourceBinding.contractSha256 ||
        base.files.find((file) => file.path === task.sourceBinding!.contractPath)?.sha256 !==
          task.sourceBinding.contractSha256
      )
        fail('SUBAGENT_CHANGES_BASELINE_INVALID', '宿主基线与真实任务、Goal或冻结源码不一致。');
      if (prepared) {
        // The original dispatch remains authoritative, but is not the
        // consumer's before source after authenticated upstream integration.
        const originalRoot = await this.privateRoot(dispatchRoot);
        const original = await this.fingerprint(originalRoot, signal);
        if (original.sha256 !== prepared.wait.originalSourceSha256 ||
          original.files.find(file => file.path === task.sourceBinding!.contractPath)?.sha256 !==
            task.sourceBinding.contractSha256)
          fail('SUBAGENT_CHANGES_BASELINE_INVALID', '原始调度快照或合同字节已变化。');
      }
      const root = await this.privateRoot(expected);
      if ((await this.fingerprint(root, signal)).sha256 !== base.sha256)
        fail('SUBAGENT_CHANGES_BASELINE_INVALID', '宿主原始基线字节已损坏，不能构造before。');
      const assertStable = prepared ? () => {
        const currentRecords = ['game-collaboration-dispatch', 'game-collaboration-remaining-dispatch']
          .flatMap(kind => {
            const value = this.o.store.get(kind, task.orchestrationId!, input.ownerId);
            return value ? [value] : [];
          });
        try {
          if (digest(currentRecords) !== digest(records) ||
            digest(assertPreparedGameTask(this.o.store, input.ownerId, task)) !== digest(prepared) ||
            digest(readConsumedDependencies(this.o.store, input.ownerId, task)) !== digest(consumption))
            throw Error('changed');
        } catch {
          fail('SUBAGENT_CHANGES_BASELINE_INVALID', '原调度、准备或消费记录在审阅期间已变化。');
        }
      } : undefined;
      return { root, source: 'host-orchestration-baseline', ...(assertStable ? { assertStable } : {}) };
    }
    if (task.workspace?.kind === 'git-worktree') {
      const root = await this.privateRoot(dispatchBaseline(this.root, input.ownerId, task.id));
      if ((await this.fingerprint(root, signal)).sha256 !== base.sha256)
        fail('SUBAGENT_CHANGES_BASELINE_INVALID', 'Git 派发基线不一致');
      return { root, source: 'host-owned-immutable-source' };
    }
    if (this.o.resolveBaseline) {
      const found = await this.o.resolveBaseline(
        {
          ownerId: input.ownerId,
          projectId: input.projectId,
          sessionId: input.sessionId,
          taskId: input.taskId,
          baseSha256: base.sha256,
        },
        signal,
      );
      abort(signal);
      if (found) {
        if (found.source !== 'host-owned-immutable-source' || !found.referenceId)
          fail('SUBAGENT_CHANGES_BASELINE_INVALID', '原始源码候选缺少宿主来源。');
        const root = await this.privateRoot(found.root);
        if ((await this.fingerprint(root, signal)).sha256 !== base.sha256)
          fail('SUBAGENT_CHANGES_BASELINE_INVALID', '原始源码候选与冻结基线不一致。');
        return { root, source: found.source };
      }
    }
    return undefined;
  }

  async review(raw: SubagentChangesInput, signal?: AbortSignal): Promise<SubagentChangesPage> {
    abort(signal);
    const parsedInput = parse(inputSchema, raw);
    const input = {
      ...parsedInput,
      view: parsedInput.view ?? (parsedInput.path ? ('diff' as const) : ('manifest' as const)),
    };
    if ((input.view === 'manifest') === !!input.path)
      fail(
        'SUBAGENT_CHANGES_INVALID',
        'manifest不接受path；diff/before/after必须提供变更文件路径。',
        422,
      );
    const task = this.task(input),
      taskHash = digest(task);
    const baseRow = this.o.store.get<{ id: string; snapshot: EngineSnapshot }>(
      'subagent-base',
      input.taskId,
      input.ownerId,
    );
    if (!baseRow || baseRow.id !== task.id || !task.baseSha256)
      fail('SUBAGENT_CHANGES_BASE_MISSING', '子任务没有可靠的冻结基线清单。');
    const base = snapshot(baseRow.snapshot);
    if (base.sha256 !== task.baseSha256)
      fail('SUBAGENT_CHANGES_INTEGRITY', '任务起点与冻结源码清单不一致。');
    const main = await this.project(input.ownerId, input.projectId);
    const branch = await this.project(input.ownerId, input.taskId);
    if (
      (branch as Project & { internalTaskId?: string }).internalTaskId !== task.id ||
      branch.id !== task.id ||
      (task.branchProjectId && task.branchProjectId !== task.id)
    )
      fail('SUBAGENT_CHANGES_SCOPE', '私有工程不属于该子任务。', 403);
    const privateRoot = task.workspace?.kind === 'git-worktree' && !branch.workspaceArchived
      ? await expectedWorkspaceRoot(this.root, input.ownerId, task)
      : await this.privateRoot(
      join(this.root, 'collaboration', input.ownerId, input.taskId, 'project'),
    );
    if (branch.root !== privateRoot)
      fail('SUBAGENT_CHANGES_ROOT_CHANGED', '私有工程不在当前任务固定目录。');
    const [current, currentMain] = await Promise.all([
      this.fingerprint(privateRoot, signal),
      this.fingerprint(main.root, signal),
    ]);
    const files = changes(base, current, currentMain);
    for (const file of files) {
      if (file.kind === 'deleted') {
        const meta = task.deletedFiles?.find((d) => d.path === file.path);
        if (meta?.beforeLines != null) file.beforeLines = meta.beforeLines;
      }
    }
    if (files.some((file) => !allowedPath(task, file.path)))
      fail(
        'SUBAGENT_CHANGES_OUTSIDE_TASK',
        '实际副本包含超出本子任务写入围栏的变更，未提供越权内容。',
        403,
      );
    // Native source/production submissions seal bytes independently of worker status.
    // Interrupted/cancelled workers remain stopped; this grants only reading.
    const sealed = finalStates.has(task.status) || !!task.sourceSubmission || !!task.assetProduction;
    assertSubagentSubmittedSource(this.o.store, input.ownerId, task, current);
    assertGameAssetProduction(this.o.store, input.ownerId, task, current);
    if (sealed) {
      if (!task.branchSha256 || task.branchSha256 !== current.sha256)
        fail('SUBAGENT_CHANGES_STALE', '私有工程与宿主冻结交付版本不一致。');
      const declared = task.changes
        .map((f) => ({ path: f.path, before: f.before, after: f.after }))
        .sort((a, b) => (a.path < b.path ? -1 : a.path > b.path ? 1 : 0));
      const actual = files.map((f) => ({
        path: f.path,
        before: f.beforeSha256,
        after: f.afterSha256,
      }));
      if (digest(declared) !== digest(actual))
        fail(
          'SUBAGENT_CHANGES_DECLARATION_MISMATCH',
          '宿主交付清单与实际文件差异不符，未采信文字报告。',
        );
    }
    let text: string;
    let format: SubagentChangesPage['format'] = 'manifest';
    let contentStatus: SubagentChangesPage['contentStatus'] = 'text';
    let file: SubagentChangeFile | undefined;
    let beforeSource: SubagentChangeBeforeSource | undefined;
    let preparedBeforeRoot: string | undefined;
    let assertBeforeStable: (() => void) | undefined;
    if (input.view === 'manifest') {
      text = files.length
        ? files.map((f) => JSON.stringify(f)).join('\n') + '\n'
        : '没有实际源码差异；这不证明没有云端素材或游戏已通过验收。\n';
    } else {
      file = files.find((f) => f.path === input.path);
      if (!file) fail('SUBAGENT_CHANGES_PATH_NOT_CHANGED', '只能审阅当前任务的真实变更文件。', 404);
      // Reuse sensitive-path/symlink guards even for a deleted/missing side.
      const metadataPath = current.files.find((f) => f.path === file!.path);
      const beforeMetadata = base.files.find((f) => f.path === file!.path);
      const after = metadataPath
        ? await this.bytes(privateRoot, metadataPath, signal)
        : { status: 'text' as const, text: '' };
      let before: TextContent | undefined;
      if (!beforeMetadata) {
        beforeSource = 'absent';
        before = { status: 'text', text: '' };
      } else {
        const original = await this.baseline(input, task, base, signal);
        if (original) {
          beforeSource = original.source;
          before = await this.bytes(original.root, beforeMetadata, signal);
          if (task.dependencyPreparation) {
            preparedBeforeRoot = original.root;
            assertBeforeStable = original.assertStable;
          }
        } else if (file.mainSha256 === file.beforeSha256) {
          beforeSource = 'current-main-matches-sealed-before';
          before = await this.bytes(main.root, beforeMetadata, signal);
        } else beforeSource = 'unavailable';
      }
      if (input.view === 'after') {
        format = 'source';
        text = after.text;
        contentStatus = after.status;
      } else if (!before) {
        format = 'metadata';
        text =
          'before原始字节不可用；主工程当前版本不匹配冻结before SHA，未用现状伪造旧源码。可按after页审阅真实交付。\n';
        contentStatus = 'before_unavailable';
      } else if (input.view === 'before') {
        format = 'source';
        text = before.text;
        contentStatus = before.status;
      } else if (before.status !== 'text' || after.status !== 'text') {
        format = 'metadata';
        text = '';
        contentStatus = before.status !== 'text' ? before.status : after.status;
      } else {
        format = 'unified-diff';
        text = boundedUnifiedDiff(file, before.text, after.text);
      }
    }
    const bodySha256 = hash(text);
    const ref = digest({
      version: 'subagent-change-review-v1',
      ownerId: input.ownerId,
      projectId: input.projectId,
      sessionId: input.sessionId,
      taskId: input.taskId,
      taskBinding: {
        role: task.role,
        objective: task.objective,
        acceptance: task.acceptance,
        writePaths: task.writePaths,
        goalBinding: task.goalBinding,
      },
      base: base.sha256,
      source: current.sha256,
      view: input.view,
      path: input.path,
      bodySha256,
    });
    if (input.ref && input.ref !== ref)
      fail(
        'SUBAGENT_CHANGES_STALE_REF',
        '引用对应的任务源码或内容已变化，请从新manifest开始审阅。',
      );
    if (input.offset > text.length) fail('SUBAGENT_CHANGES_INVALID', '分页偏移超过当前视图。', 422);
    const end = pageEnd(text, input.offset, input.limit);
    // A concurrent host/task/source change invalidates this read; it never
    // silently turns a prior private diff into the current main project's truth.
    // Recheck asynchronous baseline inputs before the final task/source
    // fences, so a stop during that IO cannot escape through a cached Task.
    if (preparedBeforeRoot &&
      (await this.baseline(input, task, base, signal))?.root !== preparedBeforeRoot)
      fail('SUBAGENT_CHANGES_STALE', '准备基线在审阅期间已变化，未返回不一致页。');
    const [lastPrivate, lastMain] = await Promise.all([
      this.fingerprint(privateRoot, signal),
      this.fingerprint(main.root, signal),
    ]);
    if (
      lastPrivate.sha256 !== current.sha256 ||
      lastMain.sha256 !== currentMain.sha256 ||
      digest(this.task(input)) !== taskHash ||
      digest(await this.project(input.ownerId, input.projectId)) !== digest(main) ||
      digest(await this.project(input.ownerId, input.taskId)) !== digest(branch) ||
      digest(this.o.store.get('subagent-base', input.taskId, input.ownerId)) !== digest(baseRow)
    )
      fail('SUBAGENT_CHANGES_STALE', '任务、授权或源码在审阅期间已变化，未返回不一致页。');
    assertBeforeStable?.();
    if (digest(this.task(input)) !== taskHash ||
      digest(this.o.store.get('subagent-base', input.taskId, input.ownerId)) !== digest(baseRow))
      fail('SUBAGENT_CHANGES_STALE', '任务或冻结源码清单在最终审阅检查期间已变化。');
    assertSubagentSubmittedSource(this.o.store, input.ownerId, task, lastPrivate);
    assertGameAssetProduction(this.o.store, input.ownerId, task, lastPrivate);
    abort(signal);
    return {
      version: 'subagent-change-review-v1',
      taskId: input.taskId,
      projectId: input.projectId,
      sessionId: input.sessionId,
      taskStatus: task.status,
      status: sealed ? 'sealed' : 'not_final',
      baseSourceSha256: base.sha256,
      privateSourceSha256: current.sha256,
      mainSourceSha256: currentMain.sha256,
      view: input.view,
      ref,
      sha256: bodySha256,
      text: text.slice(input.offset, end),
      offset: input.offset,
      nextOffset: end < text.length ? end : null,
      totalChars: text.length,
      totalFiles: files.length,
      ...(file ? { file, beforeSource, beforeUnavailable: beforeSource === 'unavailable' } : {}),
      contentStatus,
      format,
      ...(file && contentStatus === 'text'
        ? {
            inspection: {
              origin: 'subagent-changes' as const,
              taskId: input.taskId,
              path: file.path,
              view: input.view as 'diff' | 'before' | 'after',
              sourceSha256: current.sha256,
              beforeSha256: file.beforeSha256,
              afterSha256: file.afterSha256,
              fileSha256: bodySha256,
              offset: input.offset,
              end,
              totalChars: text.length,
              archiveRef: ref,
              referenceOnly: true as const,
            },
          }
        : {}),
      referenceOnly: true,
      grantsAcceptance: false,
      grantsPermissions: false,
      applied: false,
    };
  }
}

function pageEnd(text: string, offset: number, limit: number) {
  if (
    offset &&
    /[\uDC00-\uDFFF]/u.test(text.charAt(offset)) &&
    /[\uD800-\uDBFF]/u.test(text.charAt(offset - 1))
  )
    fail('SUBAGENT_CHANGES_INVALID', '分页不能从Unicode字符中间开始。', 422);
  let end = Math.min(text.length, offset + limit);
  if (end < text.length && /[\uD800-\uDBFF]/u.test(text.charAt(end - 1))) end--;
  if (end === offset && offset < text.length)
    fail('SUBAGENT_CHANGES_INVALID', '分页长度不足以容纳一个字符。', 422);
  return end;
}
