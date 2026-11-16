import assert from 'node:assert/strict';
import { readFile, writeFile } from 'node:fs/promises';
import { createHash } from 'node:crypto';
import { DatabaseSync } from 'node:sqlite';
import { parseArgs } from 'node:util';
import { resolve, join } from 'node:path';
import { authenticateComparisonSource, authenticateComparisonRuntime } from './game-engine-comparison-evidence.ts';
import { referenceGamePromptForEngine } from './reference-game-benchmark.ts';
import { recoveryDigest } from '../apps/agent/subagent-recovery.ts';

// Audit original terminal cases without opening a Store, migrations, workers,
// provider clients or evaluated project writers. Child archives belong to the
// original runtime attempt, whose trace is grouped under the original task ID.
const { values } = parseArgs({ options: {
  three: { type: 'string' }, godot: { type: 'string' }, output: { type: 'string' },
} });
assert(values.output, 'Required --output');
assert(values.three || values.godot, 'At least one terminal case is required');
const sha = (v: Buffer | string) => createHash('sha256').update(v).digest('hex');
const cases: any[] = [];
for (const [engine, directory] of [['Three.js', values.three], ['Godot', values.godot]]) {
  if (!directory) continue;
  const root = resolve(directory);
  const receiptBytes = await readFile(join(root, 'receipt.json')), r = JSON.parse(receiptBytes.toString());
  assert.equal(r.engine, engine);
  assert(r.endedAt, 'Both original cases must have terminal receipts');
  assert.equal(r.prompt, referenceGamePromptForEngine(r.engine));
  assert.equal(r.promptSha256, sha(r.prompt));
  assert.equal(r.initialAdmission.valid, true);
  assert.equal(r.invocations.length, 1);
  assert.equal(r.invocations[0].mode, 'cold-start');
  assert.equal(r.coldStartGate.generationJobsAtStart, 0);
  assert.deepEqual(r.coldStartGate.generatedAssetIdsAtStart, []);
  const runtime = await authenticateComparisonRuntime(r);
  const source = await authenticateComparisonSource(root, r);
  const db = new DatabaseSync(join(root, 'agent/local.sqlite'), { readOnly: true });
  const cloud = new DatabaseSync(join(root, 'api/server.sqlite'), { readOnly: true });
  const get = (database: DatabaseSync, kind: string, id: string) => {
    const row = database.prepare('SELECT data FROM records WHERE kind=? AND id=? AND owner=?')
      .get(kind, id, r.owner) as { data: string } | undefined;
    assert(row, kind + ' missing: ' + id);
    return JSON.parse(row.data);
  };
  const rows = (kind: string) => (db.prepare('SELECT data FROM records WHERE kind=? AND owner=? ORDER BY rowid')
    .all(kind, r.owner) as { data: string }[]).map(row => JSON.parse(row.data));
  try {
    db.exec('BEGIN'); cloud.exec('BEGIN');
    const goal = get(db, 'agent-goal', r.initialAdmission.goalId);
    const contract = get(db, 'goal-contract', `${goal.id}:v${goal.contractVersion}`);
    assert.equal(contract.sha256, goal.contractHash);
    assert.equal(goal.contractHash, r.initialAdmission.contractHash);
    const runs = rows('run').filter(row => row.projectId === r.project.id && row.goalId === goal.id);
    assert.deepEqual(new Set(runs.map(row => row.id)), new Set(r.runs.map((row: any) => row.id)));
    for (const saved of runs) {
      const receipt = r.runs.find((row: any) => row.id === saved.id);
      for (const key of ['status', 'toolCount', 'toolErrorCount', 'startedAt', 'endedAt'])
        assert.deepEqual(saved[key], receipt[key], 'Original run receipt changed: ' + key);
    }
    const tasks = rows('subagent-task').filter(row => row.projectId === r.project.id &&
      row.sessionId === goal.sessionId && row.goalBinding?.goalId === goal.id);
    const heads = rows('trace-head').filter(row => row.projectId === r.project.id && row.goalId === goal.id);
    const allEvents = rows('trace-event'), chains: any[] = [], linkedTools = new Map<string, any>();
    const attempts = rows('subagent-execution-attempt');
    const allTools = rows('tool-detail');
    const neverStarted = tasks.filter(task => !heads.some(head => head.id === task.id));
    for (const task of neverStarted) {
      // A queued task canceled by the original host shutdown has no execution
      // chain. Prove that lifecycle explicitly; never excuse a missing chain
      // for a task that had an attempt, a model turn or a tool.
      assert.equal(task.status, 'interrupted');
      assert.equal(task.turns, 0);
      assert.equal(task.runtimeAttempt, undefined);
      assert.equal(task.progressCheckpoint, undefined);
      assert.equal(task.sourceSubmission, undefined);
      assert.deepEqual(task.changes, []);
      assert.equal(task.cancellation?.origin, 'host');
      assert.equal(task.cancellation?.code, 'SERVICE_SHUTDOWN');
      assert.equal(task.updatedAt, task.cancellation.at);
      assert(runs.some(run => run.id === task.parentRunId));
      assert.equal(attempts.filter(row => row.taskId === task.id).length, 0);
      assert.equal(allEvents.filter(row => row.traceId === task.id).length, 0);
      assert.equal(allTools.filter(row => row.sessionId === task.id).length, 0);
    }
    const ids = new Set([...runs.map(row => row.id),
      ...tasks.filter(task => !neverStarted.includes(task)).map(row => row.id)]);
    assert.deepEqual(new Set(heads.map(row => row.id)), ids);
    let payloads = 0, modelRequests = 0, httpRequests = 0;
    for (const head of heads) {
      assert.equal(head.runId, head.id);
      assert.equal(head.sessionId, goal.sessionId);
      const events = allEvents.filter(row => row.traceId === head.id).sort((a, b) => a.sequence - b.sequence);
      let previous = '';
      for (const [index, event] of events.entries()) {
        const { hash: seal, ...body } = event;
        assert.equal(event.sequence, index + 1);
        assert.equal(event.previousHash, previous);
        assert.equal(sha(JSON.stringify(body)), seal);
        previous = seal;
        if (event.payloadRef) {
          const payload = get(db, 'trace-payload', event.payloadRef);
          assert.equal(sha(payload.text), payload.sha256);
          assert.equal(payload.sha256, event.payloadSha256);
          payloads++;
          if (event.kind === 'goal.contract') {
            const value = JSON.parse(payload.text);
            assert.equal(value.goalId, goal.id);
            assert.equal(value.contractHash, goal.contractHash);
          }
        }
        if (event.kind === 'model.request') modelRequests++;
        if (event.kind === 'model.http_request') httpRequests++;
        if (event.kind === 'tool.finished' && event.toolDetailRef) {
          assert(!linkedTools.has(event.toolDetailRef), 'Duplicate terminal tool archive');
          linkedTools.set(event.toolDetailRef, event);
        }
      }
      assert.equal(events.length, head.sequence);
      assert.equal(previous, head.lastHash);
      chains.push({ id: head.id, kind: tasks.some(row => row.id === head.id) ? 'child' : 'main',
        events: events.length, lastHash: previous, payloadIntegrity: true });
    }
    const toolRows: any[] = [];
    for (const [id, event] of linkedTools) {
      const tool = get(db, 'tool-detail', id), payload = get(db, 'tool-payload', id);
      assert.equal(sha(payload.text), tool.sha256);
      assert.equal(tool.id, sha(`${tool.projectId}\0${tool.runId}\0${tool.toolCallId}`));
      assert.equal(tool.ownerId, r.owner);
      assert.equal(tool.name, event.name);
      assert(['completed', 'failed'].includes(tool.state));
      const task = tasks.find(row => row.id === event.traceId);
      if (task) {
        const attempt = attempts.find(a => a.id === tool.runId && a.taskId === task.id);
        assert(attempt, 'Child tool archive must belong to its original runtime attempt');
        const { sha256, ...body } = attempt;
        assert.equal(recoveryDigest(body), sha256);
        assert.equal(attempt.ownerId, r.owner);
        assert.equal(attempt.projectId, r.project.id);
        assert.equal(attempt.sessionId, goal.sessionId);
        assert.equal(tool.sessionId, task.id);
        assert.equal(tool.projectId, task.branchProjectId);
      } else {
        assert(runs.some(row => row.id === event.traceId));
        assert.equal(tool.runId, event.traceId);
        assert.equal(tool.sessionId, goal.sessionId);
        assert.equal(tool.projectId, r.project.id);
      }
      toolRows.push(tool);
    }
    const unstartedTasks = neverStarted.map(task => {
      const originals = allEvents.filter(event => event.traceId === task.parentRunId &&
        event.kind === 'host.auto_delegation' && event.payloadRef).filter(event => {
          const dispatch = JSON.parse(get(db, 'trace-payload', event.payloadRef).text);
          return dispatch.status === 'started' && dispatch.intentId === task.orchestrationId &&
            dispatch.taskIds?.includes(task.id) && dispatch.owner === r.owner &&
            dispatch.projectId === r.project.id && dispatch.sessionId === goal.sessionId &&
            dispatch.goalId === goal.id && dispatch.goalContractHash === goal.contractHash &&
            dispatch.parentRunId === task.parentRunId &&
            dispatch.contractSha256 === task.sourceBinding?.contractSha256 &&
            dispatch.sourceSha256 === task.sourceBinding?.sourceSha256;
        });
      assert.equal(originals.length, 1, 'Unstarted child requires its authenticated original host dispatch');
      assert(chains.some(chain => chain.id === originals[0].traceId), 'Dispatch must belong to a verified chain');
      const finishes = allEvents.filter(event => event.traceId === task.parentRunId &&
        event.kind === 'subagent.finished' && event.payloadRef).filter(event => {
          const saved = JSON.parse(get(db, 'trace-payload', event.payloadRef).text);
          return saved.id === task.id && saved.status === task.status && saved.turns === 0 &&
            saved.updatedAt === task.updatedAt &&
            saved.cancellation?.code === task.cancellation.code &&
            saved.cancellation?.at === task.cancellation.at;
        });
      assert.equal(finishes.length, 1, 'Unstarted child requires its authenticated shutdown event');
      return { id: task.id, parentRunId: task.parentRunId, dispatchEvent: originals[0].hash,
        shutdownEvent: finishes[0].hash,
        cancellation: task.cancellation, turns: 0, executionAttempts: 0, toolArchives: 0, traceEvents: 0 };
    });
    const sessions = new Set([goal.sessionId, ...tasks.map(row => row.id)]);
    const scopedTools = rows('tool-detail').filter(row => sessions.has(row.sessionId));
    const terminalTools = scopedTools.filter(row => ['completed', 'failed'].includes(row.state));
    assert.deepEqual(new Set(terminalTools.map(row => row.id)), new Set(toolRows.map(row => row.id)),
      'Audit must cover all scoped Main and child terminal archives');
    const counts: Record<string, number> = {}, failures: Record<string, number> = {};
    for (const tool of toolRows) {
      counts[tool.name] = (counts[tool.name] ?? 0) + 1;
      if (tool.isError) failures[tool.name] = (failures[tool.name] ?? 0) + 1;
    }
    for (const play of r.playtests) {
      const saved = get(db, 'playtest', play.id), { ownerId, ...publicPlay } = saved;
      assert.equal(ownerId, r.owner);
      assert.deepEqual(publicPlay, play);
      assert.equal(saved.projectId, r.project.id);
      assert(runs.some(row => row.id === saved.runId));
    }
    const savedPlays = rows('playtest').filter(row => row.projectId === r.project.id);
    assert.deepEqual(new Set(savedPlays.map(row => row.id)), new Set(r.playtests.map((row: any) => row.id)));
    for (const job of r.perception) {
      const saved = get(cloud, 'perception-job', job.id);
      for (const key of ['status', 'sourceVersion', 'referenceVersion', 'inputSha256', 'outputSha256'])
        assert.deepEqual(saved[key], job[key], 'Original perception receipt changed: ' + key);
    }
    const mainTools = toolRows.filter(row => row.sessionId === goal.sessionId);
    cases.push({
      engine: r.engine, receiptSha256: sha(receiptBytes), source, runtime,
      startedAt: r.startedAt, endedAt: r.endedAt, terminationReason: r.terminationReason,
      referenceSha256: r.reference.sha256, promptSha256: r.promptSha256,
      counts: r.counts, caps: r.caps, initialAdmissionValid: true, goalCompleted: goal.status === 'completed',
      goalStatus: goal.status, goalSourceVersion: goal.runtime?.sourceVersion,
      chains, unstartedTasks, verifiedTraceEvents: chains.reduce((n, row) => n + row.events, 0),
      verifiedPayloads: payloads, modelRequests, httpRequests, verifiedToolArchives: toolRows.length,
      completeToolCounts: counts, completeToolErrors: failures,
      unresolvedToolArchives: scopedTools.filter(row => !['completed', 'failed'].includes(row.state))
        .map(row => ({ id: row.id, name: row.name, state: row.state })),
      mainReadSearchCalls: mainTools.filter(row => ['read_file', 'search_project'].includes(row.name)).length,
      mainSuccessfulWrites: mainTools.filter(row => ['write_file', 'edit_file'].includes(row.name) && !row.isError).length,
      childTasks: tasks.map(row => ({ id: row.id, role: row.role?.id, status: row.status,
        turns: row.turns, changedFiles: row.changes?.length ?? 0,
        sourceSubmissionStatus: row.sourceSubmission?.status ?? null })),
      plays: r.playtests.map((row: any) => ({ id: row.id, status: row.status, sourceSha256: row.sourceSha256,
        current: row.sourceSha256 === r.finalSource.sha256, inputActions: row.inputActions,
        nativeMediaStatus: row.nativeMedia?.status ?? 'not-recorded',
        assertions: row.assertions?.map((a: any) => ({ field: a.field, op: a.op, value: a.value, timing: a.timing, passed: a.passed })) })),
      scoreJobs: r.perception.filter((row: any) => row.purpose === 'score').length,
      fullAudiovisualFidelity: 'unproved',
    });
    db.exec('COMMIT'); cloud.exec('COMMIT');
  } finally { db.close(); cloud.close(); }
}
if (cases.length === 2) {
  for (const key of ['caps', 'referenceSha256']) assert.deepEqual(cases[0][key], cases[1][key]);
  assert.equal(cases[0].runtime.sha256, cases[1].runtime.sha256);
}
const output = resolve(values.output!);
await writeFile(output, JSON.stringify({ protocol: 'lightmao-engine-terminal-audit-v1',
  at: new Date().toISOString(), verified: true, readOnlyDatabases: true, paidCalls: 0,
  evaluatedCaseWrites: 0, grantsAcceptance: false,
  pairComparabilityAuthenticated: cases.length === 2, cases }, null, 2) + '\n', { flag: 'wx', mode: 0o600 });
console.log(JSON.stringify({ output, cases: cases.map(row => ({ engine: row.engine,
  events: row.verifiedTraceEvents, archives: row.verifiedToolArchives,
  plays: row.plays.length, sourceSha256: row.source.sha256, goalCompleted: row.goalCompleted })) }, null, 2));
