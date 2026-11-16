import { createHash } from 'node:crypto';
import { lstat } from 'node:fs/promises';
import { dirname, join } from 'node:path';
import { z } from 'zod';
import type { Store } from '../../packages/shared/store.ts';
import type { AgentGoal, Project } from '../../packages/shared/types.ts';
import type { SubAgentTask } from '../../packages/shared/collaboration.ts';
import type {
  SubagentChangeFile,
  SubagentChangesPage,
} from '../../packages/shared/subagent-changes.ts';
import type { SubagentDispositionRead } from '../../packages/shared/subagent-disposition.ts';
import type { SubagentChangesService } from './subagent-changes.ts';
import type { ProjectService } from './projects.ts';
import type { EngineSnapshot } from './engine-snapshot.ts';
import type { IsolatedExecutor } from './isolation.ts';
import { readGoalTaskApplicability, type GoalTaskApplicability } from './goal-task-constraint-boundary.ts';
import { readGameContractMigration } from './game-contract-migration.ts';
import { maxProjectTextBytes, projectFileDigest, readProjectFile } from './sandbox.ts';
import { resourcePath } from './resource-leases.ts';
import { subagentDeliveryStopped } from './subagent-recovery.ts';
import { readSubagentSourceSubmission } from './subagent-source-submission.ts';
import type { SubagentGodotSourceCheck } from './subagent-godot-source-check.ts';
import { hasStoppedSubagentSource } from './subagent-stopped-source.ts';
import { readSubagentSourceReview, sourceReviewProjection } from './subagent-source-review.ts';
import {
  gameAssetHandoffCandidates,
  gameAssetHandoffIssue,
  isGameAssetHandoffManifest,
  type GameAssetHandoffIndex,
  type GameAssetHandoffIssue,
} from './game-asset-handoff-format.ts';

export const SOURCE_DELIVERY_CONTEXT_BYTES = 6000;
const digest = (value: unknown) =>
  createHash('sha256')
    .update(JSON.stringify(value) ?? 'null')
    .digest('hex');
const textHash = (value: string) => createHash('sha256').update(value).digest('hex');
const sha = z.string().regex(/^[a-f0-9]{64}$/u);
const fileSchema = z
  .object({
    path: z
      .string()
      .min(1)
      .max(400)
      .refine((p) => {
        try {
          return resourcePath(p) === p;
        } catch {
          return false;
        }
      }),
    kind: z.enum(['added', 'modified', 'deleted']),
    beforeSha256: sha.nullable(),
    afterSha256: sha.nullable(),
    mainSha256: sha.nullable(),
    beforeBytes: z.number().int().nonnegative().nullable(),
    afterBytes: z.number().int().nonnegative().nullable(),
    mainRelation: z.enum(['matches_before', 'matches_after', 'conflict']),
  })
  .strict();
type Task = SubAgentTask & { ownerId?: string };
const flags = {
  referenceOnly: true,
  grantsProgress: false,
  grantsAcceptance: false,
  grantsPermissions: false,
  taskStatusChanged: false,
} as const;
export interface SubagentSourceDeliveryContext {
  version: 'subagent-source-delivery-context-v1';
  status: 'available' | 'unknown';
  taskId: string;
  reason?: 'source_originals_not_verified';
  taskSha256?: string;
  taskStatus?: 'reported' | 'verified' | 'interrupted';
  goalId?: string;
  contractHash?: string;
  originalGoalBinding?: SubAgentTask['goalBinding'];
  goalApplicability?: GoalTaskApplicability;
  currentReview?: ReturnType<typeof sourceReviewProjection>;
  contractCompatibility?: { ref: string; sha256: string; currentContractSha256: string };
  baseSourceSha256?: string;
  privateSourceSha256?: string;
  /** A past fully verified manifest observation, not a claim that the whole Main is still this version. */
  manifest?: { ref: string; sha256: string; mainSourceSha256: string; observedAt: string };
  currentRelevantFilesSha256?: string;
  files?: SubagentChangeFile[];
  omittedFiles?: number;
  gameAssetHandoffIssues?: (GameAssetHandoffIssue & { afterSha256: string })[];
  omittedGameAssetHandoffIssues?: number;
  gameAssetHandoffs?: GameAssetHandoffIndex[];
  relationCounts?: Record<SubagentChangeFile['mainRelation'], number>;
  previousDisposition?: { decision: string; receiptRef: string; sha256: string };
  suggestedAction?:
    | 'read_then_verify'
    | 'review_conflict_then_disposition'
    | 'review_already_present'
    | 'repair_manifest_then_verify'
    | 'reconcile_delivery_obligations';
  coverage: 'changed-path-source-comparison-only';
  referenceOnly: true;
  grantsProgress: false;
  grantsAcceptance: false;
  grantsPermissions: false;
  taskStatusChanged: false;
  sourceSubmission?: {
    ref: string;
    sha256: string;
    status: 'for_review' | 'needs_parent';
    summary: string;
    remaining: string[];
    omittedRemaining: number;
    requiredMainWork: readonly string[];
    nativeChecks?: SubagentGodotSourceCheck[];
    grantsAcceptance: false;
  };
}
interface Input {
  owner: string;
  project: string;
  session: string;
  taskId: string;
  task: () => Task;
  goal: () => AgentGoal | undefined;
  disposition: () => SubagentDispositionRead | undefined;
  changes: Pick<SubagentChangesService, 'review'>;
  signal?: AbortSignal;
}
type Cached = {
  key: string;
  files: SubagentChangeFile[];
  manifest: NonNullable<SubagentSourceDeliveryContext['manifest']>;
  main: Project;
  branch: Project;
  privatePaths: string[];
  privateStamps: string;
};
function must(value: unknown): asserts value {
  if (!value) throw Error('Source context not verified');
}
const relation = (main: string | null, before: string | null, after: string | null) =>
  main === before ? 'matches_before' : main === after ? 'matches_after' : 'conflict';

/** A small read cache, not a settlement/verification path. Cache hits rehash only
 * changed files and check sealed private metadata; they never fingerprint the
 * entire Main again or relabel the old manifest's global SHA as current. */
export class SubagentSourceDeliveryContexts {
  private cache = new Map<string, Cached>();
  constructor(
    private o: { store: Pick<Store, 'get' | 'list' | 'db'>; projects: Pick<ProjectService, 'get' | 'identity'>;
      executor: Pick<IsolatedExecutor, 'file' | 'fileSourceBoundary'> },
  ) {}

  private async identity(project: Project) {
    must(project.access !== 'revoked' && project.status !== 'archived' && project.rootIdentity);
    const actual = await this.o.projects.identity(project.root);
    must(
      actual.root === project.root && digest(actual.rootIdentity) === digest(project.rootIdentity),
    );
  }
  private async stamps(root: string, paths: string[], signal: AbortSignal) {
    const directories = new Set(['']);
    for (const path of paths)
      for (let d = dirname(path); d !== '.'; d = dirname(d)) directories.add(d);
    const values = [];
    const entries: [string, boolean][] = [
      ...[...directories].map((p) => [p, true] as [string, boolean]),
      ...paths.map((p) => [p, false] as [string, boolean]),
    ];
    for (const [path, directory] of entries) {
      signal.throwIfAborted();
      const stat = await lstat(join(root, path), { bigint: true });
      must(
        !stat.isSymbolicLink() &&
          (directory ? stat.isDirectory() : stat.isFile() && stat.nlink === 1n),
      );
      values.push([
        path,
        directory,
        String(stat.dev),
        String(stat.ino),
        String(stat.size),
        String(stat.mtimeNs),
        String(stat.ctimeNs),
      ]);
    }
    return digest(values);
  }
  private async current(root: string, path: string, signal: AbortSignal) {
    signal.throwIfAborted();
    try {
      return (await projectFileDigest(root, path)).sha256;
    } catch (e) {
      if ((e as NodeJS.ErrnoException).code === 'ENOENT') return null;
      throw e;
    }
  }

  async read(input: Input): Promise<SubagentSourceDeliveryContext | undefined> {
    let applicability: GoalTaskApplicability | undefined;
    let originalGoalBinding: SubAgentTask['goalBinding'];
    const empty = (): SubagentSourceDeliveryContext => ({
      version: 'subagent-source-delivery-context-v1',
      status: 'unknown',
      taskId: input.taskId,
      reason: 'source_originals_not_verified',
      ...(originalGoalBinding ? { originalGoalBinding } : {}),
      ...(applicability ? { goalApplicability: applicability } : {}),
      coverage: 'changed-path-source-comparison-only',
      ...flags,
    });
    const signal = AbortSignal.any([
      ...(input.signal ? [input.signal] : []),
      AbortSignal.timeout(3500),
    ]);
    try {
      const task = input.task(),
        goal = input.goal();
      originalGoalBinding = task.goalBinding;
      must(
        task.ownerId === input.owner &&
          task.projectId === input.project &&
          task.sessionId === input.session &&
          task.id === input.taskId,
      );
      const stoppedSource = hasStoppedSubagentSource(this.o.store, input.owner, task);
      if ((!['reported', 'verified'].includes(task.status) && !stoppedSource) || !task.changes.length) return;
      if (subagentDeliveryStopped(this.o.store, input.owner, task) && !stoppedSource) return;
      must(
        task.changes.length <= 16 &&
          task.goalBinding &&
          goal?.contractHash &&
          goal.projectId === input.project &&
          goal.sessionId === input.session &&
          goal.id === task.goalBinding.goalId &&
          ['active', 'reviewing'].includes(goal.status),
      );
      const decision = input.disposition();
      if (decision?.closed) return;
      const taskSha256 = digest(task),
        goalKey = digest([goal!.id, goal!.contractHash, goal!.status, goal!.currentRunId]),
        decisionKey = digest(decision);
      const base = this.o.store.get<{ snapshot: EngineSnapshot }>(
        'subagent-base',
        task.id,
        input.owner,
      )?.snapshot;
      must(base && base.sha256 === task.baseSha256 && digest(base.files) === base.sha256);
      const main = this.o.projects.get(input.project, input.owner),
        branch = this.o.projects.get(task.id, input.owner);
      const key = digest([input.owner, taskSha256, base, main, branch]);
      let cached = this.cache.get(input.taskId);
      await this.identity(main);
      await this.identity(branch);
      const mainContractSha256 = task.sourceBinding
        ? await this.current(main.root, task.sourceBinding.contractPath, signal) : undefined;
      // The existing changed-path cache cannot authenticate a normative or
      // interface migration. Such a read requires the actual complete current
      // Main, and repeats this check after the last asynchronous file read.
      const sourceRequired = goal.contractHash !== task.goalBinding.contractHash ||
        !!task.sourceBinding && mainContractSha256 !== task.sourceBinding.contractSha256;
      const activity = sourceRequired ? this.o.executor.fileSourceBoundary(main.root) : undefined;
      if (activity) must(activity.inFlight === 0);
      const source = sourceRequired ? await this.o.executor.file<EngineSnapshot>(
        main.root, false, 'fingerprint_project', {}, signal) : undefined;
      applicability = readGoalTaskApplicability(this.o.store, input.owner, task, goal, source);
      const review = readSubagentSourceReview(this.o.store, input.owner, task, goal, source);
      must(applicability.state === 'original' ||
        applicability.state === 'acknowledged' && applicability.scope === 'supplied-main-snapshot' || review);
      let migration: ReturnType<typeof readGameContractMigration>;
      try {
        migration = task.sourceBinding && mainContractSha256 !== task.sourceBinding.contractSha256
          ? readGameContractMigration(this.o.store, input.owner, task, mainContractSha256!, source) : undefined;
      } catch (error) {
        // A stale integration witness cannot grant compatibility. The separate
        // authenticated review still permits inspecting or rejecting old bytes.
        if (!review) throw error;
      }
      if (task.sourceBinding) must(mainContractSha256 === task.sourceBinding.contractSha256 || migration || review);
      const applicabilityKey = digest(applicability);
      if (!cached || cached.key !== key) {
        const paths = new Set(base.files.map((f) => f.path));
        for (const change of task.changes)
          if (change.after === null) paths.delete(change.path);
          else paths.add(change.path);
        const privatePaths = [...paths].sort();
        for (const path of privatePaths) must(fileSchema.shape.path.safeParse(path).success);
        const privateStamps = await this.stamps(branch.root, privatePaths, signal);
        let offset = 0,
          first: SubagentChangesPage | undefined,
          text = '';
        do {
          signal.throwIfAborted();
          const page = await input.changes.review(
            {
              ownerId: input.owner,
              projectId: input.project,
              sessionId: input.session,
              taskId: task.id,
              view: 'manifest',
              offset,
              limit: 4000,
              ...(first ? { ref: first.ref } : {}),
            },
            signal,
          );
          must(
            page.status === 'sealed' &&
              page.taskId === task.id &&
              page.projectId === input.project &&
              page.sessionId === input.session &&
              page.taskStatus === task.status &&
              page.view === 'manifest' &&
              page.format === 'manifest' &&
              page.baseSourceSha256 === task.baseSha256 &&
              page.privateSourceSha256 === task.branchSha256 &&
              page.offset === offset &&
              page.totalFiles === task.changes.length &&
              page.totalChars <= 32000,
          );
          if (first)
            must(
              [page.ref, page.sha256, page.mainSourceSha256, page.totalChars].join() ===
                [first.ref, first.sha256, first.mainSourceSha256, first.totalChars].join(),
            );
          else first = page;
          must(
            page.text.length > 0 &&
              page.nextOffset ===
                (offset + page.text.length < page.totalChars ? offset + page.text.length : null),
          );
          text += page.text;
          offset += page.text.length;
          if (page.nextOffset === null) break;
        } while (true);
        must(first && offset === first.totalChars && textHash(text) === first.sha256);
        const files = z
          .array(fileSchema)
          .min(1)
          .max(16)
          .parse(
            text
              .split('\n')
              .filter(Boolean)
              .map((line) => JSON.parse(line)),
          );
        must(
          files.length === task.changes.length &&
            new Set(files.map((f) => f.path)).size === files.length &&
            files.every((f) =>
              task.changes.some(
                (c) =>
                  c.path === f.path && c.before === f.beforeSha256 && c.after === f.afterSha256,
              ),
            ),
        );
        must(
          files.every(
            (f) =>
              (f.beforeBytes ?? 0) <= 2 * 1024 * 1024 && (f.afterBytes ?? 0) <= 2 * 1024 * 1024,
          ),
        );
        must((await this.stamps(branch.root, privatePaths, signal)) === privateStamps);
        cached = {
          key,
          files,
          manifest: {
            ref: first!.ref,
            sha256: first!.sha256,
            mainSourceSha256: first!.mainSourceSha256,
            observedAt: new Date().toISOString(),
          },
          main,
          branch,
          privatePaths,
          privateStamps,
        };
        this.cache.set(input.taskId, cached);
        if (this.cache.size > 32) this.cache.delete(this.cache.keys().next().value!);
      }
      must((await this.stamps(branch.root, cached.privatePaths, signal)) === cached.privateStamps);
      const files: SubagentChangeFile[] = [];
      const formatIssues: NonNullable<SubagentSourceDeliveryContext['gameAssetHandoffIssues']> = [];
      const assetHandoffs: GameAssetHandoffIndex[] = [];
      for (const file of cached.files) {
        const mainSha256 = await this.current(main.root, file.path, signal);
        const mainRelation = relation(mainSha256, file.beforeSha256, file.afterSha256);
        if (file.afterSha256 && isGameAssetHandoffManifest(file.path)) {
          const text = await readProjectFile(branch.root, file.path, signal);
          must(textHash(text) === file.afterSha256);
          const issue = gameAssetHandoffIssue(file.path, text);
          if (issue) formatIssues.push({ ...issue, afterSha256: file.afterSha256 });
          else {
            const candidates = gameAssetHandoffCandidates(text);
            if (
              candidates.length &&
              mainRelation === 'matches_before' &&
              file.beforeSha256 &&
              file.beforeBytes !== null &&
              file.beforeBytes <= maxProjectTextBytes
            ) {
              const before = await readProjectFile(main.root, file.path, signal);
              must(textHash(before) === file.beforeSha256);
              if (!gameAssetHandoffIssue(file.path, before)) {
                const previous = new Set(
                  gameAssetHandoffCandidates(before).map((candidate) => JSON.stringify(candidate)),
                );
                // Show the new work first even when a legacy manifest appends it after old assets.
                const retained = (candidate: (typeof candidates)[number]) =>
                  Number(previous.has(JSON.stringify(candidate)));
                candidates.sort((a, b) => retained(a) - retained(b));
              }
            }
            if (candidates.length)
              assetHandoffs.push({
                path: file.path,
                sha256: file.afterSha256,
                candidates,
                omitted: 0,
              });
          }
        } else must((await this.current(branch.root, file.path, signal)) === file.afterSha256);
        files.push({
          ...file,
          mainSha256,
          mainRelation,
        });
      }
      await this.identity(main);
      await this.identity(branch);
      const stillCurrent = () =>
        digest(input.task()) === taskSha256 &&
        digest(input.disposition()) === decisionKey &&
        digest([
          input.goal()?.id,
          input.goal()?.contractHash,
          input.goal()?.status,
          input.goal()?.currentRunId,
        ]) === goalKey &&
        digest(
          this.o.store.get<{ snapshot: EngineSnapshot }>('subagent-base', task.id, input.owner)
            ?.snapshot,
        ) === digest(base) &&
        digest(this.o.projects.get(input.project, input.owner)) === digest(main) &&
        digest(this.o.projects.get(task.id, input.owner)) === digest(branch);
      must(stillCurrent());
      for (const file of files)
        must((await this.current(main.root, file.path, signal)) === file.mainSha256);
      if (task.sourceBinding)
        must(
          (await this.current(main.root, task.sourceBinding.contractPath, signal)) ===
            mainContractSha256,
        );
      must((await this.stamps(branch.root, cached.privatePaths, signal)) === cached.privateStamps);
      if (source) {
        must(digest(await this.o.executor.file(main.root, false, 'fingerprint_project', {}, signal)) ===
          digest(source) && digest(this.o.executor.fileSourceBoundary(main.root)) === digest(activity));
        must(digest(readGoalTaskApplicability(this.o.store, input.owner, input.task(), input.goal(), source)) ===
          applicabilityKey);
        must(digest(readSubagentSourceReview(this.o.store, input.owner, input.task(), input.goal(), source) ?? null) ===
          digest(review ?? null));
        if (migration) must(readGameContractMigration(this.o.store, input.owner, input.task(),
          mainContractSha256!, source)?.id === migration.id);
      }
      must(stillCurrent());
      const counts = { matches_before: 0, matches_after: 0, conflict: 0 };
      for (const f of files) counts[f.mainRelation]++;
      const submission = task.sourceSubmission
        ? readSubagentSourceSubmission(this.o.store, input.owner, task)
        : undefined;
      if (submission) must(submission.sourceSha256 === task.branchSha256);
      const result: SubagentSourceDeliveryContext = {
        version: 'subagent-source-delivery-context-v1',
        status: 'available',
        taskId: task.id,
        taskSha256,
        taskStatus: task.status as 'reported' | 'verified' | 'interrupted',
        goalId: goal!.id,
        contractHash: goal!.contractHash,
        originalGoalBinding: task.goalBinding,
        goalApplicability: applicability,
        ...(review ? { currentReview: sourceReviewProjection(review) } : {}),
        ...(migration ? { contractCompatibility: { ref: migration.id, sha256: migration.sha256,
          currentContractSha256: migration.currentContract.sha256 } } : {}),
        baseSourceSha256: task.baseSha256,
        privateSourceSha256: task.branchSha256,
        ...(submission ? { sourceSubmission: {
          ref: submission.id, sha256: submission.sha256, status: submission.status,
          summary: submission.summary.slice(0, 400),
          remaining: submission.remaining.slice(0, 4),
          omittedRemaining: Math.max(0, submission.remaining.length - 4),
          requiredMainWork: submission.requiredMainWork, grantsAcceptance: false as const,
          ...(submission.nativeChecks ? { nativeChecks: submission.nativeChecks } : {}),
        } } : {}),
        manifest: { ...cached.manifest },
        currentRelevantFilesSha256: digest(files.map((f) => [f.path, f.mainSha256])),
        files: [],
        omittedFiles: files.length,
        ...(formatIssues.length
          ? {
              gameAssetHandoffIssues: formatIssues.slice(0, 4),
              omittedGameAssetHandoffIssues: Math.max(0, formatIssues.length - 4),
            }
          : {}),
        relationCounts: counts,
        ...(decision?.receipt
          ? {
              previousDisposition: {
                decision: decision.receipt.input.decision,
                receiptRef: decision.receipt.id,
                sha256: decision.receipt.sha256,
              },
            }
          : {}),
        suggestedAction: formatIssues.length
          ? 'repair_manifest_then_verify'
          : task.role.capabilities?.some((c) => ['image', 'video', 'perception'].includes(c))
            ? 'reconcile_delivery_obligations'
            : counts.conflict
              ? 'review_conflict_then_disposition'
              : counts.matches_after
                ? 'review_already_present'
                : 'read_then_verify',
        coverage: 'changed-path-source-comparison-only',
        ...flags,
      };
      for (const file of [...files].sort(
        (a, b) => Number(b.mainRelation === 'conflict') - Number(a.mainRelation === 'conflict'),
      )) {
        const candidate = {
          ...result,
          files: [...result.files!, file],
          omittedFiles: result.omittedFiles! - 1,
        };
        if (Buffer.byteLength(JSON.stringify(candidate)) > SOURCE_DELIVERY_CONTEXT_BYTES) break;
        result.files!.push(file);
        result.omittedFiles!--;
      }
      for (const handoff of assetHandoffs.slice(0, 2)) {
        const index = {
          ...handoff,
          candidates: [] as GameAssetHandoffIndex['candidates'],
          omitted: handoff.candidates.length,
        };
        const handoffs = (result.gameAssetHandoffs ??= []);
        handoffs.push(index);
        for (const candidate of handoff.candidates.slice(0, 12)) {
          index.candidates.push(candidate);
          index.omitted--;
          if (Buffer.byteLength(JSON.stringify(result)) > SOURCE_DELIVERY_CONTEXT_BYTES) {
            index.candidates.pop();
            index.omitted++;
            break;
          }
        }
        if (!index.candidates.length) handoffs.pop();
      }
      signal.throwIfAborted();
      must(Buffer.byteLength(JSON.stringify(result)) <= SOURCE_DELIVERY_CONTEXT_BYTES);
      return result;
    } catch (e) {
      this.cache.delete(input.taskId);
      input.signal?.throwIfAborted();
      return empty();
    }
  }
}
