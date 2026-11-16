import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { readFile, writeFile } from 'node:fs/promises';
import { dirname, join, resolve } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { parseArgs } from 'node:util';
import { parseGameContractReviewReply } from '../apps/agent/game-contract-review-protocol.ts';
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

// Independent original-byte audit. Never opens a Store, starts a worker,
// submits a provider request or writes into the evaluated/native cases.
const { values } = parseArgs({ options: {
  evidence: { type: 'string', multiple: true },
  control: { type: 'string', multiple: true },
  output: { type: 'string' },
  'tool-evolution-profile': { type: 'string' },
} });
assert.equal(values.evidence?.length, 2);
assert.equal(values.control?.length, 2);
assert(values.output);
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
const canonical = (value: any): string => Array.isArray(value)
  ? '[' + value.map(canonical).join(',') + ']'
  : value && typeof value === 'object'
    ? '{' + Object.entries(value).filter(([, v]) => v !== undefined)
      .sort(([a], [b]) => a < b ? -1 : a > b ? 1 : 0)
      .map(([k, v]) => JSON.stringify(k) + ':' + canonical(v)).join(',') + '}'
    : JSON.stringify(value);
const text = (value: any): string => typeof value === 'string' ? value :
  Array.isArray(value) ? value.map(p => p.type === 'text' ? p.text : text(p.content)).join('\n') :
    JSON.stringify(value);
const system = (wire: any) => wire.messages.filter((m: any) => m.role === 'system')
  .map((m: any) => text(m.content)).join('\n');
const wireKey = (wire: any) => JSON.stringify([wire.messages, wire.tools ?? [],
  wire.tool_choice, wire.max_tokens, wire.max_completion_tokens,
  wire.parallel_tool_calls, wire.stream]);
const phrases = {
  main: '完整复刻不因素材可选或引擎选择而缩减',
  review: '素材可选或实现顺序不等于用户允许缺失',
  assets: '可选槽位只描述该文件是否必需',
};
const controls = new Map<string, any>();
const cases: any[] = [];

async function audit(path: string, control: boolean) {
  path = resolve(path);
  const bytes = await readFile(path), e = JSON.parse(bytes.toString());
  assert.equal(e.protocol, 'lightmao-reference-production-native-v1');
  const runtime = e.evaluatedRuntime?.mode === 'frozen-release'
    ? await authenticateReferenceRuntime(e.evaluatedRuntime.root, e.evaluatedRuntime.sha256) : undefined;
  if (runtime) {
    assert.equal(runtime.fileCount, e.evaluatedRuntime.fileCount);
    assert.equal(e.exitAuthentication.sha256, runtime.sha256);
  }
  if (evolution && !control)
    assert.equal(runtime?.sha256, evolvedRuntime);
  assert(['overview', 'three-library'].includes(e.evidenceMode));
  assert.deepEqual(e.errors, []);
  assert.equal(e.mainCalls, 5);
  assert.equal(e.contractChecks, e.evidenceMode === 'overview' ? 2 : 1);
  assert.equal(e.paidSubmissions, 0);
  assert.equal(e.evaluatedCaseWrites, 0);
  assert.equal(e.productionBudgetsChanged, false);
  assert.equal(e.grantsAcceptance, false);
  assert.equal(e.authoredDiagnosticOnly, true);
  const db = new DatabaseSync(join(dirname(path), 'local.sqlite'), { readOnly: true });
  const cloud = new DatabaseSync(join(dirname(path), 'server.sqlite'), { readOnly: true });
  const rows = (kind: string, database = db) => (database.prepare(
    'SELECT data FROM records WHERE kind=? AND owner=? ORDER BY rowid',
  ).all(kind, e.owner) as { data: string }[]).map(row => JSON.parse(row.data));
  const get = (kind: string, id: string, database = db) => {
    const row = database.prepare('SELECT data FROM records WHERE kind=? AND owner=? AND id=?')
      .get(kind, e.owner, id) as { data: string } | undefined;
    assert(row, 'Missing original ' + kind + ':' + id);
    return JSON.parse(row.data);
  };
  const unseal = (record: any) => {
    const { sha256, ...body } = record;
    assert.equal(sha(canonical(body)), sha256);
    return record;
  };
  db.exec('BEGIN'); cloud.exec('BEGIN');
  try {
    const events = rows('trace-event'), heads = rows('trace-head'), tasks = rows('subagent-task');
    const runs = rows('run'), attempts = rows('subagent-execution-attempt');
    const goal = rows('agent-goal').find(g => g.sessionId === e.sessionId);
    assert(goal);
    assert.equal(goal.completion, undefined);
    assert.notEqual(goal.status, 'completed');
    assert.equal(goal.evidencePolicy, 'artifact');
    assert.equal(goal.mediaBudget.image, 0);
    assert.equal(goal.mediaBudget.video, 0);
    assert.equal(get('session', e.sessionId).projectId, e.project.id);
    assert.equal(get('reference-media', e.reference.id).sha256, e.reference.sha256);
    assert(runs.every(run => run.projectId === e.project.id && run.sessionId === e.sessionId &&
      run.goalId === goal.id && run.status === 'completed'));
    assert.equal(tasks.length, 3);
    assert(tasks.every(task => task.goalBinding.goalId === goal.id &&
      task.goalBinding.contractHash === goal.contractHash && task.status === 'cancelled'));
    const unpack = (value: any): any => {
      if (Array.isArray(value)) return value.map(unpack);
      if (!value || typeof value !== 'object') return value;
      if ('$media' in value) {
        const blob = get('trace-blob', value.$media), data = Buffer.from(blob.data, 'base64');
        assert.equal(sha(data), blob.sha256); assert.equal(data.length, blob.bytes);
        assert.equal(blob.id, sha(`${e.owner}\0${blob.sha256}`));
        for (const field of ['mime', 'bytes', 'sha256']) assert.equal(blob[field], value[field]);
        assert(['data-url', 'base64'].includes(value.encoding));
        return value.encoding === 'data-url' ? `data:${blob.mime};base64,${blob.data}` : blob.data;
      }
      return Object.fromEntries(Object.entries(value).map(([key, child]) => [key, unpack(child)]));
    };
    const payload = (event: any) => {
      const p = get('trace-payload', event.payloadRef);
      assert.equal(sha(p.text), p.sha256);
      assert.equal(event.payloadSha256, p.sha256);
      return unpack(JSON.parse(p.text));
    };
    const linked = new Set<string>(), chains: any[] = [], archives: any[] = [];
    assert.deepEqual(new Set(heads.map(h => h.id)),
      new Set([...runs.map(r => r.id),
        ...tasks.filter(t => attempts.some(a => a.taskId === t.id)).map(t => t.id)]));
    for (const task of tasks.filter(t => !attempts.some(a => a.taskId === t.id))) {
      assert.equal(task.turns, 0);
      assert.equal(task.runtimeAttempt, undefined);
      assert.equal(events.filter(v => v.traceId === task.id).length, 0);
      assert.deepEqual(task.changes, []);
    }
    for (const head of heads) {
      const chain = events.filter(v => v.traceId === head.id).sort((a, b) => a.sequence - b.sequence);
      let previous = '';
      for (const [i, event] of chain.entries()) {
        const { hash, ...body } = event;
        assert.equal(event.sequence, i + 1); assert.equal(event.previousHash, previous);
        assert.equal(sha(JSON.stringify(body)), hash); previous = hash;
        if (event.payloadRef) payload(event);
        if (event.kind === 'tool.finished' && event.toolDetailRef) {
          assert(!linked.has(event.toolDetailRef)); linked.add(event.toolDetailRef);
          const d = get('tool-detail', event.toolDetailRef), p = get('tool-payload', d.id);
          assert.equal(sha(p.text), d.sha256);
          assert.equal(d.id, sha(`${d.projectId}\0${d.runId}\0${d.toolCallId}`));
          assert.equal(d.name, event.name);
          assert(['completed', 'failed'].includes(d.state));
          const value = JSON.parse(p.text);
          assert.equal(value.isError, d.isError);
          const task = tasks.find(t => t.id === event.traceId);
          if (task) {
            const attempt = attempts.find(a => a.id === d.runId && a.taskId === task.id);
            assert(attempt);
            const { sha256, ...body } = attempt;
            assert.equal(sha(JSON.stringify(body)), sha256);
            assert.equal(attempt.ownerId, e.owner);
            assert.equal(attempt.projectId, e.project.id);
            assert.equal(attempt.sessionId, e.sessionId);
            assert.equal(d.projectId, task.branchProjectId);
            assert.equal(d.sessionId, task.id);
          } else {
            assert(runs.some(run => run.id === d.runId && run.id === event.traceId));
            assert.equal(d.projectId, e.project.id); assert.equal(d.sessionId, e.sessionId);
          }
          archives.push({ d, value, event });
        }
      }
      assert.equal(head.sequence, chain.length); assert.equal(head.lastHash, previous);
      chains.push({ traceId: head.id, kind: head.kind, events: chain.length, lastHash: previous });
    }
    assert.equal(chains.reduce((n, chain) => n + chain.events, 0), events.length);
    assert.deepEqual(linked, new Set(rows('tool-detail').filter(d =>
      ['completed', 'failed'].includes(d.state)).map(d => d.id)));
    const gateway = new Set<any>(e.gatewayWires), upstream = new Set<any>(e.wires);
    const matchWires = (declared: any, gatewaySha?: string) => {
      const g = [...gateway].find(v => gatewaySha ? v.sha256 === gatewaySha :
        wireKey(JSON.parse(v.body)) === wireKey(declared));
      assert(g, 'Missing original API HTTP body'); gateway.delete(g);
      assert.equal(sha(g.body), g.sha256); assert.equal(Buffer.byteLength(g.body), g.bytes);
      const received = JSON.parse(g.body);
      assert.equal(wireKey(received), wireKey(declared));
      const u = [...upstream].find(v => wireKey(JSON.parse(v.body)) === wireKey(received));
      assert(u, 'Missing original provider HTTP body'); upstream.delete(u);
      assert.equal(sha(u.body), u.sha256); assert.equal(Buffer.byteLength(u.body), u.bytes);
      return { actual: JSON.parse(u.body), gatewaySha256: g.sha256, upstreamSha256: u.sha256 };
    };
    const requests = events.filter(v => v.kind === 'model.request'), witnessed: any[] = [];
    for (const event of requests) {
      const sent = events.filter(v => v.kind === 'model.http_request' &&
        v.traceId === event.traceId && v.spanId === event.spanId);
      assert.equal(sent.length, 1);
      const http = payload(sent[0]);
      assert.match(http.endpoint.origin, /^http:\/\/127\.0\.0\.1:\d+$/u);
      const wire = matchWires(payload(event), http.requestBody.sha256);
      const declared = events.filter(v => v.kind === 'context.tools.declared' &&
        v.traceId === event.traceId && v.spanId === event.spanId);
      assert.equal(declared.length, 1);
      assert.deepEqual(payload(declared[0]).tools, wire.actual.tools.map((t: any) => t.function.name));
      witnessed.push({ event, ...wire });
    }
    const reviewRows = rows('game-contract-review-request'), reviewSummary: any[] = [];
    assert.equal(reviewRows.length, e.contractChecks);
    for (const original of reviewRows) {
      const request = unseal(original);
      assert.equal(request.inputSha256, sha(canonical(request.snapshot)));
      assert.equal(request.evidenceSha256, sha(canonical(request.snapshot.references)));
      assert.equal(request.snapshot.goal.id, goal.id);
      const response = unseal(get('game-contract-review-response', request.id));
      const result = unseal(get('game-contract-review-result', request.id));
      assert.equal(response.requestSha256, request.sha256);
      assert.equal(response.responseSha256, sha(response.responseText));
      assert.equal(result.requestSha256, request.sha256);
      assert.equal(result.outcome.responseSha256, response.responseSha256);
      const parsed = parseGameContractReviewReply(response, request.snapshot);
      assert.deepEqual(parsed.decision, result.outcome.decision);
      assert.equal(result.outcome.status, 'approved');
      assert.equal(request.snapshot.contract.path, 'docs/game-contract.json');
      const sourceRoots = [e.project.root, ...rows('game-collaboration-dispatch')
        .map(intent => intent.baselineRoot)];
      let originalContract: Buffer | undefined;
      for (const root of sourceRoots) {
        const source = await readFile(join(root, request.snapshot.contract.path)).catch(() => undefined);
        if (source && sha(source) === request.snapshot.contract.sha256) {
          originalContract = source; break;
        }
      }
      assert(originalContract, 'Reviewed contract needs preserved original source bytes');
      assert.deepEqual(JSON.parse(originalContract.toString()), request.snapshot.contract.json);
      const wire = matchWires(request.request);
      assert.equal(system(wire.actual).includes(phrases.review), !control);
      reviewSummary.push({ id: request.id, requestSha256: request.sha256,
        responseSha256: response.responseSha256, contractSha256: request.snapshot.contract.sha256,
        ...wire, guidancePresent: !control });
    }
    assert.equal(gateway.size, 0); assert.equal(upstream.size, 0);
    const main = witnessed.filter(w => runs.some(r => r.id === w.event.traceId));
    const assetTask = tasks.find(t => t.role.id === 'assets');
    assert(assetTask);
    const assetWires = witnessed.filter(w => w.event.traceId === assetTask.id);
    assert.equal(assetWires.length, 1);
    assert.equal(system(main[0].actual).includes(phrases.main), !control);
    assert.equal(assetTask.objective.includes(phrases.assets), !control);
    assert.equal(text(assetWires[0].actual.messages).includes(phrases.assets), !control);
    assert.deepEqual(assetTask.writePaths, ['handoffs/assets/']);
    assert.equal(assetTask.assetHandoffRequirement, undefined);
    assert.equal(assetTask.sourceBinding.contractSha256, reviewRows[0].snapshot.contract.sha256);
    for (const w of witnessed.filter(w => tasks.some(t => t.id === w.event.traceId && t.role.id !== 'assets')))
      assert.equal(text(w.actual.messages).includes(phrases.assets), false);
    const refusal = archives.find(v => v.d.toolCallId === 'unnecessary-contract-rewrite');
    assert(refusal && refusal.d.isError);
    assert.equal(JSON.parse(text(refusal.value.result.content)).code, 'GAME_CONTRACT_IN_USE');
    for (const id of ['replace-gameplay-in-other-directory', 'replace-renderer-in-other-directory']) {
      const refused = archives.find(v => v.d.toolCallId === id);
      assert(refused && refused.d.isError);
      assert.equal(JSON.parse(text(refused.value.result.content)).code, 'GAME_MAIN_SCOPE_MISMATCH');
    }
    assert.equal(rows('generation', cloud).length, 0);
    assert.equal(rows('playtest').length, 0);
    assert.equal(rows('goal-completion-candidate').length, 0);
    const perceptions = rows('perception-job', cloud);
    assert.equal(perceptions.length, 1);
    assert.equal(perceptions[0].key, 'explicit-seeded-fixture');
    const original = controls.get(e.evidenceMode);
    let toolEvolution: Awaited<ReturnType<typeof compareEvolution>> | undefined;
    let assetToolEvolution: Awaited<ReturnType<typeof compareEvolution>> | undefined;
    if (control) {
      assert(!original);
      controls.set(e.evidenceMode, {
        mainTools: main[0].actual.tools,
        assetTools: assetWires[0].actual.tools,
        assetRole: assetTask.role,
        assetPaths: assetTask.writePaths,
      });
    } else {
      assert(original);
      if (evolution)
        toolEvolution = await compareEvolution(original.mainTools, main[0].actual.tools);
      else assert.deepEqual(main[0].actual.tools, original.mainTools);
      if (evolution)
        assetToolEvolution = await compareEvolution(original.assetTools,
          assetWires[0].actual.tools, 'assets');
      else assert.deepEqual(assetWires[0].actual.tools, original.assetTools);
      assert.deepEqual(assetTask.role, original.assetRole);
      assert.deepEqual(assetTask.writePaths, original.assetPaths);
    }
    cases.push({ evidence: path, evidenceSha256: sha(bytes), mode: e.evidenceMode, control,
      runtime, exitAuthentication: runtime
        ? await authenticateReferenceRuntime(runtime.root, runtime.sha256) : undefined,
      chains, verifiedEvents: events.length, verifiedToolArchives: archives.length,
      modelRequests: requests.length, independentReviews: reviewRows.length,
      matchedOriginalHttpBodies: e.wires.length + e.gatewayWires.length,
      dutySurfaces: { main: !control, review: !control, initialAssets: !control },
      reviews: reviewSummary.map(({ actual: _, ...summary }) => summary),
      existingRefusalsPreserved: true, toolsAndRoleScopeUnchanged: !control && !evolution,
      ...(evolution ? { roleScopeUnchanged: !control, toolEvolution, assetToolEvolution } : {}),
      paidSubmissions: 0, actualGameFidelity: 'unproved', grantsAcceptance: false });
    db.exec('COMMIT'); cloud.exec('COMMIT');
  } finally { db.close(); cloud.close(); }
}
for (const path of values.control!) await audit(path, true);
for (const path of values.evidence!) await audit(path, false);
const output = resolve(values.output!);
await writeFile(output, JSON.stringify({
  protocol: evolution ? 'lightmao-reference-production-native-audit-v2'
    : 'lightmao-reference-production-native-audit-v1',
  ...(evolution ? { toolEvolutionProfile: evolution, originalStrictEqualityAuditPreserved: true } : {}),
  at: new Date().toISOString(), readOnlyDatabases: true, verified: true,
  paidCalls: 0, evaluatedCaseWrites: 0, authoredDiagnosticOnly: true,
  realModelUnderstanding: 'unproved', fullGoalComplete: false, grantsAcceptance: false, cases,
}, null, 2) + '\n', { flag: 'wx', mode: 0o600 });
console.log(JSON.stringify({ output, cases: cases.map(c => ({ mode: c.mode, control: c.control,
  events: c.verifiedEvents, archives: c.verifiedToolArchives,
  modelRequests: c.modelRequests, reviews: c.independentReviews })) }, null, 2));
