import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { readFile } from 'node:fs/promises';
import { dirname, join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { authenticateReferenceRuntime } from './reference-game-runtime.mjs';
import {
  assertReferenceProductionToolEvolution,
  referenceProductionToolEvolutionRuntime,
} from './reference-production-tool-evolution.mts';

// Separate release identity. Never extend the v29 profile or normalize a
// current declaration into an older one. The intermediate declarations come
// from a pinned, original v29 HTTP/SQLite archive, not a schema constructor.
export const referenceProductionToolEvolutionV30Profile = 'reference-window-tool-name-v30';
export const referenceProductionToolEvolutionV30Runtime =
  '02618ed259d527c25fcab56a786039ef6157415925ffdaa2902a587d4c6a5f6f';
const sha = (bytes: string | Uint8Array) => createHash('sha256').update(bytes).digest('hex');
const hash = (value: unknown) => sha(JSON.stringify(value));
const bridgePath = '/tmp/lm-reference-production-native-iLpZGy/evidence.private.json';
const bridgeSha256 = 'abc0b763bc639d4e1dc2b727c75cab2b8596d5179f6e801fdfb45120ce09a8e3';
const pins = {
  main: ['4dafacdee114a093ecabf83e89f5824b5b63eba83d7b0bfd14862dce1c8b05b3',
    '95556c80af5612258a547d1a480c9a2e6c5d7e0bf70b65b01f0046c4a27ef1f1'],
  assets: ['4314a32d0d1a4b2d309c03212956e609d8eedd48001cbee3225bd3ab4792adfd',
    '4622d8c272c81a17f37e9721bec40be02092354eee43e8ab708a386b7a6061ec'],
} as const;

async function readBridge() {
  const bytes = await readFile(bridgePath);
  assert.equal(sha(bytes), bridgeSha256);
  const e = JSON.parse(bytes.toString());
  const runtime = await authenticateReferenceRuntime(e.evaluatedRuntime.root, e.evaluatedRuntime.sha256);
  assert.equal(runtime.sha256, referenceProductionToolEvolutionRuntime);
  assert.equal(e.exitAuthentication.sha256, runtime.sha256);
  assert.equal(e.protocol, 'lightmao-reference-production-native-v1');
  assert.deepEqual(e.errors, []);
  const dbPath = join(dirname(bridgePath), 'local.sqlite');
  const dbSha256 = sha(await readFile(dbPath));
  const db = new DatabaseSync(dbPath, { readOnly: true });
  db.exec('BEGIN');
  try {
    const rows = (kind: string) => (db.prepare(
      'SELECT data FROM records WHERE kind=? AND owner=? ORDER BY rowid',
    ).all(kind, e.owner) as { data: string }[]).map(r => JSON.parse(r.data));
    const payloads = rows('trace-payload');
    const payload = (event: any) => {
      const p = payloads.find(p => p.id === event.payloadRef);
      assert(p); assert.equal(sha(p.text), p.sha256); assert.equal(p.sha256, event.payloadSha256);
      return JSON.parse(p.text);
    };
    const events = rows('trace-event'), heads = rows('trace-head');
    let authenticated = 0;
    for (const head of heads) {
      const chain = events.filter(v => v.traceId === head.id).sort((a, b) => a.sequence - b.sequence);
      let previous = '';
      for (const [i, event] of chain.entries()) {
        const { hash: eventHash, ...body } = event;
        assert.equal(event.sequence, i + 1); assert.equal(event.previousHash, previous);
        assert.equal(hash(body), eventHash); previous = eventHash;
        if (event.payloadRef) payload(event);
      }
      assert.equal(head.sequence, chain.length); assert.equal(head.lastHash, previous);
      authenticated += chain.length;
    }
    assert.equal(authenticated, events.length);
    const result: Record<string, { tools: any[]; requestSha256: string; traceEventId: string }> = {};
    for (const [surface, name] of [['main', 'update_plan'], ['assets', 'write_game_asset_handoff']] as const) {
      const wire = e.wires.find((w: any) =>
        JSON.parse(w.body).tools?.some((t: any) => t.function.name === name));
      assert(wire); assert.equal(sha(wire.body), wire.sha256);
      assert.equal(Buffer.byteLength(wire.body), wire.bytes);
      const tools = JSON.parse(wire.body).tools;
      assert.equal(hash(tools), pins[surface][0]);
      const candidates = events.filter(v => v.kind === 'model.request' &&
        hash(payload(v).tools) === hash(tools));
      const event = candidates.find(request => events.some(http => {
        if (http.kind !== 'model.http_request' || http.traceId !== request.traceId ||
          http.spanId !== request.spanId) return false;
        const declared = payload(http);
        const gateway = e.gatewayWires.find((w: any) => w.sha256 === declared.requestBody.sha256);
        if (!gateway) return false;
        assert.equal(sha(gateway.body), gateway.sha256);
        assert.equal(Buffer.byteLength(gateway.body), gateway.bytes);
        assert.equal(gateway.bytes, declared.requestBody.bytes);
        return hash(JSON.parse(gateway.body).tools) === hash(tools);
      }));
      assert(event, 'Missing original v29 gateway/Trace declaration');
      assert.deepEqual(tools, payload(event).tools);
      result[surface] = { tools, requestSha256: wire.sha256, traceEventId: event.id };
    }
    db.exec('COMMIT');
    assert.equal(sha(await readFile(dbPath)), dbSha256);
    return { declarations: result, dbSha256, events: authenticated, runtimeSha256: runtime.sha256 };
  } finally { db.close(); }
}
let originalBridge: ReturnType<typeof readBridge> | undefined;

export async function assertReferenceProductionToolEvolutionV30(
  before: any[], after: any[], surface: 'main' | 'assets' = 'main',
) {
  const bridge = await (originalBridge ??= readBridge());
  const original = bridge.declarations[surface];
  const middle = original.tools;
  const inheritedEvolution = assertReferenceProductionToolEvolution(before, middle, surface);
  assert.equal(hash(middle), pins[surface][0]);
  assert.equal(hash(after), pins[surface][1], 'Unknown frozen30 ordered tool declaration');
  assert.deepEqual(after.map(t => t.function.name), middle.map(t => t.function.name));
  const changes = after.filter((t, i) => JSON.stringify(t) !== JSON.stringify(middle[i]));
  assert.deepEqual(changes.map(t => t.function.name), ['list_references']);
  const old = middle.find(t => t.function.name === 'list_references'), next = changes[0];
  assert.equal(hash(old), 'b32334675d9d8a95f3785d6af2c432bb06d163db11bb186720c6b6a1dcfdb09e');
  assert.equal(hash(next), 'dcbec9c2db7ee8b337a82dbe9b0548b2e996a52a8e8db47fec0bb6ff12697fd1');
  const oldName = 'analyze_playtest_capture.referenceAudio.window';
  const newName = 'inspect_playtest_capture.referenceAudio.window';
  assert.equal(old.function.description.split(oldName).length, 2);
  assert.equal(next.function.description, old.function.description.replace(oldName, newName));
  assert.deepEqual({ ...next, function: { ...next.function, description: old.function.description } }, old);
  for (const [i, tool] of after.entries())
    if (tool !== next) assert.deepEqual(tool, middle[i]);
  return {
    profile: referenceProductionToolEvolutionV30Profile, surface,
    beforeToolsSha256: hash(before), intermediateToolsSha256: pins[surface][0],
    afterToolsSha256: pins[surface][1], toolCount: after.length,
    toolNamesAndOrderUnchanged: true, otherToolsUnchanged: true, allToolsUnchanged: false,
    inheritedEvolution,
    bridge: { evidence: bridgePath, evidenceSha256: bridgeSha256,
      runtimeSha256: bridge.runtimeSha256, databaseSha256: bridge.dbSha256,
      events: bridge.events, requestSha256: original.requestSha256, traceEventId: original.traceEventId },
    declarationChanges: [{ name: 'list_references',
      beforeSha256: hash(old), afterSha256: hash(next),
      fields: [{ path: 'list_references/function/description',
        before: old.function.description, after: next.function.description }] }],
  };
}
