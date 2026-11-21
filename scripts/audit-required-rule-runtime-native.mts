// Builtin-only original byte audit. Does not import the application, execute
// game code, infer semantic model quality or write to any original fixture.
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { DatabaseSync } from 'node:sqlite';
import { readFile, realpath, writeFile } from 'node:fs/promises';
import { join, resolve } from 'node:path';
const [logPath, outputPath, mode] = process.argv.slice(2);
assert(logPath && outputPath);
const log = await readFile(logPath, 'utf8');
const controlsPassed = /ℹ fail 0(?:\r?\n|$)/u.test(log);
assert(controlsPassed || mode === '--failed-control' && /ℹ fail [1-9]\d*(?:\r?\n|$)/u.test(log));
const selected = [...log.matchAll(/Required-rule runtime originals: (\/(?:private\/)?tmp\/lm-required-rule-runtime-native-[\w-]+)/gu)]
  .map(value => value[1]);
assert(selected.length && new Set(selected).size === selected.length);
const sha = (v: string | Uint8Array) => createHash('sha256').update(v).digest('hex');
const encoded = (v: any) => {
  assert.equal(v.encoding, 'base64'); const bytes = Buffer.from(v.data, 'base64');
  assert.equal(bytes.toString('base64'), v.data); assert.equal(bytes.length, v.bytes);
  assert.equal(sha(bytes), v.sha256); return bytes;
};
const results: any[] = [];
for (const path of selected) {
  const root = await realpath(path), e = JSON.parse(await readFile(join(root, 'evidence.private.json'), 'utf8'));
  assert.equal(e.root, root); assert.equal(e.protocol, 'required-rule-runtime-native-control-v1');
  assert.equal(e.paidCalls, 0); assert.equal(e.sdkValidated, false);
  assert.equal(e.realModelDecisions, 'unverified'); assert.equal(e.grantsAcceptance, false);
  assert.equal(e.wholeGameVerified, false);
  if (controlsPassed) assert.equal(e.passed, true);
  assert.deepEqual(e.identities, e.finalIdentities);
  for (const file of e.identities) {
    const bytes = await readFile(resolve(file.path)); assert.equal(bytes.length, file.bytes);
    assert.equal(sha(bytes), file.sha256);
  }
  const db = new DatabaseSync(join(root, 'local.sqlite'), { readOnly: true });
  const rows = db.prepare('SELECT kind,id,owner,data FROM records ORDER BY kind,id').all() as any[];
  db.close();
  const get = (kind: string, id: string) => {
    const found = rows.filter(row => row.kind === kind && row.id === id && row.owner === e.owner);
    assert.equal(found.length, 1); return JSON.parse(found[0].data);
  };
  const storedJob = get('playtest', e.job.id); assert.equal(storedJob.ownerId, e.owner);
  // Public PlaytestService.get deliberately omits the SQLite owner field.
  const { ownerId: _owner, ...job } = storedJob; assert.deepEqual(job, e.job);
  const start = get('playtest-execution-start-v1', job.executionBoundary.start.ref);
  const finish = get('playtest-execution-finish-v1', job.executionBoundary.finish.ref);
  for (const record of [start, finish]) {
    const { id, sha256, ...body } = record;
    assert.equal(sha(JSON.stringify(body)), sha256);
    assert.equal(id, sha(JSON.stringify([record.protocol, e.owner, sha256])));
    assert.equal(record.scope.ownerId, e.owner); assert.equal(record.scope.playtestId, job.id);
    assert.equal(record.scope.projectId, job.projectId); assert.equal(record.scope.sessionId, job.sessionId);
    assert.equal(record.scope.runId, job.runId); assert.equal(record.grantsAcceptance, false);
  }
  assert.equal(finish.status, 'stable'); assert.equal(job.status, 'passed');
  assert.equal(start.capture.source.sha256, job.sourceSha256);
  const folder = join(root, 'playtests', e.owner, job.id);
  const traceBytes = await readFile(join(folder, 'trace.json'));
  assert.equal(sha(traceBytes), finish.artifacts.traceSha256); assert.equal(traceBytes.length, finish.artifacts.traceBytes);
  const request = get('browser-playtest-request', job.id);
  assert.equal(sha(JSON.stringify(request.request)), request.sha256);
  assert.equal(request.sha256, finish.artifacts.requestSha256);
  const inputBytes = await readFile(join(folder, 'browser-inputs.json'));
  assert.equal(sha(inputBytes), finish.artifacts.inputSha256);
  assert.equal(inputBytes.length, finish.artifacts.inputBytes);
  const inputs = JSON.parse(inputBytes.toString()), trace = JSON.parse(traceBytes.toString());
  for (const wire of e.wires) { assert.equal(sha(wire.body), wire.sha256); assert.equal(sha(wire.reply), wire.replySha256); }
  assert.equal(e.wires.length, 0, 'Action-rule fixture uses native input without a model POST');
  const originals = JSON.parse(await readFile(join(root, 'source-originals.json'), 'utf8'));
  for (const file of originals) {
    const original = encoded({ encoding: 'base64', ...file });
    assert(original.equals(await readFile(join(e.project.root, file.path))));
  }
  const p = e.packet;
  if (p) {
    assert.equal(p.status, 'collected'); assert.equal(p.protocol, 'lightmao-required-rule-runtime-v1');
    assert.equal(p.playtestId, job.id); assert.equal(p.sourceSha256, job.sourceSha256);
    assert.equal(p.grantsAcceptance, false); assert.equal(p.semanticCoverage, 'unknown');
    assert.deepEqual(p.job, job); assert.deepEqual(p.originalExecution.start, start);
    assert.deepEqual(p.originalExecution.finish, finish); assert.deepEqual(p.hostContext, start.capture.context);
    assert.deepEqual(p.source.snapshot, start.capture.source);
    assert.equal(p.source.files.length, originals.length);
    for (const [index, file] of p.source.files.entries()) {
      assert.deepEqual({ path: file.path, bytes: file.bytes, sha256: file.sha256 }, p.source.snapshot.files[index]);
      const bytes = encoded(file), original = originals.find((v: any) => v.path === file.path); assert(original);
      assert.equal(bytes.toString('base64'), original.data);
      if (file.utf8Text !== undefined) assert(bytes.equals(Buffer.from(file.utf8Text)));
    }
    assert.equal(sha(JSON.stringify(p.source.snapshot.files)), p.source.snapshot.sha256);
    assert.equal(p.artifacts.trace.encoding, 'utf8');
    assert(Buffer.from(p.artifacts.trace.text, 'utf8').equals(traceBytes));
    assert.equal(p.artifacts.trace.bytes, traceBytes.length); assert.equal(p.artifacts.trace.sha256, sha(traceBytes));
    assert.deepEqual(p.artifacts.request, request);
    assert.equal(p.inputs.transitions.length, inputs.receipts.length); assert.equal(inputs.receipts.length, 2);
    const observations = new Map<string, any>();
    for (const row of trace) for (const observation of [row.observation, row.after, row.finalObservation])
      if (observation?.id) {
        if (observations.has(observation.id)) assert.deepEqual(observations.get(observation.id), observation);
        else observations.set(observation.id, observation);
      }
    for (const [index, transition] of p.inputs.transitions.entries()) {
      const receipt = inputs.receipts[index];
      assert.equal(transition.index, index); assert.deepEqual(transition.receipt, receipt);
      assert.deepEqual(transition.command, receipt.command);
      assert.equal(transition.before.id, receipt.observationId); assert.equal(transition.after.id, receipt.afterObservationId);
      assert.deepEqual(transition.before.state, observations.get(transition.before.id).gameState ?? null);
      assert.deepEqual(transition.after.state, observations.get(transition.after.id).gameState ?? null);
    }
    assert.equal(p.captures.length, job.captures.length);
    for (const capture of p.captures) {
      const saved = job.captures.find((v: any) => v.id === capture.metadata.id); assert(saved);
      assert.deepEqual(saved, capture.metadata);
      assert(encoded(capture.content).equals(await readFile(join(folder, saved.id + '.jpg'))));
    }
    const final = encoded(p.finalPixels.content);
    const currentFinal = await readFile(join(folder, 'screenshot.png'));
    if (e.mutation?.path === join(folder, 'screenshot.png')) {
      assert.equal(final.toString('base64'), e.mutation.before);
      assert.equal(currentFinal.toString('base64'), e.mutation.after);
      assert.notEqual(sha(currentFinal), job.screenshotSha256);
    } else assert(final.equals(currentFinal));
    assert.equal(sha(final), job.screenshotSha256);
    assert.equal(p.audio.length, job.audioCapture.samples.length);
    for (const audio of p.audio) {
      const wav = encoded(audio.content), pcm = encoded(audio.pcm.content);
      assert.equal(wav.toString('ascii', 0, 4), 'RIFF'); assert.equal(wav.toString('ascii', 8, 12), 'WAVE');
      assert.equal(wav.readUInt32LE(4) + 8, wav.length);
      let data: Buffer | undefined, format: any;
      for (let offset = 12; offset + 8 <= wav.length;) {
        const size = wav.readUInt32LE(offset + 4), begin = offset + 8;
        assert(begin + size <= wav.length);
        if (wav.toString('ascii', offset, offset + 4) === 'fmt ') {
          assert.equal(wav.readUInt16LE(begin), 1); assert.equal(wav.readUInt16LE(begin + 14), 16);
          format = { channels: wav.readUInt16LE(begin + 2), sampleRate: wav.readUInt32LE(begin + 4),
            blockBytes: wav.readUInt16LE(begin + 12) };
        }
        if (wav.toString('ascii', offset, offset + 4) === 'data') {
          data = wav.subarray(begin, begin + size); assert.equal(begin, audio.pcm.dataOffset);
        }
        offset = begin + size + size % 2;
      }
      assert(data && format); assert(data.equals(pcm));
      assert.equal(audio.pcm.sampleRate, format.sampleRate); assert.equal(audio.pcm.channels, format.channels);
      assert.equal(audio.pcm.blockBytes, format.blockBytes); assert.equal(audio.pcm.frameCount, pcm.length / format.blockBytes);
      const sample = job.audioCapture.samples.find((v: any) => v.id === audio.sample.id); assert(sample);
      assert.deepEqual(audio.sample, sample); assert.equal(audio.content.sha256, sample.sha256);
      assert(wav.equals(await readFile(join(folder, sample.id + '.wav'))));
    }
    for (const state of p.states) if (state.status === 'observed') {
      const bytes = await readFile(join(folder, state.originals[0].original.ref));
      assert.equal(bytes.toString('utf8'), state.text); assert.deepEqual(JSON.parse(state.text), state.archive);
      assert.equal(sha(bytes), state.originals[0].original.sha256);
    }
    let full = '', cursor = 0, snapshot: string | undefined;
    for (const row of e.pages) {
      assert.equal(row.displayed.offset, cursor); assert.equal(row.original.offset, cursor);
      assert.equal(row.displayed.text, row.original.text.slice(0, row.displayed.text.length));
      if (snapshot) assert.equal(row.displayed.snapshot, snapshot);
      snapshot = row.displayed.snapshot; full += row.displayed.text; cursor += row.displayed.text.length;
      const detail = get('tool-detail', row.detailId), payload = get('tool-payload', row.detailId);
      assert.equal(sha(payload.text), detail.sha256); assert.deepEqual(JSON.parse(detail.summary), row.displayed);
    }
    assert.equal(sha(full), snapshot); assert.deepEqual(JSON.parse(full), p);
    assert.equal(e.pages.at(-1).displayed.nextOffset, null);
    if (e.scenario === 'child-complete') {
      const matches = p.slices[0].inputs[0].declaredInputs[0].matchingOriginalOccurrences;
      assert.deepEqual(matches, p.inputs.transitions);
      assert.equal(matches.length, 2);
    }
  } else assert(!controlsPassed, 'Green control must retain the complete runtime packet');
  if (controlsPassed && !e.scenario.endsWith('complete')) {
    assert.equal(e.refusals.length, 1); assert.equal(e.refusals[0].details.failed, true);
  }
  results.push({ root, scenario: e.scenario, controlsPassed, fullPacket: !!p,
    allFiles: p?.source.files.length, actualInputs: inputs.receipts.length,
    allRetainedImages: p?.captures.length, allSavedAudioSamples: p?.audio.length,
    actualToolPages: e.pages.length, originalBytesVerified: true, sdkValidated: false,
    realModelDecisions: 'unverified', wholeGameVerified: false, grantsAcceptance: false });
}
await writeFile(outputPath, JSON.stringify({ controlsPassed, results }, null, 2), { flag: 'wx', mode: 0o600 });
console.log(JSON.stringify({ controlsPassed, results }));
