import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { readFile, writeFile } from 'node:fs/promises';
import { dirname, join, resolve } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { parseArgs } from 'node:util';
import { authenticateComparisonRuntime, authenticateComparisonSource } from './game-engine-comparison-evidence.ts';
import { authenticateReferenceRuntime } from './reference-game-runtime.mjs';
import { decodePng } from '../apps/agent/game-asset-pixels.ts';

// Reopen originals only. No Store, migration, worker, provider or case writer.
const { values } = parseArgs({ options: {
  terminalAudit: { type: 'string' }, evidence: { type: 'string', multiple: true },
  control: { type: 'string', multiple: true }, output: { type: 'string' },
  admissionRoot: { type: 'string' },
} });
assert(values.terminalAudit && values.output);
const sha = (v: string | Uint8Array) => createHash('sha256').update(v).digest('hex');
const terminalBytes = await readFile(resolve(values.terminalAudit));
const terminal = JSON.parse(terminalBytes.toString());
assert.equal(terminal.verified, true);
assert.equal(terminal.pairComparabilityAuthenticated, true);

function reader(db: DatabaseSync, owner: string) {
  const rows = (kind: string) => (db.prepare(
    'SELECT data FROM records WHERE kind=? AND owner=? ORDER BY rowid',
  ).all(kind, owner) as { data: string }[]).map(row => JSON.parse(row.data));
  const get = (kind: string, id: string) => {
    const row = db.prepare('SELECT data FROM records WHERE kind=? AND id=? AND owner=?')
      .get(kind, id, owner) as { data: string } | undefined;
    assert(row, 'Missing original ' + kind + ':' + id);
    return JSON.parse(row.data);
  };
  const events = rows('trace-event'), heads = rows('trace-head');
  const payload = (e: any) => {
    const p = get('trace-payload', e.payloadRef);
    assert.equal(sha(p.text), p.sha256);
    assert.equal(p.sha256, e.payloadSha256);
    return JSON.parse(p.text);
  };
  const chains = [], tools: any[] = [];
  for (const head of heads) {
    const chain = events.filter(e => e.traceId === head.id).sort((a, b) => a.sequence - b.sequence);
    let previous = '';
    for (const [i, event] of chain.entries()) {
      const { hash, ...body } = event;
      assert.equal(event.sequence, i + 1);
      assert.equal(event.previousHash, previous);
      assert.equal(sha(JSON.stringify(body)), hash);
      previous = hash;
      if (event.payloadRef) payload(event);
      if (event.kind === 'tool.finished' && event.toolDetailRef) {
        const detail = get('tool-detail', event.toolDetailRef);
        const p = get('tool-payload', detail.id);
        assert.equal(detail.name, event.name);
        assert.equal(detail.id, sha(`${detail.projectId}\0${detail.runId}\0${detail.toolCallId}`));
        assert.equal(detail.ownerId, owner);
        assert(['completed', 'failed'].includes(detail.state));
        assert.equal(sha(p.text), detail.sha256);
        const value = JSON.parse(p.text);
        assert.equal(value.isError, detail.isError);
        const terminal = payload(event);
        assert.equal(terminal.toolDetailRef, detail.id);
        assert.equal(terminal.toolCallId, detail.toolCallId);
        assert.equal(terminal.isError, detail.isError);
        tools.push({ event, detail, value });
      }
    }
    assert.equal(chain.length, head.sequence);
    assert.equal(previous, head.lastHash);
    chains.push({ id: head.id, events: chain.length, lastHash: previous });
  }
  assert.equal(new Set(tools.map(t => t.detail.id)).size, tools.length);
  assert.equal(chains.reduce((n, c) => n + c.events, 0), events.length);
  assert.equal(tools.length, rows('tool-detail').filter(t =>
    ['completed', 'failed'].includes(t.state)).length);
  return { rows, get, events, heads, payload, chains, tools };
}

const originals: any[] = [];
for (const prior of terminal.cases) {
  const root = resolve(prior.root ?? prior.directory ?? prior.caseDirectory ??
    join('/private/tmp/lightmao-engine-evaluation-tools',
      prior.engine === 'Three.js' ? 'three-recording-11' : 'godot-recording-11'));
  const receiptBytes = await readFile(join(root, 'receipt.json'));
  assert.equal(sha(receiptBytes), prior.receiptSha256);
  const receipt = JSON.parse(receiptBytes.toString());
  const runtime = await authenticateComparisonRuntime(receipt);
  const source = await authenticateComparisonSource(root, receipt);
  assert(source, 'Original terminal case requires a complete authenticated source manifest');
  assert.equal(runtime.sha256, prior.runtime.sha256);
  assert.equal(source.sha256, prior.source.sha256);
  const db = new DatabaseSync(join(root, 'agent/local.sqlite'), { readOnly: true });
  const cloud = new DatabaseSync(join(root, 'api/server.sqlite'), { readOnly: true });
  db.exec('BEGIN'); cloud.exec('BEGIN');
  try {
    const r = reader(db, receipt.owner);
    assert.deepEqual(r.chains, prior.chains.map((c: any) => ({
      id: c.id, events: c.events, lastHash: c.lastHash,
    })));
    const goal = r.get('agent-goal', receipt.initialAdmission.goalId);
    const tasks = r.rows('subagent-task').filter(t => t.projectId === receipt.project.id);
    assert.equal(tasks.length, 3);
    assert.deepEqual(tasks.map(t => t.role.id), ['assets', 'gameplay', 'framework']);
    assert(tasks.every(t => t.goalBinding.goalId === goal.id && t.dependsOn.length === 0));
    const dispatches = r.events.filter(e => e.kind === 'host.auto_delegation')
      .map(e => ({ event: e, value: r.payload(e) }));
    assert.equal(dispatches.length, 1);
    const dispatch = dispatches[0];
    assert.deepEqual(dispatch.value.taskIds, tasks.map(t => t.id));
    assert.equal(dispatch.value.goalContractHash, goal.contractHash);
    assert.equal(goal.status, 'interrupted');
    assert.equal(r.rows('playtest').filter(p => p.projectId === receipt.project.id).length, 0);
    const timelines = tasks.map(t => {
      const head = r.heads.find(h => h.id === t.id);
      const finished = r.events.filter(e => e.traceId === t.parentRunId &&
        e.kind === 'subagent.finished').find(e => r.payload(e).id === t.id);
      assert(finished);
      const models = r.events.filter(e => e.traceId === t.id && e.kind === 'model.request');
      const attempts = r.rows('subagent-execution-attempt').filter(a => a.taskId === t.id);
      return { id: t.id, role: t.role.id, createdAt: t.createdAt,
        startedAt: head?.createdAt, finishedAt: finished.at,
        status: t.status, turns: t.turns, modelRequests: models.length,
        attempts: attempts.length, finishEventSha256: finished.hash };
    });
    if (receipt.engine === 'Three.js') {
      const framework = timelines.find(t => t.role === 'framework')!;
      assert.equal(framework.startedAt, undefined);
      assert.equal(framework.modelRequests, 0);
      assert.equal(framework.attempts, 0);
      assert(timelines.slice(0, 2).every(t => t.startedAt && t.finishedAt >= framework.finishedAt));
    } else assert(timelines.every(t => t.startedAt && t.modelRequests > 0));
    const audioTools = r.tools.filter(t => t.detail.name === 'generate_audio');
    const mainAudio = audioTools.filter(t => t.detail.sessionId === receipt.sessionId);
    const generations = (cloud.prepare(
      'SELECT data FROM records WHERE kind=? AND owner=? ORDER BY rowid',
    ).all('generation', receipt.owner) as { data: string }[]).map(row => JSON.parse(row.data));
    if (receipt.engine === 'Three.js') {
      assert.equal(mainAudio.length, 7);
      assert.equal(audioTools.length, 8);
      assert.equal(new Set(audioTools.map(t => t.value.arguments.name)).size, 8);
      assert.equal(receipt.counts.audioGeneration, 6);
      assert.equal(receipt.limitReached.kind, 'audioGeneration');
      assert.equal(receipt.limitReached.reason, 'request-cap');
    }
    originals.push({ engine: receipt.engine, root, receiptSha256: sha(receiptBytes),
      runtimeSha256: runtime.sha256, sourceSha256: source.sha256, chains: r.chains,
      traceEvents: r.events.length, toolArchives: r.tools.length,
      dispatchEventSha256: dispatch.event.hash, timelines,
      caps: receipt.caps, hostMinutes: receipt.invocations[0].maxMinutes,
      promptSha256: receipt.promptSha256, referenceSha256: receipt.reference.sha256,
      goalMediaBudget: goal.mediaBudget ?? null, goalMediaBudgetKnown: !!goal.mediaBudget,
      limitReached: receipt.limitReached, mainAudioIntents: mainAudio.length,
      distinctAudioNames: new Set(audioTools.map(t => t.value.arguments.name)).size,
      generations: generations.map(g => ({ id: g.id, kind: g.kind, status: g.status, requestId: g.requestId })),
      actualPlaytests: 0, schedulingFaultProved: false, fullFidelity: 'unproved' });
    db.exec('COMMIT'); cloud.exec('COMMIT');
  } finally { db.close(); cloud.close(); }
}

const native: any[] = [];
for (const [control, paths] of [[true, values.control ?? []], [false, values.evidence ?? []]] as const)
  for (const path of paths) {
    const bytes = await readFile(resolve(path)), evidence = JSON.parse(bytes.toString());
    assert.equal(evidence.protocol, 'lightmao-reference-production-native-v1');
    assert.equal(evidence.productionOrderControl, control);
    assert.deepEqual(evidence.errors, []);
    assert.equal(evidence.paidSubmissions, 0);
    assert.equal(evidence.productionBudgetsChanged, false);
    assert.equal(evidence.grantsAcceptance, false);
    const runtime = await authenticateReferenceRuntime(
      evidence.evaluatedRuntime.root, evidence.evaluatedRuntime.sha256);
    assert.equal(evidence.exitAuthentication.sha256, runtime.sha256);
    const db = new DatabaseSync(join(dirname(resolve(path)), 'local.sqlite'), { readOnly: true });
    db.exec('BEGIN');
    try {
      const r = reader(db, evidence.owner);
      const initial = evidence.initialProduction;
      assert(initial && Number.isFinite(Date.parse(initial.observedAt)));
      const expected = control ? ['assets', 'gameplay', 'framework'] : ['assets', 'framework', 'gameplay'];
      assert.deepEqual(initial.tasks.map((t: any) => t.role.id), expected);
      assert.deepEqual(initial.tasks.map((t: any) => t.status), ['running', 'running', 'queued']);
      assert.deepEqual(initial.startedRoles, expected.slice(0, 2).sort());
      const goal = r.rows('agent-goal').find(g => g.sessionId === evidence.sessionId);
      assert(goal && goal.status !== 'completed' && goal.completion === undefined);
      const plan = r.get('collaboration-plan', evidence.sessionId);
      assert.deepEqual(plan.roles.map((role: any) => role.id), ['assets', 'gameplay', 'framework']);
      const dispatch = r.rows('game-collaboration-dispatch')[0];
      assert.equal(dispatch.status, 'started');
      assert(dispatch.visualProductionScope);
      assert.deepEqual(dispatch.taskIds, initial.tasks.map((t: any) => t.id));
      const modelEvents = r.events.filter(e => e.kind === 'model.request' && e.at <= initial.observedAt);
      const observedRoles = [];
      for (const snapshot of initial.tasks) {
        const task = r.get('subagent-task', snapshot.id);
        assert.equal(task.role.id, snapshot.role.id);
        assert.deepEqual(task.sourceBinding, snapshot.sourceBinding);
        assert.deepEqual(task.writePaths, snapshot.writePaths);
        assert.equal(task.goalBinding.goalId, goal.id);
        const models = modelEvents.filter(e => e.traceId === task.id);
        if (models.length) observedRoles.push(task.role.id);
        const terminals = r.events.filter(e => e.kind === 'subagent.finished' &&
          e.at <= initial.observedAt && r.payload(e).id === task.id);
        assert.equal(terminals.length, 0, 'Initial snapshot must precede all terminal/cancellation events');
        if (task.role.id === expected[2]) assert.equal(models.length, 0);
        for (const event of models) {
          const body = r.payload(event);
          const original = evidence.wires.find((wire: any) => {
            assert.equal(sha(wire.body), wire.sha256);
            assert.equal(Buffer.byteLength(wire.body), wire.bytes);
            const upstream = JSON.parse(wire.body);
            return JSON.stringify(upstream.messages) === JSON.stringify(body.messages) &&
              JSON.stringify(upstream.tools ?? []) === JSON.stringify(body.tools ?? []);
          });
          assert(original, 'Initial role must have an actual retained native model wire');
        }
      }
      assert.deepEqual(observedRoles.sort(), expected.slice(0, 2).sort());
      if (evidence.evidenceMode === 'three-library') {
        assert.equal(initial.frameworkCalls, control ? 0 : 3);
        if (!control) {
          const framework = initial.tasks.find((t: any) => t.role.id === 'framework');
          const writes = r.tools.filter(t => t.event.at <= initial.observedAt &&
            t.detail.sessionId === framework.id && t.detail.name === 'write_file');
          assert.equal(writes.length, 1);
          assert.equal(writes[0].value.arguments.path, 'src/runtime/render.js');
          assert.equal(writes[0].detail.isError, false);
          const source = await readFile(join(dirname(resolve(path)), 'collaboration',
            evidence.owner, framework.id, 'project/src/runtime/render.js'));
          assert.equal(sha(source), sha(writes[0].value.arguments.content));
          const proof = evidence.initialRendererProof;
          assert(proof, 'Retain the actual native renderer pixels');
          assert.equal(proof.sourceSha256, sha(source));
          assert.equal(resolve(proof.screenshotPath), join(dirname(resolve(path)), 'initial-renderer.png'));
          const image = await readFile(proof.screenshotPath);
          assert.equal(sha(image), proof.screenshotSha256);
          const pixels = await decodePng(image);
          assert.equal(pixels.width, proof.width);
          assert.equal(pixels.height, proof.height);
          let orange = 0;
          for (let i = 0; i < pixels.data.length; i += 4)
            if (pixels.data[i] > 180 && pixels.data[i + 1] > 40 &&
              pixels.data[i + 1] < 180 && pixels.data[i + 2] < 100) orange++;
          assert.equal(orange, proof.orangePixels);
          assert(orange > 1000);
          assert.deepEqual(proof.pageErrors, []);
          assert.equal(proof.state.version, '187');
          assert(Number(proof.state.triangles) >= 12);
          assert.match(proof.state.renderer, /WebGL/u);
          assert.equal(r.events.filter(e => e.kind === 'subagent.finished' &&
            e.at <= proof.observedAt && initial.tasks.some((t: any) => t.id === r.payload(e).id)).length,
            0, 'New renderer pixels must precede every fixture role cancellation or finish');
        }
      }
      assert.equal(r.rows('generation-budget-reservation').length, 0);
      assert.equal(r.rows('playtest').length, 0, 'Private renderer proof is not an integrated game playtest');
      native.push({ path: resolve(path), evidenceSha256: sha(bytes), control, runtime,
        mode: evidence.evidenceMode, initialRoles: expected, actualInitialModelRoles: observedRoles,
        initialObservedAt: initial.observedAt, initialFrameworkCalls: initial.frameworkCalls,
        originalRoleDefinitions: plan.roles, goalMediaBudget: goal.mediaBudget,
        rendererProof: !control ? evidence.initialRendererProof : undefined,
        chains: r.chains, traceEvents: r.events.length, toolArchives: r.tools.length,
        paidCalls: 0, actualIntegratedPlaytests: 0, grantsAcceptance: false });
      db.exec('COMMIT');
    } finally { db.close(); }
  }

if (native.length) {
  assert.equal(values.control?.length, 2);
  assert.equal(values.evidence?.length, 2);
  for (const mode of ['three-library', 'godot-startup']) {
    const controls = native.filter(n => n.control && n.mode === mode);
    const current = native.filter(n => !n.control && n.mode === mode);
    assert.equal(controls.length, 1);
    assert.equal(current.length, 1);
    assert.deepEqual(current[0].originalRoleDefinitions, controls[0].originalRoleDefinitions);
    assert.deepEqual(current[0].goalMediaBudget, controls[0].goalMediaBudget);
    assert.notEqual(current[0].runtime.sha256, controls[0].runtime.sha256);
  }
}

const admission: any[] = [];
if (values.admissionRoot) {
  assert.equal(native.filter(n => !n.control).length, 2);
  const runtimeSha256 = native.find(n => !n.control)!.runtime.sha256;
  for (const [group, expectedTests] of [['core-a', 8], ['core-b', 29], ['production', 4], ['preflight', 0]] as const) {
    const path = join(resolve(values.admissionRoot), group, 'manifest.json');
    const bytes = await readFile(path), manifest = JSON.parse(bytes.toString());
    assert.equal(manifest.protocol, 'lightmao-frozen-native-run-group-v1');
    assert.equal(manifest.runtime.sha256, runtimeSha256);
    assert.equal(manifest.exitAuthentication.sha256, runtimeSha256);
    assert.equal(manifest.allPassed, true);
    assert.equal(manifest.paidCalls, 0);
    assert.equal(manifest.fullGoalComplete, false);
    const runs = [];
    for (const run of manifest.runs) {
      assert.equal(run.status, 0);
      assert.equal(run.validated, true);
      const log = await readFile(run.log, 'utf8');
      if (expectedTests) {
        assert.equal(run.expectedTests, expectedTests);
        assert.match(log, new RegExp('ℹ pass ' + expectedTests + '(?:\\r?\\n|$)', 'u'));
        assert.match(log, /ℹ fail 0(?:\r?\n|$)/u);
        assert.match(log, /ℹ skipped 0(?:\r?\n|$)/u);
      }
      runs.push({ log: run.log, logSha256: sha(log), evidence: run.evidence });
    }
    assert.equal(runs.length, group === 'preflight' ? 2 : 1);
    if (group === 'preflight') {
      for (const [name, engine] of [['three', 'Three.js'], ['godot', 'Godot']]) {
        const receiptPath = join(resolve(values.admissionRoot), group, name, 'receipt.json');
        const receiptBytes = await readFile(receiptPath), receipt = JSON.parse(receiptBytes.toString());
        const original = originals.find(o => o.engine === engine);
        assert(original);
        assert.equal(receipt.engine, engine);
        assert.equal(receipt.evaluatedRuntime.sha256, runtimeSha256);
        assert.equal(receipt.invocations.length, 1);
        assert.equal(receipt.invocations[0].mode, 'preflight-only');
        assert.equal(receipt.invocations[0].maxMinutes, original.hostMinutes);
        assert.deepEqual(receipt.caps, original.caps);
        assert.equal(receipt.promptSha256, original.promptSha256);
        assert.equal(receipt.reference.sha256, original.referenceSha256);
        assert(Object.values(receipt.counts).every(v => v === 0));
        assert.equal(receipt.passed, false);
        assert.equal(receipt.terminationReason, 'preflight-completed');
        runs.push({ receipt: receiptPath, receiptSha256: sha(receiptBytes) });
      }
    }
    admission.push({ group, path, manifestSha256: sha(bytes), expectedTests, runs });
  }
}

await writeFile(resolve(values.output), JSON.stringify({
  protocol: 'lightmao-initial-production-order-audit-v1', at: new Date().toISOString(),
  terminalAuditSha256: sha(terminalBytes), originals, native, admission,
  admissionCoverage: values.admissionRoot
    ? '41 targeted native fixtures and 2 original-budget preflights; not the full 74-fixture admission'
    : 'initial production order only',
  verified: true, readOnlyDatabases: true, paidCalls: 0, evaluatedCaseWrites: 0,
  grantsAcceptance: false, fullGoalComplete: false,
}, null, 2) + '\n', { flag: 'wx', mode: 0o600 });
console.log(JSON.stringify({ output: resolve(values.output), originals: originals.map(o => ({
  engine: o.engine, events: o.traceEvents, archives: o.toolArchives, timelines: o.timelines,
})), native: native.map(n => ({ mode: n.mode, control: n.control,
  actualInitialModelRoles: n.actualInitialModelRoles, traceEvents: n.traceEvents })),
  grantsAcceptance: false }));
