import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { spawn } from 'node:child_process';
import { readFile, writeFile } from 'node:fs/promises';
import { resolve, join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { parseArgs } from 'node:util';

// Independent original-byte/SQLite/HTTP/sample audit. No production PCM
// parser, signal calculator, page schema, compactor, SDK or Agent launch.
const { values } = parseArgs({ options: {
  source: { type: 'string' }, built: { type: 'string' }, decoder: { type: 'string' },
  original: { type: 'string' }, output: { type: 'string' },
  boundaries: { type: 'string' },
} });
assert(values.source && values.built && values.decoder && values.original && values.output && values.boundaries);
const sha = (v: string | Uint8Array) => createHash('sha256').update(v).digest('hex');
const hash = (v: unknown) => sha(JSON.stringify(v));
const originals = new Map<string, { path: string; sha256: string; bytes: number }>();
async function read(path: string) {
  path = resolve(path); const bytes = await readFile(path), prior = originals.get(path);
  if (prior) assert.equal(sha(bytes), prior.sha256);
  else originals.set(path, { path, sha256: sha(bytes), bytes: bytes.length });
  return bytes;
}
const json = async (path: string) => JSON.parse((await read(path)).toString());
async function records(path: string, owner: string) {
  await read(path);
  assert.equal((await readFile(path + '-wal').catch(() => Buffer.alloc(0))).length, 0);
  const db = new DatabaseSync(path, { readOnly: true });
  let rows: any[];
  try {
    const kinds = ['trace-head', 'trace-event', 'trace-payload', 'tool-detail', 'tool-payload',
      'run', 'reference-media', 'reference-original-audio', 'reference-audio-timeline',
      'reference-window-observation-intent', 'playtest', 'asset', 'generation', 'perception-job'];
    rows = db.prepare(`SELECT kind,id,data FROM records WHERE owner=? AND kind IN (${kinds.map(() => '?').join(',')}) ORDER BY rowid`)
      .all(owner, ...kinds).map((r: any) => ({ ...r, value: JSON.parse(r.data) }));
  } finally { db.close(); }
  const list = (kind: string) => rows.filter(r => r.kind === kind).map(r => r.value);
  const get = (kind: string, id: string) => {
    const found = rows.filter(r => r.kind === kind && r.id === id); assert.equal(found.length, 1);
    return found[0].value;
  };
  const payload = (event: any) => {
    const p = get('trace-payload', event.payloadRef);
    assert.equal(sha(p.text), p.sha256); assert.equal(event.payloadSha256, p.sha256);
    return JSON.parse(p.text);
  };
  const events = list('trace-event');
  let checked = 0;
  for (const head of list('trace-head')) {
    const chain = events.filter(e => e.traceId === head.id).sort((a, b) => a.sequence - b.sequence);
    let previous = '';
    for (const [i, event] of chain.entries()) {
      const { hash: expected, ...body } = event;
      assert.equal(hash(body), expected); assert.equal(event.previousHash, previous); assert.equal(event.sequence, i + 1);
      previous = expected; checked++; if (event.payloadRef) payload(event);
    }
    assert.equal(head.sequence, chain.length); assert.equal(head.lastHash, previous);
  }
  assert.equal(checked, events.length);
  for (const d of list('tool-detail')) {
    const p = get('tool-payload', d.id); assert.equal(sha(p.text), d.sha256); assert.equal(p.text.length, d.payloadChars);
    assert.equal(d.id, sha(`${d.projectId}\0${d.runId}\0${d.toolCallId}`));
    assert.equal(d.isError, false); assert.equal(d.state, 'completed');
  }
  return { list, get, events, payload };
}
function wav(bytes: Buffer) {
  assert.equal(bytes.toString('ascii', 0, 4), 'RIFF'); assert.equal(bytes.toString('ascii', 8, 12), 'WAVE');
  assert.equal(bytes.readUInt32LE(4) + 8, bytes.length);
  let rate = 0, channels = 0, data: Buffer | undefined, at = 12;
  for (; at + 8 <= bytes.length;) {
    const count = bytes.readUInt32LE(at + 4), start = at + 8;
    assert(start + count <= bytes.length); const tag = bytes.toString('ascii', at, at + 4);
    if (tag === 'fmt ') {
      assert.equal(bytes.readUInt16LE(start), 1); assert.equal(bytes.readUInt16LE(start + 14), 16);
      channels = bytes.readUInt16LE(start + 2); rate = bytes.readUInt32LE(start + 4);
      assert.equal(bytes.readUInt16LE(start + 12), channels * 2);
      assert.equal(bytes.readUInt32LE(start + 8), rate * channels * 2);
    }
    if (tag === 'data') { assert(!data); data = bytes.subarray(start, start + count); }
    at = start + count + count % 2;
  }
  assert.equal(at, bytes.length); assert(data && rate && channels > 0 && channels <= 2);
  assert.equal(data.length % (channels * 2), 0);
  return { data, rate, channels, count: data.length / (channels * 2) };
}
async function decode(path: string, pcm: ReturnType<typeof wav>) {
  const proc = spawn(resolve(values.decoder!), ['-nostdin', '-hide_banner', '-xerror', '-err_detect', 'explode',
    '-copyts', '-i', path, '-map', '0:a:0', '-vn', '-af', 'asettb=1/sr,ashowinfo,asetpts=N',
    '-c:a', 'pcm_s16le', '-f', 's16le', 'pipe:1'], { stdio: ['ignore', 'pipe', 'pipe'] });
  const out: Buffer[] = [], log: Buffer[] = [];
  proc.stdout.on('data', b => out.push(b)); proc.stderr.on('data', b => log.push(b));
  return new Promise<any[]>((done, reject) => {
    proc.once('error', reject); proc.once('close', (code, signal) => {
      try {
        assert.equal(code, 0); assert.equal(signal, null);
        assert(Buffer.concat(out).equals(pcm.data), 'Independent native-rate stereo decode equals sealed PCM16 exactly');
        let firstSample = 0;
        const frames = [...Buffer.concat(log).toString().matchAll(
          /ashowinfo[^\n]*?\bn:(\d+)\s+pts:(-?\d+)[^\n]*?\bchannels:(\d+)[^\n]*?\brate:(\d+)\s+nb_samples:(\d+)/g,
        )].map((r, i) => {
          assert.equal(Number(r[1]), i); assert.equal(Number(r[3]), pcm.channels); assert.equal(Number(r[4]), pcm.rate);
          const f = { ptsSamples: Number(r[2]), firstSample, frameCount: Number(r[5]) };
          firstSample += f.frameCount; return f;
        });
        assert.equal(firstSample, pcm.count); done(frames);
      } catch (e) { reject(e); }
    });
  });
}
function signal(pages: any[], pcm: ReturnType<typeof wav>, frames: any[]) {
  const p = pages[0], rows = pages.flatMap(p => p.rows); assert.equal(rows.length, p.total);
  assert.equal(hash(rows), p.rowsSha256); assert.equal(p.sampleRate, pcm.rate);
  assert.equal(p.channelCount, pcm.channels); assert.equal(p.parentFrameCount, pcm.count);
  let cursor = p.selection.startSample, offset = 0;
  for (const [i, r] of rows.entries()) {
    const f = frames[r.frameIndex]; assert(f); assert.equal(r.index, i); assert.equal(r.startSample, cursor);
    assert(r.startSample >= f.firstSample);
    assert.equal(r.endSample, Math.min(r.startSample + p.selection.blockSamples, f.firstSample + f.frameCount, p.selection.endSample));
    assert.equal(r.ptsStartSample, f.ptsSamples + r.startSample - f.firstSample);
    assert.equal(r.ptsEndSample, r.ptsStartSample + r.endSample - r.startSample);
    assert.equal(r.seconds, r.ptsStartSample / pcm.rate); assert.equal(r.endSeconds, r.ptsEndSample / pcm.rate);
    const squares = Array(pcm.channels).fill(0), peaks = Array(pcm.channels).fill(0);
    for (let s = r.startSample; s < r.endSample; s++) for (let c = 0; c < pcm.channels; c++) {
      const x = pcm.data.readInt16LE((s * pcm.channels + c) * 2) / 32768;
      squares[c] += x * x; peaks[c] = Math.max(peaks[c], Math.abs(x));
    }
    const n = r.endSample - r.startSample;
    assert.equal(r.rms, Math.sqrt(squares.reduce((sum, s) => sum + s, 0) / (n * pcm.channels)));
    assert.equal(r.peak, Math.max(...peaks));
    assert.deepEqual(r.channels, squares.map((s, c) => ({ rms: Math.sqrt(s / n), peak: peaks[c] })));
    assert.equal(r.aboveThreshold, r.rms >= p.selection.rmsThreshold);
    const prior = rows[i - 1], adjacency = !prior ? 'unobserved' :
      prior.ptsEndSample === r.ptsStartSample ? 'contiguous' : prior.ptsEndSample < r.ptsStartSample ? 'gap' : 'overlap';
    assert.equal(r.previous, adjacency);
    assert.equal(r.transition, !prior ? r.aboveThreshold ? 'already-above' : 'initial' :
      adjacency !== 'contiguous' ? 'discontinuous' : prior.aboveThreshold === r.aboveThreshold ? 'none' :
        r.aboveThreshold ? 'rising' : 'falling');
    cursor = r.endSample;
  }
  assert.equal(cursor, p.selection.endSample);
  for (const page of pages) {
    assert.equal(page.offset, offset); assert(page.rows.length > 0 && page.rows.length <= 16);
    assert.deepEqual(page.parent, p.parent); assert.deepEqual(page.selection, p.selection);
    assert.equal(page.pageIdentitySha256, hash({ parent: p.parent, selection: p.selection, rowsSha256: p.rowsSha256 }));
    offset += page.rows.length; assert.equal(page.nextOffset, offset < rows.length ? offset : null);
    assert.equal(page.acceptance, false); assert.equal(page.eventIdentity, 'unknown');
    assert.equal(page.semanticSynchronization, 'unverified');
  }
  return rows;
}
const summaries = [], boundarySummaries = [];
const supplied = await read(values.original!), decoderBytes = await read(values.decoder!);
const expectedRefusals = [
  'unselected-reference', 'external-account', 'wrong-parent-id', 'wrong-parent-sha', 'empty-window',
  'outside-parent', 'window-longer-than-12s', 'zero-threshold', 'noninteger-sample', 'too-many-rows', 'wrong-offset',
  'mixed-observation', 'mixed-timeline', 'signal-on-parent-view', 'missing-signal-selection', 'changed-original',
  'changed-reference-original-audio-v1/receipt.json', 'changed-reference-original-audio-v1/frames.json',
  'changed-reference-original-audio-v1/audio.wav', 'missing-seal-does-not-decode',
  'pcm-changed-during-final-source-check', 'original-changed-during-final-source-check',
  'reference-record-changed-during-final-source-check',
];
let currentPins: any;
for (const path of [values.source!, values.built!]) {
  const e = await json(path);
  assert.equal(e.passed, true); assert.deepEqual(e.errors, []);
  assert.equal(e.realProviderCalls, 0); assert.equal(e.evaluatedCaseWrites, 0);
  assert.equal(e.grantsAcceptance, false); assert.equal(e.fullGoalComplete, false);
  assert.deepEqual(e.sourceAtStart, e.sourceAtEnd);
  currentPins ||= e.sourceAtStart; assert.deepEqual(e.sourceAtStart, currentPins);
  for (const pin of e.sourceAtStart) assert.equal(sha(await read(pin.path)), pin.sha256);
  const db = await records(join(e.root, 'agent/local.sqlite'), e.owner);
  const cloud = await records(join(e.root, 'api/server.sqlite'), e.owner);
  assert.equal(db.list('reference-original-audio').length, 1);
  assert.deepEqual(db.get('reference-original-audio', e.parent.id), e.parent);
  assert.deepEqual(db.get('reference-media', e.reference.id), { ...e.reference, ownerId: e.owner });
  for (const k of ['reference-audio-timeline', 'reference-window-observation-intent', 'playtest']) assert.equal(db.list(k).length, 0);
  for (const k of ['generation', 'perception-job']) assert.equal(cloud.list(k).length, 0);
  assert.deepEqual(e.savedBefore, e.savedAfter); assert.deepEqual(e.assetsBefore, e.assetsAfter);
  assert.deepEqual(e.readPhaseExecutions, []); assert(e.effects.every((v: any) => v.method === 'GET'));
  for (const file of e.savedAfter.files) {
    const bytes = await read(file.path); assert.equal(sha(bytes), file.sha256); assert.equal(bytes.length, file.bytes);
  }
  const folder = join(e.root, 'agent/reference-media', sha(e.owner), e.reference.id);
  const parent = await json(join(folder, 'reference-original-audio-v1/receipt.json'));
  assert.deepEqual(parent, e.parent);
  const { manifestSha256, ...body } = parent; assert.equal(hash(body), manifestSha256);
  assert.equal(parent.ownerSha256, sha(e.owner)); assert.equal(parent.sourceSha256, sha(supplied));
  assert.equal(parent.sourceBytes, supplied.length); assert.equal(parent.decoderSha256, sha(decoderBytes));
  assert.equal(parent.id, hash([e.owner, e.reference.projectId, e.reference.id, e.reference.sha256, parent.version]));
  assert((await read(join(folder, 'original'))).equals(supplied));
  const bytes = await read(join(folder, 'reference-original-audio-v1/audio.wav'));
  assert.equal(sha(bytes), parent.pcmSha256); assert.equal(bytes.length, parent.pcmBytes);
  const pcm = wav(bytes), frames = await json(join(folder, 'reference-original-audio-v1/frames.json'));
  assert.equal(pcm.rate, parent.sampleRate); assert.equal(pcm.channels, parent.channels); assert.equal(pcm.count, parent.frameCount);
  assert.equal(hash(frames), parent.framesSha256); assert.equal(frames.length, parent.decodedFrameCount);
  assert.deepEqual(await decode(join(folder, 'original'), pcm), frames);
  const rows = signal(e.pages, pcm, frames), p = e.pages[0];
  assert.equal(p.parent.rawPcmSha256, parent.pcmSha256); assert.equal(p.parent.rawTimelineSha256, parent.framesSha256);
  assert.equal(p.parent.parentReceiptId, parent.id); assert.equal(p.parent.parentReceiptSha256, manifestSha256);
  assert.equal(e.wires.length, 10); assert.equal(e.gatewayWires.length, 10);
  assert.equal(db.list('tool-detail').length, 8); assert.equal(e.visible.length, 6);
  const http = db.events.filter((ev: any) => ev.kind === 'model.http_request').map(db.payload);
  assert.equal(http.length, 10);
  for (const [i, wire] of e.wires.entries()) {
    assert.equal(sha(wire.body), wire.sha256); assert.equal(sha(wire.reply), wire.replySha256);
    const gateway = e.gatewayWires[i]; assert.equal(sha(gateway.body), gateway.sha256);
    assert.equal(Buffer.byteLength(gateway.body), gateway.bytes);
    const sent = JSON.parse(wire.body), received = JSON.parse(gateway.body);
    assert.deepEqual(sent.messages, received.messages); assert.deepEqual(sent.tools, received.tools);
    assert(http.some((h: any) => h.requestBody.sha256 === gateway.sha256 && h.requestBody.bytes === gateway.bytes));
  }
  for (const v of e.visible) {
    const wire = e.wires.find((w: any) => w.sha256 === v.wireSha256); assert(wire);
    const message = JSON.parse(wire.body).messages.find((m: any) => m.role === 'tool' && m.tool_call_id === v.toolCallId);
    assert(message); assert.equal(message.content, v.text);
    const summary = message.content.split('\n').map((s: string) => { try { return JSON.parse(s); } catch {} })
      .find((p: any) => p?.version?.startsWith('reference-original-audio-'));
    assert.deepEqual(summary, v.page); assert(JSON.stringify(summary).length <= 1580);
    const detail = db.list('tool-detail').find(d => d.toolCallId === v.toolCallId); assert(detail);
    assert.equal(detail.summary, JSON.stringify(summary));
    const archive = JSON.parse(db.get('tool-payload', detail.id).text);
    const full = JSON.parse(archive.result.content[0].text);
    assert.equal(full.offset, summary.offset); assert.deepEqual(full.rows.slice(0, summary.rows.length), summary.rows);
    assert.equal(summary.contextOmittedRows, full.rows.length - summary.rows.length);
    assert.equal(summary.nextOffset, summary.offset + summary.rows.length < summary.total ? summary.offset + summary.rows.length : null);
    if (summary.version === 'reference-original-audio-signal-page-v1') {
      assert.equal(summary.pageIdentitySha256, p.pageIdentitySha256);
      assert.deepEqual(summary.rows, rows.slice(summary.offset, summary.offset + summary.rows.length));
    } else {
      assert.deepEqual(summary.parent, parent); assert.deepEqual(summary.rows, frames.slice(summary.offset, summary.offset + summary.rows.length));
    }
  }
  for (const round of ['acquire', 'read-after-restart']) {
    const pair = e.visible.filter((v: any) => v.toolCallId.startsWith(round) &&
      v.page.version === 'reference-original-audio-signal-page-v1');
    assert.equal(pair.length, 2); assert.equal(pair[0].page.offset, 0);
    assert.equal(pair[1].page.offset, pair[0].page.nextOffset);
  }
  assert.deepEqual(new Set(e.negative.map((n: any) => n.name)), new Set(expectedRefusals));
  assert(e.negative.every((n: any) => n.result.error && !n.result.rows));
  summaries.push({ runtime: e.runtime, originalSha256: sha(supplied), sampleRate: pcm.rate, channels: pcm.channels,
    parentSampleFrames: pcm.count, decodedFrames: frames.length, signalRows: rows.length, signalPages: e.pages.length,
    selection: p.selection, mainRequests: e.wires.length, visiblePages: e.visible.length,
    refusals: e.negative.length, traceEvents: db.events.length });
}
const boundary = await json(values.boundaries!);
assert.equal(boundary.passed, true); assert.equal(boundary.realProviderCalls, 0);
assert.equal(boundary.fullGoalComplete, false); assert.equal(boundary.grantsAcceptance, false);
assert.deepEqual(boundary.sourceAtStart, boundary.sourceAtEnd);
for (const pin of boundary.sourceAtStart) assert.equal(sha(await read(pin.path)), pin.sha256);
const db = await records(join(boundary.root, 'local.sqlite'), boundary.owner);
assert.equal(db.list('reference-media').length, 3); assert.equal(db.list('reference-original-audio').length, 2);
assert.equal(db.list('reference-audio-timeline').length, 0); assert.equal(db.list('reference-window-observation-intent').length, 0);
assert.equal(boundary.controls.length, 3);
for (const c of boundary.controls) {
  if (c.name === 'unsupported-rate') {
    assert.match(c.refusal.error, /格式不支持/); assert.equal(sha(await read(c.sourcePath)), c.reference.sha256);
    boundarySummaries.push({ name: c.name, refused: true }); continue;
  }
  for (const f of c.files) {
    const b = await read(f.path); assert.equal(sha(b), f.sha256); assert.equal(b.length, f.bytes);
  }
  const folder = join(boundary.root, 'reference-media', sha(boundary.owner), c.reference.id);
  const parent = await json(join(folder, 'reference-original-audio-v1/receipt.json'));
  assert.deepEqual(parent, c.parent.parent); assert.deepEqual(db.get('reference-original-audio', parent.id), parent);
  const { manifestSha256, ...body } = parent; assert.equal(hash(body), manifestSha256);
  assert.equal(parent.id, hash([boundary.owner, c.reference.projectId, c.reference.id, c.reference.sha256, parent.version]));
  assert.equal(parent.decoderSha256, sha(decoderBytes)); assert.equal(parent.ownerSha256, sha(boundary.owner));
  const source = await read(join(folder, 'original')); assert.equal(sha(source), parent.sourceSha256);
  const bytes = await read(join(folder, 'reference-original-audio-v1/audio.wav')), pcm = wav(bytes);
  const frames = await json(join(folder, 'reference-original-audio-v1/frames.json'));
  assert.equal(sha(bytes), parent.pcmSha256); assert.equal(hash(frames), parent.framesSha256);
  assert.equal(frames.length, parent.decodedFrameCount); assert.equal(pcm.count, parent.frameCount);
  assert.deepEqual(await decode(join(folder, 'original'), pcm), frames);
  const rows = signal(c.pages, pcm, frames);
  const gaps = rows.filter(r => r.previous === 'gap').length, overlaps = rows.filter(r => r.previous === 'overlap').length;
  if (c.name === 'thirty-minute') {
    assert.equal(pcm.rate, 8000); assert.equal(pcm.count, pcm.rate * 1800);
    assert.equal(c.selection.startSample, pcm.rate * 1799);
    assert(rows.every(r => r.rms === 0 && r.peak === 0));
  } else {
    assert.equal(c.name, 'gap-overlap'); assert(gaps && overlaps);
    assert(rows.filter(r => r.previous === 'gap' || r.previous === 'overlap').every(r => r.transition === 'discontinuous'));
  }
  boundarySummaries.push({ name: c.name, sampleRate: pcm.rate, channels: pcm.channels, parentSampleFrames: pcm.count,
    decodedFrames: frames.length, signalRows: rows.length, gaps, overlaps, actualDecodedContainer: true });
}
for (const entry of originals.values()) assert.equal(sha(await readFile(entry.path)), entry.sha256);
const report = { protocol: 'independent-reference-original-audio-audit-v1', passed: true,
  summaries, boundarySummaries, originals: [...originals.values()], currentPins, independentNativeDecode: true,
  independentSampleMath: true, ordinaryMainAndGatewayBound: true, paidCalls: 0,
  eventIdentity: 'unknown', semanticSynchronization: 'unverified', fullGoalComplete: false };
await writeFile(resolve(values.output!), JSON.stringify(report, null, 2) + '\n');
console.log(JSON.stringify({ passed: true, summaries, originals: originals.size, output: resolve(values.output!) }));
