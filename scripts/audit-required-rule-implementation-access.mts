// Builtin-only originals audit. No application imports, inference, permission
// claims or execution of original game code.
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { DatabaseSync } from 'node:sqlite';
import { readFile, realpath, writeFile } from 'node:fs/promises';
import { join, resolve } from 'node:path';
import { auditRequiredRuleDisplay, auditRequiredRuleDisplaySnapshot } from './required-rule-display-audit.mts';
const [logPath, outputPath] = process.argv.slice(2);
assert(logPath && outputPath);
const log = await readFile(logPath, 'utf8');
assert(/ℹ fail 0(?:\r?\n|$)/u.test(log));
const roots = [...log.matchAll(/Required-rule implementation originals: (\/(?:private\/)?tmp\/lm-required-rule-implementation-[\w-]+)/gu)]
  .map(row => row[1]);
assert(roots.length && new Set(roots).size === roots.length);
const sha = (text: string | Uint8Array) => createHash('sha256').update(text).digest('hex');
const canonical = (value: any): string => Array.isArray(value) ? '[' + value.map(canonical).join(',') + ']'
  : value && typeof value === 'object' ? '{' + Object.entries(value).filter(([, value]) => value !== undefined)
    .sort(([a], [b]) => a < b ? -1 : a > b ? 1 : 0)
    .map(([key, value]) => JSON.stringify(key) + ':' + canonical(value)).join(',') + '}' : JSON.stringify(value);
const hash = (value: any) => sha(canonical(value));
function restore(input: any) {
  assert.equal(input.protocol, 'lightmao-required-rule-review-outcome-context-v1');
  const entries = new Map(input.dictionary.map((row: any) => [row.key, row.value]));
  assert.equal(entries.size, input.dictionary.length);
  const active = new Set<string>(), used = new Set<string>();
  const walk = (node: any): any => {
    if (node === null || typeof node !== 'object') return node;
    assert.equal(Object.keys(node).length, 1);
    if (Object.hasOwn(node, 'ref')) {
      assert(entries.has(node.ref) && !active.has(node.ref)); used.add(node.ref); active.add(node.ref);
      const value = walk(entries.get(node.ref)); active.delete(node.ref); return value;
    }
    if (Object.hasOwn(node, 'array')) return node.array.map(walk);
    assert(Object.hasOwn(node, 'object')); assert.equal(new Set(node.object.map((p: any) => p[0])).size, node.object.length);
    return Object.fromEntries(node.object.map(([key, value]: any) => [key, walk(value)]));
  };
  const value = walk(input.root); assert.equal(used.size, entries.size); return value;
}
const results = [];
for (const selected of roots) {
  const root = await realpath(selected), e = JSON.parse(await readFile(join(root, 'evidence.private.json'), 'utf8'));
  assert.equal(e.protocol, 'required-rule-implementation-adapter-control-v1');
  assert.equal(e.root, root); assert.equal(e.passed, true); assert.equal(e.paidCalls, 0);
  assert.equal(e.sdkValidated, false); assert.equal(e.serverAuthorityValidated, false);
  assert.equal(e.realModelDecisions, 'unverified'); assert.equal(e.wholeGameVerified, false);
  assert.equal(e.grantsAcceptance, false); assert.deepEqual(e.identities, e.finalIdentities);
  for (const file of e.identities) {
    const bytes = await readFile(resolve(file.path)); assert.equal(bytes.length, file.bytes); assert.equal(sha(bytes), file.sha256);
  }
  const parent = JSON.parse(await readFile(join(e.originalRoot, 'evidence.private.json'), 'utf8'));
  assert.equal(parent.scenario, 'child-complete'); assert.equal(parent.passed, true);
  const db = new DatabaseSync(join(root, 'local.sqlite'), { readOnly: true });
  const rows = db.prepare("SELECT kind,id,owner,data FROM records WHERE kind LIKE 'required-rule-%' OR kind IN ('tool-detail','tool-payload') ORDER BY kind,id").all() as any[];
  db.close(); assert.deepEqual(JSON.parse(JSON.stringify(rows)), e.rows);
  const get = (kind: string, id: string) => {
    const r = rows.filter(row => row.kind === kind && row.id === id); assert.equal(r.length, 1);
    assert.equal(r[0].owner, e.owner); return JSON.parse(r[0].data);
  };
  for (const row of rows.filter(row => row.kind.startsWith('required-rule-'))) {
    const value = JSON.parse(row.data), { sha256, ...body } = value;
    if (row.kind === 'required-rule-mapping-v1') {
      const { id, ...rest } = body;
      assert.equal(hash(rest), sha256); assert.equal(id, hash([row.kind, e.owner, sha256]));
    } else assert.equal(hash(body), sha256);
  }
  const byProtocol = new Map<string, any[]>();
  for (const row of e.pages) {
    const detail = get('tool-detail', row.detailId), payload = get('tool-payload', row.detailId);
    assert.equal(sha(payload.text), detail.sha256); assert.equal(detail.exactPage, true);
    const original = JSON.parse(payload.text);
    assert.deepEqual(original.arguments, row.args);
    const page = JSON.parse(original.result.content[0].text); assert.deepEqual(page, row.original);
    assert.equal(detail.summary, JSON.stringify(row.displayed));
    const p = row.displayed;
    assert.equal(p.text, page.text.slice(0, p.text.length)); assert(p.text.length);
    assert.equal(p.contextOmittedChars, page.text.length - p.text.length);
    assert.equal(p.nextOffset, p.offset + p.text.length < p.totalChars ? p.offset + p.text.length : null);
    assert.equal(p.complete, p.nextOffset === null); assert.equal(p.grantsAcceptance, false);
    const key = p.protocol + ':' + p.ref;
    const group = byProtocol.get(key) ?? []; group.push(p); byProtocol.set(key, group);
  }
  for (const [key, pages] of byProtocol) {
    let full = '', snapshot: string | undefined;
    for (const p of pages) {
      if (p.offset === 0 && full.length) break; // Explicit idempotent read of the same original.
      assert.equal(p.offset, full.length); assert.equal(snapshot ?? p.snapshot, p.snapshot);
      snapshot = p.snapshot; full += p.text;
      if (p.complete) {
        assert.equal(full.length, p.totalChars);
        const value = JSON.parse(full);
        const isV2 = p.protocol.endsWith('-v2');
        const restored = isV2 ? auditRequiredRuleDisplay(value) : key.startsWith('lightmao-required-rule-review-page-v1') ? restore(value) : value;
        if (/^lightmao-required-rule-review-page-v[12]:/u.test(key)) {
          assert.equal(full, e.fullReviewText); assert.deepEqual(restored, e.reviewOutcome);
          assert.equal(isV2 ? auditRequiredRuleDisplaySnapshot(p.protocol, hash(e.reviewOutcome), full)
            : hash(e.reviewOutcome), p.snapshot);
        } else {
          assert.deepEqual(restored, e.mapping);
          if (isV2) assert.equal(p.snapshot, auditRequiredRuleDisplaySnapshot(p.protocol, e.mapping.sha256, full));
        }
        break;
      }
    }
  }
  assert(Array.isArray(e.investigationSteps) && Array.isArray(e.readControls));
  for (const [index, step] of e.investigationSteps.entries()) {
    const page = e.pages.find((row: any) => row.detailId === step.detailId);
    assert(page && page.original.applicability === 'current');
    const p = page.displayed, r = step.read, review = p.protocol.includes('-review-');
    assert.equal(r.kind, review ? 'required-rule-review-read' : 'required-rule-mapping-read');
    assert.equal(r[review ? 'reviewRef' : 'mappingRef'], p.ref);
    assert.equal(r.ownerId, e.owner); assert.equal(r.projectId, e.mapping.projectId);
    assert.equal(r.sessionId, e.mapping.sessionId); assert.equal(r.goalId, e.mapping.goalId);
    assert.equal(r.goalContractHash, e.mapping.goalContractHash);
    assert.equal(r.snapshot, p.snapshot); assert.equal(r.offset, p.offset);
    assert.equal(r.end, p.offset + p.text.length); assert.equal(r.totalChars, p.totalChars);
    const group = byProtocol.get(p.protocol + ':' + p.ref)!;
    let full = '';
    for (const row of group) {
      if (row.offset !== full.length) break;
      full += row.text; if (row.complete) break;
    }
    if (full.length === p.totalChars) assert.equal(r.textSha256, sha(full));
    if (index) assert.deepEqual(step.previous, e.investigationSteps[index - 1].runtime);
    assert.equal(step.runtime.noProgressCheckpoints, step.previous.noProgressCheckpoints + 1);
    assert.equal(step.runtime.validationDebt, 7); assert.equal(step.runtime.repeatedFailure, 3);
    assert.equal(step.runtime.failureSignature, 'f'.repeat(64));
    assert.equal(step.runtime.activity.sourceChanges, 0);
    assert.equal(step.runtime.activity.executionAttempts, 0);
    assert.equal(step.runtime.activity.checkpointsWithoutPlaytestValidation,
      step.previous.activity.checkpointsWithoutPlaytestValidation + 1);
    assert.deepEqual(step.runtime.verifiedEvidence, []);
    const prefix = review ? 'required-rule-review' : 'required-rule-mapping';
    const old = step.previous.requiredRuleReadCoverage?.find((row: any) =>
      row.path === `${prefix}/${p.ref}/${p.snapshot}` && row.fileSha256 === r.textSha256);
    let newChars = r.end - r.offset;
    for (const [start, end] of old?.ranges ?? [])
      newChars -= Math.max(0, Math.min(end, r.end) - Math.max(start, r.offset));
    assert.equal(step.runtime.staleInvestigationCheckpoints,
      newChars > 0 ? 0 : step.previous.staleInvestigationCheckpoints + 1);
    const coverage = step.runtime.requiredRuleReadCoverage.find((row: any) =>
      row.path === `${prefix}/${p.ref}/${p.snapshot}` && row.fileSha256 === r.textSha256);
    assert(coverage && coverage.archiveRefs.includes(p.ref) && coverage.totalChars === p.totalChars);
  }
  for (const control of e.readControls) {
    assert.equal(Object.keys(control.invalid).length, 15);
    assert(Object.values(control.invalid).every(value => value === true));
    assert.equal(control.repeatNewChars, 0);
    assert.equal(control.partial.end - control.partial.offset, 17);
    assert.equal(control.repeatRuntime.staleInvestigationCheckpoints, 1);
    assert.equal(control.repeatRuntime.noProgressCheckpoints, control.currentRuntime.noProgressCheckpoints + 1);
    assert.deepEqual(control.repeatRuntime.verifiedEvidence, []);
  }
  for (const page of e.pages.filter((row: any) => row.original.applicability === 'unknown'))
    assert(!e.investigationSteps.some((step: any) => step.detailId === page.detailId));
  if (e.scenario === 'all-128-pages') {
    assert.equal(e.investigationSteps.length, e.pages.length);
    assert(e.readControls.length === 2 && e.investigationSteps.length > 16);
    assert(e.investigationRuntime.noProgressCheckpoints > 36);
    assert.equal(e.investigationRuntime.staleInvestigationCheckpoints, 1,
      'The final repeated original review head does not count as new investigation');
  }
  if (e.scenario === 'stale-review-page') {
    assert.equal(e.pages.filter((row: any) => row.original.applicability === 'unknown').length, 1);
    assert.equal(e.refused.length, 1); assert.equal(e.invokes, 1);
  }
  for (const request of e.requests) {
    assert.equal(request.tools.length, 0); assert.equal(request.tool_choice, 'none');
    assert.equal(request.stream, false); assert.equal(request.max_tokens, 8192);
  }
  const reviewRows = rows.filter(row => row.kind === 'required-rule-review-request-v1');
  assert(reviewRows.length <= 1 && e.invokes <= 1);
  if (reviewRows.length) {
    const original = JSON.parse(reviewRows[0].data);
    assert.deepEqual(original.snapshot.runtimes, [parent.packet]);
    assert.deepEqual(original.snapshot.mapping, e.mapping); assert.deepEqual(original.snapshot.inventory, e.inventory);
    assert.deepEqual(original.request, e.requests[0]);
    const result = get('required-rule-review-result-v1', original.id);
    assert.equal(result.requestSha256, original.sha256);
    if (e.reviewOutcome?.status === 'reviewed') {
      const parsed = get('required-rule-review-parsed-v1', result.parsedRef);
      assert.equal(parsed.sha256, result.parsedSha256); assert.deepEqual(parsed.interpretation, result.interpretation);
      assert.deepEqual(parsed.interpretation.decision, e.reviewOutcome.decision);
      assert.equal(parsed.interpretation.decision.rules.length, e.mapping.rows.length);
      assert.deepEqual(parsed.interpretation.decision.rules.map((row: any) => row.ruleId),
        e.inventory.inventory.rules.map((row: any) => row.id));
      assert.equal(parsed.interpretation.decision.coreLoop, 'unverified');
    } else {
      assert.equal(result.interpretation.status, 'unknown');
      assert.equal(rows.some(row => row.kind === 'required-rule-review-response-v1'), false);
    }
  }
  if (e.scenario === 'all-128-pages') {
    assert.equal(e.reviewOutcome.decision.rules.length, 128); assert(e.fullReviewText.length < 1_000_000);
    assert(JSON.stringify(e.reviewOutcome).length > 1_000_000);
  }
  if (e.scenario === 'foreign-review-scope') {
    assert.equal(e.refused.length, 1);
    const result = e.refused[0].result;
    assert.equal(result.details.failed, true);
    assert.deepEqual(Object.keys(JSON.parse(result.content[0].text)), ['error']);
    assert(JSON.parse(result.content[0].text).error.includes('original review scope revoked'));
    assert.equal(e.invokes, 1);
  }
  if (e.scenario === 'legacy-display-cursors') {
    assert.equal(e.refused.length, 2); assert.equal(e.invokes, 1);
    assert.equal(e.refused[0].args.snapshot, e.mapping.sha256);
    assert.equal(e.refused[1].args.snapshot, hash(e.reviewOutcome));
    assert(e.refused.every((row: any) => row.result.details.failed === true &&
      Object.keys(JSON.parse(row.result.content[0].text)).join() === 'error'));
  }
  results.push({ root, scenario: e.scenario, pages: e.pages.length, invokes: e.invokes,
    fullRules: e.mapping?.rows.length, displayChars: e.fullReviewText?.length,
    originalOutcomeChars: e.reviewOutcome && JSON.stringify(e.reviewOutcome).length,
    sdkValidated: false, serverAuthorityValidated: false, paidCalls: 0, wholeGameVerified: false });
}
await writeFile(outputPath, JSON.stringify({ passed: true, results }, null, 2), { flag: 'wx', mode: 0o600 });
console.log(JSON.stringify({ passed: true, results }));
