import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { spawn } from 'node:child_process';
import { readFile, writeFile } from 'node:fs/promises';
import { join, resolve } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { parseArgs } from 'node:util';

// Independent original-byte and HTTP audit. No production signal, PCM parser,
// frame mapper, tool compactor, SDK, Agent launch or write to a case database.
const { values } = parseArgs({ options: {
  native: { type: 'string' }, browser: { type: 'string' },
  decoder: { type: 'string' }, output: { type: 'string' },
} });
assert(values.native && values.browser && values.decoder && values.output);
const sha = (v: string | Uint8Array) => createHash('sha256').update(v).digest('hex');
const hash = (v: unknown) => sha(JSON.stringify(v));
const originals = new Map<string, { path: string; bytes: number; sha256: string }>();
async function original(path: string) {
  path = resolve(path); const bytes = await readFile(path), old = originals.get(path);
  if (old) assert.equal(sha(bytes), old.sha256, path);
  else originals.set(path, { path, bytes: bytes.length, sha256: sha(bytes) });
  return bytes;
}
const json = async (path: string) => JSON.parse((await original(path)).toString());
function sealed(v: any, key: string) {
  const { [key]: expected, ...body } = v; assert.equal(hash(body), expected);
}
async function records(path: string, owner: string) {
  await original(path);
  const db = new DatabaseSync(path, { readOnly: true });
  try {
    return db.prepare('SELECT kind,id,data FROM records WHERE owner=? ORDER BY rowid').all(owner)
      .map((row: any) => ({ ...row, value: JSON.parse(row.data) }));
  } finally { db.close(); }
}
function wav(bytes: Buffer) {
  assert.equal(bytes.toString('ascii', 0, 4), 'RIFF'); assert.equal(bytes.toString('ascii', 8, 12), 'WAVE');
  assert.equal(bytes.readUInt32LE(4) + 8, bytes.length);
  let rate = 0, channels = 0, data: Buffer | undefined;
  for (let at = 12; at + 8 <= bytes.length;) {
    const count = bytes.readUInt32LE(at + 4), first = at + 8, end = first + count;
    assert(end <= bytes.length); const tag = bytes.toString('ascii', at, at + 4);
    if (tag === 'fmt ') {
      assert.equal(bytes.readUInt16LE(first), 1); assert.equal(bytes.readUInt16LE(first + 14), 16);
      rate = bytes.readUInt32LE(first + 4); channels = bytes.readUInt16LE(first + 2);
      assert.equal(bytes.readUInt16LE(first + 12), channels * 2);
    }
    if (tag === 'data') { assert(!data); data = bytes.subarray(first, end); }
    at = end + count % 2;
  }
  assert(data && rate > 0 && channels >= 1 && channels <= 2);
  assert.equal(data.length % (channels * 2), 0);
  return { data, rate, channels, frames: data.length / (channels * 2) };
}
function signalRows(pages: any[], raw: Buffer, frames: any[]) {
  const p = pages[0], pcm = wav(raw);
  const rows = pages.flatMap(page => page.rows); assert.equal(rows.length, p.total);
  assert.equal(hash(rows), p.rowsSha256); assert.equal(sha(raw), p.parent.rawPcmSha256);
  assert.equal(hash(frames), p.parent.rawTimelineSha256);
  assert.equal(p.sampleRate, pcm.rate); assert.equal(p.channelCount, pcm.channels);
  let first = 0;
  for (const f of frames) { assert.equal(f.firstSample, first); first += f.frameCount; }
  assert.equal(first, pcm.frames);
  let cursor = p.selection.startSample;
  for (const [i, row] of rows.entries()) {
    const frame = frames[row.frameIndex]; assert(frame);
    assert.equal(row.index, i); assert.equal(row.startSample, cursor);
    assert.equal(row.endSample, Math.min(row.startSample + p.selection.blockSamples,
      frame.firstSample + frame.frameCount, p.selection.endSample));
    assert.equal(row.ptsStartSample, frame.ptsSamples + row.startSample - frame.firstSample);
    assert.equal(row.ptsEndSample, row.ptsStartSample + row.endSample - row.startSample);
    assert.equal(row.seconds, row.ptsStartSample / pcm.rate);
    assert.equal(row.endSeconds, row.ptsEndSample / pcm.rate);
    const square = Array(pcm.channels).fill(0), peak = Array(pcm.channels).fill(0);
    for (let sample = row.startSample; sample < row.endSample; sample++) for (let c = 0; c < pcm.channels; c++) {
      const x = pcm.data.readInt16LE((sample * pcm.channels + c) * 2) / 32768;
      square[c] += x * x; peak[c] = Math.max(peak[c], Math.abs(x));
    }
    const count = row.endSample - row.startSample;
    assert.equal(row.rms, Math.sqrt(square.reduce((n, s) => n + s, 0) / (count * pcm.channels)));
    assert.equal(row.peak, Math.max(...peak));
    assert.deepEqual(row.channels, square.map((s, c) => ({ rms: Math.sqrt(s / count), peak: peak[c] })));
    assert.equal(row.aboveThreshold, row.rms >= p.selection.rmsThreshold);
    const prior = rows[i - 1], adjacency = !prior ? 'unobserved' :
      prior.ptsEndSample === row.ptsStartSample ? 'contiguous' :
        prior.ptsEndSample < row.ptsStartSample ? 'gap' : 'overlap';
    assert.equal(row.previous, adjacency);
    const transition = !prior ? row.aboveThreshold ? 'already-above' : 'initial' :
      adjacency !== 'contiguous' ? 'discontinuous' : prior.aboveThreshold === row.aboveThreshold
        ? 'none' : row.aboveThreshold ? 'rising' : 'falling';
    assert.equal(row.transition, transition); cursor = row.endSample;
  }
  assert.equal(cursor, p.selection.endSample);
  let offset = 0;
  for (const page of pages) {
    assert.equal(page.offset, offset); assert(page.rows.length > 0 && page.rows.length <= 32);
    assert.deepEqual(page.parent, p.parent); assert.deepEqual(page.selection, p.selection);
    assert.equal(page.pageIdentitySha256, hash({ parent: page.parent, selection: page.selection, rowsSha256: p.rowsSha256 }));
    assert.equal(page.rowsSha256, p.rowsSha256); offset += page.rows.length;
    assert.equal(page.nextOffset, offset < p.total ? offset : null);
    assert.equal(page.acceptance, false); assert.equal(page.eventIdentity, 'unknown');
    assert.equal(page.semanticSynchronization, 'unverified');
  }
  return { rows: rows.length, pages: pages.length, sampleRate: pcm.rate, channelCount: pcm.channels,
    parentFrameCount: pcm.frames, risingBlocks: rows.filter(r => r.transition === 'rising').length,
    peak: Math.max(...rows.map(r => r.peak)) };
}
function nativeFrames(avi: Buffer, raw: Buffer) {
  const pcm = wav(raw);
  assert.equal(avi.toString('ascii', 0, 4), 'RIFF'); assert.equal(avi.toString('ascii', 8, 12), 'AVI ');
  const chunks: { tag: string; data: Buffer }[] = [], headers: Buffer[] = [];
  const walk = (start: number, end: number, movie: boolean) => {
    for (let at = start; at + 8 <= end;) {
      const count = avi.readUInt32LE(at + 4), first = at + 8, next = first + count;
      assert(next <= end); const tag = avi.toString('ascii', at, at + 4);
      if (tag === 'LIST') {
        assert(count >= 4); const kind = avi.toString('ascii', first, first + 4);
        walk(first + 4, next, movie || kind === 'movi');
      } else if (movie) chunks.push({ tag, data: avi.subarray(first, next) });
      else if (tag === 'strh') headers.push(avi.subarray(first, next));
      at = next + count % 2;
    }
  };
  walk(12, avi.length, false);
  const video = headers.find(b => b.toString('ascii', 0, 4) === 'vids')!;
  const audio = headers.find(b => b.toString('ascii', 0, 4) === 'auds')!;
  assert(video && audio); assert.equal(video.readUInt32LE(20), 1); assert.equal(video.readUInt32LE(24), 60);
  assert.equal(audio.readUInt32LE(20), pcm.channels * 2);
  assert.equal(audio.readUInt32LE(24), pcm.rate * pcm.channels * 2);
  const frames: any[] = []; let firstSample = 0;
  for (let i = 0; i < chunks.length; i += 2) {
    assert.equal(chunks[i].tag, '00db'); assert.equal(chunks[i + 1].tag, '01wb');
    const sound = chunks[i + 1].data, frameCount = sound.length / (pcm.channels * 2);
    assert.equal(firstSample * 60, frames.length * pcm.rate);
    assert(sound.equals(pcm.data.subarray(firstSample * pcm.channels * 2, (firstSample + frameCount) * pcm.channels * 2)));
    frames.push({ ptsSamples: firstSample, firstSample, frameCount }); firstSample += frameCount;
  }
  assert.equal(firstSample, pcm.frames); return frames;
}
async function browserFrames(path: string, raw: Buffer, decoder: string) {
  const pcm = wav(raw);
  return new Promise<any[]>((done, reject) => {
    const child = spawn(decoder, ['-xerror', '-copyts', '-i', path, '-map', '0:a:0', '-vn',
      '-af', 'asettb=1/sr,ashowinfo', '-c:a', 'pcm_s16le', '-f', 's16le', 'pipe:1'],
    { stdio: ['ignore', 'pipe', 'pipe'] });
    const out: Buffer[] = [], log: Buffer[] = []; let bytes = 0;
    const timer = setTimeout(() => child.kill('SIGKILL'), 30000);
    const add = (to: Buffer[], b: Buffer) => { bytes += b.length;
      if (bytes > 8 * 1024 * 1024) child.kill('SIGKILL'); else to.push(b); };
    child.stdout.on('data', b => add(out, b)); child.stderr.on('data', b => add(log, b));
    child.on('error', e => { clearTimeout(timer); reject(e); });
    child.on('close', (code, signal) => {
      clearTimeout(timer);
      try {
        assert(!code && !signal, Buffer.concat(log).toString().slice(-1200));
        assert(Buffer.concat(out).equals(pcm.data), 'Original WebM decodes to exact sealed PCM samples');
        let firstSample = 0;
        const frames = [...Buffer.concat(log).toString().matchAll(
          /ashowinfo[^\n]*?\bn:(\d+)\s+pts:(-?\d+)[^\n]*?\bchannels:(\d+)[^\n]*?\brate:(\d+)\s+nb_samples:(\d+)/g,
        )].map((r, i) => {
          assert.equal(Number(r[1]), i); assert.equal(Number(r[3]), pcm.channels); assert.equal(Number(r[4]), pcm.rate);
          const frame = { ptsSamples: Number(r[2]), firstSample, frameCount: Number(r[5]) };
          firstSample += frame.frameCount; return frame;
        });
        assert.equal(firstSample, pcm.frames); done(frames);
      } catch (e) { reject(e); }
    });
  });
}
const native = await json(values.native!), browser = await json(values.browser!);
assert(native.passed && browser.passed); assert.equal(native.paidCalls, 0); assert.equal(browser.paidCalls, 0);
for (const e of [native, browser]) {
  assert.equal(e.fullGoalComplete, false); assert.equal(e.semanticSynchronization, 'unverified');
  for (const pin of e.sources) assert.equal(sha(await original(pin.path)), pin.sha256);
}
assert.deepEqual(native.sources, browser.sources);
const nr = await records(join(native.root, 'local.sqlite'), native.owner);
const nativePlay = nr.filter(r => r.kind === 'playtest'); assert.equal(nativePlay.length, 1);
assert.equal(nativePlay[0].value.inputActions, 1);
assert.equal(nativePlay[0].value.engineJobId, native.played.engineJobId);
const ndir = join(native.root, 'engine-jobs', sha(native.owner), native.played.engineJobId, 'movie');
const receipt = await json(join(ndir, 'receipt.json')); sealed(receipt, 'manifestSha256');
const avi = await original(join(ndir, 'original.avi')), nraw = await original(join(ndir, 'mix.wav'));
assert.equal(sha(avi), receipt.container.sha256); assert.equal(sha(nraw), receipt.pcm.sha256);
assert.equal(native.pages[0].parent.parentManifestSha256, receipt.manifestSha256);
const nativeSummary = signalRows(native.pages, nraw, nativeFrames(avi, nraw));
assert.equal(nativeSummary.channelCount, 2);
assert(native.pages.flatMap((p: any) => p.rows).some((r: any) => r.channels.every((c: any) => c.rms > .05)));
assert.deepEqual(new Set(native.refusals), new Set([
  'foreign-owner', 'wrong-parent', 'empty-window', 'outside-window', 'too-many-rows', 'mixed-observation', 'source-changed',
]));
const br = await records(join(browser.root, 'agent', 'local.sqlite'), browser.owner);
const plays = br.filter(r => r.kind === 'playtest'); assert.equal(plays.length, 1);
const play = plays[0].value; assert.equal(play.inputActions, 1); assert.deepEqual(play, browser.played);
const video = play.videoCapture.samples[0], audio = video.audio;
sealed(video, 'manifestSha256');
const bdir = join(browser.root, 'agent', 'playtests', browser.owner, play.id);
assert.deepEqual(await json(join(bdir, video.id + '.json')), video);
const webmPath = join(bdir, video.id + '.webm'), webm = await original(webmPath);
assert.equal(sha(webm), video.webm.sha256);
const braw = await original(join(bdir, video.id + '.audio-source.wav'));
const decoder = resolve(values.decoder!), decoderBytes = await original(decoder);
assert.equal(sha(decoderBytes), video.decoderSha256);
const frames = await browserFrames(webmPath, braw, decoder); assert.deepEqual(frames, audio.frames);
const browserSummary = signalRows(browser.pages, braw, frames);
const details = br.filter(r => r.kind === 'tool-detail' && r.value.runId === browser.run.id).map(r => r.value);
assert.equal(details.length, 5); assert(details.every(d => d.state === 'completed' && !d.isError));
assert.equal(br.filter(r => /observation-intent/u.test(r.kind)).length, 0);
assert.equal(browser.requests.length, 6); assert.equal(browser.gateway.length, 6);
assert.equal(browser.visiblePages.length, 2);
const requests = [];
for (const [i, req] of browser.requests.entries()) {
  const bytes = await original(join(browser.root, 'request-' + (i + 1) + '.json'));
  assert.equal(bytes.toString(), req.body); assert.equal(sha(bytes), req.sha256);
  const wire = JSON.parse(req.body), received = browser.gateway[i];
  assert.equal(sha(received.body), received.sha256);
  const gw = JSON.parse(received.body);
  assert.deepEqual(gw.messages, wire.messages); assert.deepEqual(gw.tools, wire.tools);
  if (i === 1) {
    const declaration = wire.tools.find((t: any) => t.function.name === 'inspect_playtest_capture').function;
    for (const key of ['startSample', 'endSample', 'blockSamples', 'rmsThreshold'])
      assert(declaration.parameters.properties.audioSignal.properties[key]);
    assert(declaration.description.includes('rising means threshold crossing'));
  }
  if (i >= 4) {
    const tool = wire.messages.find((m: any) => m.role === 'tool' && m.tool_call_id === 'signal-main-' + i);
    assert(tool); const summary = JSON.parse(tool.content.split('\n')[1]);
    assert.deepEqual(summary, browser.visiblePages[i - 4]);
    assert(summary.rows.length > 0 && summary.contextOmittedRows > 0);
    assert.equal(summary.nextOffset, summary.offset + summary.rows.length);
    assert.equal(summary.acceptance, false);
    assert.deepEqual(summary.rows, browser.pages.flatMap((p: any) => p.rows).slice(summary.offset,
      summary.offset + summary.rows.length));
    if (i === 5) assert.equal(summary.offset, browser.visiblePages[0].nextOffset);
  }
  requests.push({ index: i + 1, upstreamSha256: req.sha256, gatewaySha256: received.sha256 });
}
for (const label of ['foreign-owner', 'mixed-event', 'wrong-threshold', 'fractional-sample',
  'changed-parent.webm', 'changed-parent.audio-source.wav', 'no-joint-parent',
  'source-changed-during-read', 'source-changed']) {
  const r = browser.refusals.filter((r: any) => r.label === label); assert.equal(r.length, 1, label);
  assert.equal(r[0].output.details.failed, true);
}
assert.equal(browser.timelineControls.length, 2);
for (const control of browser.timelineControls) {
  assert.equal(control.page.rows[1].previous, control.label);
  assert.equal(control.page.rows[1].transition, 'discontinuous');
  assert.equal(control.page.rows[2].previous, 'contiguous');
  assert.equal(control.page.parent.rawPcmSha256, sha(braw));
}
// Recheck every original after all reads/decoding. Report writes are local only.
for (const entry of originals.values()) assert.equal(sha(await readFile(entry.path)), entry.sha256);
const report = { protocol: 'independent-original-audio-signal-audit-v1', nativeSummary, browserSummary,
  requests, refusalCount: native.refusals.length + browser.refusals.length,
  syntheticTimelineControlCount: browser.timelineControls.length, originals: [...originals.values()],
  independentBrowserDecode: true, actualInputPerRecording: 1, paidCalls: 0,
  eventIdentity: 'unknown', semanticSynchronization: 'unverified', fullGoalComplete: false, passed: true };
await writeFile(resolve(values.output!), JSON.stringify(report, null, 2));
console.log(JSON.stringify({ passed: true, nativeSummary, browserSummary, originals: originals.size,
  requests: requests.length, output: resolve(values.output!) }));
