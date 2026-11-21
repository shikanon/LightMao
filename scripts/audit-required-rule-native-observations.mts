// Independent builtin-only audit. No application parser, fixture imports,
// provider access, writable SQLite or inferred semantic model judgment.
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { DatabaseSync } from 'node:sqlite';
import { readFile, realpath, lstat, writeFile } from 'node:fs/promises';
import { join, resolve } from 'node:path';
import { auditRequiredRuleDisplay, auditRequiredRuleDisplaySnapshot } from './required-rule-display-audit.mts';

const [logPath, outputPath, failed] = process.argv.slice(2);
assert(logPath && outputPath);
const log = await readFile(logPath, 'utf8');
const controlsPassed = /ℹ fail 0(?:\r?\n|$)/u.test(log);
assert(controlsPassed || failed === '--failed-control' && /ℹ fail [1-9]\d*(?:\r?\n|$)/u.test(log));
const roots = [...log.matchAll(/Required-rule SDK originals: (\/(?:private\/)?tmp\/lm-required-rule-sdk-native-[\w-]+)/gu)]
  .map(match => match[1]);
assert(roots.length && new Set(roots).size === roots.length);
const sha = (v: string | Uint8Array) => createHash('sha256').update(v).digest('hex');
const canonical = (v: any): string => Array.isArray(v) ? '[' + v.map(canonical).join(',') + ']'
  : v && typeof v === 'object' ? '{' + Object.entries(v).filter(([, value]) => value !== undefined)
    .sort(([a], [b]) => a < b ? -1 : a > b ? 1 : 0)
    .map(([key, value]) => JSON.stringify(key) + ':' + canonical(value)).join(',') + '}' : JSON.stringify(v);
const hash = (v: any) => sha(canonical(v));
const text = (v: any): string => typeof v === 'string' ? v : Array.isArray(v)
  ? v.filter(part => part.type === 'text').map(part => part.text ?? '').join('\n') : JSON.stringify(v);
const readRows = (path: string) => {
  const db = new DatabaseSync(path, { readOnly: true });
  try { return db.prepare('SELECT kind,id,owner,data FROM records ORDER BY kind,id').all() as any[]; }
  finally { db.close(); }
};
const results: any[] = [];
for (const selected of roots) {
  const root = await realpath(selected);
  assert(/^\/(?:private\/)?tmp\/lm-required-rule-sdk-native-[\w-]+$/u.test(root));
  const e = JSON.parse(await readFile(join(root, 'evidence.private.json'), 'utf8'));
  assert.equal(e.protocol, 'lightmao-required-rule-sdk-native-v1');
  assert.equal(e.referenceMode, 'native');
  assert.equal(e.fixtureAuthored, true); assert.equal(e.realModelDecisions, 'unverified');
  assert.equal(e.paidCalls, 0); assert.equal(e.grantsAcceptance, false); assert.equal(e.wholeGameVerified, false);
  if (controlsPassed) { assert(e.passed); assert.deepEqual(e.errors, []); }
  assert.deepEqual(e.identities, e.finalIdentities);
  assert.deepEqual(e.setupPermissions, e.finalPermissions); assert.deepEqual(e.setupPlugins, e.finalPlugins);
  for (const file of e.identities) {
    const bytes = await readFile(resolve(file.path));
    assert.equal(bytes.length, file.bytes); assert.equal(sha(bytes), file.sha256);
  }
  for (const file of e.installationFiles) {
    const path = join(root, 'installation', file.path), stat = await lstat(path), bytes = await readFile(path);
    assert(stat.isFile() && !stat.isSymbolicLink() && stat.nlink === 1);
    assert.equal(bytes.length, file.bytes); assert.equal(sha(bytes), file.sha256);
    assert(bytes.equals(await readFile(resolve(file.path))));
  }
  if (e.runtime === 'dist') for (const path of ['dist/agent/server.js', 'dist/api/server.js',
    'dist/runtime/file-worker.cjs', 'dist/runtime/project-fingerprint-worker.cjs', 'dist/runtime/goal-supervisor-worker.cjs'])
    assert(e.installationFiles.some((file: any) => file.path === path));
  const agent = readRows(join(root, 'agent/local.sqlite')), api = readRows(join(root, 'api/server.sqlite'));
  const get = (rows: any[], kind: string, id: string, owner = e.owner) => {
    const found = rows.filter(row => row.kind === kind && row.id === id && row.owner === owner);
    assert.equal(found.length, 1, kind + '/' + id);
    return JSON.parse(found[0].data);
  };
  const goal = get(agent, 'agent-goal', e.goal.id), run = get(agent, 'run', e.run.id);
  assert.equal(goal.completion, undefined); assert.equal(run.goalId, goal.id);
  assert.equal(run.projectId, e.project.id); assert.equal(run.sessionId, e.session.id);
  assert.equal(run.workMode, 'goal');
  assert.deepEqual(run.referenceIds.toSorted(), e.references.map((row: any) => row.media.id).toSorted());
  assert.equal(e.references.length, 2);
  for (const [index, row] of e.references.entries()) {
    const actual = get(agent, 'reference-media', row.media.id);
    assert.deepEqual(actual, e.finalReferences[index]);
    const { analyses: _, ...media } = actual, { analyses: __, ...initial } = row.media;
    assert.deepEqual(media, { ...initial, ownerId: e.owner });
    assert.equal(actual.analyses.length, 2);
    assert.deepEqual(actual.analyses.map((item: any) => item.purpose).toSorted(), ['audio', 'vision']);
    const source = await readFile(join(row.folder, 'original'));
    assert.equal(sha(source), row.media.sha256); assert.equal(source.toString(), row.source);
    for (const sample of row.samples) {
      const bytes = await readFile(join(row.folder, sample.path));
      assert.equal(bytes.length, sample.bytes); assert.equal(sha(bytes), sample.sha256);
    }
  }
  for (const wire of e.wires) {
    assert.equal(sha(wire.body), wire.sha256); assert.equal(Buffer.byteLength(wire.body), wire.bytes);
    if (wire.reply) assert.equal(sha(wire.reply), wire.replySha256);
    else assert(!controlsPassed, 'Every green control retains an original reply');
    if (wire.call) {
      const body = JSON.parse(wire.body), call = wire.call;
      assert(body.tools.some((tool: any) => tool.function.name === call.name));
      const calls = wire.reply.split('\n').filter((line: string) => line.startsWith('data: {'))
        .flatMap((line: string) => JSON.parse(line.slice(6)).choices[0].delta.tool_calls ?? []);
      assert.deepEqual(calls.map((value: any) => ({ id: value.id, name: value.function.name,
        args: JSON.parse(value.function.arguments) })), [call]);
    }
  }
  for (const wire of e.gateway) {
    assert.equal(sha(wire.body), wire.sha256); assert.equal(Buffer.byteLength(wire.body), wire.bytes);
  }
  const originals: any[] = e.originalPerceptionRows;
  assert.equal(originals.length, 32, 'Four seven-record archives plus four original queue rows');
  assert.deepEqual(Object.entries(Object.groupBy(originals, row => row.kind))
    .map(([kind, values]) => [kind, values!.length]).sort(),
  ['perception-input', 'perception-job', 'perception-native-response', 'perception-output',
    'perception-queue', 'perception-request', 'perception-response', 'usage'].map(kind => [kind, 4]).sort());
  for (const row of originals) {
    const final = e.finalPerceptionRows.find((value: any) =>
      value.kind === row.kind && value.id === row.id && value.owner === row.owner);
    assert(final);
    if (e.mutation?.kind === row.kind && e.mutation.id === row.id) {
      assert.deepEqual(JSON.parse(row.data), e.mutation.before);
      assert.deepEqual(JSON.parse(final.data), e.mutation.after);
    } else assert.equal(final.data, row.data, 'Native originals remain immutable during ordinary readback');
    assert(api.some(value => value.kind === final.kind && value.id === final.id &&
      value.owner === final.owner && value.data === final.data));
  }
  const native = e.wires.filter((wire: any) => ['reference-vision', 'reference-audio'].includes(wire.roleId));
  assert.equal(native.length, 4); assert.equal(new Set(native.map((wire: any) => wire.perceptionJobId)).size, 4);
  for (const wire of native) {
    const job = get(originals, 'perception-job', wire.perceptionJobId);
    const input = get(originals, 'perception-input', job.id).input;
    const request = get(originals, 'perception-request', job.id), response = get(originals, 'perception-response', job.id);
    const output = get(originals, 'perception-output', job.id), usage = get(originals, 'usage', job.usageId, 'system');
    const archive = get(originals, 'perception-native-response', job.id);
    assert.equal(job.ownerId, e.owner); assert.equal(job.status, 'completed');
    assert.equal(job.purpose, wire.roleId.slice('reference-'.length));
    assert.equal(job.inputSha256, sha(JSON.stringify({ ...input, requestId: undefined })));
    for (const key of ['projectId', 'sessionId', 'runId', 'requestId', 'purpose', 'sourceVersion'])
      assert.equal(input[key], job[key]);
    assert.equal(input.projectId, e.project.id);
    const reference = e.finalReferences.find((row: any) => row.sha256 === input.sourceVersion);
    assert(reference && reference.analyses.some((row: any) => row.jobId === job.id && row.purpose === job.purpose));
    const submit = e.wires.find((row: any) => row.call?.name === 'analyze_reference' &&
      row.call.args.referenceId === reference.id && row.call.args.purpose === job.purpose);
    assert(submit, 'Perception original comes from an ordinary SDK tool invocation');
    const submitDetail = agent.map(row => row.kind === 'tool-detail' && JSON.parse(row.data))
      .find(row => row?.toolCallId === submit.call.id);
    assert(submitDetail && submitDetail.runId === job.runId && submitDetail.sessionId === job.sessionId);
    assert.deepEqual(request, wire.requestAtArrival);
    for (const record of [request, response, archive]) {
      const { sha256, ...body } = record;
      assert.equal(sha(JSON.stringify(body)), sha256);
      assert.equal(record.ownerId, e.owner); assert.equal(record.id, job.id);
    }
    assert.equal(request.requestBodySha256, sha(wire.body));
    assert.equal(request.requestBodyBytes, Buffer.byteLength(wire.body));
    const actual = JSON.parse(wire.body);
    assert.equal(actual.stream, false); assert.equal(actual.max_tokens, 4096);
    assert.equal(actual.messages[0].content, request.systemPrompt);
    const manifest: any[] = [], content: any[] = [];
    for (const frame of input.frames) {
      const bytes = Buffer.from(frame.data, 'base64');
      assert.equal(bytes.toString('base64'), frame.data);
      assert.equal(sha(bytes), reference.frames.find((row: any) => frame.id === 'reference-' + row.id).sha256);
      manifest.push({ id: frame.id, kind: 'image', sha256: sha(bytes), bytes: bytes.length, seconds: frame.seconds });
      content.push({ type: 'text', text: `证据 ${frame.id}，原始时间 ${frame.seconds} 秒` },
        { type: 'image_url', image_url: { url: `data:${frame.mime};base64,${frame.data}` } });
    }
    for (const clip of input.audios) {
      const bytes = Buffer.from(clip.data, 'base64');
      assert.equal(bytes.toString('base64'), clip.data);
      assert.equal(sha(bytes), reference.audios.find((row: any) => row.id === clip.id).sha256);
      assert.equal(bytes.toString('ascii', 0, 4), 'RIFF'); assert.equal(bytes.toString('ascii', 8, 12), 'WAVE');
      assert.equal(bytes.readUInt32LE(40) / bytes.readUInt16LE(32) / bytes.readUInt32LE(24), clip.durationSeconds);
      manifest.push({ id: clip.id, kind: 'audio', sha256: sha(bytes), bytes: bytes.length,
        seconds: clip.offsetSeconds, durationSeconds: clip.durationSeconds });
      content.push({ type: 'text', text: `证据 ${clip.id}，offsetSeconds=${clip.offsetSeconds}, durationSeconds=${clip.durationSeconds}` },
        { type: 'input_audio', input_audio: { data: clip.data, format: clip.format } });
    }
    assert.equal(manifest.length, 1); assert.deepEqual(manifest, job.inputManifest);
    assert.deepEqual(manifest, request.evidenceManifest);
    assert.deepEqual(actual.messages[1].content, [{ type: 'text', text: JSON.stringify({
      question: input.question, evidence: manifest.map(({ sha256: _, bytes: __, ...row }) => row),
    }) }, ...content]);
    assert.equal(archive.requestArchiveSha256, request.sha256);
    assert.equal(archive.requestBodySha256, request.requestBodySha256);
    assert.equal(archive.capture, 'complete'); assert.equal(archive.coverage, 'fetch-visible-body-and-normalized-headers');
    const body = Buffer.from(archive.bodyBase64, 'base64');
    assert.equal(body.toString('base64'), archive.bodyBase64); assert.equal(body.toString(), wire.reply);
    assert.equal(body.length, archive.bodyBytes); assert.equal(sha(body), archive.bodySha256);
    assert.equal(archive.wholeBodySha256, sha(body)); assert.equal(archive.observedBytes, body.length);
    for (const [key, value] of Object.entries(wire.replyHeaders))
      assert(archive.headers.some(([name, actual]: string[]) => name === key && actual === value));
    const envelope = JSON.parse(wire.reply);
    assert.equal(envelope.choices[0].finish_reason, 'stop');
    assert.equal(envelope.choices[0].message.reasoning_content,
      'Retain the original free reasoning text separately from observations.');
    assert.equal(envelope.choices[0].message.content, output.text);
    assert.equal(sha(output.text), job.outputSha256); assert.equal(response.rawOutput.sha256, job.outputSha256);
    assert.equal(response.nativeResponseArchive.sha256, archive.sha256);
    assert.equal(response.requestArchiveSha256, request.sha256); assert.equal(response.usageId, usage.id);
    assert.deepEqual(JSON.parse(output.text), job.result);
    assert.equal(usage.userId, e.owner); assert.equal(usage.perceptionJobId, job.id); assert.equal(usage.status, 'completed');
    for (const [key, actual] of [['prompt_tokens', 'promptTokens'], ['completion_tokens', 'completionTokens'],
      ['total_tokens', 'totalTokens']])
      assert.equal(usage[actual], envelope.usage[key]);
  }
  assert.equal(e.observationReads.length, 8);
  const toolRows = agent.filter(row => row.kind === 'tool-detail' && row.owner === e.owner);
  for (const row of toolRows) {
    const detail = JSON.parse(row.data), payload = get(agent, 'tool-payload', detail.id);
    assert.equal(sha(payload.text), detail.sha256);
    const wire = e.wires.find((wire: any) => wire.call?.id === detail.toolCallId);
    assert(wire); assert.equal(wire.call.name, detail.name);
    assert.deepEqual(JSON.parse(payload.text).arguments, wire.call.args);
  }
  for (const read of e.observationReads) {
    const detail = get(agent, 'tool-detail', read.detailRef);
    const delivered = JSON.parse(e.wires[read.wireIndex].body).messages.find((message: any) =>
      message.role === 'tool' && message.tool_call_id === read.toolCallId);
    assert(delivered && text(delivered.content).includes(detail.summary));
    const job = JSON.parse(text(JSON.parse(get(agent, 'tool-payload', detail.id).text).result.content));
    assert.equal(job.id, read.jobId); assert.equal(job.purpose, read.purpose); assert.equal(job.status, read.status);
  }
  for (const read of e.nativeGets.filter((row: any) => row.accept === 'application/vnd.lightmao.perception-native-originals+json')) {
    assert.equal(read.method, 'GET'); assert.equal(read.status, 200); assert.equal(read.cache, 'no-store');
    assert.equal(read.accept, 'application/vnd.lightmao.perception-native-originals+json');
    assert(/^\/api\/perception\/[\w-]+$/u.test(read.path));
    const packet = JSON.parse(read.responseText);
    assert.equal(packet.protocol, 'perception-native-originals-v1'); assert.equal(packet.records.length, 7);
    for (const row of packet.records) {
      assert.equal(row.bytes, Buffer.byteLength(row.text)); assert.equal(row.sha256, sha(row.text));
      const original = originals.find((value: any) => value.kind === row.kind && value.id === row.id);
      assert(original);
      if (row.text !== original.data) {
        assert(e.mutation?.kind === row.kind && e.mutation.id === row.id);
        assert.deepEqual(JSON.parse(row.text), e.mutation.after);
      }
    }
  }
  const savedReads = agent.filter(row => row.kind === 'perception-original-read-v1');
  assert(savedReads.length >= 4);
  for (const row of savedReads) {
    const saved = JSON.parse(row.data);
    assert.equal(saved.responseSha256, sha(saved.responseText)); assert.equal(saved.responseBytes, Buffer.byteLength(saved.responseText));
    assert(e.nativeGets.some((get: any) => get.path === '/api/perception/' + saved.jobId &&
      get.accept === 'application/vnd.lightmao.perception-native-originals+json' &&
      get.responseText === saved.responseText));
  }
  const inventories = agent.filter(row => row.kind.startsWith('required-rule-inventory-') && row.owner === e.owner);
  for (const row of inventories) {
    const { sha256, ...body } = JSON.parse(row.data);
    assert.equal(hash(body), sha256);
  }
  const requests = inventories.filter(row => row.kind === 'required-rule-inventory-request-v1');
  assert.equal(requests.length, 1);
  const request = JSON.parse(requests[0].data), packet = request.snapshot;
  assert.equal(hash(packet), request.sourcePacketSha256);
  assert.equal(packet.ownerId, e.owner); assert.equal(packet.goal.id, goal.id); assert.equal(packet.goal.contractHash, goal.contractHash);
  assert.equal(packet.goal.objective, goal.objective);
  assert.deepEqual(packet.selectedReferenceIds, run.referenceIds.toSorted());
  assert.equal(packet.hostReferenceEvidence.providerArchiveValidation, 'recorded-archives-authenticated');
  assert.equal(packet.hostReferenceEvidence.responseEnvelopeValidation, 'complete-native-response-authenticated');
  assert.equal(packet.hostReferenceEvidence.candidates.length, 4);
  assert(!packet.gaps.some((row: any) => row.code.startsWith('provider-response-envelope-')));
  assert(packet.units.some((unit: any) => unit.kind === 'reference-unknown'));
  assert.equal(packet.units.filter((unit: any) => unit.kind === 'reference-observation').length, 4);
  assert.equal(packet.wholeGameVerified, false); assert.equal(packet.grantsAcceptance, false);
  assert(packet.sourceCoverage.every((row: any) => row.semanticCoverage === 'not-certified'));
  for (const candidate of packet.hostReferenceEvidence.candidates) {
    const original = candidate.providerArchive.originals, wire = native.find((row: any) => row.perceptionJobId === candidate.jobId);
    assert.equal(original.responseEnvelopeValidation, 'complete-native-response-authenticated');
    assert.equal(original.nativeResponse.bodySha256, sha(wire.reply));
    const saved = get(agent, 'perception-original-read-v1', candidate.providerArchive.receipt.ref);
    assert.equal(candidate.providerArchive.receipt.responseSha256, saved.responseSha256);
    assert.equal(original.output.text, get(originals, 'perception-output', candidate.jobId).text);
  }
  for (const unit of packet.units) { const { id, ...body } = unit; assert.equal(id, hash(body)); }
  const extraction = e.wires.filter((wire: any) => wire.roleId === 'required-rule-extraction');
  assert.equal(extraction.length, 1);
  const outbound = JSON.parse(extraction[0].body), { unitRegistry, ...source } = JSON.parse(request.request.messages[1].content);
  assert.equal(hash(source), hash(packet)); assert.deepEqual(outbound.messages, request.request.messages);
  assert.deepEqual(unitRegistry, packet.units.map((unit: any, index: number) => ({ key: 'u' + (index + 1), id: unit.id })));
  assert.equal(request.request.stream, false); assert.equal(request.request.tool_choice, 'none'); assert.deepEqual(request.request.tools, []);
  assert(e.gateway.some((wire: any) => wire.body === JSON.stringify(request.request)));
  const stopped = e.scenario.endsWith('-stop'), drift = e.scenario.endsWith('-drift');
  const responses = inventories.filter(row => row.kind === 'required-rule-inventory-response-v1');
  let parsed: any;
  if (stopped) {
    assert.equal(goal.status, 'paused'); assert(e.stopReceipt?.ok); assert.equal(e.pages.length, 0);
    assert.equal(responses.length, 0);
    assert.equal(inventories.filter(row => row.kind === 'required-rule-inventory-parsed-v1').length, 0);
  } else {
    assert.equal(responses.length, 1);
    const response = JSON.parse(responses[0].data);
    assert.equal(response.responseText, extraction[0].reply); assert.equal(response.responseSha256, sha(response.responseText));
    assert.equal(response.requestSha256, request.sha256);
    const parsedRows = inventories.filter(row => row.kind === 'required-rule-inventory-parsed-v1');
    assert.equal(parsedRows.length, 1); parsed = JSON.parse(parsedRows[0].data);
    const reply = JSON.parse(JSON.parse(response.responseText).choices[0].message.content);
    assert.equal(parsed.interpretation.status, 'partial');
    assert.deepEqual(parsed.interpretation.inventory.unitReview, reply.unitReview);
    assert.deepEqual(reply.unitReview.map((row: any) => row.unitId).toSorted(), packet.units.map((unit: any) => unit.id).toSorted());
    const resultRows = inventories.filter(row => row.kind === 'required-rule-inventory-result-v1');
    assert.equal(resultRows.length, 1);
    const result = JSON.parse(resultRows[0].data);
    assert.equal(result.parsedSha256, parsed.sha256); assert.equal(result.parsedRef, parsed.id);
    assert.deepEqual(result.interpretation, parsed.interpretation);
  }
  const streams = new Map<string, string>();
  for (const row of e.pages) {
    const page = row.page, detail = get(agent, 'tool-detail', row.detailRef);
    const payload = get(agent, 'tool-payload', detail.id), original = JSON.parse(payload.text);
    const full = JSON.parse(text(original.result.content));
    assert.equal(page.text, full.text.slice(0, page.text.length)); assert.equal(detail.summary, JSON.stringify(page));
    const delivered = JSON.parse(e.wires[row.wireIndex].body).messages.find((message: any) =>
      message.role === 'tool' && message.tool_call_id === row.toolCallId);
    assert(delivered && text(delivered.content).includes(detail.summary));
    const previous = streams.get(page.snapshot) ?? '';
    assert.equal(page.offset, previous.length); streams.set(page.snapshot, previous + page.text);
    assert.equal(page.nextOffset, page.offset + page.text.length < page.totalChars ? page.offset + page.text.length : null);
    assert.equal(page.complete, page.nextOffset === null);
    assert.equal(page.grantsAcceptance, false); assert.equal(page.wholeGameVerified, false);
    if (page.complete) {
      const complete = streams.get(page.snapshot)!;
      const outcome = page.protocol.endsWith('-v2') ? auditRequiredRuleDisplay(JSON.parse(complete)) : JSON.parse(complete);
      assert.equal(page.protocol.endsWith('-v2') ? auditRequiredRuleDisplaySnapshot(page.protocol, hash(outcome), complete)
        : hash(outcome), page.snapshot); assert.deepEqual(outcome.inventory, parsed.interpretation.inventory);
      assert.equal(outcome.applicability, 'current'); assert.equal(outcome.requiredRuleCompleteness, 'not-certified');
    }
  }
  if (!stopped) {
    assert.equal(run.status, 'completed'); assert(['active', 'reviewing'].includes(goal.status));
    if (drift) {
      assert.equal(e.refusals.length, 1); assert.deepEqual(e.beforeDrift, e.finalInventoryRows);
      assert(!e.pages.at(-1).page.complete);
      const refusal = e.refusals[0], detail = get(agent, 'tool-detail', refusal.detailRef);
      assert(detail.isError && refusal.received.includes('原链、适用性或游标已变化'));
    } else assert(e.pages.at(-1).page.complete);
  }
  if (e.volume === 'large' && !stopped && !drift) {
    const complete = e.pages.map((row: any) => row.page.text).join('');
    const outcome = e.pages[0].page.protocol.endsWith('-v2') ? auditRequiredRuleDisplay(JSON.parse(complete)) : JSON.parse(complete);
    assert.equal(outcome.inventory.rules.length, 128); assert.equal(outcome.inventory.unitReview.length, packet.units.length);
    assert.equal(complete.length, e.pages[0].page.totalChars); assert(e.pages.length > 16);
    assert.deepEqual(goal.evidence, []);
    if (!e.scenario.startsWith('child-')) {
      const ledger = goal.runtime.requiredRuleReadCoverage.filter((row: any) => row.fileSha256 === sha(complete));
      assert.equal(ledger.length, 1); assert.equal(ledger[0].totalChars, complete.length);
      assert.deepEqual(ledger[0].ranges, [[0, complete.length]]);
      assert(goal.runtime.noProgressCheckpoints >= e.pages.length);
      assert.equal(goal.runtime.staleInvestigationCheckpoints, 0);
    }
  }
  if (e.scenario.startsWith('child-')) {
    const tasks = agent.filter(row => row.kind === 'subagent-task' && row.owner === e.owner);
    assert.equal(tasks.length, 1);
    const task = JSON.parse(tasks[0].data);
    assert.equal(task.role.kind, 'reviewer'); assert.deepEqual(task.writePaths, []);
    assert.equal(task.parentRunId, run.id); assert.equal(task.goalBinding.goalId, goal.id);
    assert(e.observationReads.every((row: any) => row.roleId === 'child'));
  } else assert(e.observationReads.every((row: any) => row.roleId === 'main'));
  assert.equal(api.filter(row => row.kind === 'generation' && row.owner === e.owner).length, 0);
  results.push({ root, runtime: e.runtime, scenario: e.scenario, controlsPassed: e.passed,
    actualPerceptionPOSTs: native.length, nativeOriginalRecords: originals.length,
    actualSDKObservationReads: e.observationReads.length, completeNativeGETs: e.nativeGets.filter((row: any) =>
      row.accept === 'application/vnd.lightmao.perception-native-originals+json').length,
    sourceUnits: packet.units.length, extractionPOSTs: extraction.length, actualSDKRulePages: e.pages.length,
    completeDisplayedInventory: !stopped && !drift, originalNativeDriftRefused: drift,
    userStopPreserved: stopped, responseCoverage: 'fetch-visible-body-and-normalized-headers',
    realModelDecisions: 'unverified', requiredRuleCompleteness: 'not-certified', wholeGameVerified: false, grantsAcceptance: false });
}
await writeFile(outputPath, JSON.stringify({ protocol: 'independent-required-rule-native-observations-audit-v1',
  controlsPassed, results, wholeGameVerified: false, grantsAcceptance: false }, null, 2), { flag: 'wx' });
console.log(JSON.stringify({ controlsPassed, results }));
