import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { readFile, writeFile } from 'node:fs/promises';
import { join, resolve } from 'node:path';
import { parseArgs } from 'node:util';
import { generationImageDimensions } from '../packages/shared/generation-layers.ts';
import { referenceWindowIntentSchema } from '../apps/agent/reference-window-contract.ts';
import { referenceFramePixelSource } from '../apps/agent/reference-frame-pixels.ts';

const { values } = parseArgs({ options: { evidence: { type: 'string' }, output: { type: 'string' } } });
assert(values.evidence && values.output);
const sha = (v: string | Uint8Array) => createHash('sha256').update(v).digest('hex');
const digest = (v: unknown) => sha(JSON.stringify(v));
const bytes = await readFile(values.evidence), e = JSON.parse(bytes.toString());
assert.equal(e.protocol, 'immutable-original-reference-frame-pixels-v1');
assert.equal(e.backendHttpCalled, false); assert.equal(e.realProviderCalls, 0);
assert.equal(e.evaluatedCaseWrites, 0); assert.equal(e.grantsAcceptance, false);
assert.equal(e.originalVideoDecoderUsed, false); assert.equal(e.liveModelUnderstandingVerified, false);
assert.equal(e.fullGoalComplete, false);
const db = join(e.original, 'agent/local.sqlite'), initialDbSha = sha(await readFile(db));
assert.equal((await readFile(db + '-wal').catch(() => Buffer.alloc(0))).length, 0);
const query = spawnSync('python3', ['-c', [
  'import sqlite3,json,pathlib,sys',
  'c=sqlite3.connect(pathlib.Path(sys.argv[1]).resolve().as_uri()+"?mode=ro&immutable=1",uri=True)',
  'print(json.dumps([{"kind":k,"id":i,"owner":o,"value":json.loads(v)} for k,i,o,v in c.execute("select kind,id,owner,data from records where kind in (\\\'reference-media\\\',\\\'reference-window-observation-intent\\\') order by rowid")],ensure_ascii=False))',
].join('\n'), db], { encoding: 'utf8', maxBuffer: 4 * 1024 * 1024 });
assert.equal(query.status, 0, query.stderr);
const rows: any[] = JSON.parse(query.stdout);
const record = rows.find(r => r.kind === 'reference-media' && r.id === e.referenceId && r.owner === e.owner);
assert(record); const { ownerId: _ownerId, ...ref } = record.value;
const intents = rows.filter(r => r.kind === 'reference-window-observation-intent' &&
  r.owner === e.owner && r.value.referenceId === ref.id && r.value.purpose === 'vision');
assert.equal(intents.length, 4); assert.equal(e.windows, 4);
const folder = join(e.original, 'agent/reference-media', sha(e.owner), ref.id);
const sourceBytes = await readFile(join(folder, 'original'));
assert.equal(sha(sourceBytes), ref.sha256); assert.equal(sourceBytes.length, ref.bytes);
const required = new Set([db, join(folder, 'original')]), readSelectors = new Set<string>(), summaries: any[] = [];
for (const read of e.reads) {
  const a = read.selector, r = read.receipt, source = referenceFramePixelSource.parse(r.source);
  assert.equal(a.referenceId, ref.id); assert.equal(source.referenceId, ref.id); assert.equal(source.frameId, a.frameId);
  assert.equal(source.sourceSha256, ref.sha256); assert.equal(source.referenceMetadataSha256, digest(ref));
  assert.deepEqual(source.sourceDimensions, { width: ref.width, height: ref.height });
  const selectorKey = [a.windowIntentId || 'overview', a.frameId].join('/');
  assert(!readSelectors.has(selectorKey)); readSelectors.add(selectorKey);
  let frame = ref.frames.find((f: any) => f.id === a.frameId);
  const path = join(folder, ...(a.windowIntentId ? ['motion-windows', a.windowIntentId] : []), a.frameId + '.jpg');
  required.add(path); const saved = await readFile(path);
  if (a.windowIntentId) {
    const record = intents.find(i => i.id === a.windowIntentId); assert(record);
    const intent = referenceWindowIntentSchema.parse(record.value);
    assert.equal(intent.id, digest([e.owner, e.historicalBackendIdentity, ref.projectId,
      intent.sessionId, ref.id, ref.sha256, intent.sample.window]));
    const manifestPath = join(folder, 'motion-windows', intent.id, 'video-sample.json'); required.add(manifestPath);
    const manifest = await readFile(manifestPath), sample = referenceWindowIntentSchema.shape.sample.parse(JSON.parse(manifest.toString()));
    assert.deepEqual(sample, intent.sample); frame = sample.frames[Number(a.frameId.slice(6))];
    assert.deepEqual(source.window, {
      intentId: intent.id, intentSha256: digest(record.value), sampleSha256: digest(sample),
      manifestSha256: sha(manifest), decoderSha256: sample.decoderSha256,
      startSeconds: sample.window.startSeconds, durationSeconds: sample.window.durationSeconds, crop: sample.window.crop || null,
    });
    assert.equal(source.requestedSeconds, frame.requestedSeconds);
    assert.equal(source.timeEvidence, 'saved-window-decoder-record');
  } else {
    assert.equal(source.window, null); assert.equal(source.requestedSeconds, null);
    assert.equal(source.timeEvidence, 'saved-overview-record');
  }
  assert(frame); assert.equal(source.seconds, frame.seconds);
  assert.equal(source.pixelsSha256, sha(saved)); assert.equal(frame.sha256, sha(saved));
  assert.equal(source.pixelsBytes, saved.length); assert.equal(frame.bytes, saved.length);
  const dimensions = generationImageDimensions(saved);
  assert.deepEqual(source.savedDimensions, { width: dimensions.width, height: dimensions.height });
  const normalized = await readFile(read.normalizedFile), d = generationImageDimensions(normalized);
  assert.equal(sha(normalized), read.normalizedSha256); assert.equal(sha(normalized), r.sample.sampleSha256);
  assert.equal(r.sample.sourceSha256, sha(saved)); assert.equal(normalized.length, r.sample.bytes);
  assert.equal(d.mime, 'image/jpeg'); assert.equal(d.width, r.sample.width); assert.equal(d.height, r.sample.height);
  assert(normalized.length <= 48000); assert.equal(r.perceptionSubmitted, false);
  assert.equal(r.understanding, 'not-verified'); assert.equal(r.coverage, 'one-normalized-still-image');
  summaries.push({ selector: a, source, sample: r.sample });
}
assert.equal(readSelectors.size, ref.frames.length + intents.reduce((n, r) => n + r.value.sample.frames.length, 0));
assert.equal(summaries.filter(r => r.selector.windowIntentId).length, 20);
assert.deepEqual(new Set(e.files.map((f: any) => f.path)), required);
for (const file of e.files) {
  assert(resolve(file.path).startsWith(resolve(e.original) + '/'));
  const b = await readFile(file.path); assert.equal(sha(b), file.sha256); assert.equal(b.length, file.bytes);
}
assert.equal(sha(await readFile(db)), initialDbSha);
assert.equal((await readFile(db + '-wal').catch(() => Buffer.alloc(0))).length, 0);
await writeFile(values.output, JSON.stringify({
  protocol: 'immutable-original-reference-frame-pixels-audit-v1', evidenceSha256: sha(bytes),
  overviewFrames: ref.frames.length, savedWindowFrames: 20, windows: 4, authenticatedOriginalFiles: required.size,
  sourceSha256: ref.sha256, reads: summaries, immutableSqliteUsed: true, originalFilesUnchanged: true,
  backendHttpCalled: false, localJpegNormalizationOnly: true, realProviderCalls: 0,
  evaluatedCaseWrites: 0, liveModelUnderstandingVerified: false, grantsAcceptance: false, fullGoalComplete: false,
}, null, 2) + '\n', { flag: 'wx', mode: 0o600 });
console.log(JSON.stringify({ output: values.output, frames: summaries.length, originalFiles: required.size }));
