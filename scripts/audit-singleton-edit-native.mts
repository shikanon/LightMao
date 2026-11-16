import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { readFile, writeFile } from 'node:fs/promises';
import { dirname, join, resolve } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { parseArgs } from 'node:util';
import { authenticateReferenceRuntime } from './reference-game-runtime.mjs';

// Read original loopback records and files only. No Store, migrations, model
// calls, engine launches, replay, or writes into evaluated projects.
const { values } = parseArgs({ options: {
  evidence: { type: 'string', multiple: true },
  contract: { type: 'string', multiple: true },
  'real-case': { type: 'string' },
  'green-runtime-root': { type: 'string' },
  'green-runtime-sha256': { type: 'string' },
  output: { type: 'string' },
} });
assert(values.output && values.evidence?.length === 5);
assert([0, 2].includes(values.contract?.length ?? 0));
assert.equal(!!values['green-runtime-root'], !!values['green-runtime-sha256']);
const greenRuntime = values['green-runtime-root']
  ? await authenticateReferenceRuntime(values['green-runtime-root'], values['green-runtime-sha256'])
  : undefined;
const sha = (v: string | Buffer) => createHash('sha256').update(v).digest('hex');
const text = (v: any): string => typeof v === 'string' ? v :
  Array.isArray(v) ? v.map(p => text(p.text)).join('\n') : JSON.stringify(v);
const summaries: any[] = [];

async function original(path: string, focus: boolean) {
  path = resolve(path);
  const bytes = await readFile(path), e = JSON.parse(bytes.toString());
  assert.deepEqual(e.errors, []);
  const db = new DatabaseSync(join(dirname(path), 'agent/local.sqlite'), { readOnly: true });
  db.exec('BEGIN');
  const rows = (kind: string) => (db.prepare(
    'SELECT data FROM records WHERE kind=? AND owner=? ORDER BY rowid',
  ).all(kind, e.owner) as { data: string }[]).map(r => JSON.parse(r.data));
  const get = (kind: string, id: string) => {
    const row = db.prepare('SELECT data FROM records WHERE kind=? AND id=? AND owner=?')
      .get(kind, id, e.owner) as { data: string } | undefined;
    assert(row, `Missing original ${kind}:${id}`);
    return JSON.parse(row.data);
  };
  const payload = (event: any) => {
    const p = get('trace-payload', event.payloadRef);
    assert.equal(sha(p.text), p.sha256);
    assert.equal(p.sha256, event.payloadSha256);
    return JSON.parse(p.text);
  };
  try {
    if (focus) {
      assert.equal(e.loopbackOnly, true);
      for (const [kind, records] of Object.entries(e.records))
        for (const record of records as any[]) assert.deepEqual(record, get(kind, record.id));
    } else {
      assert.equal(e.protocol, 'lightmao-native-singleton-edit-fixture-v1');
      assert.equal(e.paidCalls, 0);
      assert.equal(e.evaluatedCaseWrites, 0);
      assert.equal(e.fullGoalComplete, false);
      assert.equal(e.grantsAcceptance, false);
      for (const [key, kind] of [['traces', 'trace-event'], ['traceHeads', 'trace-head'],
        ['tracePayloads', 'trace-payload'], ['toolPayloads', 'tool-payload'], ['details', 'tool-detail']])
        for (const record of e[key]) assert.deepEqual(record, get(kind, record.id));
      if (e.control || greenRuntime) {
        const runtime = await authenticateReferenceRuntime(e.evaluatedRuntime.root, e.evaluatedRuntime.sha256);
        assert.equal(runtime.fileCount, e.evaluatedRuntime.fileCount);
        assert.equal(e.exitAuthentication.sha256, runtime.sha256);
        assert.equal(e.evaluatedRuntime.mode, 'frozen-release');
        if (!e.control) {
          assert.equal(runtime.sha256, greenRuntime!.sha256);
          assert.equal(runtime.fileCount, greenRuntime!.fileCount);
          assert.equal(runtime.root, greenRuntime!.root);
        }
      } else assert.equal(e.evaluatedRuntime.mode, 'working-tree');
    }
    const events = rows('trace-event'), heads = rows('trace-head'), tools: any[] = [], chains: any[] = [];
    const linked = new Set<string>();
    for (const head of heads) {
      const chain = events.filter(v => v.traceId === head.id).sort((a, b) => a.sequence - b.sequence);
      let previous = '';
      for (const [i, event] of chain.entries()) {
        const { hash, ...body } = event;
        assert.equal(event.sequence, i + 1);
        assert.equal(event.previousHash, previous);
        assert.equal(sha(JSON.stringify(body)), hash);
        previous = hash;
        if (event.payloadRef) payload(event);
        if (event.kind === 'tool.finished' && event.toolDetailRef) {
          assert(!linked.has(event.toolDetailRef));
          linked.add(event.toolDetailRef);
          const detail = get('tool-detail', event.toolDetailRef), p = get('tool-payload', detail.id);
          assert.equal(sha(p.text), detail.sha256);
          assert.equal(detail.id, sha(`${detail.projectId}\0${detail.runId}\0${detail.toolCallId}`));
          assert.equal(detail.name, event.name);
          const value = JSON.parse(p.text);
          assert.equal(value.isError, detail.isError);
          tools.push({ detail, value });
        }
      }
      assert.equal(head.sequence, chain.length);
      assert.equal(head.lastHash, previous);
      chains.push({ traceId: head.id, events: chain.length, lastHash: previous });
    }
    assert.equal(chains.reduce((sum, chain) => sum + chain.events, 0), events.length);
    assert.deepEqual(linked, new Set(rows('tool-detail').map(v => v.id)));
    const requests = events.filter(v => v.kind === 'model.request');
    const upstream = focus ? e.rawRequests : e.wires;
    const gateway = focus ? e.gatewayRawRequests : e.gatewayWires;
    assert.equal(requests.length, upstream.length);
    assert.equal(requests.length, gateway.length);
    const actualRequests: any[] = [];
    for (const [i, event] of requests.entries()) {
      const u = upstream[i], g = gateway[i], raw = u.body ?? u.raw, received = g.body ?? g.raw;
      assert.equal(Buffer.byteLength(raw), u.bytes);
      assert.equal(sha(raw), u.sha256);
      assert.equal(Buffer.byteLength(received), g.bytes);
      assert.equal(sha(received), g.sha256);
      const actual = JSON.parse(raw), native = JSON.parse(received), declared = payload(event);
      for (const key of ['messages', 'tools', 'tool_choice', 'max_tokens', 'parallel_tool_calls']) {
        assert.deepEqual(actual[key], native[key]);
        assert.deepEqual(native[key], declared[key]);
      }
      const http = events.filter(v => v.kind === 'model.http_request' &&
        v.traceId === event.traceId && v.spanId === event.spanId);
      assert.equal(http.length, 1);
      const sent = payload(http[0]);
      assert.match(sent.endpoint.origin, /^http:\/\/127\.0\.0\.1:\d+$/u);
      assert.equal(sent.requestBody.bytes, g.bytes);
      assert.equal(sent.requestBody.sha256, g.sha256);
      actualRequests.push(actual);
    }
    const summary = {
      path, evidenceSha256: sha(bytes), chains, events: events.length,
      archives: tools.length, requests: requests.length,
      fullGatewayBytesAuthenticated: true, upstreamBytesAuthenticated: true,
      traceComparison: 'retained messages, tools and public settings',
      grantsAcceptance: false,
    };
    return { e, rows, get, tools, requests: actualRequests, summary,
      close: () => { db.exec('COMMIT'); db.close(); } };
  } catch (error) { db.exec('ROLLBACK'); db.close(); throw error; }
}

const boundaries = new Set<string>();
let baselines = 0;
for (const path of values.evidence) {
  const f = await original(path, false);
  try {
    const { e, tools, requests } = f;
    if (e.control) { baselines++; assert.equal(e.boundary, 'normal'); }
    else { assert(!boundaries.has(e.boundary)); boundaries.add(e.boundary); }
    assert.equal(requests.length, 4);
    const run = f.get('run', e.final.id);
    assert.deepEqual(run, e.final);
    assert.equal(run.status, 'completed');
    assert.equal(run.sessionId, e.sessionId);
    const edit = tools.filter(t => t.detail.name === 'edit_file');
    assert.equal(edit.length, 1);
    assert.deepEqual(edit[0].value.arguments, e.args);
    assert.equal(requests[0].tools.find((t: any) => t.function.name === 'edit_file')
      .function.parameters.properties.edits.minItems, e.control ? 2 : 1);
    const success = !e.control && e.boundary === 'normal';
    const oldText = '"height":1280', newText = '"height":1440';
    assert.equal(e.original.split(oldText).length, 2);
    assert.deepEqual(e.args.edits, [{ oldText, newText }]);
    const expected = success ? e.original.replace(oldText, newText) : e.original;
    assert.equal(e.expected, expected);
    assert.equal(e.actual, expected);
    assert.equal(await readFile(join(e.project.root, 'docs/game-contract.json'), 'utf8'), expected);
    assert.equal(edit[0].detail.isError, !success);
    const consumed = requests[2].messages.findLast((m: any) => m.role === 'tool' &&
      m.tool_call_id === edit[0].detail.toolCallId);
    assert(consumed);
    if (success) {
      const result = JSON.parse(edit[0].value.result.content[0].text);
      assert.deepEqual(result, { path: 'docs/game-contract.json', bytes: Buffer.byteLength(expected),
        previousSha256: sha(e.original), editCount: 1, sha256: sha(expected) });
      assert(text(consumed.content).includes(result.sha256));
      assert.equal(e.args.expectedSha256, sha(e.original));
    } else {
      assert(text(consumed.content).includes('[工具失败]'));
      if (e.control) assert(text(consumed.content).includes('must not have fewer than 2 items'));
      if (e.boundary === 'missing-sha') assert.equal(e.args.expectedSha256, undefined);
      if (e.boundary === 'stale-sha') assert.notEqual(e.args.expectedSha256, sha(e.original));
      if (e.boundary === 'mixed-form') assert.equal(e.args.oldText, oldText);
    }
    assert(requests[3].messages.some((m: any) => m.role === 'tool' && text(m.content).includes(expected)));
    assert.equal(f.rows('playtest').length, 0);
    const cloud = new DatabaseSync(join(dirname(resolve(path)), 'api/server.sqlite'), { readOnly: true });
    try { assert.equal(cloud.prepare('SELECT COUNT(*) AS n FROM records WHERE kind=? AND owner=?')
      .get('generation', e.owner)!.n, 0); } finally { cloud.close(); }
    summaries.push({ ...f.summary, scope: 'Main original tool', control: e.control,
      boundary: e.boundary, runtime: e.evaluatedRuntime, editApplied: success,
      sourceSha256: sha(expected), originalReceiptConsumed: true });
  } finally { f.close(); }
}
assert.equal(baselines, 1);
assert.deepEqual(boundaries, new Set(['normal', 'stale-sha', 'missing-sha', 'mixed-form']));

const outcomes = new Set<string>();
for (const path of values.contract ?? []) {
  const f = await original(path, true);
  try {
    const { e, tools, requests } = f;
    assert(['contract-repair', 'contract-repair-singleton'].includes(e.outcome));
    assert(!outcomes.has(e.outcome)); outcomes.add(e.outcome);
    assert.equal(e.focusedRequests, 1);
    assert.equal(e.focusedReads, 1);
    const focused = requests.filter((r: any) => r.tool_choice === 'required' &&
      r.tools.some((t: any) => t.function.name === 'edit_file'));
    assert.equal(focused.length, 1);
    const wire = focused[0], declaration = wire.tools.find((t: any) => t.function.name === 'edit_file');
    assert.deepEqual(wire.tools.map((t: any) => t.function.name).toSorted(), ['edit_file', 'record_progress']);
    assert.equal(declaration.function.parameters.properties.edits.minItems, 1);
    assert.equal(declaration.function.parameters.properties.path, undefined);
    assert.equal(declaration.function.parameters.properties.expectedSha256, undefined);
    const edit = tools.find(t => t.value.receivedArguments?.edits);
    assert(edit && !edit.detail.isError);
    assert.deepEqual(Object.keys(edit.value.receivedArguments), ['edits']);
    assert.equal(edit.value.arguments.path, 'docs/game-contract.json');
    assert.equal(edit.value.arguments.edits.length, e.outcome === 'contract-repair-singleton' ? 1 : 2);
    const receipt = JSON.parse(edit.value.result.content[0].text);
    assert.equal(receipt.editCount, edit.value.arguments.edits.length);
    assert.equal(receipt.previousSha256, edit.value.arguments.expectedSha256);
    const actual = await readFile(e.projectFile, 'utf8');
    assert.equal(actual, e.files.source);
    assert.equal(sha(actual), receipt.sha256);
    assert.equal(JSON.parse(actual).fact, 'dark green forest');
    assert.deepEqual(JSON.parse(actual).slots, [
      e.outcome === 'contract-repair-singleton' ? 'blue_background' : 'forest_background',
    ]);
    assert.equal(f.rows('game-contract-review-result').length, 0);
    assert.equal(e.returnedToNormal, true);
    summaries.push({ ...f.summary, scope: 'host-bound contract repair', outcome: e.outcome,
      editCount: receipt.editCount, sourceSha256: receipt.sha256, originalBindingPreserved: true });
  } finally { f.close(); }
}
assert.equal(outcomes.size, values.contract?.length ?? 0);

let realCase: any;
if (values['real-case']) {
  const root = resolve(values['real-case']);
  const receipt = JSON.parse(await readFile(join(root, 'receipt.json'), 'utf8'));
  await authenticateReferenceRuntime(receipt.evaluatedRuntime.root, receipt.evaluatedRuntime.sha256);
  const db = new DatabaseSync(join(root, 'agent/local.sqlite'), { readOnly: true });
  db.exec('BEGIN');
  try {
    const id = 'b4e6c20e53ce47e39bef57f339599fbccad6a99681bfdc9fe0e5dc5f1dc8672a';
    const get = (kind: string) => {
      const row = db.prepare('SELECT data FROM records WHERE kind=? AND owner=? AND id=?')
        .get(kind, receipt.owner, id) as { data: string };
      assert(row); return JSON.parse(row.data);
    };
    const detail = get('tool-detail'), payload = get('tool-payload'), value = JSON.parse(payload.text);
    assert.equal(sha(payload.text), detail.sha256);
    assert.equal(detail.id, sha(`${detail.projectId}\0${detail.runId}\0${detail.toolCallId}`));
    assert.equal(detail.name, 'edit_file');
    assert.equal(detail.isError, true);
    assert.equal(value.arguments.path, 'docs/game-contract.json');
    assert.match(value.arguments.expectedSha256, /^[a-f0-9]{64}$/u);
    assert.equal(value.arguments.edits.length, 1);
    assert(detail.summary.includes('must not have fewer than 2 items'));
    realCase = { root, toolDetailId: id, payloadSha256: detail.sha256,
      runtimeSha256: receipt.evaluatedRuntime.sha256, singletonRejected: true,
      soleCauseOfStallProven: false, evaluatedCaseWrites: 0 };
    db.exec('COMMIT');
  } catch (error) { db.exec('ROLLBACK'); throw error; } finally { db.close(); }
}
const output = resolve(values.output);
await writeFile(output, JSON.stringify({
  protocol: 'lightmao-native-singleton-edit-audit-v1', auditedAt: new Date().toISOString(),
  passed: true, realCase, greenRuntime, contractFixtures: outcomes.size, summaries,
  events: summaries.reduce((n, s) => n + s.events, 0),
  archives: summaries.reduce((n, s) => n + s.archives, 0),
  nativeHttpScopes: summaries.reduce((n, s) => n + s.requests, 0),
  exitAuthentication: greenRuntime ? await authenticateReferenceRuntime(
    values['green-runtime-root']!, values['green-runtime-sha256']) : undefined,
  paidCalls: 0, evaluatedCaseWrites: 0, fullGoalComplete: false, grantsAcceptance: false,
}, null, 2) + '\n', { mode: 0o600, flag: 'wx' });
console.log(JSON.stringify({ output, fixtures: summaries.length,
  events: summaries.reduce((n, s) => n + s.events, 0), passed: true, fullGoalComplete: false }));
