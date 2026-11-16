import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { readFile, writeFile } from 'node:fs/promises';
import { dirname, join, resolve } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { arbitrateMainActions } from '../apps/agent/main-action-arbitration.ts';
import { verifyMainPreparation } from '../apps/agent/main-request-preparation.ts';

const sha = (value: string | Uint8Array) => createHash('sha256').update(value).digest('hex');
const [output, ...inputs] = process.argv.slice(2);
assert(output && inputs.length >= 2, 'Usage: audit OUTPUT PRIVATE_EVIDENCE...');
const operations = ['prior-rule-pass', 'replay-rule', 'rendering', 'motion', 'audio', 'media-wiring'];
const cases = [];
for (const input of inputs) {
  const path = resolve(input), bytes = await readFile(path), proof = JSON.parse(bytes.toString());
  assert.deepEqual(proof.errors, []);
  assert.equal(proof.fullGoalComplete, false);
  assert.equal(proof.paidCalls ?? proof.realProviderCalls, 0);
  const pins = proof.sourceAtEnd ?? proof.exitSourceFiles ?? proof.runtime.sources;
  assert(pins?.length);
  if (proof.sourceAtStart) assert.deepEqual(pins, proof.sourceAtStart);
  if (proof.sourceFiles) assert.deepEqual(pins, proof.sourceFiles);
  for (const required of ['main-request-playtest-observation', 'playtest-rendering-context', 'playtest-audio-recipe', 'playtest-motion-wiring'])
    assert(pins.some((p: any) => resolve(p.path) === resolve(`apps/agent/${required}.ts`)), required);
  for (const pin of pins) assert.equal(sha(await readFile(pin.path)), pin.sha256, pin.path);
  const root = proof.root ?? proof.dir ?? dirname(path), owner = proof.ownerId ?? proof.owner ??
    proof.records['agent-goal'][0].ownerId;
  const dbPath = join(root, 'agent/local.sqlite'), before = sha(await readFile(dbPath));
  const db = new DatabaseSync(dbPath, { readOnly: true });
  db.exec('BEGIN');
  const rows = (kind: string): any[] => (db.prepare(
    'SELECT data FROM records WHERE kind=? AND owner=? ORDER BY rowid').all(kind, owner) as any[])
    .map(r => JSON.parse(r.data));
  try {
    const events = rows('trace-event'), heads = rows('trace-head');
    const payloads = new Map<string, string>(rows('trace-payload').map(p => [p.id, p.text]));
    const payload = (event: any) => {
      const text = payloads.get(event.payloadRef)!;
      assert.equal(sha(text), event.payloadSha256); return JSON.parse(text);
    };
    for (const head of heads) {
      const chain = events.filter(e => e.traceId === head.id).sort((a, b) => a.sequence - b.sequence);
      let previous = '';
      for (const [index, event] of chain.entries()) {
        const { hash, ...unsigned } = event;
        assert.equal(event.sequence, index + 1); assert.equal(event.previousHash, previous);
        assert.equal(sha(JSON.stringify(unsigned)), hash); previous = hash;
        if (event.payloadRef) payload(event);
      }
      assert.equal(chain.length, head.sequence); assert.equal(previous, head.lastHash);
    }
    const preparations = events.filter(e => e.kind === 'goal.request.prepared').map(payload);
    assert(preparations.length);
    const observations: any[] = [];
    for (const preparation of preparations) {
      verifyMainPreparation(preparation, preparation.runId);
      assert.equal(preparation.progressGranted, false); assert.equal(preparation.grantsAcceptance, false);
      assert.equal(preparation.executesTool, false);
      const records = preparation.records.filter((r: any) => r.stage === 'playtest-observation');
      assert(records.length);
      if (records.length === 1) assert(records[0].reasons.includes('playtest-policy-not-active'));
      else {
        assert.deepEqual(records.map((r: any) => r.facts.operation), operations);
        for (const record of records) {
          if (['absent', 'unavailable', 'blocked'].includes(record.status)) assert(record.reasons.length);
          if (record.status === 'reused' && ['absent', 'unavailable'].includes(record.facts.originalStatus))
            assert(record.reasons.length, 'A cached absence must retain its missing evidence reason');
          if (record.facts.operation === 'rendering' && record.status === 'ready')
            assert(record.facts.renderingSamples > 0);
          if (['rendering', 'motion', 'audio'].includes(record.facts.operation) &&
            ['ready', 'reused'].includes(record.status) && record.facts.observedSourceVersion)
            assert.equal(record.facts.observedSourceVersion, record.facts.sourceVersion);
        }
      }
      observations.push(...records);
    }
    const decisions = events.filter(e => e.kind === 'goal.action.arbitrated').map(payload);
    for (const decision of decisions) {
      assert.equal(arbitrateMainActions(decision.snapshot).sha256, decision.sha256);
      assert(preparations.some(p => p.sha256 === decision.snapshot.preparation.sha256));
    }
    for (const event of events.filter(e => e.kind === 'goal.playtest.reuse_observed')) {
      const observation = payload(event);
      assert.equal(observation.acceptance, false);
      assert(preparations.some(p => p.records.some((r: any) => r.stage === 'playtest-observation' &&
        r.facts.playtestId === observation.playtestId && r.facts.sourceVersion === observation.sourceSha256)));
    }
    const counts: Record<string, number> = {};
    for (const record of observations) {
      const key = `${record.facts.operation ?? 'inactive'}:${record.status}`;
      counts[key] = (counts[key] ?? 0) + 1;
    }
    assert(rows('agent-goal').every(g => g.status !== 'completed'));
    cases.push({ proofPath: path, proofSha256: sha(bytes), kind: proof.boundary ?? proof.outcome ?? proof.runtime,
      traceEvents: events.length, preparations: preparations.length, replayedDecisions: decisions.length,
      observationRecords: observations.length, observationCounts: counts, sourcePinsVerified: pins.length,
      hashChainVerified: true, cachedAbsenceReasonsPreserved: true, originalDatabaseUnchanged: true });
  } finally { db.exec('ROLLBACK'); db.close(); }
  assert.equal(sha(await readFile(dbPath)), before);
}
const report = { protocol: 'main-playtest-observation-audit-v1', at: new Date().toISOString(), cases,
  paidCalls: 0, evaluatedCaseWrites: 0, fullGoalComplete: false, grantsAcceptance: false, passed: true };
await writeFile(output, JSON.stringify(report, null, 2) + '\n', { flag: 'wx' });
console.log(JSON.stringify(report));
