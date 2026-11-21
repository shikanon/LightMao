// Full immutable/file originals; no product imports, model or game execution.
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { DatabaseSync } from 'node:sqlite';
import { readFile, writeFile, realpath } from 'node:fs/promises';
import { join, resolve } from 'node:path';
import { auditReviewContext } from './required-rule-review-context-audit.mts';
import { auditCompleteRuleReply, auditReplyDescriptor } from './required-rule-review-reply-audit.mts';
const [logPath, output] = process.argv.slice(2);
assert(logPath && output);
const log = await readFile(logPath, 'utf8');
assert(/ℹ fail 0(?:\r?\n|$)/u.test(log)); assert(!/ℹ skipped [1-9]/u.test(log));
const roots = [...log.matchAll(/Required-rule reply originals: (\/(?:private\/)?tmp\/lm-required-rule-reply-[\w-]+)/gu)]
  .map(row => row[1]);
assert.equal(roots.length, 31); assert.equal(new Set(roots).size, roots.length);
const sha = (value: string | Uint8Array) => createHash('sha256').update(value).digest('hex');
const canonical = (value: any): string => Array.isArray(value) ? '[' + value.map(canonical).join(',') + ']'
  : value && typeof value === 'object' ? '{' + Object.entries(value).filter(([, child]) => child !== undefined)
    .sort(([a], [b]) => a < b ? -1 : a > b ? 1 : 0)
    .map(([key, child]) => JSON.stringify(key) + ':' + canonical(child)).join(',') + '}' : JSON.stringify(value);
const hash = (value: any) => sha(canonical(value));
const results = [];
for (const path of roots) {
  const root = await realpath(path), e = JSON.parse(await readFile(join(root, 'evidence.private.json'), 'utf8'));
  assert.equal(e.protocol, 'required-rule-review-reply-control-v1'); assert.equal(e.passed, true);
  assert.equal(e.paidCalls, 0); assert.equal(e.preciseOutputTokenizer, false);
  for (const field of ['sdkValidated', 'productionCapacityValidated', 'grantsAcceptance', 'wholeGameVerified'])
    assert.equal(e[field], false);
  assert.deepEqual(e.identities, e.finalIdentities);
  for (const file of e.identities) {
    const bytes = await readFile(resolve(file.path)); assert.equal(bytes.length, file.bytes); assert.equal(sha(bytes), file.sha256);
  }
  const parentRaw = await readFile(join(e.origin, 'evidence.private.json'), 'utf8'), parent = JSON.parse(parentRaw);
  assert.equal(sha(parentRaw), e.originSha256); assert.equal(parent.passed, true);
  assert.deepEqual(e.snapshot.runtimes, parent.pristine.runtimes);
  if (e.scenario !== 'all-8192-unknowns') assert.deepEqual(e.snapshot, parent.pristine);
  else {
    const { unknownRegistry, ...rest } = e.snapshot;
    const { unknownRegistry: ignored, ...parentRest } = parent.pristine;
    assert.deepEqual(rest, parentRest); assert.equal(unknownRegistry.length, 8192);
    assert(unknownRegistry.every((row: any, index: number) => row.key === 'q' + (index + 1) &&
      row.origin === 'explicit-artificial-output-boundary'));
  }
  assert.equal(e.sizes.legacyReplyUtf8, Buffer.byteLength(JSON.stringify(e.original)));
  assert.equal(e.sizes.compactReplyUtf8, Buffer.byteLength(JSON.stringify(e.compact)));
  if (e.wire) {
    assert.deepEqual(auditReviewContext(e.wire.messages[1].content), e.snapshot);
    auditReplyDescriptor(e.wire.messages[1].content, e.snapshot);
    assert.deepEqual(e.wire.tools, []); assert.equal(e.wire.max_tokens, 8192); assert.equal(e.wire.tool_choice, 'none');
    assert(Buffer.byteLength(JSON.stringify(e.wire)) <= 2 * 1024 * 1024);
    const inputTokens = 1024 + e.wire.messages.reduce((n: number, message: any) =>
      n + Buffer.byteLength(JSON.stringify(message)) + 64, 0);
    if (e.budgetFailure) {
      assert.equal(e.scenario, 'all-8192-unknowns'); assert.equal(e.budgetFailure.code, 'CONTEXT_INPUT_TOO_LARGE');
      assert.equal(e.budgetFailure.submission, 'not_started'); assert.equal(e.budgetFailure.noAutomaticRetry, true);
      assert(inputTokens + 4096 + 8192 > 258000);
      assert.equal(e.budgetFailure.contextBudget.inputTokens, inputTokens);
      assert.equal(e.budgetFailure.contextBudget.outputTokens, 0); assert.equal(e.invokes, 0);
    } else {
      assert(inputTokens + 4096 + 8192 <= 258000);
      assert.deepEqual(e.budget, { contextWindowTokens: 258000, inputTokens, outputTokens: 8192,
        requestReserveTokens: 4096, estimateSource: 'unobserved_utf8_upper', preciseTokenizer: false, currentTools: 0 });
    }
  }
  if (e.decision) {
    const expanded = auditCompleteRuleReply(e.compact, e.snapshot);
    assert.deepEqual(expanded, e.original);
    assert.equal(e.decision.protocol, 'required-rule-review-parser-v2');
    assert.equal(e.decision.summary, expanded.summary);
    for (const [index, row] of expanded.rules.entries()) for (const [key, value] of Object.entries(row))
      assert.deepEqual(e.decision.rules[index][key], value);
    assert.deepEqual(e.decision.unknowns.map((row: any) => row.review), expanded.unknowns);
    if (e.representation === 'inline') {
      assert.deepEqual(e.compact.texts, []); assert.deepEqual(e.compact.evidenceSets, []);
      assert(e.compact.rules.every((row: any) => row.slice(2, 8).every((value: any) =>
        typeof value === 'string') && Array.isArray(row[8])));
      assert(e.compact.unknowns.every((row: any) => typeof row[0] === 'string' && typeof row[2] === 'string'));
    } else if (e.representation === 'mixed') {
      assert(e.compact.rules.some((row: any) => row.slice(2, 8).some((value: any) => typeof value === 'string')));
      assert(e.compact.rules.some((row: any) => row.slice(2, 8).some((value: any) => typeof value === 'number')));
      assert(e.compact.rules.some((row: any) => Array.isArray(row[8])));
      assert(e.compact.rules.some((row: any) => typeof row[8] === 'number'));
      for (const field of ['initialConditions', 'input', 'transition', 'visible', 'audio', 'lifecycle'])
        assert.equal(new Set(expanded.rules.map((row: any) => row[field])).size, 128);
    }
  }
  if (e.raw) assert.deepEqual(JSON.parse(JSON.parse(e.raw.responseText).choices[0].message.content), e.compact);
  if (e.diagnostic && !['tool-text', 'truncated', 'alias-table-drift'].includes(e.scenario))
    assert.throws(() => auditCompleteRuleReply(e.compact, e.snapshot));
  const db = new DatabaseSync(join(root, 'local.sqlite'), { readOnly: true });
  const rows = db.prepare("SELECT kind,id,owner,data FROM records WHERE kind LIKE 'required-rule-%' ORDER BY kind,id").all() as any[];
  db.close(); assert.deepEqual(JSON.parse(JSON.stringify(rows)), e.rows);
  if (e.scenario.startsWith('legacy-')) {
    assert.deepEqual(rows, parent.rows.map((row: any) => Object.assign(Object.create(null), row)));
    assert.equal(e.invokes, 0); assert.equal(e.outcome.decision.protocol, 'required-rule-review-parser-v1');
  }
  for (const row of rows.filter(row => row.kind.startsWith('required-rule-review-'))) {
    const saved = JSON.parse(row.data), { sha256, ...body } = saved;
    assert.equal(hash(body), sha256);
    if (row.kind === 'required-rule-review-request-v1' && !e.scenario.startsWith('legacy-')) {
      assert.equal(hash(saved.snapshot), saved.snapshotSha256);
      assert.equal(saved.id, hash({ protocol: saved.protocol, ownerId: saved.ownerId, snapshotSha256: saved.snapshotSha256 }));
      if (e.scenario === 'alias-table-drift') assert.throws(() => auditReplyDescriptor(saved.request.messages[1].content, saved.snapshot));
      else auditReplyDescriptor(saved.request.messages[1].content, saved.snapshot);
    }
    if (row.kind === 'required-rule-review-response-v1') assert.equal(sha(saved.responseText), saved.responseSha256);
    if (row.kind === 'required-rule-review-parsed-v1') {
      const response = JSON.parse(rows.find(value => value.kind === 'required-rule-review-response-v1')!.data);
      assert.equal(saved.id, hash({ parserVersion: saved.parserVersion,
        requestSha256: saved.requestSha256, responseSha256: response.responseSha256 }));
      const complete = auditCompleteRuleReply(JSON.parse(JSON.parse(response.responseText).choices[0].message.content), e.snapshot);
      for (const [index, rule] of complete.rules.entries()) for (const [key, value] of Object.entries(rule))
        assert.deepEqual(saved.interpretation.decision.rules[index][key], value);
    }
  }
  results.push({ root, scenario: e.scenario, rules: e.snapshot.inventory.inventory.rules.length,
    unknowns: e.snapshot.unknownRegistry.length, ...e.sizes, invokes: e.invokes,
    fullOriginals: true, preciseOutputTokenizer: false, realModelDecisions: 'unverified', wholeGameVerified: false });
}
await writeFile(output, JSON.stringify({ passed: true, results }, null, 2), { flag: 'wx', mode: 0o600 });
console.log(JSON.stringify({ passed: true, results }));
