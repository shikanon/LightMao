// Independent physical/SQLite/HTTP audit; builtins only. No model decisions
// are credited as truth, and no product/tool/helper is imported or executed.
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { DatabaseSync } from 'node:sqlite';
import { readFile, realpath, writeFile } from 'node:fs/promises';
import { join, resolve } from 'node:path';
import { auditCompleteRuleReply, auditReplyDescriptor } from './required-rule-review-reply-audit.mts';
import { auditRequiredRuleDisplay, auditRequiredRuleDisplaySnapshot } from './required-rule-display-audit.mts';
import { auditReviewWireBudget } from './required-rule-review-context-audit.mts';
const [selected, output] = process.argv.slice(2);
assert(selected && output);
const root = await realpath(selected), e = JSON.parse(await readFile(join(root, 'evidence.private.json'), 'utf8'));
const sha = (value: string | Uint8Array) => createHash('sha256').update(value).digest('hex');
const canonical = (value: any): string => Array.isArray(value) ? '[' + value.map(canonical).join(',') + ']'
  : value && typeof value === 'object' ? '{' + Object.entries(value).filter(([, value]) => value !== undefined)
    .sort(([a], [b]) => a < b ? -1 : a > b ? 1 : 0)
    .map(([key, value]) => JSON.stringify(key) + ':' + canonical(value)).join(',') + '}' : JSON.stringify(value);
const hash = (value: any) => sha(canonical(value));
const text = (value: any): string => typeof value === 'string' ? value
  : value.filter((part: any) => part.type === 'text').map((part: any) => part.text).join('\n');
function restore(value: any) {
  const entries = new Map(value.dictionary.map((row: any) => [row.key, row.value]));
  assert.equal(entries.size, value.dictionary.length);
  const active = new Set<string>(), used = new Set<string>();
  const decode = (node: any): any => {
    if (node === null || typeof node !== 'object') return node;
    assert.equal(Object.keys(node).length, 1);
    if (Object.hasOwn(node, 'ref')) {
      assert(entries.has(node.ref) && !active.has(node.ref)); active.add(node.ref); used.add(node.ref);
      const result = decode(entries.get(node.ref)); active.delete(node.ref); return result;
    }
    if (Object.hasOwn(node, 'array')) return node.array.map(decode);
    if (Object.hasOwn(node, 'object')) {
      assert.equal(new Set(node.object.map((pair: any) => pair[0])).size, node.object.length);
      return Object.fromEntries(node.object.map(([key, child]: any) => [key, decode(child)]));
    }
    throw Error('Unknown original context descriptor: ' + JSON.stringify(node).slice(0, 120));
  };
  const result = decode(value.root); assert.equal(used.size, entries.size); return result;
}
function restoreRequest(parts: any[]) {
  assert.equal(parts[0].type, 'text');
  const p = JSON.parse(parts[0].text);
  assert(['lightmao-required-rule-review-context-v1', 'lightmao-required-rule-review-context-v2'].includes(p.protocol));
  const indexed = p.protocol.endsWith('-v2');
  assert(indexed ? Array.isArray(p.dictionary)
    : p.dictionary && typeof p.dictionary === 'object' && !Array.isArray(p.dictionary));
  assert.equal(parts.length, p.media.length + 1);
  const used = new Set<string | number>(), origins: string[][] = p.media.map(() => []);
  const media = p.media.map((row: any, index: number) => {
    assert.equal(row.part, index + 1);
    assert(Array.isArray(row.origins) && row.origins.length > 0 &&
      row.origins.every((path: any) => typeof path === 'string'));
    assert.equal(new Set(row.origins).size, row.origins.length);
    const part = parts[row.part];
    const data = row.kind === 'audio' ? part.input_audio.data
      : part.image_url.url.slice(`data:${row.mime};base64,`.length);
    if (row.kind === 'audio') {
      assert.equal(row.mime, 'audio/wav'); assert.equal(part.type, 'input_audio'); assert.equal(part.input_audio.format, 'wav');
    } else {
      assert.equal(row.kind, 'image'); assert.equal(part.type, 'image_url');
      assert(part.image_url.url.startsWith(`data:${row.mime};base64,`));
    }
    const bytes = Buffer.from(data, 'base64');
    assert.equal(bytes.toString('base64'), data); assert.equal(bytes.length, row.bytes); assert.equal(sha(bytes), row.sha256);
    return bytes;
  });
  const at = (path: string, key: string) => path + '/' + key.replace(/~/gu, '~0').replace(/\//gu, '~1');
  const expand = (value: any, path: string, chain: Array<string | number> = []): any => {
    if (Array.isArray(value)) return value.map((child, index) => expand(child, at(path, String(index)), chain));
    if (value === null || typeof value !== 'object') return value;
    const keys = Object.keys(value);
    if (Object.hasOwn(value, '$lmRef')) {
      const key = value.$lmRef;
      assert.equal(keys.length, 1);
      if (indexed) assert(Number.isSafeInteger(key) && key >= 0 && key < p.dictionary.length);
      else { assert.equal(typeof key, 'string'); assert.match(key, /^d[1-9]\d*$/u); }
      assert(Object.hasOwn(p.dictionary, key) && !chain.includes(key));
      used.add(key); return expand(p.dictionary[key], path, [...chain, key]);
    }
    if (Object.hasOwn(value, '$lmMedia')) {
      const index = value.$lmMedia; assert(Number.isSafeInteger(index) && index >= 0 && media[index]);
      origins[index].push(path);
      if (Object.hasOwn(value, 'offset')) {
        assert.equal(keys.length, 3); assert.equal(p.media[index].kind, 'audio');
        assert(Number.isSafeInteger(value.offset) && value.offset >= 0);
        assert(Number.isSafeInteger(value.bytes) && value.bytes >= 0 && value.offset + value.bytes <= media[index].length);
        return media[index].subarray(value.offset, value.offset + value.bytes).toString('base64');
      }
      assert.equal(keys.length, 1); return media[index].toString('base64');
    }
    if (Object.hasOwn(value, '$lmJson')) {
      assert.equal(keys.length, 3); assert([0, 2].includes(value.space)); assert(['', '\n'].includes(value.suffix));
      return JSON.stringify(expand(value.$lmJson, path + '/$parsed', chain), null, value.space) + value.suffix;
    }
    if (Object.hasOwn(value, '$lmUtf8')) {
      assert.equal(keys.length, 1);
      const text = expand(value.$lmUtf8, path + '/$utf8', chain); assert.equal(typeof text, 'string');
      return Buffer.from(text, 'utf8').toString('base64');
    }
    if (Object.hasOwn(value, '$lmLiteral')) {
      assert.equal(keys.length, 1); assert(Array.isArray(value.$lmLiteral));
      assert(value.$lmLiteral.every((row: any) => Array.isArray(row) && row.length === 2 && typeof row[0] === 'string'));
      assert.equal(new Set(value.$lmLiteral.map((row: any) => row[0])).size, value.$lmLiteral.length);
      return Object.fromEntries(value.$lmLiteral.map(([key, child]: any) => [key, expand(child, at(path, key), chain)]));
    }
    return Object.fromEntries(Object.entries(value).map(([key, child]) => [key, expand(child, at(path, key), chain)]));
  };
  const snapshot = expand(p.snapshot, '');
  assert.equal(used.size, Object.keys(p.dictionary).length);
  for (let index = 0; index < origins.length; index++) assert.deepEqual(origins[index].sort(), p.media[index].origins.slice().sort());
  const original = JSON.stringify(snapshot);
  assert.equal(Buffer.byteLength(original), p.snapshotBytes); assert.equal(sha(original), p.snapshotJsonSha256);
  assert.equal(new Set(p.media.map((row: any) =>
    JSON.stringify([row.kind, row.mime, row.bytes, row.sha256]))).size, p.media.length);
  return snapshot;
}
assert.equal(e.protocol, 'game-functional-slice-main-sdk-native-v1');
assert.equal(e.paidCalls, 0); assert.equal(e.realModelDecisions, 'unverified');
assert.equal(e.fullGameAcceptance, false); assert.equal(e.grantsAcceptance, false);
assert.deepEqual(e.identities, e.finalIdentities);
for (const file of e.identities) {
  const bytes = await readFile(resolve(file.path)); assert.equal(bytes.length, file.bytes); assert.equal(sha(bytes), file.sha256);
}
for (const file of e.installationFiles) {
  const bytes = await readFile(join(root, 'installation', file.path));
  assert.equal(bytes.length, file.bytes); assert.equal(sha(bytes), file.sha256);
  assert(bytes.equals(await readFile(resolve(file.path))));
}
assert.deepEqual(e.setupPermissions, e.finalPermissions); assert.deepEqual(e.setupPlugins, e.finalPlugins);
const db = new DatabaseSync(join(root, 'agent/local.sqlite'), { readOnly: true });
const rows = db.prepare('SELECT kind,id,owner,data FROM records WHERE owner=? ORDER BY kind,id').all(e.owner) as any[];
db.close();
const get = (kind: string, id: string) => {
  const matching = rows.filter(row => row.kind === kind && row.id === id); assert.equal(matching.length, 1);
  return JSON.parse(matching[0].data);
};
assert.deepEqual(rows.filter(row => row.kind.startsWith('required-rule-')).map(row => ({ ...row })),
  e.requiredRuleRows);
for (const row of rows.filter(row => row.kind.startsWith('required-rule-'))) {
  const { sha256, ...body } = JSON.parse(row.data);
  assert.equal(hash(row.kind === 'required-rule-mapping-v1' ? Object.fromEntries(
    Object.entries(body).filter(([key]) => key !== 'id')) : body), sha256);
}
const pipeline = e.rulePipeline;
assert(pipeline && ['main', 'child'].includes(pipeline.role));
if (e.fixtureTiming) {
  const timing = e.fixtureTiming;
  assert.equal(timing.originalObserverDeadlineMs, 165000); assert.equal(timing.productionRateLimitsChanged, false);
  if (timing.diagnosticWait === 'extended-rate-wait') {
    assert.equal(pipeline.ruleCount, 128); assert.equal(e.scenario, 'complete'); assert.equal(pipeline.role, 'main');
    assert.equal(timing.observerDeadlineMs, 540000); assert.equal(timing.testTimeoutMs, 600000);
    assert(timing.reason.includes('MODEL_RATE_WAIT/not_started'));
  } else {
    assert.equal(timing.diagnosticWait, 'off'); assert.equal(timing.observerDeadlineMs, 165000);
    assert.equal(timing.testTimeoutMs, 180000);
  }
}
const goal = get('agent-goal', e.goal.id);
assert.equal(goal.completion, undefined);
assert(goal.runtime.noProgressCheckpoints > 0);
assert(!goal.runtime.verifiedEvidence.some((row: any) =>
  /required-rule/u.test(JSON.stringify(row))));
const receivedCalls = new Set<string>();
const declaredCall = (id: string) => {
  const found = e.wires.flatMap((wire: any, wireIndex: number) =>
    (wire.calls ?? []).filter((call: any) => call.id === id).map((call: any) => ({ wire, wireIndex, call })));
  assert.equal(found.length, 1);
  const declared = found[0];
  assert(JSON.parse(declared.wire.body).tools.some((tool: any) => tool.function.name === declared.call.name));
  const frames = declared.wire.reply.split('\n').filter((line: string) => line.startsWith('data: {'))
    .flatMap((line: string) => JSON.parse(line.slice(6)).choices[0].delta.tool_calls ?? []);
  const frame = frames.find((call: any) => call.id === id);
  assert(frame); assert.equal(frame.function.name, declared.call.name);
  assert.deepEqual(JSON.parse(frame.function.arguments), declared.call.args);
  assert.equal(sha(declared.wire.body), declared.wire.sha256);
  assert.equal(Buffer.byteLength(declared.wire.body), declared.wire.bytes);
  assert.equal(sha(declared.wire.reply), declared.wire.replySha256);
  return declared;
};
const originalCall = (id: string) => {
  const declared = declaredCall(id);
  const matching = rows.filter(row => row.kind === 'tool-detail' && JSON.parse(row.data).toolCallId === id);
  assert.equal(matching.length, 1);
  const detail = JSON.parse(matching[0].data), payload = get('tool-payload', detail.id);
  assert.equal(detail.name, declared.call.name); assert.equal(detail.isError, false);
  assert.equal(detail.state, 'completed'); assert.equal(sha(payload.text), detail.sha256);
  const archived = JSON.parse(payload.text);
  assert.deepEqual(archived.arguments, declared.call.args);
  return { ...declared, detail, archived, value: text(archived.result.content) };
};
const receivedCall = (id: string, wireIndex: number) => {
  const original = originalCall(id);
  assert(wireIndex > original.wireIndex);
  const body = JSON.parse(e.wires[wireIndex].body);
  const receipt = body.messages.find((message: any) => message.role === 'tool' && message.tool_call_id === id);
  assert(receipt && text(receipt.content).includes(original.value));
  return original;
};
const archives = [...(pipeline.archiveRecoveries ?? []), ...(pipeline.pendingArchive ? [pipeline.pendingArchive] : [])];
for (const recovery of archives) {
  const source = originalCall(recovery.sourceCall.id);
  assert.deepEqual(source.call, recovery.sourceCall);
  assert(source.wireIndex < recovery.discoveryWireIndex);
  const body = JSON.parse(e.wires[recovery.discoveryWireIndex].body);
  const receipt = body.messages.find((message: any) => message.role === 'tool' &&
    message.tool_call_id === recovery.sourceCall.id);
  assert(!receipt || !text(receipt.content).includes(source.detail.summary));
  assert(body.messages.some((message: any) => text(message.content).includes('read_tool_result')));
  assert.equal(recovery.historicalOnly, true); assert.equal(recovery.refreshesSourceApplicability, false);
  assert.equal(recovery.grantsAcceptance, false);
  const inventory = recovery.sourceCall.args.purpose === 'required-rules' ||
    recovery.sourceCall.args.view === 'required_rules';
  const mapping = recovery.sourceCall.args.purpose === 'required-rule-mapping' ||
    recovery.sourceCall.args.view === 'required_rule_mapping';
  const field = inventory ? 'requiredRuleRef' : mapping ? 'mappingRef' : 'reviewRef';
  const expectedQuery = source.call.name === 'analyze_reference'
    ? `"purpose": ${JSON.stringify(source.call.args.purpose)}`
    : `"${field}": ${JSON.stringify(source.call.args[field])},\n    "offset": ${source.call.args.offset}`;
  assert.equal(recovery.query, expectedQuery); assert(recovery.query.length <= 200);
  if (!recovery.ref) { assert(!recovery.lookupToolCallId && !recovery.chunks.length); continue; }
  const lookup = receivedCall(recovery.lookupToolCallId, recovery.lookupWireIndex);
  assert.equal(lookup.call.name, 'read_tool_result');
  assert.deepEqual(lookup.call.args, { query: recovery.query });
  assert(lookup.wireIndex >= recovery.discoveryWireIndex);
  const found = JSON.parse(lookup.value);
  assert(found.length > 0 && found.length <= 5);
  assert(found.every((row: any) => row.name === source.call.name && !row.isError && row.state === 'completed'));
  assert.equal(new Set(found.map((row: any) => row.ref)).size, found.length);
  assert.equal(found[0].ref, recovery.ref);
  assert.equal(source.detail.id, recovery.ref);
  assert(get('tool-payload', recovery.ref).text.toLowerCase().includes(recovery.query.toLowerCase()));
  let full = '', previousWireIndex = recovery.lookupWireIndex;
  for (const chunk of recovery.chunks) {
    const read = receivedCall(chunk.toolCallId, chunk.wireIndex);
    assert.equal(read.call.name, 'read_tool_result');
    assert.deepEqual(read.call.args, { ref: recovery.ref, view: 'result', offset: full.length, limit: 4000 });
    assert(read.wireIndex >= previousWireIndex); assert.equal(read.detail.id, chunk.detailRef);
    const inspection = read.archived.result.details.inspection;
    assert.equal(inspection.origin, 'tool-archive'); assert.equal(inspection.archiveRef, recovery.ref);
    assert.equal(inspection.path, `archive/${recovery.ref}/result`);
    assert.equal(inspection.offset, full.length); assert.equal(inspection.fileSha256, sha(source.value));
    assert.equal(inspection.totalChars, source.value.length);
    assert(inspection.end > inspection.offset && inspection.end - inspection.offset <= 4000);
    assert.equal(inspection.end, Math.min(inspection.offset + 4000, source.value.length));
    assert.deepEqual(chunk, { toolCallId: read.call.id, detailRef: read.detail.id,
      wireIndex: chunk.wireIndex, ...inspection, text: source.value.slice(inspection.offset, inspection.end) });
    assert(read.value.endsWith(chunk.text)); full += chunk.text; previousWireIndex = chunk.wireIndex;
  }
  assert.equal(full, recovery.full); assert.equal(full.length, recovery.offset);
  if (!recovery.page) { assert(full.length < source.value.length); continue; }
  assert.equal(full, source.value); assert.equal(sha(full), recovery.chunks[0].fileSha256);
  assert.deepEqual(JSON.parse(full), recovery.page);
  assert(!pipeline.pages.some((row: any) => row.toolCallId === recovery.sourceCall.id),
    'Historical archive recovery contributes no current inventory/mapping/review page');
  if (!recovery.freshToolCallId) continue;
  const fresh = originalCall(recovery.freshToolCallId);
  assert(fresh.wireIndex >= previousWireIndex); assert.equal(fresh.call.name, 'list_references');
  assert.deepEqual(fresh.call.args, { view: inventory ? 'required_rules' : mapping ? 'required_rule_mapping' : 'required_rule_review',
    [field]: recovery.page.ref, offset: recovery.page.offset, snapshot: recovery.page.snapshot });
  const saved = pipeline.pages.filter((row: any) => row.toolCallId === recovery.freshToolCallId);
  assert.equal(saved.length, 1);
  assert.equal(saved[0].detailRef, recovery.freshDetailRef); assert.equal(saved[0].wireIndex, recovery.freshWireIndex);
  assert.deepEqual(JSON.parse(fresh.value), recovery.page);
  const { contextOmittedChars, ...display } = saved[0].page;
  assert.equal(contextOmittedChars, recovery.page.text.length - display.text.length);
  assert.equal(display.text, recovery.page.text.slice(0, display.text.length));
  assert.deepEqual(display, { ...recovery.page, text: display.text,
    nextOffset: display.offset + display.text.length < display.totalChars ? display.offset + display.text.length : null,
    complete: display.offset + display.text.length === display.totalChars });
  assert.deepEqual(saved[0].delivery, { kind: 'direct', archiveRecoverySourceCallId: recovery.sourceCall.id });
}
const ruleReadGroupCosts: number[] = [];
for (const wire of e.wires.filter((wire: any) => wire.calls?.length &&
  wire.calls.every((call: any) => call.name === 'list_references' &&
    ['required_rules', 'required_rule_mapping', 'required_rule_review'].includes(call.args.view)))) {
  assert(wire.calls.length <= 3);
  let cost = Buffer.byteLength(JSON.stringify(wire.calls.map((call: any) => ({
    type: 'toolCall', id: call.id, name: call.name,
  }))));
  for (const call of wire.calls) {
    const native = originalCall(call.id);
    assert.equal(native.detail.exactPage, true);
    const modelText = '[工具完成] ' + call.name + '\n' + native.detail.summary +
      '\n详情引用 ' + native.detail.id + '；需要精确内容时调用 read_tool_result，摘要不能替代完整证据。';
    cost += Buffer.byteLength(JSON.stringify(modelText)) +
      Buffer.byteLength(JSON.stringify(JSON.stringify(call.args, null, 2))) + 150;
  }
  assert(cost <= 24000, 'Complete bounded rule read group fits the unchanged atomic working set');
  ruleReadGroupCosts.push(cost);
}
for (const saved of pipeline.pages) {
  const wire = e.wires[saved.wireIndex], body = JSON.parse(wire.body);
  const declared = e.wires.flatMap((wire: any) => (wire.calls ?? []).map((call: any) => ({ wire, call })))
    .filter((row: any) => row.call.id === saved.toolCallId);
  assert.equal(declared.length, 1);
  assert(JSON.parse(declared[0].wire.body).tools.some((tool: any) => tool.function.name === saved.name));
  const detailRows = rows.filter(row => row.kind === 'tool-detail' &&
    JSON.parse(row.data).toolCallId === saved.toolCallId);
  assert.equal(detailRows.length, 1);
  const detail = JSON.parse(detailRows[0].data), payload = get('tool-payload', detail.id);
  assert.equal(detail.id, saved.detailRef); assert.equal(detail.isError, false); assert.equal(detail.exactPage, true);
  assert.equal(sha(payload.text), detail.sha256);
  const archived = JSON.parse(payload.text), original = JSON.parse(text(archived.result.content));
  assert.deepEqual(archived.arguments, saved.args);
  assert.equal(sha(JSON.stringify(original)), saved.originalPageSha256);
  assert.deepEqual(JSON.parse(detail.summary), saved.page);
  const received = body.messages.find((message: any) => message.role === 'tool' &&
    message.tool_call_id === saved.toolCallId);
  assert(received && text(received.content).includes(detail.summary));
  assert(!receivedCalls.has(saved.toolCallId)); receivedCalls.add(saved.toolCallId);
  assert.equal(saved.page.text, original.text.slice(0, saved.page.text.length));
}
for (const key of ['inventory', 'mapping', 'review']) {
  const cursor = pipeline[key], selected = pipeline.pages.filter((row: any) =>
    new RegExp(`^lightmao-required-rule-${key}-page-v[12]$`, 'u').test(row.page.protocol));
  let full = '';
  for (const row of selected) { assert.equal(row.page.offset, full.length); full += row.page.text; }
  assert.equal(full, cursor.full);
  if (cursor.done) {
    assert.equal(selected.at(-1).page.complete, true);
    const protocol = selected.at(-1).page.protocol, packed = JSON.parse(full);
    const original = protocol.endsWith('-v2') ? auditRequiredRuleDisplay(packed)
      : key === 'review' ? restore(packed) : packed;
    if (protocol.endsWith('-v2')) assert.equal(selected.at(-1).page.snapshot,
      auditRequiredRuleDisplaySnapshot(protocol, key === 'mapping' ? original.sha256 : hash(original), full));
    assert.deepEqual(original, cursor.value);
    if (key === 'inventory') {
      const result = get('required-rule-inventory-result-v1', original.ref);
      const parsed = get('required-rule-inventory-parsed-v1', result.parsedRef);
      assert.deepEqual(original.inventory, parsed.interpretation.inventory);
      assert.equal(original.originals.parsedSha256, parsed.sha256);
      assert.equal(original.originals.resultSha256, result.sha256);
    } else if (key === 'mapping') assert.deepEqual(original, get('required-rule-mapping-v1', original.id));
    else {
      const result = get('required-rule-review-result-v1', original.ref);
      assert.deepEqual(original.decision, result.interpretation.decision);
      assert.equal(original.originals.resultSha256, result.sha256);
    }
  }
}
// Authenticate live rule-page investigation separately from actual SDK delivery.
// Historical read_tool_result remains an archive read and never obtains this
// current-source receipt. The durable ledger keeps exact union across runs.
assert(e.identities.some((row: any) => row.path === 'apps/agent/game-required-rule-read.ts'));
assert(e.identities.some((row: any) => row.path === 'packages/shared/long-horizon.ts'));
const checkpoints = rows.filter(row => row.kind === 'goal-checkpoint')
  .map(row => JSON.parse(row.data)).filter(c => c.goalId === goal.id).sort((a, b) => a.sequence - b.sequence);
assert.equal(new Set(checkpoints.map(c => c.sequence)).size, checkpoints.length);
const readLedger: any[] = [], authenticatedRuleReads: any[] = [];
for (const [index, c] of checkpoints.entries()) {
  const previous = checkpoints[index - 1]?.runtime, r = c.input.requiredRuleRead;
  if (!r) {
    if (c.input.operation?.name === 'read_tool_result') assert.equal(r, undefined);
    continue;
  }
  const key = r.kind === 'required-rule-inventory-read' ? 'inventory' :
    r.kind === 'required-rule-mapping-read' ? 'mapping' : r.kind === 'required-rule-review-read' ? 'review' : '';
  assert(key);
  assert(['analyze_reference', 'list_references'].includes(c.input.operation.name));
  assert.equal(c.input.operation.succeeded, true);
  const matches = rows.filter(row => row.kind === 'tool-detail').map(row => JSON.parse(row.data))
    .filter(detail => detail.runId === c.runId && detail.name === c.input.operation.name &&
      sha(JSON.stringify(JSON.parse(get('tool-payload', detail.id).text).arguments)) ===
        c.input.operation.argsSha256);
  assert.equal(matches.length, 1);
  const detail = matches[0], payload = get('tool-payload', detail.id);
  assert.equal(sha(payload.text), detail.sha256); assert.equal(detail.isError, false);
  const original = JSON.parse(payload.text), p = JSON.parse(detail.summary);
  const nativePage = JSON.parse(text(original.result.content));
  const declared = declaredCall(detail.toolCallId);
  assert.deepEqual(declared.call.args, original.arguments);
  assert.equal(sha(JSON.stringify(original.arguments)), c.input.operation.argsSha256);
  assert.equal(sha(JSON.stringify(original.result)), c.input.operation.resultSha256);
  assert.equal(p.protocol, `lightmao-required-rule-${key}-page-v2`);
  assert.equal(p.applicability, 'current'); assert.equal(nativePage.applicability, 'current');
  assert.equal(p.text, nativePage.text.slice(0, p.text.length));
  assert.equal(p.contextOmittedChars, nativePage.text.length - p.text.length);
  assert.equal(r.ownerId, e.owner); assert.equal(r.projectId, e.project.id);
  assert.equal(r.sessionId, e.session.id); assert.equal(r.goalId, goal.id);
  assert.equal(r.goalContractHash, goal.contractHash);
  const refField = key === 'inventory' ? 'inventoryRef' : key === 'mapping' ? 'mappingRef' : 'reviewRef';
  assert.equal(r[refField], p.ref); assert.equal(r.snapshot, p.snapshot);
  assert.equal(r.offset, p.offset); assert.equal(r.end, p.offset + p.text.length);
  assert.equal(r.totalChars, p.totalChars); assert(r.end > r.offset && r.end - r.offset <= 3000);
  assert.equal(p.nextOffset, r.end < r.totalChars ? r.end : null);
  assert.equal(p.complete, r.end === r.totalChars);
  if (pipeline[key].done) assert.equal(r.textSha256, sha(pipeline[key].full));
  const prefix = key === 'inventory' ? 'required-rules' : 'required-rule-' + key;
  const path = `${prefix}/${p.ref}/${p.snapshot}`;
  let entry = readLedger.find(row => row.path === path && row.fileSha256 === r.textSha256);
  if (!entry) { entry = { path, fileSha256: r.textSha256, totalChars: r.totalChars,
    ranges: [], archiveRefs: [p.ref] }; readLedger.push(entry); }
  assert.equal(entry.totalChars, r.totalChars);
  const before = entry.ranges.reduce((sum: number, [start, end]: number[]) => sum + end - start, 0);
  const ranges: number[][] = [];
  for (const [start, end] of [...entry.ranges, [r.offset, r.end]].sort((a, b) => a[0] - b[0])) {
    const last = ranges.at(-1);
    if (last && start <= last[1]) last[1] = Math.max(last[1], end);
    else ranges.push([start, end]);
  }
  entry.ranges = ranges;
  const newChars = ranges.reduce((sum, [start, end]) => sum + end - start, 0) - before;
  assert.deepEqual(c.runtime.requiredRuleReadCoverage, readLedger);
  assert(previous, 'A native rule read follows the original Goal start checkpoint');
  assert.equal(c.runtime.staleInvestigationCheckpoints,
    newChars > 0 ? 0 : previous.staleInvestigationCheckpoints + 1);
  assert.equal(c.runtime.noProgressCheckpoints, previous.noProgressCheckpoints + 1);
  assert.equal(c.runtime.validationDebt, previous.validationDebt);
  assert.equal(c.runtime.repeatedFailure, previous.repeatedFailure);
  assert.equal(c.runtime.failureSignature, previous.failureSignature);
  assert.deepEqual(c.runtime.verifiedEvidence, previous.verifiedEvidence);
  assert.equal(c.runtime.activity.sourceChanges, previous.activity.sourceChanges);
  assert.equal(c.runtime.activity.executionAttempts, previous.activity.executionAttempts);
  assert.equal(c.runtime.activity.checkpointsWithoutPlaytestValidation,
    previous.activity.checkpointsWithoutPlaytestValidation + 1);
  authenticatedRuleReads.push({ checkpointId: c.id, sequence: c.sequence, toolDetailRef: detail.id,
    kind: r.kind, ref: p.ref, offset: r.offset, end: r.end, totalChars: r.totalChars,
    textSha256: r.textSha256, newChars, noProgressCheckpoints: c.runtime.noProgressCheckpoints,
    staleInvestigationCheckpoints: c.runtime.staleInvestigationCheckpoints });
}
assert(authenticatedRuleReads.length > 0);
assert.deepEqual(goal.runtime.requiredRuleReadCoverage, readLedger);
for (const saved of pipeline.pages)
  assert(authenticatedRuleReads.some(read => read.toolDetailRef === saved.detailRef));
if (e.passed) for (const key of ['inventory', 'mapping', 'review']) {
  const cursor = pipeline[key], p = pipeline.pages.find((row: any) => row.page.protocol.includes(`-${key}-page-`)).page;
  const prefix = key === 'inventory' ? 'required-rules' : 'required-rule-' + key;
  const entry = readLedger.find(row => row.path === `${prefix}/${p.ref}/${p.snapshot}`);
  assert(entry); assert.equal(entry.fileSha256, sha(cursor.full));
  assert.deepEqual(entry.ranges, [[0, cursor.full.length]]);
}
const requests = rows.filter(row => row.kind === 'required-rule-review-request-v1');
assert(requests.length <= 1);
const reviewWireBudgets: any[] = [];
for (const row of requests) {
  const request = JSON.parse(row.data), { snapshot } = request;
  const wire = e.wires.find((wire: any) => wire.roleId === 'required-rule-review');
  assert(wire); assert.deepEqual(wire.packet, snapshot);
  assert.equal(hash(snapshot), request.snapshotSha256);
  const hostRequest = e.gateway.filter((wire: any) => hash(JSON.parse(wire.body)) === hash(request.request));
  assert.equal(hostRequest.length, 1); assert.equal(hostRequest[0].responseStatus, 200);
  const forwarded = JSON.parse(wire.body), parts = forwarded.messages[1].content;
  assert.deepEqual(parts, request.request.messages[1].content);
  assert.equal(JSON.stringify(restoreRequest(parts)), JSON.stringify(snapshot));
  reviewWireBudgets.push({ requestRef: request.id, completeRequestUtf8: Buffer.byteLength(JSON.stringify(request.request)),
    ...auditReviewWireBudget(request.request) });
  if (JSON.parse(parts[0].text).reply) auditReplyDescriptor(parts, snapshot);
  assert.equal(forwarded.max_tokens, 8192); assert.deepEqual(forwarded.tools, []);
  assert.equal(forwarded.tool_choice, 'none'); assert.equal(forwarded.stream, false);
  const response = get('required-rule-review-response-v1', request.id);
  assert.equal(response.responseText, wire.reply);
  assert.equal(response.responseSha256, sha(wire.reply)); assert.equal(response.requestSha256, request.sha256);
  const result = get('required-rule-review-result-v1', request.id), parsed = get('required-rule-review-parsed-v1', result.parsedRef);
  assert.equal(parsed.sha256, result.parsedSha256); assert.deepEqual(parsed.interpretation, result.interpretation);
  assert.equal(parsed.interpretation.status, 'reviewed');
  const normalized = auditCompleteRuleReply(JSON.parse(JSON.parse(response.responseText).choices[0].message.content), snapshot);
  if (wire.authoredReview) {
    assert.deepEqual(normalized, wire.authoredReview.original);
    assert.equal(wire.authoredReview.analyses, pipeline.analyses);
    assert.equal(wire.authoredReview.representation, pipeline.representation);
    assert.equal(wire.authoredReview.legacyReplyUtf8, Buffer.byteLength(JSON.stringify(normalized)));
    const reply = JSON.parse(JSON.parse(response.responseText).choices[0].message.content);
    assert.equal(wire.authoredReview.actualReplyUtf8, Buffer.byteLength(JSON.stringify(reply)));
    assert.equal(wire.authoredReview.preciseOutputTokenizer, false);
    assert.equal(wire.authoredReview.productionCapacityValidated, false);
    const fields = ['initialConditions', 'input', 'transition', 'visible', 'audio', 'lifecycle'];
    for (const field of fields) assert.equal(new Set(normalized.rules.map((row: any) => row[field])).size,
      pipeline.analyses === 'distinct' ? pipeline.ruleCount : 1);
    if (pipeline.representation === 'inline') {
      assert.deepEqual(reply.texts, []); assert.deepEqual(reply.evidenceSets, []);
      for (const row of reply.rules) {
        assert(row.slice(2, 8).every((value: any) => typeof value === 'string')); assert(Array.isArray(row[8]));
      }
      assert(reply.unknowns.every((row: any) => typeof row[0] === 'string' && typeof row[2] === 'string'));
    } else if (pipeline.representation === 'mixed') {
      assert(reply.rules.some((row: any) => row.slice(2, 8).some((value: any) => typeof value === 'string')));
      assert(reply.rules.some((row: any) => row.slice(2, 8).some((value: any) => typeof value === 'number')));
      assert(reply.rules.some((row: any) => Array.isArray(row[8])));
      assert(reply.rules.some((row: any) => typeof row[8] === 'number'));
    }
  }
  assert.equal(parsed.interpretation.decision.summary, normalized.summary);
  for (const [index, row] of normalized.rules.entries()) for (const [key, value] of Object.entries(row))
    assert.deepEqual(parsed.interpretation.decision.rules[index][key], value);
  assert.deepEqual(parsed.interpretation.decision.unknowns.map((row: any) => row.review), normalized.unknowns);
  assert.equal(parsed.interpretation.decision.rules.length, pipeline.ruleCount);
  assert.deepEqual(parsed.interpretation.decision.rules.map((row: any) => row.ruleId),
    snapshot.inventory.inventory.rules.map((row: any) => row.id));
  assert.deepEqual(parsed.interpretation.decision.unknowns.map((row: any) => row.key),
    snapshot.unknownRegistry.map((row: any) => row.key));
  for (const runtime of snapshot.runtimes) {
    const { ownerId, ...job } = get('playtest', runtime.playtestId);
    assert.equal(ownerId, e.owner);
    assert.deepEqual(runtime.job, job);
    assert.equal(job.inputActions, runtime.inputs.transitions.length);
    assert.equal(job.captures.length, runtime.captures.length);
    assert.equal(job.audioCapture.samples.length, runtime.audio.length);
    const preview = get('game-preview', job.previewId);
    const start = get('playtest-execution-start-v1', job.executionBoundary.start.ref);
    const finish = get('playtest-execution-finish-v1', job.executionBoundary.finish.ref);
    for (const [record, pointer] of [[start, job.executionBoundary.start], [finish, job.executionBoundary.finish]]) {
      const { id, sha256, ...body } = record;
      assert.equal(sha(JSON.stringify(body)), sha256); assert.equal(pointer.sha256, sha256);
      assert.equal(id, sha(JSON.stringify([record.protocol, e.owner, sha256])));
    }
    assert.deepEqual(runtime.originalExecution.start, start); assert.deepEqual(runtime.originalExecution.finish, finish);
    assert.equal(finish.status, 'stable'); assert.equal(runtime.originalExecution.status, 'stable');
    assert.deepEqual(runtime.hostContext, start.capture.context);
    assert.deepEqual(runtime.source.snapshot, start.capture.source);
    assert.deepEqual(runtime.sourceBoundary.before, runtime.sourceBoundary.after);
    assert.deepEqual(runtime.sourceBoundary.before, start.capture.source);
    assert.deepEqual(runtime.hostContext.execution, start.capture.context.execution);
    assert.equal(runtime.hostContext.execution.projectId, job.projectId);
    assert.equal(runtime.hostContext.execution.sessionId, job.sessionId);
    assert.equal(runtime.hostContext.execution.runId, job.runId);
    assert.equal(runtime.hostContext.lineage.scope.goalId, goal.id);
    assert.equal(runtime.hostContext.lineage.scope.projectId, e.project.id);
    assert.equal(runtime.hostContext.lineage.scope.sessionId, e.session.id);
    for (const file of runtime.source.files) {
      const bytes = Buffer.from(file.data, 'base64');
      assert.equal(bytes.length, file.bytes); assert.equal(sha(bytes), file.sha256);
      assert(bytes.equals(await readFile(join(preview.folder, 'project', file.path))));
    }
    const folder = join(root, 'agent/playtests', e.owner, job.id);
    const trace = await readFile(join(folder, 'trace.json'));
    assert.equal(trace.toString('utf8'), runtime.artifacts.trace.text);
    assert.equal(sha(trace), finish.artifacts.traceSha256);
    const inputs = JSON.parse(await readFile(join(folder, 'browser-inputs.json'), 'utf8'));
    assert.equal(runtime.inputs.transitions.length, inputs.receipts.length);
    for (let index = 0; index < inputs.receipts.length; index++) {
      assert.deepEqual(runtime.inputs.transitions[index].receipt, inputs.receipts[index]);
      assert.deepEqual(runtime.inputs.transitions[index].command, inputs.receipts[index].command);
    }
    for (const capture of runtime.captures) assert(Buffer.from(capture.content.data, 'base64')
      .equals(await readFile(join(folder, capture.metadata.id + '.jpg'))));
    if (runtime.finalPixels) assert(Buffer.from(runtime.finalPixels.content.data, 'base64')
      .equals(await readFile(join(folder, 'screenshot.png'))));
    for (const audio of runtime.audio) {
      const wav = Buffer.from(audio.content.data, 'base64'), pcm = Buffer.from(audio.pcm.content.data, 'base64');
      assert(wav.equals(await readFile(join(folder, audio.sample.id + '.wav'))));
      assert(wav.subarray(audio.pcm.dataOffset, audio.pcm.dataOffset + pcm.length).equals(pcm));
      assert.equal(sha(pcm), audio.pcm.content.sha256);
    }
    for (const state of runtime.states) if (state.status === 'observed') {
      const bytes = await readFile(join(folder, state.originals[0].original.ref));
      assert.equal(bytes.toString('utf8'), state.text); assert.deepEqual(JSON.parse(state.text), state.archive);
    }
    for (const item of [...runtime.captures, ...runtime.audio, ...(runtime.finalPixels ? [runtime.finalPixels] : [])]) {
      const bytes = Buffer.from(item.content.data, 'base64');
      assert.equal(bytes.length, item.content.bytes); assert.equal(sha(bytes), item.content.sha256);
    }
  }
}
const completed = e.passed && pipeline.review.done;
if (e.passed) {
  assert.equal(pipeline.review.done, true); assert.equal(pipeline.pendingArchive, undefined);
  assert.equal(pipeline.inventory.done, true); assert.equal(pipeline.mapping.done, true);
}
await writeFile(output, JSON.stringify({ originalsAuthenticated: true, completed, root, runtime: e.runtime,
  role: pipeline.role, pages: pipeline.pages.length, reviewRequests: requests.length, reviewWireBudgets, errors: e.errors,
  archivesRecovered: pipeline.archiveRecoveries?.length ?? 0, archiveRecoveryPending: !!pipeline.pendingArchive,
  ruleReadGroupCosts,
  authenticatedRuleReads,
  ruleCount: pipeline.ruleCount, analyses: pipeline.analyses, representation: pipeline.representation,
  fixtureTiming: e.fixtureTiming,
  replySizes: e.wires.filter((wire: any) => wire.authoredReview).map((wire: any) => ({
    legacyReplyUtf8: wire.authoredReview.legacyReplyUtf8, actualReplyUtf8: wire.authoredReview.actualReplyUtf8,
  })),
  paidCalls: 0, semanticFidelity: 'unverified', wholeGameVerified: false }, null, 2), { flag: 'wx', mode: 0o600 });
console.log(JSON.stringify({ originalsAuthenticated: true, completed, root, pages: pipeline.pages.length }));
