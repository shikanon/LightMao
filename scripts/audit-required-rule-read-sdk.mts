// Builtin-only read-only supplement to audit-required-rule-sdk-native.mts.
// Authenticate actual single-stream delivery and the original Main debt ledger.
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { DatabaseSync } from 'node:sqlite';
import { readFile, realpath, writeFile } from 'node:fs/promises';
import { join, resolve } from 'node:path';
import { auditRequiredRuleDisplay, auditRequiredRuleDisplaySnapshot } from './required-rule-display-audit.mts';

const [logPath, ordinaryAuditPath, outputPath] = process.argv.slice(2);
assert(logPath && ordinaryAuditPath && outputPath);
const log = await readFile(logPath, 'utf8');
assert(/ℹ fail 0(?:\r?\n|$)/u.test(log), 'Requires a finalized green control');
const selected = [...log.matchAll(/Required-rule SDK originals: (\/(?:private\/)?tmp\/lm-required-rule-sdk-native-[\w-]+)/gu)]
  .map(m => m[1]);
assert.equal(selected.length, 1);
const root = await realpath(selected[0]), e = JSON.parse(await readFile(join(root, 'evidence.private.json'), 'utf8'));
const ordinary = JSON.parse(await readFile(ordinaryAuditPath, 'utf8'));
assert.equal(ordinary.controlsPassed, true);
assert(ordinary.results.some((r: any) => r.root === root && r.controlsPassed));
assert.equal(e.passed, true); assert.equal(e.volume, 'large'); assert.equal(e.scenario, 'main-complete');
assert.equal(e.fixtureAuthored, true); assert.equal(e.realModelDecisions, 'unverified'); assert.equal(e.paidCalls, 0);
const sha = (v: string | Uint8Array) => createHash('sha256').update(v).digest('hex');
for (const file of e.identities) {
  const bytes = await readFile(resolve(file.path));
  assert.equal(bytes.length, file.bytes); assert.equal(sha(bytes), file.sha256);
}
assert.deepEqual(e.identities, e.finalIdentities);
const testText = await readFile(resolve('tests/game-required-rule-sdk-native.test.ts'), 'utf8');
assert(testText.includes('timeout: 180000') && testText.includes('Date.now() + 165000') &&
  testText.includes("wires.length < 80"), 'Original scale control gates remain intact');
const db = new DatabaseSync(join(root, 'agent/local.sqlite'), { readOnly: true });
let report: any;
try {
  const all = (db.prepare('SELECT kind,id,data FROM records WHERE owner=? ORDER BY rowid').all(e.owner) as any[])
    .map(row => ({ ...row, value: JSON.parse(row.data) }));
  const get = (kind: string, id: string) => {
    const rows = all.filter(row => row.kind === kind && row.id === id);
    assert.equal(rows.length, 1); return rows[0].value;
  };
  const goal = get('agent-goal', e.goal.id);
  assert.equal(goal.completion, undefined);
  const pages = e.pages.filter((p: any) => p.roleId === 'main');
  assert(pages.length > 16, 'One actual complete Main stream must exceed sixteen pages');
  const checkpoints = all.filter(row => row.kind === 'goal-checkpoint' && row.value.goalId === goal.id)
    .map(row => row.value).sort((a, b) => a.sequence - b.sequence);
  assert.equal(new Set(checkpoints.map(c => c.sequence)).size, checkpoints.length);
  let full = '', snapshot: string | undefined, total: number | undefined;
  const authenticatedReads: any[] = [];
  for (const row of pages) {
    const p = row.page, detail = get('tool-detail', row.detailRef), payload = get('tool-payload', row.detailRef);
    assert.equal(sha(payload.text), detail.sha256);
    const original = JSON.parse(payload.text), originalPage = JSON.parse(original.result.content[0].text);
    assert.equal(detail.summary, JSON.stringify(p));
    assert.equal(p.offset, full.length); assert.equal(p.text, originalPage.text.slice(0, p.text.length));
    assert.equal(snapshot ?? p.snapshot, p.snapshot); assert.equal(total ?? p.totalChars, p.totalChars);
    snapshot = p.snapshot; total = p.totalChars; full += p.text;
    const wire = e.wires[row.wireIndex]; assert.equal(sha(wire.body), wire.sha256);
    const delivered = JSON.parse(wire.body).messages.find((m: any) =>
      m.role === 'tool' && m.tool_call_id === row.toolCallId);
    assert(delivered && delivered.content !== undefined);
    const deliveredText = typeof delivered.content === 'string' ? delivered.content
      : delivered.content.filter((c: any) => c.type === 'text').map((c: any) => c.text ?? '').join('\n');
    assert(deliveredText.includes(detail.summary), 'Exact displayed original text reached the actual SDK wire');
    const matches = checkpoints.filter(c => c.runId === detail.runId &&
      c.input.operation?.name === detail.name &&
      c.input.operation.argsSha256 === sha(JSON.stringify(original.arguments)) &&
      c.input.requiredRuleRead?.offset === p.offset);
    assert.equal(matches.length, 1);
    const c = matches[0], r = c.input.requiredRuleRead;
    assert.equal(c.input.operation.succeeded, true);
    assert.equal(c.input.operation.resultSha256, sha(JSON.stringify(original.result)));
    assert.equal(r.kind, 'required-rule-inventory-read'); assert.equal(r.ownerId, e.owner);
    assert.equal(r.projectId, e.project.id); assert.equal(r.sessionId, e.session.id);
    assert.equal(r.goalId, goal.id); assert.equal(r.goalContractHash, goal.contractHash);
    assert.equal(r.inventoryRef, p.ref); assert.equal(r.snapshot, snapshot); assert.equal(r.totalChars, total);
    assert.equal(r.end, full.length);
    assert.equal(c.runtime.staleInvestigationCheckpoints, 0); assert.deepEqual(c.runtime.verifiedEvidence, []);
    authenticatedReads.push({ checkpoint: c.id, toolDetailRef: detail.id, runId: c.runId,
      offset: r.offset, end: r.end, noProgress: c.runtime.noProgressCheckpoints, textSha256: r.textSha256 });
  }
  assert(pages.at(-1).page.complete); assert.equal(full.length, total);
  const outcome = pages[0].page.protocol.endsWith('-v2') ? auditRequiredRuleDisplay(JSON.parse(full)) : JSON.parse(full);
  const parsed = get('required-rule-inventory-parsed-v1', outcome.originals.parsedRef);
  if (pages[0].page.protocol.endsWith('-v2')) {
    const canonical = (v: any): string => Array.isArray(v) ? '[' + v.map(canonical).join(',') + ']'
      : v && typeof v === 'object' ? '{' + Object.entries(v).sort(([a], [b]) => a < b ? -1 : a > b ? 1 : 0)
        .map(([k, child]) => JSON.stringify(k) + ':' + canonical(child)).join(',') + '}' : JSON.stringify(v);
    assert.equal(snapshot, auditRequiredRuleDisplaySnapshot(pages[0].page.protocol, sha(canonical(outcome)), full));
  }
  assert.deepEqual(outcome.inventory, parsed.interpretation.inventory);
  assert.equal(outcome.inventory.rules.length, 128, 'Complete protocol-limit inventory remains intact');
  assert.equal(outcome.applicability, 'current'); assert.equal(outcome.wholeGameVerified, false);
  assert.equal(outcome.grantsAcceptance, false);
  assert(authenticatedReads.every(r => r.textSha256 === sha(full)));
  let operations = 0;
  for (const c of checkpoints) {
    if (c.input.operation) operations++;
    assert.equal(c.runtime.noProgressCheckpoints, operations, 'Every operation retains original no-progress debt');
    assert.equal(c.runtime.activity.sourceChanges, 0);
    assert.equal(c.runtime.activity.executionAttempts, 0);
    assert.deepEqual(c.runtime.verifiedEvidence, []);
  }
  assert(operations >= 16 && goal.runtime.noProgressCheckpoints >= 16);
  const coverage = goal.runtime.requiredRuleReadCoverage.find((r: any) =>
    r.path === `required-rules/${outcome.ref}/${snapshot}` && r.fileSha256 === sha(full));
  assert(coverage); assert.equal(coverage.totalChars, total); assert.deepEqual(coverage.ranges, [[0, total]]);
  report = { protocol: 'independent-required-rule-read-sdk-scale-audit-v1',
    root, runtime: e.runtime, ordinaryAuditPath, actualSingleStreamPages: pages.length,
    completeOriginalChars: full.length, completeOriginalTextSha256: sha(full),
    authenticatedReads, noProgressCheckpoints: goal.runtime.noProgressCheckpoints,
    originalStopThreshold: 16, nativeTimeoutMs: 180000, observerDeadlineMs: 165000,
    fixtureAuthored: true, realModelDecisions: 'unverified', paidCalls: 0,
    grantsAcceptance: false, wholeGameVerified: false, semanticCoverage: 'unverified' };
} finally { db.close(); }
await writeFile(outputPath, JSON.stringify(report, null, 2), { flag: 'wx' });
console.log(JSON.stringify({ root, runtime: report.runtime, actualSingleStreamPages: report.actualSingleStreamPages,
  completeOriginalChars: report.completeOriginalChars, noProgressCheckpoints: report.noProgressCheckpoints,
  wholeGameVerified: false }));
