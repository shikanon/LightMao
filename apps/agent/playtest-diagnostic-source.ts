import { createHash } from 'node:crypto';
import type { Store } from '../../packages/shared/store.ts';
import type { EngineJob, PlaytestJob, ToolDetail } from '../../packages/shared/types.ts';
import type { EngineSnapshot } from './engine-snapshot.ts';
import { playtestRuntimeSummary } from './playtests.ts';

const digest = (v: unknown) => createHash('sha256').update(JSON.stringify(v)).digest('hex');
const equal = (a: unknown, b: unknown) => JSON.stringify(a) === JSON.stringify(b);
/** Only the exact earlier projection may omit the newly extractive field. */
function summaryMatches(value: unknown, job: PlaytestJob) {
  const expected = playtestRuntimeSummary(job);
  if (equal(value, expected)) return true;
  if (!value || typeof value !== 'object' || Array.isArray(value) ||
      Object.hasOwn(value, 'declaredStartup')) return false;
  const { declaredStartup: _, ...legacy } = expected;
  return equal(value, legacy);
}
const fail = (): never => { throw Object.assign(Error('试玩诊断来源不符'), { statusCode: 404 }); };
type Scope = { ownerId: string; projectId: string; sessionId: string; runId: string };

/** Native input identity only; never grades a game or renews an old log. */
export function playtestDiagnosticSource(
  store: Store, scope: Scope, visibleRuns: ReadonlySet<string>, detail: ToolDetail,
  args: Record<string, unknown>, value: Record<string, any>,
): { observedAt: string; files: EngineSnapshot['files'] } | undefined {
  const run = ['run_browser_playtest', 'run_godot_playtest'].includes(detail.name);
  if (!run && (detail.name !== 'read_playtest_log' || detail.isError ||
      ![undefined, 'diagnostic', 'raw', 'actions'].includes(args.view as any))) return;
  const id = run ? value.id === value.logRef ? value.id : undefined
    : value.playtestId === args.jobId ? value.playtestId : undefined;
  if (typeof id !== 'string') return;
  const stored = store.get<PlaytestJob & { ownerId?: string }>('playtest', id, scope.ownerId);
  if (!stored || stored.projectId !== scope.projectId || stored.sessionId !== scope.sessionId ||
      !visibleRuns.has(stored.runId || '') || !stored.sourceSha256) return;
  const { ownerId: owner, ...job } = stored;
  if (owner !== undefined && owner !== scope.ownerId) return fail();
  if (job.id !== id || !Number.isFinite(Date.parse(job.startedAt)) ||
      Date.parse(job.startedAt) > Date.parse(detail.at) || value.sourceSha256 !== job.sourceSha256) return fail();
  if (run) {
    const { runtimeSummary, source, logRef: _, priorRulePass: __, ...result } = value;
    if (job.runId !== detail.runId || job.requestId !== `${detail.runId}:${detail.toolCallId}` ||
        !equal(result, job) || !summaryMatches(runtimeSummary, job) ||
        detail.isError !== (job.status !== 'passed')) return fail();
    const native = detail.name === 'run_godot_playtest';
    const allowed = native
      ? ['actual-godot-input-and-system-one', 'actual-godot-input-and-verified-recipe']
      : ['browser-observation-and-action-rules', 'actual-browser-input-and-action-rules',
        'actual-browser-input-and-system-one', 'actual-browser-input-and-verified-recipe'];
    if (!allowed.includes(source) || native === (job.rendering === 'browser-window')) return fail();
  } else if (value.status !== undefined && value.status !== job.status ||
      value.summary !== undefined && !summaryMatches(value.summary, job)) return fail();

  let snapshot: EngineSnapshot | undefined, observedAt: string;
  if (job.rendering === 'browser-window') {
    const preview = store.get<{
      id: string; ownerId: string; projectId: string; sessionId?: string;
      sourceSha256: string; snapshot: EngineSnapshot;
    }>('game-preview', job.previewId, scope.ownerId);
    if (!preview || preview.id !== job.previewId || preview.ownerId !== scope.ownerId ||
        preview.projectId !== job.projectId || preview.sessionId !== job.sessionId ||
        preview.sourceSha256 !== job.sourceSha256) return fail();
    // Historical browser jobs lack a timestamp before capture. Preserve them
    // as history; never manufacture a stronger capture bound from startedAt.
    if (!job.sourceObservedAt) return;
    observedAt = job.sourceObservedAt;
    if (!Number.isFinite(Date.parse(observedAt)) ||
        Date.parse(observedAt) > Date.parse(job.startedAt)) return fail();
    snapshot = preview.snapshot;
  } else if (['headless', 'native-window'].includes(job.rendering || '')) {
    const engine = store.get<EngineJob>('engine-job', job.engineJobId || '', scope.ownerId);
    if (!engine?.snapshot) return;
    if (engine.id !== job.engineJobId || engine.projectId !== job.projectId ||
        engine.runId !== job.runId || engine.action !== 'playtest' ||
        engine.requestId !== 'playtest:' + job.id || engine.snapshot.sha256 !== job.sourceSha256 ||
        !Number.isFinite(Date.parse(engine.startedAt)) ||
        Date.parse(engine.startedAt) > Date.parse(detail.at)) return fail();
    observedAt = engine.startedAt;
    const input = store.get<EngineSnapshot & { id: string }>('engine-input', engine.id, scope.ownerId);
    if (!input || input.id !== engine.id || !Array.isArray(input.files) ||
        input.files.length !== engine.snapshot.fileCount ||
        input.totalBytes !== engine.snapshot.totalBytes) return fail();
    snapshot = input;
  } else return;
  if (!snapshot || !Array.isArray(snapshot.files) || snapshot.files.length > 4096 ||
      snapshot.sha256 !== job.sourceSha256 || digest(snapshot.files) !== snapshot.sha256 ||
      snapshot.files.some((f, i, files) => typeof f.path !== 'string' ||
        !/^[a-f0-9]{64}$/u.test(f.sha256) || !Number.isSafeInteger(f.bytes) || f.bytes < 0 ||
        i > 0 && files[i - 1].path >= f.path) ||
      snapshot.totalBytes !== snapshot.files.reduce((s, f) => s + f.bytes, 0)) return fail();
  return { observedAt, files: snapshot.files };
}
