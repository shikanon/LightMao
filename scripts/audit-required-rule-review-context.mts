import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { readFile, realpath, writeFile } from 'node:fs/promises';
import { join, resolve } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { auditReviewContext, auditReviewWireBudget } from './required-rule-review-context-audit.mts';
const [logPath, outputPath] = process.argv.slice(2);
assert(logPath && outputPath);
const log = await readFile(logPath, 'utf8');
assert(/ℹ fail 0(?:\r?\n|$)/u.test(log));
const roots = [...log.matchAll(/Required-rule context originals: (\/(?:private\/)?tmp\/lm-required-rule-review-context-[\w-]+)/gu)]
  .map(row => row[1]);
assert.equal(roots.length, 24); assert.equal(new Set(roots).size, roots.length);
const sha = (value: string | Uint8Array) => createHash('sha256').update(value).digest('hex');
const results = [];
for (const path of roots) {
  const root = await realpath(path), e = JSON.parse(await readFile(join(root, 'evidence.private.json'), 'utf8'));
  assert.equal(e.protocol, 'required-rule-review-context-control-v1'); assert.equal(e.root, root);
  assert.equal(e.passed, true); assert.equal(e.paidCalls, 0); assert.equal(e.invokes, 0);
  for (const key of ['sdkValidated', 'productionCapacityValidated', 'wholeGameVerified', 'grantsAcceptance'])
    assert.equal(e[key], false);
  assert.equal(e.realModelDecisions, 'unverified'); assert.deepEqual(e.identities, e.finalIdentities);
  for (const file of e.identities) {
    const bytes = await readFile(resolve(file.path)); assert.equal(bytes.length, file.bytes); assert.equal(sha(bytes), file.sha256);
  }
  const raw = await readFile(join(e.origin, 'evidence.private.json'), 'utf8'), parent = JSON.parse(raw);
  assert.equal(sha(raw), e.originSha256);
  assert.equal(parent.passed, e.scenario !== 'legacy-compact-unknown'); assert.equal(parent.paidCalls, 0);
  const parentRows = parent.rows ?? parent.requiredRuleRows;
  const requestRow = parentRows.find((row: any) => row.kind === 'required-rule-review-request-v1');
  const parentRequest = JSON.parse(requestRow.data), pristine = parent.pristine ?? parentRequest.snapshot;
  const parentInput = structuredClone(e.input); delete parentInput.edgeOriginal;
  if (e.scenario === 'pcm-byte-drift') {
    const pcm = e.input.runtimes[0].audio[0].pcm.content;
    assert.notEqual(sha(Buffer.from(pcm.data, 'base64')), pcm.sha256);
    parentInput.runtimes[0].audio[0].pcm.content = parent.pristine.runtimes[0].audio[0].pcm.content;
  }
  if (e.scenario === 'source-text-drift') {
    const file = e.input.runtimes[0].source.files[0];
    assert.notEqual(Buffer.from(file.utf8Text, 'utf8').toString('base64'), file.data);
    parentInput.runtimes[0].source.files[0].utf8Text = parent.pristine.runtimes[0].source.files[0].utf8Text;
  }
  assert.deepEqual(parentInput, pristine);
  if (e.wire) {
    assert.deepEqual(auditReviewContext(e.wire.messages[1].content), e.input);
    assert.deepEqual(e.restored, e.input); assert.deepEqual(e.budget, auditReviewWireBudget(e.wire));
    assert.equal(e.input.inventory.inventory.rules.length, e.scenario === 'all-128-rules' ? 128 : 2);
    const runtime = e.restored.runtimes[0], original = parent.pristine.runtimes[0];
    assert.deepEqual(runtime.inputs.transitions, original.inputs.transitions);
    assert.equal(runtime.artifacts.trace.text, original.artifacts.trace.text);
    for (const file of runtime.source.files) {
      const bytes = Buffer.from(file.data, 'base64');
      assert.equal(bytes.length, file.bytes); assert.equal(sha(bytes), file.sha256);
      if (file.utf8Text !== undefined) assert(bytes.equals(Buffer.from(file.utf8Text, 'utf8')));
    }
    for (const audio of runtime.audio) {
      const wav = Buffer.from(audio.content.data, 'base64'), pcm = Buffer.from(audio.pcm.content.data, 'base64');
      assert.equal(sha(wav), audio.content.sha256); assert.equal(sha(pcm), audio.pcm.content.sha256);
      assert(wav.subarray(audio.pcm.dataOffset, audio.pcm.dataOffset + pcm.length).equals(pcm));
    }
    if (e.damaged) {
      assert.equal(e.diagnostic, 'damaged-context-refused');
      assert.throws(() => auditReviewContext(e.damaged.messages[1].content));
    }
  } else if (e.scenario.startsWith('legacy-')) {
    const db = new DatabaseSync(join(root, 'legacy.sqlite'), { readOnly: true });
    const rows = db.prepare("SELECT kind,id,owner,data FROM records WHERE kind LIKE 'required-rule-%' ORDER BY kind,id").all();
    db.close(); assert.deepEqual(JSON.parse(JSON.stringify(rows)), parentRows);
    const flat = e.scenario === 'legacy-read', parts = parentRequest.request.messages[1].content;
    if (flat) assert.equal(parts[0].text, JSON.stringify(pristine));
    else {
      assert.equal(JSON.parse(parts[0].text).protocol, 'lightmao-required-rule-review-context-v1');
      assert.deepEqual(auditReviewContext(parts), pristine);
      assert.equal(!!JSON.parse(parts[0].text).reply, e.scenario !== 'legacy-context-read');
    }
    const unknown = e.scenario === 'legacy-compact-unknown';
    assert.equal(e.legacy.status, unknown ? 'unknown' : 'reviewed'); assert.equal(e.legacy.applicability, 'current');
    assert.equal(e.legacy.ref, requestRow.id); assert.equal(e.legacy.originals.requestSha256, parentRequest.sha256);
    if (!unknown) assert.deepEqual(e.legacy.originals, parent.outcome.originals);
    else {
      assert(!rows.some((row: any) => ['required-rule-review-response-v1', 'required-rule-review-parsed-v1'].includes(row.kind)));
      const result = JSON.parse(parentRows.find((row: any) => row.kind === 'required-rule-review-result-v1').data);
      assert.equal(result.interpretation.status, 'unknown'); assert.equal(result.requestSha256, parentRequest.sha256);
      assert.equal(e.legacy.originals.resultSha256, result.sha256);
    }
  } else assert.equal(e.diagnostic, 'original-byte-refused');
  results.push({ root, scenario: e.scenario, restoredEntireOriginal: !!e.wire,
    completeWireBytes: e.wire && Buffer.byteLength(JSON.stringify(e.wire)), budget: e.budget,
    independentDamageRefusal: !!e.damaged, historicalNoResubmit: e.scenario.startsWith('legacy-'),
    sdkValidated: false, realModelDecisions: 'unverified', wholeGameVerified: false });
}
await writeFile(outputPath, JSON.stringify({ passed: true, results }, null, 2), { flag: 'wx', mode: 0o600 });
console.log(JSON.stringify({ passed: true, results }));
