// Independent builtin-only audit; does not import the application or execute
// fixture game code. Authored extraction/review is not semantic inference.
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { DatabaseSync } from 'node:sqlite';
import { readFile, writeFile, realpath } from 'node:fs/promises';
import { join, resolve } from 'node:path';
import { auditReviewContext, auditReviewWireBudget } from './required-rule-review-context-audit.mts';
const [logPath, outputPath, mode] = process.argv.slice(2);
assert(logPath && outputPath);
const log = await readFile(logPath, 'utf8'), passed = /ℹ fail 0(?:\r?\n|$)/u.test(log);
assert(passed || mode === '--failed-control' && /ℹ fail [1-9]\d*(?:\r?\n|$)/u.test(log));
const roots = [...log.matchAll(/Required-rule review originals: (\/(?:private\/)?tmp\/lm-required-rule-review-[\w-]+)/gu)]
  .map(row => row[1]);
assert(roots.length && new Set(roots).size === roots.length);
const canonical = (value: any): string => Array.isArray(value) ? '[' + value.map(canonical).join(',') + ']'
  : value && typeof value === 'object' ? '{' + Object.entries(value).filter(([, v]) => v !== undefined)
    .sort(([a], [b]) => a < b ? -1 : a > b ? 1 : 0).map(([k, v]) => JSON.stringify(k) + ':' + canonical(v)).join(',') + '}'
    : JSON.stringify(value);
const sha = (value: string | Uint8Array) => createHash('sha256').update(value).digest('hex');
const hash = (value: any) => sha(canonical(value));
const results = [];
for (const folder of roots) {
  const root = await realpath(folder), e = JSON.parse(await readFile(join(root, 'evidence.private.json'), 'utf8'));
  assert.equal(e.protocol, 'required-rule-review-control-v1'); assert.equal(e.root, root);
  if (passed) assert.equal(e.passed, true);
  for (const key of ['paidCalls', 'sdkValidated', 'productionCapacityValidated', 'grantsAcceptance', 'wholeGameVerified'])
    assert.equal(e[key], key === 'paidCalls' ? 0 : false);
  assert.equal(e.realModelDecisions, 'unverified'); assert.deepEqual(e.identities, e.finalIdentities);
  for (const file of e.identities) {
    const bytes = await readFile(resolve(file.path)); assert.equal(bytes.length, file.bytes); assert.equal(sha(bytes), file.sha256);
  }
  const parent = JSON.parse(await readFile(join(e.originalRoot, 'evidence.private.json'), 'utf8'));
  assert.equal(parent.scenario, 'child-complete'); assert.equal(parent.passed, true);
  assert.equal(hash(parent.packet), e.nativePacketSha256);
  const packet = JSON.parse(await readFile(join(root, 'native-packet.private.json'), 'utf8'));
  assert.deepEqual(packet, parent.packet); assert.deepEqual(e.pristine.runtimes, [parent.packet]);
  const db = new DatabaseSync(join(root, 'local.sqlite'), { readOnly: true });
  const rows = db.prepare("SELECT kind,id,owner,data FROM records WHERE kind LIKE 'required-rule-%' ORDER BY kind,id").all() as any[];
  db.close(); assert.deepEqual(JSON.parse(JSON.stringify(rows)), e.rows);
  const requests = rows.filter(row => row.kind === 'required-rule-review-request-v1');
  for (const row of rows) {
    const value = JSON.parse(row.data), { sha256, ...body } = value;
    if (row.kind === 'required-rule-mapping-v1') {
      const { id, ...rest } = body; assert.equal(hash(rest), sha256);
    } else if (e.scenario === 'original-chain-corruption' && row.kind === 'required-rule-review-result-v1')
      assert.notEqual(hash(body), sha256);
    else assert.equal(hash(body), sha256);
  }
  for (const row of requests) {
    const request = JSON.parse(row.data), wire = request.request, snapshot = request.snapshot;
    assert.equal(hash(snapshot), request.snapshotSha256);
    assert.equal(hash({ protocol: request.protocol, ownerId: request.ownerId, snapshotSha256: hash(snapshot) }), request.id);
    assert.deepEqual(snapshot, e.pristine);
    assert.equal(row.owner, request.ownerId); assert.equal(request.ownerId, snapshot.sources.ownerId);
    assert.deepEqual(request.selection, snapshot.selection);
    assert.equal(snapshot.inventory.sourcePacketSha256, hash(snapshot.sources));
    assert.deepEqual(snapshot.mapping.rows.map((value: any) => value.rule), snapshot.inventory.inventory.rules);
    assert.equal(snapshot.mapping.inventory.ref, snapshot.inventory.ref);
    assert.equal(snapshot.mapping.inventory.resultSha256, snapshot.inventory.originals.resultSha256);
    assert.equal(wire.tools.length, 0); assert.equal(wire.tool_choice, 'none'); assert.equal(wire.stream, false);
    assert.equal(wire.max_tokens, 8192); assert.equal(Buffer.byteLength(JSON.stringify(wire)) <= 2 * 1024 * 1024, true);
    const content = wire.messages[1].content; assert.deepEqual(auditReviewContext(content), snapshot);
    const budget = auditReviewWireBudget(wire);
    const images = content.filter((part: any) => part.type === 'image_url');
    const originals = [...packet.captures.map((capture: any) => capture.content), packet.finalPixels.content];
    assert.equal(images.length, new Set(originals.map(value => value.sha256)).size);
    for (const original of originals) {
      const image = images.find((part: any) => sha(Buffer.from(part.image_url.url.split(',')[1], 'base64')) === original.sha256);
      assert(image); const bytes = Buffer.from(image.image_url.url.split(',')[1], 'base64');
      assert.equal(bytes.length, original.bytes); assert.equal(bytes.toString('base64'), original.data);
    }
    const sounds = content.filter((part: any) => part.type === 'input_audio');
    assert.equal(sounds.length, packet.audio.length);
    for (const [index, sound] of sounds.entries()) {
      const bytes = Buffer.from(sound.input_audio.data, 'base64');
      assert.equal(sound.input_audio.format, 'wav');
      assert.equal(bytes.length, packet.audio[index].content.bytes); assert.equal(sha(bytes), packet.audio[index].content.sha256);
    }
    assert.equal(snapshot.runtimes[0].inputs.transitions.length, 2);
    assert.equal(snapshot.runtimes[0].source.files.length, 6);
    const response = rows.find(value => value.kind === 'required-rule-review-response-v1' && value.id === row.id);
    if (response) {
      const actual = JSON.parse(response.data);
      assert.equal(actual.requestSha256, request.sha256); assert.equal(sha(actual.responseText), actual.responseSha256);
    }
    const resultRow = rows.find(value => value.kind === 'required-rule-review-result-v1' && value.id === row.id);
    if (resultRow) {
      const result = JSON.parse(resultRow.data);
      assert.equal(result.requestSha256, request.sha256);
      if (result.parsedRef) {
        assert(response);
        const actual = JSON.parse(response.data);
        const parsedRow = rows.find(value => value.kind === 'required-rule-review-parsed-v1' && value.id === result.parsedRef);
        assert(parsedRow);
        const parsed = JSON.parse(parsedRow.data);
        assert.equal(parsed.sha256, result.parsedSha256); assert.equal(parsed.requestSha256, request.sha256);
        assert.equal(parsed.responseSha256, actual.responseSha256);
        assert.equal(result.responseSha256, actual.responseSha256);
        assert.equal(parsed.id, hash({ parserVersion: parsed.parserVersion,
          requestSha256: request.sha256, responseSha256: actual.responseSha256 }));
        if (e.scenario !== 'original-chain-corruption') assert.deepEqual(result.interpretation, parsed.interpretation);
        if (parsed.interpretation.status === 'reviewed') {
          const originalReply = JSON.parse(JSON.parse(actual.responseText).choices[0].message.content);
          assert.deepEqual(parsed.interpretation.decision.rules.map((value: any) => value.ruleId),
            snapshot.inventory.inventory.rules.map((value: any) => value.id));
          for (const decision of parsed.interpretation.decision.rules) {
            const originalDecision = originalReply.rules.find((value: any) => value.ruleId === decision.ruleId);
            assert(originalDecision);
            for (const [key, value] of Object.entries(originalDecision)) assert.deepEqual(decision[key], value);
          }
          assert.deepEqual(parsed.interpretation.decision.unknowns.map((value: any) => value.review),
            originalReply.unknowns);
          assert.equal(parsed.interpretation.decision.coreLoop, 'unverified');
          assert.equal(parsed.interpretation.decision.grantsAcceptance, false);
        }
      } else {
        assert(!response); assert.equal(result.interpretation.status, 'unknown');
        assert.equal(result.responseSha256, undefined);
      }
    }
    for (const actual of e.requests) assert.deepEqual(actual, wire);
    for (const actual of e.budgets) assert.deepEqual(actual, budget);
  }
  for (const wire of e.wires) {
    assert.equal(wire.path, '/api/v1/chat/completions'); assert.equal(sha(wire.body), wire.bodySha256);
    assert.equal(sha(wire.responseText), wire.responseSha256);
    assert.deepEqual(JSON.parse(wire.body), e.requests[0]);
  }
  assert(e.invokes <= 1, 'No duplicate independent submission');
  if (e.outcome?.decision) {
    assert.equal(e.outcome.decision.rules.length, e.pristine.inventory.inventory.rules.length);
    assert.deepEqual(e.outcome.decision.rules.map((row: any) => row.ruleId), e.pristine.inventory.inventory.rules.map((row: any) => row.id));
    assert.deepEqual(e.outcome.decision.unknowns.map((row: any) => row.key), e.pristine.unknownRegistry.map((row: any) => row.key));
    assert.equal(e.outcome.decision.coreLoop, 'unverified'); assert.equal(e.outcome.decision.grantsAcceptance, false);
  }
  results.push({ root, scenario: e.scenario, allRules: e.pristine.inventory.inventory.rules.length,
    actualOriginalInputs: packet.inputs.transitions.length, requests: requests.length, invokes: e.invokes,
    httpWires: e.wires.length, originalBytesVerified: true, sdkValidated: false,
    realModelDecisions: 'unverified', productionCapacityValidated: false, wholeGameVerified: false });
}
await writeFile(outputPath, JSON.stringify({ passed, results }, null, 2), { flag: 'wx', mode: 0o600 });
console.log(JSON.stringify({ passed, results }));
