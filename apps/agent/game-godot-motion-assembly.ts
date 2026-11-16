import { createHash } from 'node:crypto';
import { TOOL_CONTEXT_INDEX, TOOL_CONTEXT_JSON, type Store } from '../../packages/shared/store.ts';
import type { EngineJob, PlaytestJob, Run, ToolDetail } from '../../packages/shared/types.ts';
import type { EngineSnapshot } from './engine-snapshot.ts';
import { godotSourceFilesDigest, type GodotIntegrationReport } from './godot-integration.ts';
import { readGodotIntegrationReport } from './godot-integration-context.ts';

type Scope = { goalId: string; contractHash: string; projectId: string; sessionId: string };
type ScopedSource = { store: Pick<Store, 'get'>; owner: string; scope: Scope; source: EngineSnapshot };
const hash = (v: string) => createHash('sha256').update(v).digest('hex');
const digest = (v: unknown) => hash(JSON.stringify(v));
const sha = /^[a-f0-9]{64}$/u;
function validSnapshot(source: EngineSnapshot | undefined): source is EngineSnapshot {
  return !!source && sha.test(source.sha256) && Array.isArray(source.files) &&
    source.files.length > 0 && source.files.length <= 4096 && digest(source.files) === source.sha256 &&
    source.files.every((f, i) => typeof f.path === 'string' && f.path.length > 0 &&
      Number.isSafeInteger(f.bytes) && f.bytes >= 0 && sha.test(f.sha256) &&
      (i === 0 || source.files[i - 1].path < f.path)) &&
    source.totalBytes === source.files.reduce((n, f) => n + f.bytes, 0);
}
function scopedRun(input: Pick<ScopedSource, 'store' | 'owner' | 'scope'>, id: string | undefined) {
  const run = id && input.store.get<Run>('run', id, input.owner);
  return run && run.id === id && run.goalId === input.scope.goalId &&
    run.projectId === input.scope.projectId && run.sessionId === input.scope.sessionId;
}
export interface GodotMotionEntryInspection {
  ref: string;
  sha256: string;
  report: GodotIntegrationReport;
}

/** Read the original host tool archive, never model prose or a clipped page.
 * Unknown or unrelated inspections cannot authorise an assembly target. */
export function readCurrentGodotMotionEntry(input: ScopedSource & {
  store: Store; runIds: ReadonlySet<string>;
}): GodotMotionEntryInspection | undefined {
  if (!validSnapshot(input.source) || !input.runIds.size) return;
  const { store, owner, scope } = input;
  const rows = store.db.prepare(
    `SELECT id FROM records INDEXED BY ${TOOL_CONTEXT_INDEX}
     WHERE kind='tool-detail' AND owner=? AND json_valid(data)=1
     AND ${TOOL_CONTEXT_JSON.projectId}=? AND ${TOOL_CONTEXT_JSON.sessionId}=?
     AND ${TOOL_CONTEXT_JSON.runId} IN (SELECT value FROM json_each(?))
     AND ${TOOL_CONTEXT_JSON.name}='inspect_godot_integration'
     AND ${TOOL_CONTEXT_JSON.state}='completed' AND NOT ${TOOL_CONTEXT_JSON.isError}
     ORDER BY rowid DESC LIMIT 16`,
  ).all(owner, scope.projectId, scope.sessionId, JSON.stringify([...input.runIds])) as { id: string }[];
  for (const row of rows) {
    try {
      const detail = store.get<ToolDetail>('tool-detail', row.id, owner);
      const payload = store.get<{ id: string; text: string }>('tool-payload', row.id, owner);
      if (!detail || detail.id !== row.id || detail.ownerId !== owner ||
        detail.projectId !== scope.projectId || detail.sessionId !== scope.sessionId ||
        !input.runIds.has(detail.runId) || !scopedRun(input, detail.runId) ||
        detail.id !== hash(`${scope.projectId}\0${detail.runId}\0${detail.toolCallId}`) ||
        payload?.id !== detail.id || hash(payload.text) !== detail.sha256) continue;
      const original = JSON.parse(payload.text);
      if (original.isError !== false || original.arguments?.path !== undefined &&
        original.arguments.path !== 'project.godot' ||
        !original.arguments || Object.keys(original.arguments).some(key => key !== 'path') ||
        !Array.isArray(original.result?.content)) continue;
      const text = original.result.content.filter((p: { type: string }) => p.type === 'text')
        .map((p: { text: string }) => p.text).join('\n');
      const report = readGodotIntegrationReport(JSON.parse(text));
      if (report?.entry === 'project.godot' && report.sourceSnapshotSha256 === input.source.sha256 &&
          report.sourceFilesDigest === godotSourceFilesDigest(input.source.files.map(f => [f.path, f.sha256])))
        return { ref: detail.id, sha256: detail.sha256, report };
    } catch { /* Preserve the original archive; corrupt evidence is unavailable. */ }
  }
}

/** A real native run establishes the main scene's source version. The static
 * graph selects only a source path for a trial, never resource consumption. */
export function godotMotionAssemblyEntry(input: ScopedSource & {
  playtest: PlaytestJob | undefined; inspected: GodotMotionEntryInspection | undefined;
  manifestPath: string; helperPath: string;
}) {
  const { source, scope, playtest, inspected } = input;
  if (!validSnapshot(source) || !playtest || !inspected || !scopedRun(input, playtest.runId) ||
    playtest.projectId !== scope.projectId || playtest.sessionId !== scope.sessionId ||
    playtest.sourceSha256 !== source.sha256 || playtest.status !== 'passed' || !playtest.endedAt ||
    !['headless', 'native-window'].includes(playtest.rendering || '') ||
    !Number.isSafeInteger(playtest.inputActions) || playtest.inputActions < 1 ||
    !playtest.assertions.length || !playtest.assertions.every(a => a.passed === true) || !playtest.engineJobId) return;
  const engine = input.store.get<EngineJob>('engine-job', playtest.engineJobId, input.owner);
  const snapshot = input.store.get<EngineSnapshot & { id: string }>('engine-input', playtest.engineJobId, input.owner);
  if (!engine || engine.id !== playtest.engineJobId || engine.projectId !== scope.projectId ||
    engine.runId !== playtest.runId || engine.requestId !== 'playtest:' + playtest.id ||
    engine.action !== 'playtest' || engine.status !== 'completed' || engine.stage !== 'finished' || !engine.endedAt ||
    !engine.phases.some(p => p.name === 'playtest') || !engine.phases.length ||
    engine.phases.some(p => p.code !== 0 || p.signal !== null || p.errorCount !== 0) ||
    !validSnapshot(snapshot) || snapshot.id !== engine.id || snapshot.sha256 !== source.sha256 ||
    snapshot.sha256 !== engine.snapshot?.sha256 || snapshot.files.length !== engine.snapshot.fileCount ||
    snapshot.totalBytes !== engine.snapshot.totalBytes || snapshot.excludedCount !== engine.snapshot.excludedCount) return;
  const report = inspected.report;
  const files = new Map(source.files.map(f => [f.path, f.sha256]));
  if (report.entry !== 'project.godot' || report.sourceSnapshotSha256 !== source.sha256 ||
    report.sourceFilesDigest !== godotSourceFilesDigest(files) || report.omittedModules || report.omittedResources ||
    report.omittedIssues || report.modules.length !== source.files.filter(f => f.path.endsWith('.gd')).length ||
    new Set(report.modules.map(m => m.path)).size !== report.modules.length ||
    report.modules.some(m => files.get(m.path) !== m.sha256) ||
    report.resources.some(r => files.get(r.path) !== r.fileSha256 ||
      r.exists !== files.has(r.target) || r.targetSha256 !== files.get(r.target))) return;
  const entries = report.resources.filter(r => r.path === 'project.godot' && r.kind === 'main_scene' && r.exists);
  if (entries.length !== 1 || !entries[0].target.endsWith('.tscn')) return;
  const reached = new Set(['project.godot', entries[0].target,
    ...report.modules.filter(m => m.staticEntryReachable).map(m => m.path),
    ...report.resources.filter(r => r.consumerStaticEntryReachable).map(r => r.path)]);
  if (report.issues.some(i => reached.has(i.path) || /budget|unread|ambiguous_global_class/u.test(i.reason)) ||
    report.resources.some(r => r.consumerStaticEntryReachable &&
      [input.manifestPath, input.helperPath].includes(r.target))) return;
  const targets = report.modules.filter(m => m.staticEntryReachable &&
    m.path !== input.helperPath && !m.path.startsWith('assets/generated/')).map(m => m.path);
  if (!targets.length) return;
  const sceneScripts = report.resources.filter(r => r.path === entries[0].target && r.kind === 'ext_resource' &&
    r.exists && targets.includes(r.target)).map(r => r.target);
  const uniqueSceneScripts = [...new Set(sceneScripts)];
  return {
    targets, sameSource: true as const, engineJobId: engine.id,
    ...(uniqueSceneScripts.length === 1 ? { preferredTarget: uniqueSceneScripts[0] } : {}),
    inspection: { ref: inspected.ref, sha256: inspected.sha256, sourceSha256: source.sha256 },
    runtimeConsumption: 'unknown' as const,
  };
}
