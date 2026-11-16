import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { readFile, writeFile } from 'node:fs/promises';
import { dirname, join, resolve } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { parseArgs } from 'node:util';
import { authenticateReferenceRuntime } from './reference-game-runtime.mjs';
import { snapshotEngineProject } from '../apps/agent/engine-snapshot.ts';

// The base audit certifies all original chains, HTTP bodies, submitted source,
// stop and CAS. This supplement independently reads the plan/focus records.
// No production plan selector, Store, migration, worker or provider is used.
const { values } = parseArgs({ options: {
  base: { type: 'string' }, output: { type: 'string' },
  mode: { type: 'string', default: 'current' },
} });
assert(values.base && values.output);
assert(['current', 'historical'].includes(values.mode!));
const historical = values.mode === 'historical';
const hash = (v: string | Buffer) => createHash('sha256').update(v).digest('hex');
const digest = (v: unknown) => hash(JSON.stringify(v));
const baseBytes = await readFile(resolve(values.base)), base = JSON.parse(baseBytes.toString());
assert.equal(base.protocol, 'stopped-source-main-native-audit-v1');
assert.equal(base.grantsAcceptance, false);
assert.equal(base.fullGoalComplete, false);
assert.equal(base.cases.length, 3);
const cases: any[] = [];
for (const previous of base.cases) {
  const bytes = await readFile(previous.evidence), e = JSON.parse(bytes.toString());
  assert.equal(hash(bytes), previous.evidenceSha256);
  assert(e.cleanupComplete && e.planContinuation);
  assert.equal(e.planHistory === true, historical, 'History requires an explicit audit mode');
  assert.equal(e.planContinuationCalls, 1);
  assert.equal(e.control, false); assert.equal(e.boundary, 'none');
  assert.equal(e.decision, 'integrate_requested');
  assert.equal(e.paidCalls, 0); assert.equal(e.fullGoalComplete, false);
  const runtime = await authenticateReferenceRuntime(e.evaluatedRuntime.root, e.evaluatedRuntime.sha256);
  assert.equal(e.evaluatedRuntime.mode, 'frozen-release');
  assert.equal(runtime.sha256, e.exitAuthentication.sha256);
  const database = join(dirname(previous.evidence), 'agent/local.sqlite');
  const databaseBefore = hash(await readFile(database));
  const db = new DatabaseSync(database, { readOnly: true });
  db.exec('BEGIN');
  const get = (kind: string, id: string) => {
    const row = db.prepare('SELECT data FROM records WHERE kind=? AND id=? AND owner=?')
      .get(kind, id, e.owner) as { data: string } | undefined;
    assert(row, 'Missing original ' + kind + ':' + id); return JSON.parse(row.data);
  };
  const rows = (kind: string) => (db.prepare('SELECT data FROM records WHERE kind=? AND owner=?')
    .all(kind, e.owner) as { data: string }[]).map(v => JSON.parse(v.data));
  const payload = (event: any) => {
    const p = get('trace-payload', event.payloadRef);
    assert.equal(hash(p.text), p.sha256); assert.equal(p.sha256, event.payloadSha256);
    return JSON.parse(p.text);
  };
  try {
    const events = rows('trace-event');
    const selected = events.filter(v => v.kind === 'goal.execution_focus.selected');
    assert.equal(selected.length, 1);
    const focus = payload(selected[0]), operation = focus.planOperation;
    assert(operation);
    assert.equal(operation.goalId, e.original.goalBinding.goalId);
    assert.equal(operation.contractHash, e.original.goalBinding.contractHash);
    assert.equal(operation.taskId, e.taskId);
    assert.equal(operation.stepId, 'source-review');
    assert.deepEqual(focus.tools, ['update_plan']);
    const initialRevision = historical ? 3 : 2;
    assert.equal(focus.planRevision, initialRevision);
    const claim = get('goal-execution-focus', focus.key);
    assert.deepEqual(claim.planOperation, operation);
    assert.equal(claim.sourceVersion, focus.sourceVersion);
    assert.equal(claim.planRevision, focus.planRevision);
    const mergeDetail = get('tool-detail', operation.archiveRef);
    const rawMerge = get('tool-payload', mergeDetail.id);
    assert.equal(mergeDetail.name, 'apply_subagent_changes');
    if (historical) {
      assert.equal(operation.originalRunId, e.originalMergeRunId);
      assert.equal(mergeDetail.runId, operation.originalRunId);
      assert.equal(selected[0].traceId, e.laterMain.id);
      assert.notEqual(mergeDetail.runId, selected[0].traceId);
      assert.equal(claim.runId, selected[0].traceId);
      const originalRun = get('run', mergeDetail.runId), planningRun = get('run', selected[0].traceId);
      assert.equal(originalRun.status, 'completed');
      assert(Date.parse(originalRun.endedAt) <= Date.parse(planningRun.startedAt));
      for (const r of [originalRun, planningRun]) {
        assert.equal(r.goalId, operation.goalId); assert.equal(r.projectId, e.projectId);
        assert.equal(r.sessionId, e.sessionId); assert.equal(r.workMode, 'goal');
      }
      const priorPlan = rows('tool-detail').filter(v => v.runId === mergeDetail.runId && v.name === 'update_plan');
      assert(priorPlan.length);
      for (const p of priorPlan) {
        const raw = get('tool-payload', p.id);
        assert.equal(hash(raw.text), p.sha256); assert.equal(p.isError, false);
        const arguments_ = JSON.parse(raw.text).arguments;
        assert(arguments_.steps.every((s: any) => !/^(?:合并|merge\b)/iu.test(s.text)));
      }
      const authored = rows('tool-detail').filter(v => v.toolCallId === 'later-main-active-merge-plan');
      assert.equal(authored.length, 1); assert.equal(authored[0].runId, planningRun.id);
      assert.equal(authored[0].isError, false);
      const raw = get('tool-payload', authored[0].id);
      assert.equal(hash(raw.text), authored[0].sha256);
      const arguments_ = JSON.parse(raw.text).arguments;
      assert.equal(arguments_.steps[0].text, '合并 gameplay/game.js 后核验真实入口与完整音画');
      assert.equal(arguments_.steps[0].status, 'in_progress');
      const originalCheckpoints = rows('goal-checkpoint').filter(v => v.runId === originalRun.id);
      assert(originalCheckpoints.length);
      for (const cp of originalCheckpoints) {
        const { sha256, ...body } = cp;
        assert.equal(digest(body), sha256);
        assert.equal(cp.goalId, operation.goalId); assert.equal(cp.contractHash, operation.contractHash);
        assert.equal(cp.projectId, e.projectId); assert.equal(cp.sessionId, e.sessionId);
      }
    } else {
      assert.equal(mergeDetail.runId, selected[0].traceId);
      if (operation.originalRunId !== undefined) assert.equal(operation.originalRunId, mergeDetail.runId);
    }
    assert.equal(mergeDetail.state, 'completed'); assert.equal(mergeDetail.isError, false);
    assert.equal(hash(rawMerge.text), operation.payloadSha256);
    assert.equal(mergeDetail.sha256, operation.payloadSha256);
    const merged = JSON.parse(JSON.parse(rawMerge.text).result.content[0].text);
    assert.equal(merged.status, 'merged');
    assert.equal(merged.id, operation.taskId);
    assert.equal(merged.checkpointId, operation.checkpointId);
    const point = get('shared-checkpoint', operation.checkpointId);
    assert.equal(point.status, 'applied');
    assert.deepEqual(operation.files, point.files.map((f: any) => ({ path: f.path, sha256: f.afterSha256 })));
    const key = digest(['main-merge-plan-v1', operation.goalId, operation.contractHash,
      operation.archiveRef, operation.payloadSha256, operation.checkpointId]);
    assert.equal(focus.key, key);
    const system = (p: any) => p.messages.filter((m: any) => m.role === 'system')
      .map((m: any) => m.content).join('\n');
    const wires = events.filter(v => v.kind === 'model.request').map(event => ({ event, body: payload(event) }));
    const scoped = wires.filter(w => w.event.traceId === selected[0].traceId &&
      system(w.body).includes('"planOperation":'));
    assert.equal(scoped.length, 1);
    const wire = scoped[0];
    assert(system(wire.body).includes(JSON.stringify(operation)));
    assert(system(wire.body).includes('不能仅因合并成功把整项验收标为完成'));
    assert.equal(wire.body.tool_choice.function.name, 'update_plan');
    assert.deepEqual(wire.body.tools.map((t: any) => t.function.name), ['update_plan']);
    const normal = wires.find(w => w.event.traceId === wire.event.traceId &&
      w.event.sequence > wire.event.sequence && !system(w.body).includes('"planOperation":') &&
      w.body.tools?.some((t: any) => t.function.name === 'read_file'));
    assert(normal, 'Normal tools must return after the original opportunity');
    assert.deepEqual(wire.body.tools[0].function.parameters,
      normal.body.tools.find((t: any) => t.function.name === 'update_plan').function.parameters);
    const detail = rows('tool-detail').filter(v => v.toolCallId === 'main-plan-after-merge');
    assert.equal(detail.length, 1);
    const d = detail[0], raw = get('tool-payload', d.id);
    assert.equal(hash(raw.text), d.sha256);
    const value = JSON.parse(raw.text), plan = get('agent-plan', e.sessionId);
    const rejected = e.planContinuationBoundary !== 'none';
    assert.equal(d.isError, rejected); assert.equal(value.isError, rejected);
    assert.equal(claim.dispatched === true, !rejected);
    assert.equal(d.runId, selected[0].traceId); assert.equal(d.name, 'update_plan');
    assert(plan.steps.every((s: any) => s.status !== 'completed'));
    if (!rejected) {
      assert.equal(d.state, 'completed'); assert.equal(plan.revision, initialRevision + 1);
      assert.deepEqual(plan.steps, value.arguments.steps);
      assert.equal(plan.steps[0].id, 'runtime-check');
    } else {
      assert.equal(d.state, 'failed');
      assert.notEqual(plan.steps[0].id, 'runtime-check');
      if (e.planContinuationBoundary === 'plan_changed') {
        assert.equal(plan.steps[0].id, 'external-plan'); assert.equal(plan.revision, initialRevision + 1);
      } else {
        assert.equal(e.planContinuationBoundary, 'source_changed');
        assert.equal(plan.revision, initialRevision);
        assert(JSON.stringify(value.result).includes('当前工程版本已变化'));
      }
    }
    const goal = get('agent-goal', operation.goalId);
    assert.equal(goal.contractHash, operation.contractHash); assert.notEqual(goal.status, 'completed');
    const main = get('project', e.projectId);
    const source = await snapshotEngineProject(main.root, false, false);
    for (const file of operation.files)
      assert.equal(source.files.find(f => f.path === file.path)?.sha256, file.sha256);
    assert.equal(source.sha256 === focus.sourceVersion, e.planContinuationBoundary !== 'source_changed');
    assert.equal(rows('tool-detail').filter(v => v.name === 'apply_subagent_changes').length, 1);
    cases.push({ evidence: previous.evidence, evidenceSha256: hash(bytes), runtime,
      boundary: e.planContinuationBoundary, focusKey: key, originalMerge: operation,
      mode: values.mode, originalMergeRunId: mergeDetail.runId, planningRunId: selected[0].traceId,
      sourceVersion: focus.sourceVersion, finalSourceVersion: source.sha256,
      planToolArchiveRef: d.id, planToolPayloadSha256: d.sha256, planSaved: !rejected,
      ordinaryToolSchemaUnchanged: true, normalToolsRestored: true,
      databaseSha256: databaseBefore, baseEvents: previous.events, baseRequests: previous.requests,
      paidCalls: 0, fullGoalComplete: false });
  } finally { db.exec('ROLLBACK'); db.close(); }
  assert.equal(hash(await readFile(database)), databaseBefore);
}
assert.deepEqual(cases.map(c => c.boundary).sort(), ['none', 'plan_changed', 'source_changed'].sort());
assert.equal(new Set(cases.map(c => c.runtime.sha256)).size, 1);
await writeFile(resolve(values.output), JSON.stringify({
  protocol: 'lightmao-main-merge-plan-native-audit-v1',
  mode: values.mode,
  base: { path: resolve(values.base), sha256: hash(baseBytes) }, cases,
  readOnlyDatabases: true, paidCalls: 0, grantsAcceptance: false, fullGoalComplete: false,
}, null, 2) + '\n', { flag: 'wx', mode: 0o600 });
console.log(JSON.stringify({ output: resolve(values.output), cases: cases.length,
  baseEvents: cases.reduce((n, c) => n + c.baseEvents, 0), paidCalls: 0, fullGoalComplete: false }));
