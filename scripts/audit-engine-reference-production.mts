import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { readFile, writeFile } from 'node:fs/promises';
import { join, resolve } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { parseArgs } from 'node:util';
import { authenticateComparisonRuntime, authenticateComparisonSource } from './game-engine-comparison-evidence.ts';
import { parseGameContractReviewReply } from '../apps/agent/game-contract-review-protocol.ts';

// Read original stopped cases only. No Store, migration, provider, engine,
// submission, resume or evaluated-source edit.
const { values } = parseArgs({ options: {
  three: { type: 'string' }, godot: { type: 'string' },
  terminalAudit: { type: 'string' }, output: { type: 'string' },
} });
assert(values.three && values.godot && values.terminalAudit && values.output);
const sha = (v: string | Uint8Array) => createHash('sha256').update(v).digest('hex');
const canonical = (v: any): string => Array.isArray(v) ? '[' + v.map(canonical).join(',') + ']' :
  v && typeof v === 'object' ? '{' + Object.entries(v).filter(([, x]) => x !== undefined)
    .sort(([a], [b]) => a < b ? -1 : a > b ? 1 : 0)
    .map(([k, x]) => JSON.stringify(k) + ':' + canonical(x)).join(',') + '}' : JSON.stringify(v);
const auditBytes = await readFile(resolve(values.terminalAudit));
const terminal = JSON.parse(auditBytes.toString());
assert.equal(terminal.verified, true); assert.equal(terminal.pairComparabilityAuthenticated, true);
const cases: any[] = [];
for (const [engine, directory] of [['Three.js', values.three], ['Godot', values.godot]] as const) {
  const root = resolve(directory!);
  const raw = await readFile(join(root, 'receipt.json')), receipt = JSON.parse(raw.toString());
  const prior = terminal.cases.find((c: any) => c.engine === engine);
  assert(prior);
  assert.equal(receipt.engine, engine); assert(receipt.endedAt);
  assert.equal(sha(raw), prior.receiptSha256);
  const runtime = await authenticateComparisonRuntime(receipt);
  const source = await authenticateComparisonSource(root, receipt);
  assert(source, 'Original terminal case requires a complete authenticated source manifest');
  assert.equal(runtime.sha256, prior.runtime.sha256);
  assert.equal(source.sha256, prior.source.sha256);
  const db = new DatabaseSync(join(root, 'agent/local.sqlite'), { readOnly: true });
  const cloud = new DatabaseSync(join(root, 'api/server.sqlite'), { readOnly: true });
  const rows = (kind: string, database = db) => (database.prepare(
    'SELECT data FROM records WHERE kind=? AND owner=? ORDER BY rowid',
  ).all(kind, receipt.owner) as { data: string }[]).map(r => JSON.parse(r.data));
  const get = (kind: string, id: string) => {
    const row = rows(kind).find(v => v.id === id); assert(row);
    return row;
  };
  const sealed = (row: any) => {
    const { sha256, ...body } = row;
    assert.equal(sha(canonical(body)), sha256); return row;
  };
  db.exec('BEGIN'); cloud.exec('BEGIN');
  try {
    const events = rows('trace-event'), heads = rows('trace-head');
    for (const priorChain of prior.chains) {
      const head = heads.find(h => h.id === priorChain.id); assert(head);
      const chain = events.filter(e => e.traceId === head.id).sort((a, b) => a.sequence - b.sequence);
      let previous = '';
      for (const [i, e] of chain.entries()) {
        const { hash, ...body } = e;
        assert.equal(e.sequence, i + 1); assert.equal(e.previousHash, previous);
        assert.equal(sha(JSON.stringify(body)), hash); previous = hash;
      }
      assert.equal(chain.length, priorChain.events);
      assert.equal(head.sequence, chain.length);
      assert.equal(head.lastHash, previous); assert.equal(previous, priorChain.lastHash);
    }
    const finalFile = receipt.finalSource.files.find((f: any) => f.path === 'docs/game-contract.json');
    assert(finalFile);
    const contractBytes = await readFile(join(receipt.project.root, finalFile.path));
    assert.equal(sha(contractBytes), finalFile.sha256);
    const contracts = rows('game-contract-review-request')
      .filter(r => r.snapshot.contract.sha256 === finalFile.sha256);
    assert.equal(contracts.length, 1);
    const request = sealed(contracts[0]);
    assert.equal(request.inputSha256, sha(canonical(request.snapshot)));
    assert.equal(request.evidenceSha256, sha(canonical(request.snapshot.references)));
    assert.deepEqual(JSON.parse(contractBytes.toString()), request.snapshot.contract.json);
    const response = sealed(get('game-contract-review-response', request.id));
    const result = sealed(get('game-contract-review-result', request.id));
    assert.equal(response.requestSha256, request.sha256);
    assert.equal(response.responseSha256, sha(response.responseText));
    assert.equal(result.requestSha256, request.sha256);
    assert.equal(result.outcome.responseSha256, response.responseSha256);
    const parsed = parseGameContractReviewReply(response, request.snapshot);
    assert.deepEqual(parsed.decision, result.outcome.decision);
    assert.equal(result.outcome.status, 'approved');
    const tasks = rows('subagent-task').filter(t => t.projectId === receipt.project.id);
    const assets = tasks.find(t => t.role.id === 'assets'); assert(assets);
    const assetRequests = events.filter(e => e.traceId === assets.id && e.kind === 'model.request')
      .map(e => {
        const p = get('trace-payload', e.payloadRef);
        assert.equal(sha(p.text), p.sha256); assert.equal(p.sha256, e.payloadSha256);
        return { id: e.id, sha256: e.payloadSha256 };
      });
    const generations = rows('generation', cloud);
    assert.equal(get('session', receipt.sessionId).projectId, receipt.project.id);
    assert(generations.every(g => [receipt.sessionId, ...tasks.map(t => t.id)].includes(g.sessionId)));
    const referenceAudios = rows('perception-job', cloud).filter(p => p.purpose === 'audio' &&
      p.sourceVersion === receipt.reference.sha256).map(p => ({
        id: p.id, status: p.status, inputSha256: p.inputSha256, outputSha256: p.outputSha256,
        actualInputIntervals: p.inputManifest.filter((i: any) => i.kind === 'audio')
          .map((i: any) => ({ id: i.id, sha256: i.sha256, seconds: i.seconds,
            durationSeconds: i.durationSeconds, bytes: i.bytes })),
      }));
    cases.push({ engine, receiptSha256: sha(raw), runtimeSha256: runtime.sha256,
      sourceSha256: source.sha256, contractSha256: finalFile.sha256,
      review: { id: request.id, requestSha256: request.sha256,
        responseSha256: response.responseSha256, resultSha256: result.sha256,
        originalStatus: result.outcome.status, unchangedParsedVerdict: true },
      finalContract: request.snapshot.contract.json, assetsTask: { id: assets.id,
        objective: assets.objective, writePaths: assets.writePaths, status: assets.status,
        requests: assetRequests },
      generations: generations.map(g => ({ id: g.id, kind: g.kind, status: g.status,
        model: g.model, requestId: g.requestId, sessionId: g.sessionId, assetId: g.assetId })),
      referenceAudios, actualPlays: prior.plays.length, fullFidelity: 'unproved' });
    db.exec('COMMIT'); cloud.exec('COMMIT');
  } finally { db.close(); cloud.close(); }
}
await writeFile(resolve(values.output!), JSON.stringify({
  protocol: 'lightmao-engine-reference-production-audit-v1', at: new Date().toISOString(),
  terminalAuditSha256: sha(auditBytes), verified: true, readOnlyDatabases: true,
  paidCalls: 0, evaluatedCaseWrites: 0, grantsAcceptance: false, cases,
}, null, 2) + '\n', { flag: 'wx', mode: 0o600 });
console.log(JSON.stringify({ output: resolve(values.output!), cases: cases.map(c => ({
  engine: c.engine, contractSha256: c.contractSha256, review: c.review.originalStatus,
  generations: c.generations.length, originalAudioObservations: c.referenceAudios.length,
  actualPlays: c.actualPlays, grantsAcceptance: false,
})) }, null, 2));
