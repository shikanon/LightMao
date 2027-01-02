import { shellMutationNames } from '../../packages/shared/shell-tools.ts';
import { createHash } from 'node:crypto';
import { setTimeout as delay } from 'node:timers/promises';
import type { AgentGoal, CloudBootstrap, GoalEvidence } from '../../packages/shared/types.ts';
import type {
  GoalCheckpointInput,
  GoalVerifiedObservation,
  GoalToolObservation,
  GoalReadCoverage,
  GoalFileInspection,
} from '../../packages/shared/long-horizon.ts';
import {
  inspectionSchema,
  normalizeReadPath,
  subagentInspectionMatches,
  isPrivateReferenceTool,
  mergeReadCoverage,
} from './read-coverage.ts';
import { requiresExecution } from './long-horizon.ts';
import { projectDeliveryPath } from './delivery-files.ts';
import { gameContractDocumentationPath } from './game-contract-gate.ts';
import { referenceObservationSchema } from './reference-investigation.ts';
import { videoFrameReadSchema } from './video-frame-coverage.ts';
import { requiredRuleReadCurrent } from './game-required-rule-read.ts';
import { subagentMemoryPageContext } from './subagent-memory-page.ts';
import { archiveSearchInput } from './search-archive.ts';
import type { EngineSnapshot } from './engine-snapshot.ts';
import type { IsolatedExecutor } from './isolation.ts';
import type { WorkflowService } from './workflows.ts';
import type { TraceService } from './trace.ts';
const digest = (value: unknown) => createHash('sha256').update(JSON.stringify(value)).digest('hex');

/** Bind the builtin result to what Main actually received. Never hash the
 * wrapper, query, cursor, checkpoint or task ID as evidence of new reading. */
export function goalReferencePage(
  name: string, args: unknown, value: unknown, details: unknown, displayed: string | undefined,
  scope: { ownerId: string; projectId: string; sessionId: string; runIds: ReadonlySet<string> },
): GoalToolObservation['referencePage'] {
  if (!displayed || !value || typeof value !== 'object') return;
  const page = value as Record<string, unknown>;
  const keys = new Set<string>();
  const add = (body: unknown) => {
    if (typeof body === 'string' && body.trim()) keys.add(digest(['reference-text', body]));
  };
  if (name === 'read_subagent_memory') {
    if (subagentMemoryPageContext(args, JSON.stringify(page), details, false, displayed.length, scope) !== displayed)
      return;
    add(page.text);
  } else if (name === 'project_memory') {
    if (page.dataOnly !== true || page.grantsPermissions !== false || page.restart ||
        JSON.stringify(page) !== displayed) return;
    for (const group of ['memories', 'provisional', 'trials', 'entries', 'topics']) {
      const rows = page[group];
      for (const row of Array.isArray(rows) ? rows : [rows]) {
        if (row && typeof row === 'object') add(group === 'topics' ? row.name : row.text ?? row.claim);
      }
    }
  } else if ((name === 'search_archive' || name === 'search_tool_result') && Array.isArray(page.matches)) {
    if (name === 'search_tool_result') {
      // The builtin has already authenticated this exact archive and its visible run.
      const request = archiveSearchInput.safeParse(args);
      if (!request.success || request.data.ref !== page.ref || request.data.view !== page.view ||
          JSON.stringify(page) !== displayed) return;
    }
    for (const hit of page.matches) {
      if (typeof hit?.snippet !== 'string') continue;
      if (name === 'search_archive' && (hit.owner !== scope.ownerId || hit.projectId !== scope.projectId ||
          !scope.runIds.has(hit.runId))) continue;
      const encoded = JSON.stringify(hit.snippet);
      if (!displayed.includes('"snippet":' + encoded) && !displayed.includes('"snippet": ' + encoded)) continue;
      // SQLite highlights and a new receipt inside the same excerpt are not new facts.
      add(hit.snippet.replace(/[〔〕]/gu, '')
        .replace(/"(?:id|ref|jobId|taskId|runId|callId|requestId|checkpointId)"\s*:\s*"[^"]*"/gu, ''));
    }
  }
  if (keys.size) return { tool: name, keys: [...keys] };
}
/** Distinguish different failing targets without fragmenting retries by timeouts or pagination. */
function failureTarget(args: unknown) {
  if (!args || typeof args !== 'object') return;
  const values = args as Record<string, unknown>;
  const keys = ['action', 'path', 'entry', 'script', 'assetId', 'referenceId', 'taskId', 'messageId', 'command', 'cwd', 'process_id'];
  const target = keys.filter(key => typeof values[key] === 'string').map(key => [key, values[key]]);
  return target.length ? digest(target) : undefined;
}
const writes = new Set([
  'write_file',
  'edit_file',
  'delete_file',
  'promote_visual_candidate',
  'import_generated_asset',
  'import_reference_frame',
  'prepare_game_asset',
  'prepare_frontend_engine',
  'edit_game_asset_slot',
  'apply_subagent_changes',
  'rollback_shared_changes',
]);
const probes = new Set([
  'run_browser_playtest',
  'run_godot_playtest',
  'run_godot',
  'complete_goal',
]);
export function goalEnvironmentProjection(
  bootstrap: CloudBootstrap,
  backend: string,
  projectRevision: number,
  hostRuntimeVersion?: string,
) {
  return {
    backend,
    projectRevision,
    ...(hostRuntimeVersion !== undefined ? { hostRuntimeVersion } : {}),
    ...(typeof bootstrap.runtimeVersion === 'string' &&
    /^[a-f0-9]{64}$/i.test(bootstrap.runtimeVersion)
      ? { backendRuntimeVersion: bootstrap.runtimeVersion }
      : {}),
    model: bootstrap.model,
    ...(bootstrap.agentModelRouting &&
    (bootstrap.agentModelRouting.mode !== 'configured' || bootstrap.agentModelRouting.revision > 0)
      ? { agentModelRouting: {
          mode: bootstrap.agentModelRouting.mode,
          revision: bootstrap.agentModelRouting.revision,
          roles: bootstrap.agentModelRouting.roles,
        } } : {}),
    permissions: bootstrap.permissions,
    plugins: bootstrap.plugins
      .map((p) => ({ id: p.id, installed: p.installed, enabled: p.enabled, tools: p.tools }))
      .sort((a, b) => a.id.localeCompare(b.id)),
    skills: bootstrap.skills
      .filter((s) => s.enabled)
      .map((s) => ({ id: s.id, updatedAt: s.updatedAt }))
      .sort((a, b) => a.id.localeCompare(b.id)),
  };
}
export function goalEnvironment(
  bootstrap: CloudBootstrap,
  backend: string,
  projectRevision: number,
  hostRuntimeVersion?: string,
) {
  // Preserve the exact historical projection and JSON property order.
  return digest(goalEnvironmentProjection(bootstrap, backend, projectRevision, hostRuntimeVersion));
}
/** Real source manifests stay outside the model's prose and can invalidate old observations. */
export class GoalObserver {
  private readonly runtimeVersion?: string;
  private snapshot?: EngineSnapshot;
  private environmentVersion?: string;
  private activeErrors: string[] = [];
  private timer?: ReturnType<typeof setTimeout>;
  private lastBootstrap?: CloudBootstrap;
  private pendingWrites = new Map<string, number>();
  // Historical coverage cannot establish availability in a newly resumed
  // context. Track actual pages delivered in this run, independent of progress.
  private runReadCoverage: GoalReadCoverage[] = [];
  private pendingReadRestorations = new Map<string, GoalFileInspection>();
  private waitingReadRestorations = new Set<string>();
  private pendingSearchRestorations = new Set<string>();
  private runSearchCalls = new Set<string>();
  private readCallKey(name: string, args: unknown, callId?: string) {
    return callId ? 'call/' + callId : 'args/' + digest({ name, args });
  }
  private observationQueue: Promise<unknown> = Promise.resolve();
  private serial<T>(fn: () => Promise<T>): Promise<T> {
    const next = this.observationQueue.then(fn);
    this.observationQueue = next.catch(() => {});
    return next;
  }
  rebaseRequested = false;
  constructor(
    private o: {
      owner: string;
      session: string;
      run: string;
      goal: AgentGoal;
      root: string;
      backend: string;
      projectRevision: number;
      runtimeVersion?: string;
      executor: IsolatedExecutor;
      workflows: WorkflowService;
      traces: TraceService;
      signal: AbortSignal;
      stop: (reason: string) => void;
      collaboration: () => {
        unresolvedChildren: number;
        conflictedLeases: number;
        contradictedChildren: number;
      };
      expectedPaths?: (name: string, args: unknown) => string[];
    },
  ) {
    this.runtimeVersion = o.runtimeVersion;
  }
  private async source(): Promise<EngineSnapshot> {
    for (let attempt = 0; ; attempt++) {
      try {
        return await this.o.executor.file<EngineSnapshot>(
          this.o.root,
          false,
          'fingerprint_project',
          {},
          this.o.signal,
        );
      } catch (e) {
        if (
          this.o.signal.aborted ||
          attempt >= 2 ||
          !/采集.*变化|采集.*修改|文件.*变化|工程.*修改/.test(e instanceof Error ? e.message : '')
        )
          throw e;
        await delay(30, undefined, { signal: this.o.signal });
      }
    }
  }
  private paths(before: EngineSnapshot | undefined, after: EngineSnapshot | undefined) {
    if (!before || !after) return [];
    return after.files
      .filter((f) => before.files.find((v) => v.path === f.path)?.sha256 !== f.sha256)
      .map((f) => f.path)
      .concat(
        before.files.filter((f) => !after.files.some((v) => v.path === f.path)).map((f) => f.path),
      );
  }
  private writePaths(name: string, args: unknown) {
    if (shellMutationNames.includes(name)) return [];
    if (name === 'prepare_game_asset' || name === 'prepare_frontend_engine') {
      const path = (args as { outputDir?: unknown })?.outputDir;
      if (
        typeof path !== 'string' ||
        !path ||
        path.endsWith('/') ||
        path.startsWith('/') ||
        path.split('/').some((p) => !p || p.startsWith('.') || /[\\\u0000-\u001f]/.test(p))
      )
        return [];
      return [path + '/'];
    }
    if (this.o.expectedPaths)
      return this.o.expectedPaths(name, args).map((p) => p.replace(/^\.\//, ''));
    const a = args as { path?: string; targetPath?: string };
    const path = a?.path || a?.targetPath;
    return path ? [path.replace(/^\.\//, '')] : [];
  }
  private pendingPath(path: string) {
    return [...this.pendingWrites.keys()].some(
      (p) => p === path || (p.endsWith('/') && path.startsWith(p)),
    );
  }
  private record(input: GoalCheckpointInput) {
    const result = this.o.workflows.checkpoint(this.o.owner, this.o.goal.id, this.o.run, input);
    this.o.traces.append(this.o.owner, this.o.run, {
      kind: 'goal.checkpoint',
      name: '真实执行检查点',
      spanId: this.o.run,
      status: result.review.action,
      payload: {
        contractHash: result.goal.contractHash,
        checkpointId: result.checkpoint.id,
        input,
        review: result.review,
      },
    });
    if (['blocked', 'budget_limited', 'credit_limited'].includes(result.goal.status))
      this.o.stop(result.goal.reason || '目标执行保护已停止本轮');
    return result;
  }
  private collaboration() {
    const state = this.o.collaboration();
    this.o.traces.append(this.o.owner, this.o.run, {
      kind: 'collaboration.checkpoint',
      name: '主子任务与共享状态核对',
      spanId: this.o.run,
      payload: state,
    });
    return state;
  }
  /** Last host-observed manifest, refreshed on start, writes and drift probes.
   * This exposes no model-authored source claim and performs no history scan. */
  currentSource(): Readonly<EngineSnapshot> | undefined {
    return this.snapshot;
  }
  hasCurrentSourceInspection() {
    return (
      !this.rebaseRequested &&
      this.runReadCoverage.some(
        (page) =>
          page.ranges.some(([start, end]) => end > start) &&
          this.snapshot?.files.some(
            (file) => file.path === page.path && file.sha256 === page.fileSha256,
          ),
      )
    );
  }
  async start(bootstrap: CloudBootstrap) {
    this.lastBootstrap = bootstrap;
    this.snapshot = await this.source();
    this.environmentVersion = goalEnvironment(
      bootstrap,
      this.o.backend,
      this.o.projectRevision,
      this.runtimeVersion,
    );
    const current = this.o.workflows.goal(this.o.owner, this.o.session)!;
    this.activeErrors = current.runtime?.activeErrors || [];
    this.record({
      phase: 'start',
      sourceVersion: this.snapshot.sha256,
      environmentVersion: this.environmentVersion,
      activeErrors: this.activeErrors,
      ...this.collaboration(),
    });
    // Continuous Goals have no cumulative wall-clock deadline. Individual tool
    // and model requests retain their own cancellation and timeout boundaries.
  }
  before(
    name: string,
    args: unknown,
    current: CloudBootstrap,
    preparedTool?: object,
    callId?: string,
    originalFunctionalSliceRead?: object,
  ) {
    return this.serial(() => this.beforeNow(name, args, current, preparedTool, callId, originalFunctionalSliceRead));
  }
  private async beforeNow(
    name: string,
    args: unknown,
    current: CloudBootstrap,
    preparedTool?: object,
    callId?: string,
    originalFunctionalSliceRead?: object,
  ) {
    this.lastBootstrap = current;
    const environment = goalEnvironment(
      current,
      this.o.backend,
      this.o.projectRevision,
      this.runtimeVersion,
    );
    const next =
      writes.has(name) ||
      shellMutationNames.includes(name) ||
      probes.has(name) ||
      name === 'inspect_module_links' ||
      name.startsWith('mcp_') ||
      (name === 'update_plan' &&
        this.o.workflows.goal(this.o.owner, this.o.session)?.runtime?.action === 'rebase') ||
      (['read_file', 'search_project'].includes(name) &&
        requiresExecution(this.o.workflows.goal(this.o.owner, this.o.session)?.runtime))
        ? await this.source()
        : this.snapshot;
    const changed = this.paths(this.snapshot, next);
    const pendingOwnChange = changed.length > 0 && changed.every((p) => this.pendingPath(p));
    const drift =
      (!!this.snapshot && !!next && next.sha256 !== this.snapshot.sha256 && !pendingOwnChange) ||
      (!!this.environmentVersion && environment !== this.environmentVersion);
    if (drift) {
      this.o.traces.append(this.o.owner, this.o.run, {
        kind: 'environment.checkpoint',
        name: '外部变化使旧观察失效',
        spanId: this.o.run,
        status: 'blocked',
        payload: {
          drift: true,
          blocked: true,
          sourceVersion: next?.sha256,
          previousSourceVersion: this.snapshot?.sha256,
          environmentVersion: environment,
          previousEnvironmentVersion: this.environmentVersion,
        },
      });
      this.snapshot = next;
      this.environmentVersion = environment;
      this.rebaseRequested = true;
      this.record({
        phase: 'start',
        sourceVersion: next?.sha256,
        environmentVersion: environment,
        externalChange: true,
        ...this.collaboration(),
      });
      return {
        allowed: false,
        action: 'rebase' as const,
        reason: '工程或模型/权限环境已变化；已保存状态，下一轮重新核对实际文件与计划后继续。',
      };
    }
    // Only project-local pages can share coverage. Leave the original call
    // untouched so the file executor still checks the exact requested path.
    const localPath =
      name === 'read_file' && typeof (args as { path?: unknown })?.path === 'string'
        ? projectDeliveryPath(this.o.root, (args as { path: string }).path)
        : undefined;
    const requestedPath = localPath && normalizeReadPath(localPath);
    const fileSha = next?.files.find((file) => file.path === requestedPath)?.sha256;
    const covered = this.o.workflows.coveredReadPage(
      this.o.owner,
      this.o.session,
      name,
      name === 'read_file' ? { ...(args as object), path: requestedPath || undefined } : args,
      fileSha,
    );
    const searchKey = digest({ args, source: next?.sha256 });
    const mayRestoreSearch = name === 'search_project' && !this.runSearchCalls.has(searchKey);
    const reservedCoverage = [...this.pendingReadRestorations.values()].reduce(
      (coverage, page) => mergeReadCoverage(coverage, page).coverage,
      this.runReadCoverage,
    );
    if (covered && mergeReadCoverage(reservedCoverage, covered).newChars === 0) {
      const inFlight = mergeReadCoverage(this.runReadCoverage, covered).newChars > 0;
      if (inFlight) this.waitingReadRestorations.add(this.readCallKey(name, args, callId));
      return {
        allowed: false,
        action: inFlight ? ('continue' as const) : ('change_strategy' as const),
        reason: inFlight
          ? '同一区间正在补读，等待该调用返回后使用其内容；未启动重复读取。'
          : '本轮已读取当前版本的这个区间，改offset/limit不会提供新信息。请使用已返回的内容实施修复或验证；确有缺失时读取本轮尚未取得的区间。',
      };
    }
    const guarded = this.o.workflows.guard(
      this.o.owner,
      this.o.goal.id,
      {
        name,
        argsSha256: digest(args),
        args:
          args && typeof args === 'object' && !Array.isArray(args)
            ? (args as Record<string, unknown>)
            : undefined,
        affectedPaths: this.writePaths(name, args),
        preparedTool,
        originalFunctionalSliceRead,
      },
      !!covered || mayRestoreSearch,
    );
    if (guarded.allowed && covered)
      this.pendingReadRestorations.set(this.readCallKey(name, args, callId), covered);
    if (guarded.allowed && mayRestoreSearch) {
      this.runSearchCalls.add(searchKey);
      this.pendingSearchRestorations.add(this.readCallKey(name, args, callId));
    }
    if (guarded.allowed && writes.has(name))
      for (const path of this.writePaths(name, args))
        this.pendingWrites.set(path, (this.pendingWrites.get(path) || 0) + 1);
    return guarded;
  }
  after(
    name: string,
    args: unknown,
    succeeded: boolean,
    error: string | undefined,
    verified: GoalVerifiedObservation[] = [],
    waiting = false,
    resultSha256?: string,
    quality?: { passed: boolean; reason?: string; key?: string; supersedes?: string },
    observation?: GoalToolObservation,
    callId?: string,
  ) {
    return this.serial(() =>
      this.afterNow(
        name,
        args,
        succeeded,
        error,
        verified,
        waiting,
        resultSha256,
        quality,
        observation,
        callId,
      ),
    );
  }
  private async afterNow(
    name: string,
    args: unknown,
    succeeded: boolean,
    error: string | undefined,
    verified: GoalVerifiedObservation[] = [],
    waiting = false,
    resultSha256?: string,
    quality?: { passed: boolean; reason?: string; key?: string; supersedes?: string },
    hostObservation?: GoalToolObservation,
    callId?: string,
  ) {
    const before = this.snapshot;
    // Shell output alone cannot establish a write. Recheck actual content
    // even after a non-zero exit, since a command may fail after editing.
    if (writes.has(name) || shellMutationNames.includes(name) || probes.has(name) ||
        name === 'inspect_module_links' || name.startsWith('mcp_'))
      this.snapshot = await this.source();
    let inspection: GoalToolObservation['inspection'];
    const parsedInspection = inspectionSchema.safeParse(hostObservation?.inspection);
    const inspectedPath = parsedInspection.success &&
      projectDeliveryPath(this.o.root, parsedInspection.data.path);
    if (
      ['read_file', 'search_project'].includes(name) &&
      succeeded &&
      inspectedPath &&
      parsedInspection.success &&
      (parsedInspection.data.origin === undefined ||
        parsedInspection.data.origin === 'project-file')
    ) {
      const candidate = {
        ...parsedInspection.data,
        path: normalizeReadPath(inspectedPath),
      };
      if (
        this.snapshot?.files.find((file) => file.path === candidate.path)?.sha256 !==
        candidate.fileSha256
      )
        this.snapshot = await this.source();
      if (
        this.snapshot?.files.some(
          (file) => file.path === candidate.path && file.sha256 === candidate.fileSha256,
        )
      )
        inspection = candidate;
    }
    if (
      ['read_tool_result', 'read_game_version'].includes(name) &&
      succeeded &&
      parsedInspection.success &&
      parsedInspection.data.origin === 'tool-archive' &&
      parsedInspection.data.archiveRef &&
      [
        'archive/' + parsedInspection.data.archiveRef,
        'archive/' + parsedInspection.data.archiveRef + '/result',
      ].includes(parsedInspection.data.path)
    )
      inspection = parsedInspection.data;
    if (
      name === 'read_subagent_log' &&
      succeeded &&
      parsedInspection.success &&
      subagentInspectionMatches(parsedInspection.data, args)
    )
      inspection = parsedInspection.data;
    const restorationKey = this.readCallKey(name, args, callId);
    const restorationWaiting = this.waitingReadRestorations.delete(restorationKey);
    const searchCandidate = this.pendingSearchRestorations.delete(restorationKey);
    const requestedRestoration =
      this.pendingReadRestorations.get(restorationKey) ||
      (searchCandidate && inspection && name === 'search_project'
        ? this.o.workflows.coveredReadPage(
            this.o.owner,
            this.o.session,
            'read_file',
            {
              path: inspection.path,
              offset: inspection.offset,
              limit: inspection.end - inspection.offset,
            },
            inspection.fileSha256,
          )
        : undefined);
    if (!restorationWaiting) this.pendingReadRestorations.delete(restorationKey);
    const restored = !!(
      succeeded &&
      !error &&
      requestedRestoration &&
      inspection &&
      ['path', 'fileSha256', 'offset', 'end', 'totalChars'].every(
        (key) =>
          inspection[key as keyof GoalFileInspection] ===
          requestedRestoration[key as keyof GoalFileInspection],
      ) &&
      mergeReadCoverage(this.runReadCoverage, inspection).newChars > 0
    );
    if (inspection)
      this.runReadCoverage = mergeReadCoverage(this.runReadCoverage, inspection).coverage;
    if (restored)
      this.o.traces.append(this.o.owner, this.o.run, {
        kind: 'goal.context_restored',
        name: '补回主 Agent 当前轮缺失的已读内容',
        spanId: this.o.run,
        status: 'observed',
        payload: { tool: name, inspection, progressGranted: false, grantsAcceptance: false },
      });
    const execution =
      probes.has(name) && hostObservation?.execution?.sourceVersion === this.snapshot?.sha256
        ? hostObservation?.execution
        : undefined;
    const reference =
      name === 'get_perception_result' && succeeded && !error
        ? referenceObservationSchema.safeParse(hostObservation?.referenceObservation)
        : undefined;
    const videoRead = succeeded && !error && ['list_references', 'inspect_playtest_capture'].includes(name)
      ? videoFrameReadSchema.safeParse(hostObservation?.videoObservationRead) : undefined;
    const requiredRuleRead = succeeded && !error && ['list_references', 'analyze_reference'].includes(name) &&
      requiredRuleReadCurrent(hostObservation?.requiredRuleRead, this.o.owner,
        this.o.workflows.goal(this.o.owner, this.o.session)) ? hostObservation!.requiredRuleRead : undefined;
    const changed = this.paths(before, this.snapshot);
    const expected = this.writePaths(name, args);
    const unexpected =
      writes.has(name) &&
      changed.some(
        (path) =>
          !expected.some((p) => p === path || (p.endsWith('/') && path.startsWith(p))) &&
          !this.pendingPath(path),
      );
    if (writes.has(name))
      for (const path of expected) {
        const remaining = (this.pendingWrites.get(path) || 0) - 1;
        if (remaining > 0) this.pendingWrites.set(path, remaining);
        else this.pendingWrites.delete(path);
      }
    if (unexpected) this.rebaseRequested = true;
    if (!waiting && (!succeeded || error) && probes.has(name))
      this.activeErrors = [error || '实际运行未通过'];
    if (name === 'prepare_game_asset' && quality) {
      const prefix = '素材检查未通过：',
        key = quality.key || 'unknown';
      this.activeErrors = this.activeErrors.filter((e) => {
        if (!e.startsWith(prefix)) return true;
        try {
          const saved = JSON.parse(e.slice(prefix.length));
          return (
            saved.key !== key &&
            !(quality.passed && quality.supersedes && saved.key === quality.supersedes)
          );
        } catch {
          return true;
        }
      });
      if (!quality.passed)
        this.activeErrors.push(
          prefix +
            JSON.stringify({
              key,
              reason: quality.reason || '透明像素、空帧、裁边或中心轴需要修复',
            }),
        );
    }
    const acceptedVerified = isPrivateReferenceTool(name) ||
      ['project_memory', 'search_archive', 'search_tool_result'].includes(name)
      ? [] : verified;
    if (acceptedVerified.some((v) => v.kind === 'engine-job' || v.kind === 'playtest'))
      this.activeErrors = this.activeErrors.filter((e) => e.startsWith('素材检查未通过：'));
    const observation = acceptedVerified.map((v) => ({
      ...v,
      sourceVersion: this.snapshot!.sha256,
      environmentVersion: this.environmentVersion,
    }));
    const result = this.record({
      phase: 'tool',
      sourceVersion: this.snapshot?.sha256,
      environmentVersion: this.environmentVersion,
      externalChange: unexpected,
      ...(this.o.workflows.goal(this.o.owner, this.o.session)?.evidencePolicy !== 'artifact' &&
      (writes.has(name) || shellMutationNames.includes(name)) &&
      succeeded &&
      !error &&
      !unexpected &&
      changed.length > 0 &&
      changed.every(
        (path) => path !== 'docs/game-contract.json' && gameContractDocumentationPath(path),
      )
        ? { sourceChangeKind: 'documentation' as const }
        : {}),
      // A saved plan is an administrative bridge to actual execution, not a new
      // core operation. Keep the historical loop/failure ledger intact without
      // letting it stop the bridge before the next real repair or verification.
      // Durable waits and validated preview-resource control are not game runs.
      // None of these bridges clears history or counts as verified progress.
      // Restoring verified old bytes fills a context gap. It neither resets the
      // failure ledger nor triggers a fresh loop stop before a repair can run.
      ...(waiting ||
      restorationWaiting ||
      restored ||
      (name === 'update_plan' && succeeded && !error)
        ? {}
        : { operation: {
            name, argsSha256: digest(args), resultSha256, succeeded, error,
            ...(!succeeded ? {
              failureTargetSha256: failureTarget(args),
              failureDetailSha256: hostObservation?.failureDetailSha256,
            } : {}),
          } }),
      ...(inspection ? { inspection } : {}),
      ...(succeeded && !error && hostObservation?.referencePage?.tool === name
        ? { referencePage: hostObservation.referencePage } : {}),
      ...(execution ? { execution } : {}),
      ...(reference?.success ? { referenceObservation: reference.data } : {}),
      ...(videoRead?.success ? { videoObservationRead: videoRead.data } : {}),
      ...(requiredRuleRead ? { requiredRuleRead } : {}),
      verifiedEvidence: observation,
      activeErrors: this.activeErrors,
      ...this.collaboration(),
    });
    if (unexpected)
      this.o.traces.append(this.o.owner, this.o.run, {
        kind: 'environment.checkpoint',
        name: '写入期间出现额外文件变化',
        spanId: this.o.run,
        status: 'blocked',
        payload: { drift: true, blocked: true, changedPaths: changed.slice(0, 40), expected },
      });
    return result;
  }
  acceptance(evidence: GoalEvidence[], current: CloudBootstrap, phaseOnly = false) {
    return this.serial(() => this.acceptanceNow(evidence, current, phaseOnly));
  }
  private async acceptanceNow(evidence: GoalEvidence[], current: CloudBootstrap, phaseOnly: boolean) {
    const next = await this.source(),
      environment = goalEnvironment(
        current,
        this.o.backend,
        this.o.projectRevision,
        this.runtimeVersion,
      );
    if (this.snapshot?.sha256 !== next.sha256 || this.environmentVersion !== environment) {
      this.snapshot = next;
      this.environmentVersion = environment;
      this.rebaseRequested = true;
      this.record({
        phase: 'acceptance',
        sourceVersion: next.sha256,
        environmentVersion: environment,
        externalChange: true,
        verifiedEvidence: [],
      });
      throw Error('验收期间源码或环境发生变化，不能把旧通过证据用于当前版本。');
    }
    const checked = evidence.map((e) => ({
      ...e,
      sourceVersion: next.sha256,
      environmentVersion: environment,
      verifiedAt: new Date().toISOString(),
      runId: this.o.run,
    }));
    // A phase proposal may still fail dependency/coverage validation. Bind its
    // evidence to current bytes without minting global progress or acceptance.
    // Only WorkflowService's successful save persists the phase receipt.
    if (phaseOnly) return checked;
    if (
      !phaseOnly && (this.o.goal.evidencePolicy === 'artifact' ||
      checked.some((e) => e.kind === 'engine-job' || e.kind === 'playtest'))
    )
      this.activeErrors = this.activeErrors.filter((e) => e.startsWith('素材检查未通过：'));
    this.record({
      phase: 'acceptance',
      sourceVersion: next.sha256,
      environmentVersion: environment,
      activeErrors: this.activeErrors,
      ...this.collaboration(),
      verifiedEvidence: checked.map((e) => ({
        kind: e.kind,
        ref: e.ref,
        ...(e.projectRef && { projectRef: e.projectRef }),
        sha256: e.sha256!,
        sourceVersion: next.sha256,
        environmentVersion: environment,
        ...(e.engine ? { engine: e.engine } : {}),
        ...(e.assessment ? { assessment: e.assessment } : {}),
        ...(e.replay ? { replay: e.replay } : {}),
      })),
    });
    return checked;
  }
  finish(current: CloudBootstrap, projectRevision = this.o.projectRevision) {
    return this.serial(() => this.finishNow(current, projectRevision));
  }
  private async finishNow(current: CloudBootstrap, projectRevision = this.o.projectRevision) {
    clearTimeout(this.timer);
    if (this.o.signal.aborted) return;
    const next = await this.source();
    const environment = goalEnvironment(
      current,
      this.o.backend,
      projectRevision,
      this.runtimeVersion,
    );
    if (this.snapshot?.sha256 !== next.sha256 || this.environmentVersion !== environment) {
      this.o.workflows.invalidateEvidence(
        this.o.owner,
        this.o.session,
        '验收结束前检测到工程被外部修改，须重新核验。',
      );
      this.rebaseRequested = true;
    }
    this.snapshot = next;
    this.environmentVersion = environment;
    this.record({
      phase: 'finish',
      sourceVersion: next.sha256,
      environmentVersion: this.environmentVersion,
      activeErrors: this.activeErrors,
      ...this.collaboration(),
    });
  }
  dispose() {
    clearTimeout(this.timer);
  }
}
