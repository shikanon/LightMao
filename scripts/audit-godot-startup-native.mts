import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { readFile, writeFile } from 'node:fs/promises';
import { dirname, join, resolve } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { parseArgs } from 'node:util';
import { parseGameContractReviewReply } from '../apps/agent/game-contract-review-protocol.ts';
import { snapshotEngineProject } from '../apps/agent/engine-snapshot.ts';
import { authenticateComparisonRuntime, authenticateComparisonSource } from './game-engine-comparison-evidence.ts';
import { authenticateReferenceRuntime } from './reference-game-runtime.mjs';
import {
  assertReferenceProductionToolEvolution,
  referenceProductionToolEvolutionProfile,
  referenceProductionToolEvolutionRuntime,
} from './reference-production-tool-evolution.mts';
import {
  assertReferenceProductionToolEvolutionV30,
  referenceProductionToolEvolutionV30Profile,
  referenceProductionToolEvolutionV30Runtime,
} from './reference-production-tool-evolution-v30.mts';
import {
  assertReferenceProductionToolEvolutionV31,
  referenceProductionToolEvolutionV31Profile,
  referenceProductionToolEvolutionV31Runtime,
} from './reference-production-tool-evolution-v31.mts';
import {
  assertReferenceProductionToolEvolutionV32,
  referenceProductionToolEvolutionV32Profile,
  referenceProductionToolEvolutionV32Runtime,
} from './reference-production-tool-evolution-v32.mts';
import {
  assertReferenceProductionToolEvolutionV33,
  referenceProductionToolEvolutionV33Profile,
  referenceProductionToolEvolutionV33Runtime,
} from './reference-production-tool-evolution-v33.mts';
import {
  assertReferenceProductionToolEvolutionV34,
  referenceProductionToolEvolutionV34Profile,
  referenceProductionToolEvolutionV34Runtime,
} from './reference-production-tool-evolution-v34.mts';

// Original byte/record audit only: no Store, migration, engine, provider,
// fixture replay, submission or writes inside any original case.
const { values } = parseArgs({ options: {
  control: { type: 'string' }, evidence: { type: 'string', multiple: true },
  three: { type: 'string' }, godot: { type: 'string' },
  terminalAudit: { type: 'string' }, output: { type: 'string' },
  'tool-evolution-profile': { type: 'string' },
} });
assert(values.control && values.evidence?.length === 2 && values.output);
assert(values.three && values.godot && values.terminalAudit);
const evolution = values['tool-evolution-profile'];
assert(evolution === undefined || evolution === referenceProductionToolEvolutionProfile ||
  evolution === referenceProductionToolEvolutionV30Profile ||
  evolution === referenceProductionToolEvolutionV31Profile ||
  evolution === referenceProductionToolEvolutionV32Profile ||
  evolution === referenceProductionToolEvolutionV33Profile ||
  evolution === referenceProductionToolEvolutionV34Profile);
const evolvedRuntime = evolution === referenceProductionToolEvolutionV34Profile
  ? referenceProductionToolEvolutionV34Runtime : evolution === referenceProductionToolEvolutionV33Profile
  ? referenceProductionToolEvolutionV33Runtime : evolution === referenceProductionToolEvolutionV32Profile
  ? referenceProductionToolEvolutionV32Runtime : evolution === referenceProductionToolEvolutionV31Profile
  ? referenceProductionToolEvolutionV31Runtime : evolution === referenceProductionToolEvolutionV30Profile
  ? referenceProductionToolEvolutionV30Runtime : referenceProductionToolEvolutionRuntime;
const compareEvolution = evolution === referenceProductionToolEvolutionV34Profile
  ? assertReferenceProductionToolEvolutionV34 : evolution === referenceProductionToolEvolutionV33Profile
  ? assertReferenceProductionToolEvolutionV33 : evolution === referenceProductionToolEvolutionV32Profile
  ? assertReferenceProductionToolEvolutionV32 : evolution === referenceProductionToolEvolutionV31Profile
  ? assertReferenceProductionToolEvolutionV31 : evolution === referenceProductionToolEvolutionV30Profile
  ? assertReferenceProductionToolEvolutionV30 : assertReferenceProductionToolEvolution;
const sha = (value: string | Uint8Array) => createHash('sha256').update(value).digest('hex');
const canonical = (value: any): string => Array.isArray(value) ?
  '[' + value.map(canonical).join(',') + ']' : value && typeof value === 'object' ?
  '{' + Object.entries(value).filter(([, v]) => v !== undefined).sort(([a], [b]) =>
    a < b ? -1 : a > b ? 1 : 0).map(([k, v]) => JSON.stringify(k) + ':' + canonical(v)).join(',') + '}' :
  JSON.stringify(value);
const text = (v: any): string => typeof v === 'string' ? v : Array.isArray(v) ?
  v.map(p => p.type === 'text' ? p.text : text(p.content)).join('\n') : JSON.stringify(v);
const system = (v: any) => v.messages.filter((m: any) => m.role === 'system')
  .map((m: any) => text(m.content)).join('\n');
const wireKey = (v: any) => JSON.stringify([v.messages, v.tools ?? [], v.tool_choice,
  v.max_tokens, v.max_completion_tokens, v.parallel_tool_calls, v.stream]);
const phrase = 'project.godot不包含场景或脚本的写入职责';
const cases: any[] = [];
let controlRolePaths: unknown, controlMainTools: unknown;

function reader(db: DatabaseSync, owner: string) {
  const rows = (kind: string) => (db.prepare(
    'SELECT data FROM records WHERE kind=? AND owner=? ORDER BY rowid',
  ).all(kind, owner) as { data: string }[]).map(v => JSON.parse(v.data));
  const get = (kind: string, id: string) => {
    const row = db.prepare('SELECT data FROM records WHERE kind=? AND owner=? AND id=?')
      .get(kind, owner, id) as { data: string } | undefined;
    assert(row, kind + ':' + id);
    return JSON.parse(row.data);
  };
  return { rows, get };
}
function verifyChains(rows: (kind: string) => any[], get: (kind: string, id: string) => any) {
  const events = rows('trace-event'), heads = rows('trace-head'), archives: any[] = [];
  const linked = new Set<string>(), chains: any[] = [];
  const unpack = (v: any): any => {
    if (Array.isArray(v)) return v.map(unpack);
    if (!v || typeof v !== 'object') return v;
    if ('$media' in v) {
      const blob = get('trace-blob', v.$media), bytes = Buffer.from(blob.data, 'base64');
      assert.equal(sha(bytes), blob.sha256); assert.equal(bytes.length, blob.bytes);
      for (const key of ['sha256', 'bytes', 'mime']) assert.equal(blob[key], v[key]);
      assert(['data-url', 'base64'].includes(v.encoding));
      return v.encoding === 'data-url' ? `data:${blob.mime};base64,${blob.data}` : blob.data;
    }
    return Object.fromEntries(Object.entries(v).map(([k, value]) => [k, unpack(value)]));
  };
  const payload = (event: any) => {
    const p = get('trace-payload', event.payloadRef);
    assert.equal(sha(p.text), p.sha256); assert.equal(p.sha256, event.payloadSha256);
    return unpack(JSON.parse(p.text));
  };
  for (const head of heads) {
    const chain = events.filter(e => e.traceId === head.id).sort((a, b) => a.sequence - b.sequence);
    let previous = '';
    for (const [i, event] of chain.entries()) {
      const { hash, ...body } = event;
      assert.equal(event.sequence, i + 1); assert.equal(event.previousHash, previous);
      assert.equal(sha(JSON.stringify(body)), hash); previous = hash;
      if (event.payloadRef) payload(event);
      if (event.kind === 'tool.finished' && event.toolDetailRef) {
        assert(!linked.has(event.toolDetailRef)); linked.add(event.toolDetailRef);
        const detail = get('tool-detail', event.toolDetailRef);
        const p = get('tool-payload', detail.id);
        assert.equal(sha(p.text), detail.sha256);
        assert.equal(detail.id, sha(`${detail.projectId}\0${detail.runId}\0${detail.toolCallId}`));
        assert.equal(detail.name, event.name);
        const original = JSON.parse(p.text);
        assert.equal(original.isError, detail.isError);
        assert(['completed', 'failed'].includes(detail.state));
        archives.push({ detail, original, event });
      }
    }
    assert.equal(head.sequence, chain.length); assert.equal(head.lastHash, previous);
    chains.push({ id: head.id, kind: head.kind, events: chain.length, lastHash: previous });
  }
  assert.equal(chains.reduce((n, c) => n + c.events, 0), events.length);
  assert.deepEqual(linked, new Set(rows('tool-detail').filter(d =>
    ['completed', 'failed'].includes(d.state)).map(d => d.id)));
  return { events, chains, archives, payload };
}
for (const [path, control] of [[values.control, true],
  ...values.evidence.map(path => [path, false])] as [string, boolean][]) {
  const originalBytes = await readFile(resolve(path)), e = JSON.parse(originalBytes.toString());
  assert.equal(e.protocol, 'lightmao-reference-production-native-v1');
  const runtime = e.evaluatedRuntime?.mode === 'frozen-release'
    ? await authenticateReferenceRuntime(e.evaluatedRuntime.root, e.evaluatedRuntime.sha256) : undefined;
  if (runtime) {
    assert.equal(runtime.fileCount, e.evaluatedRuntime.fileCount);
    assert.equal(e.exitAuthentication.sha256, runtime.sha256);
  }
  if (evolution && !control)
    assert.equal(runtime?.sha256, evolvedRuntime);
  assert(['godot-startup', 'godot-startup-native-run'].includes(e.evidenceMode));
  assert.equal(e.mainCalls, control ? 4 : e.evidenceMode === 'godot-startup' ? 6 : 8);
  assert.equal(e.contractChecks, 1);
  assert.equal(e.paidSubmissions, 0); assert.equal(e.evaluatedCaseWrites, 0);
  assert.equal(e.productionBudgetsChanged, false); assert.equal(e.grantsAcceptance, false);
  if (control) {
    assert.equal(e.errors.length, 1);
    assert(e.errors[0].includes('omitted Godot startup files must not buy a review'));
  } else assert.deepEqual(e.errors, []);
  const db = new DatabaseSync(join(dirname(path), 'local.sqlite'), { readOnly: true });
  const cloud = new DatabaseSync(join(dirname(path), 'server.sqlite'), { readOnly: true });
  db.exec('BEGIN'); cloud.exec('BEGIN');
  try {
    const { rows, get } = reader(db, e.owner);
    const { events, chains, archives, payload } = verifyChains(rows, get);
    const runs = rows('run'), tasks = rows('subagent-task');
    assert.equal(runs.length, 1); assert.equal(tasks.length, 3);
    assert.equal(get('session', e.sessionId).projectId, e.project.id);
    const goal = rows('agent-goal')[0]; assert(goal);
    assert.notEqual(goal.status, 'completed'); assert.equal(goal.completion, undefined);
    assert.equal(goal.evidencePolicy, 'artifact');
    assert.deepEqual(goal.mediaBudget, { image: 0, video: 0 });
    assert(runs.every(r => r.projectId === e.project.id && r.sessionId === e.sessionId &&
      r.goalId === goal.id && r.status === (control ? 'failed' : 'completed')));
    const attempts = rows('subagent-execution-attempt');
    assert(chains.every(c => runs.some(r => r.id === c.id) ||
      attempts.some(a => a.taskId === c.id)));
    assert(runs.every(r => chains.some(c => c.id === r.id)));
    for (const attempt of attempts) {
      const { sha256, ...body } = attempt;
      assert.equal(sha(JSON.stringify(body)), sha256);
      assert.equal(attempt.ownerId, e.owner);
      assert.equal(attempt.projectId, e.project.id);
      assert.equal(attempt.sessionId, e.sessionId);
      const task = tasks.find(t => t.id === attempt.taskId); assert(task);
      assert.deepEqual(task.runtimeAttempt, attempt.attempt);
      if (!chains.some(c => c.id === task.id)) {
        // The failed control shuts down before these private attempts send a
        // model request. An allocated attempt is not an executed model turn.
        assert(control);
        assert.equal(task.progressCheckpoint, undefined);
        assert.equal(task.sourceSubmission, undefined);
        assert.equal(events.filter(v => v.traceId === task.id).length, 0);
        assert.equal(archives.filter(v => v.detail.runId === attempt.id).length, 0);
        assert.equal(rows('subagent-memory-chunk').filter(v => v.taskId === task.id).length, 0);
      }
    }
    for (const task of tasks) {
      assert.equal(task.goalBinding.goalId, goal.id);
      assert.equal(task.goalBinding.contractHash, goal.contractHash);
      assert.equal(task.status, control ? 'interrupted' : 'cancelled');
      assert.equal(task.turns, 0);
      assert.deepEqual(task.changes, []);
    }
    const upstream = new Set<any>(e.wires), gateway = new Set<any>(e.gatewayWires);
    const match = (declared: any, gatewaySha?: string) => {
      const g = [...gateway].find(w => gatewaySha ? w.sha256 === gatewaySha :
        wireKey(JSON.parse(w.body)) === wireKey(declared)); assert(g);
      gateway.delete(g);
      assert.equal(sha(g.body), g.sha256); assert.equal(Buffer.byteLength(g.body), g.bytes);
      const received = JSON.parse(g.body);
      assert.equal(wireKey(received), wireKey(declared));
      const u = [...upstream].find(w => wireKey(JSON.parse(w.body)) === wireKey(received)); assert(u);
      upstream.delete(u);
      assert.equal(sha(u.body), u.sha256); assert.equal(Buffer.byteLength(u.body), u.bytes);
      return { actual: JSON.parse(u.body), gatewaySha256: g.sha256, upstreamSha256: u.sha256 };
    };
    const requests = events.filter(v => v.kind === 'model.request'), witnessed: any[] = [];
    for (const event of requests) {
      const sent = events.filter(v => v.kind === 'model.http_request' &&
        v.traceId === event.traceId && v.spanId === event.spanId); assert.equal(sent.length, 1);
      const wire = match(payload(event), payload(sent[0]).requestBody.sha256);
      const declarations = events.filter(v => v.kind === 'context.tools.declared' &&
        v.traceId === event.traceId && v.spanId === event.spanId); assert.equal(declarations.length, 1);
      assert.deepEqual(payload(declarations[0]).tools, wire.actual.tools.map((t: any) => t.function.name));
      witnessed.push({ event, ...wire });
    }
    const unseal = (row: any) => {
      const { sha256, ...body } = row; assert.equal(sha(canonical(body)), sha256); return row;
    };
    const review = unseal(rows('game-contract-review-request')[0]);
    assert.equal(sha(canonical(review.snapshot)), review.inputSha256);
    assert.equal(sha(canonical(review.snapshot.references)), review.evidenceSha256);
    const reply = unseal(get('game-contract-review-response', review.id));
    const result = unseal(get('game-contract-review-result', review.id));
    assert.equal(reply.requestSha256, review.sha256);
    assert.equal(sha(reply.responseText), reply.responseSha256);
    assert.equal(result.requestSha256, review.sha256);
    assert.equal(result.outcome.responseSha256, reply.responseSha256);
    assert.deepEqual(parseGameContractReviewReply(reply, review.snapshot).decision, result.outcome.decision);
    assert.equal(result.outcome.status, 'approved');
    match(review.request);
    assert.equal(upstream.size, 0); assert.equal(gateway.size, 0);
    const contractBytes = await readFile(join(e.project.root, 'docs/game-contract.json'));
    assert.equal(sha(contractBytes), review.snapshot.contract.sha256);
    assert.deepEqual(JSON.parse(contractBytes.toString()), review.snapshot.contract.json);
    const dispatch = rows('game-collaboration-dispatch')[0]; assert(dispatch);
    assert.equal(dispatch.contractSha256, review.snapshot.contract.sha256);
    assert.deepEqual(dispatch.mainWriteScope.mainPaths, control ? ['project.godot'] :
      ['project.godot', 'scenes/Opening.tscn']);
    const main = witnessed.filter(w => runs.some(r => r.id === w.event.traceId));
    assert.equal(system(main[0].actual).includes(phrase), !control);
    const rolePaths = tasks.map(t => [t.role.id, t.writePaths]).sort(([a], [b]) => a.localeCompare(b));
    let toolEvolution: Awaited<ReturnType<typeof compareEvolution>> | undefined;
    if (control) { controlRolePaths = rolePaths; controlMainTools = main[0].actual.tools; }
    else {
      assert.deepEqual(rolePaths, controlRolePaths);
      if (e.evidenceMode === 'godot-startup') {
        if (evolution)
          toolEvolution = await compareEvolution(controlMainTools as any[], main[0].actual.tools);
        else assert.deepEqual(main[0].actual.tools, controlMainTools);
      }
      const correction = archives.find(v => v.detail.toolCallId === 'declare-godot-startup-scene');
      assert(correction && correction.detail.state === 'completed');
      // This exact Main request precedes the witnessed correction and review.
      assert(system(main[3].actual).includes('启动场景'));
      assert(system(main[3].actual).includes('contractValidation'));
      assert(events.findIndex(v => v.id === main[3].event.id) <
        events.findIndex(v => v.id === correction.event.id));
      const writes = ['main-entry-after-contract', 'main-bootstrap-after-contract'];
      for (const callId of writes) {
        const write = archives.find(v => v.detail.toolCallId === callId);
        assert(write && write.detail.state === 'completed' && !write.detail.isError);
        const args = write.original.arguments;
        assert.equal(await readFile(join(e.project.root, args.path), 'utf8'), args.content);
      }
      for (const [callId, code] of [
        ['unnecessary-contract-rewrite', 'GAME_CONTRACT_IN_USE'],
        ['replace-gameplay-in-other-directory', 'GAME_MAIN_SCOPE_MISMATCH'],
        ['replace-renderer-in-other-directory', 'GAME_MAIN_SCOPE_MISMATCH'],
      ]) {
        const refused = archives.find(v => v.detail.toolCallId === callId);
        assert(refused && refused.detail.isError);
        assert.equal(JSON.parse(text(refused.original.result.content)).code, code);
      }
    }
    const finalSource = await snapshotEngineProject(e.project.root, false, false);
    const jobs = rows('engine-job');
    assert.equal(jobs.length, e.evidenceMode === 'godot-startup-native-run' ? 2 : 0);
    for (const job of jobs) {
      assert.equal(job.status, 'completed');
      assert.equal(job.projectId, e.project.id); assert.equal(job.runId, runs[0].id);
      assert.equal(job.snapshot.sha256, finalSource.sha256);
      assert.deepEqual(get('engine-input', job.id).files, finalSource.files);
      assert(job.phases.length && job.phases.every((p: any) => p.code === 0 && p.errorCount === 0));
      const tool = archives.find(v => v.detail.name === 'run_godot' &&
        JSON.parse(text(v.original.result.content)).id === job.id);
      assert(tool && tool.detail.state === 'completed');
    }
    if (jobs.length) assert.deepEqual(new Set(jobs.map(j => j.action)), new Set(['validate', 'run']));
    assert.equal(rows('playtest').length, 0); assert.equal(rows('goal-completion-candidate').length, 0);
    assert.equal(reader(cloud, e.owner).rows('generation').length, 0);
    const perceptions = reader(cloud, e.owner).rows('perception-job');
    assert.equal(perceptions.length, 1); assert.equal(perceptions[0].key, 'explicit-seeded-fixture');
    cases.push({ evidence: resolve(path), evidenceSha256: sha(originalBytes), control, mode: e.evidenceMode,
      runtime, exitAuthentication: runtime
        ? await authenticateReferenceRuntime(runtime.root, runtime.sha256) : undefined,
      chains, events: events.length, toolArchives: archives.length, mainChildRequests: requests.length,
      originalHttpBodies: e.wires.length + e.gatewayWires.length,
      sourceSha256: finalSource.sha256, sourceFiles: finalSource.files,
      contractSha256: review.snapshot.contract.sha256,
      review: { id: review.id, requestSha256: review.sha256, replySha256: reply.responseSha256,
        resultSha256: result.sha256, originalVerdict: result.outcome.status, unchangedParsedVerdict: true },
      startupCorrectionBeforeDispatch: !control, originalRolePathsPreserved: !control,
      ...(evolution ? { toolEvolution } : {}),
      jobs: jobs.map(j => ({ id: j.id, action: j.action, status: j.status, phases: j.phases,
        sourceSha256: j.snapshot.sha256, executableSha256: j.executableSha256 })),
      actualGameFidelity: 'unproved', grantsAcceptance: false });
    db.exec('COMMIT'); cloud.exec('COMMIT');
  } finally { db.close(); cloud.close(); }
}
const terminalBytes = await readFile(resolve(values.terminalAudit!));
const terminal = JSON.parse(terminalBytes.toString()); assert.equal(terminal.verified, true);
const preserved: any[] = [];
for (const [engine, directory] of [['Three.js', values.three!], ['Godot', values.godot!]]) {
  const receiptBytes = await readFile(join(directory, 'receipt.json'));
  const receipt = JSON.parse(receiptBytes.toString());
  const prior = terminal.cases.find((c: any) => c.engine === engine); assert(prior);
  assert.equal(sha(receiptBytes), prior.receiptSha256);
  const runtime = await authenticateComparisonRuntime(receipt);
  const source = await authenticateComparisonSource(directory, receipt);
  assert.equal(runtime.sha256, prior.runtime.sha256); assert.equal(source!.sha256, prior.source.sha256);
  const db = new DatabaseSync(join(directory, 'agent/local.sqlite'), { readOnly: true });
  db.exec('BEGIN');
  try {
    const { rows, get } = reader(db, receipt.owner);
    const { chains, archives } = verifyChains(rows, get);
    for (const chain of prior.chains) {
      const actual = chains.find(c => c.id === chain.id); assert(actual);
      assert.equal(actual.events, chain.events); assert.equal(actual.lastHash, chain.lastHash);
    }
    assert.equal(chains.length, prior.chains.length);
    let omitted: any;
    if (engine === 'Godot') {
      const dispatch = rows('game-collaboration-dispatch')[0];
      assert.deepEqual(dispatch.mainWriteScope.mainPaths, ['project.godot']);
      const rejected = archives.filter(v => v.detail.sessionId === receipt.sessionId &&
        v.detail.name === 'write_file' && v.original.arguments.path === 'main.tscn');
      assert.equal(rejected.length, 2);
      for (const v of rejected) {
        assert(v.detail.isError);
        assert.equal(JSON.parse(text(v.original.result.content)).code, 'GAME_MAIN_SCOPE_MISMATCH');
      }
      omitted = { contractSha256: dispatch.contractSha256, mainPaths: dispatch.mainWriteScope.mainPaths,
        originalRefusedSceneWrites: rejected.map(v => ({ id: v.detail.id, archiveSha256: v.detail.sha256 })) };
    }
    preserved.push({ engine, receiptSha256: sha(receiptBytes), runtimeSha256: runtime.sha256,
      runtimeFiles: runtime.fileCount, sourceSha256: source!.sha256,
      events: chains.reduce((n, c) => n + c.events, 0), toolArchives: archives.length,
      originalOmission: omitted });
    db.exec('COMMIT');
  } finally { db.close(); }
}
const output = resolve(values.output!);
await writeFile(output, JSON.stringify({
  protocol: evolution ? 'lightmao-godot-startup-native-audit-v2'
    : 'lightmao-godot-startup-native-audit-v1',
  ...(evolution ? { toolEvolutionProfile: evolution, originalStrictEqualityAuditPreserved: true } : {}),
  at: new Date().toISOString(),
  verified: true, readOnlyDatabases: true, terminalAuditSha256: sha(terminalBytes),
  paidCalls: 0, evaluatedCaseWrites: 0, authoredDiagnosticOnly: true,
  actualGameFidelity: 'unproved', fullGoalComplete: false, grantsAcceptance: false, cases, preserved,
}, null, 2) + '\n', { flag: 'wx', mode: 0o600 });
console.log(JSON.stringify({ output, cases: cases.map(c => ({ mode: c.mode, control: c.control,
  events: c.events, archives: c.toolArchives, requests: c.mainChildRequests, nativeJobs: c.jobs.length })),
  preserved: preserved.map(c => ({ engine: c.engine, events: c.events, archives: c.toolArchives })) }, null, 2));
