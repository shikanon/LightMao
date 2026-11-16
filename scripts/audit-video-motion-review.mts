import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { spawn } from 'node:child_process';
import { readFile, writeFile } from 'node:fs/promises';
import { resolve, join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { parseArgs } from 'node:util';

// Independent, read-only records/media/HTTP audit. No production schema,
// perception client, mapper, decoder wrapper, engine driver or network action.
const { values } = parseArgs({ options: {
  evidence: { type: 'string', multiple: true }, decoder: { type: 'string' }, output: { type: 'string' },
} });
assert(values.evidence?.length && values.decoder && values.output);
const sha = (v: string | Uint8Array) => createHash('sha256').update(v).digest('hex');
const hash = (v: unknown) => sha(JSON.stringify(v));
const originals = new Map<string, { path: string; sha256: string; bytes: number }>();
async function original(path: string) {
  path = resolve(path); const bytes = await readFile(path), previous = originals.get(path);
  if (previous) assert.equal(sha(bytes), previous.sha256, path);
  else originals.set(path, { path, sha256: sha(bytes), bytes: bytes.length });
  return bytes;
}
const json = async (path: string) => JSON.parse((await original(path)).toString());
function hashed(value: any, field = 'sha256') {
  const { [field]: expected, ...body } = value; assert.equal(hash(body), expected);
}
async function records(path: string, owner: string) {
  await original(path); const db = new DatabaseSync(path, { readOnly: true });
  let rows: any[];
  try { rows = db.prepare('SELECT kind,id,data FROM records WHERE owner=? ORDER BY rowid').all(owner); }
  finally { db.close(); }
  const parsed = rows.map(r => ({ ...r, value: JSON.parse(r.data) }));
  return {
    list: (kind: string) => parsed.filter(r => r.kind === kind).map(r => r.value),
    get: (kind: string, id: string) => { const found = parsed.filter(r => r.kind === kind && r.id === id);
      assert.equal(found.length, 1, `${kind}:${id}`); return found[0].value; },
  };
}
type Box = { tag: string; start: number; end: number };
function mp4(bytes: Buffer) {
  const boxes = (start: number, end: number): Box[] => {
    const result: Box[] = [];
    for (let at = start; at < end;) {
      assert(at + 8 <= end); let size = bytes.readUInt32BE(at), header = 8;
      if (size === 1) { assert(at + 16 <= end); size = Number(bytes.readBigUInt64BE(at + 8)); header = 16; }
      if (!size) size = end - at;
      assert(Number.isSafeInteger(size) && size >= header && at + size <= end);
      result.push({ tag: bytes.toString('ascii', at + 4, at + 8), start: at + header, end: at + size }); at += size;
    }
    return result;
  };
  const one = (list: Box[], tag: string) => { const found = list.filter(b => b.tag === tag);
    assert.equal(found.length, 1, tag); return found[0]; };
  const children = (b: Box) => boxes(b.start, b.end);
  const top = boxes(0, bytes.length), track = children(one(children(one(top, 'moov')), 'trak'));
  assert(!top.some(b => b.tag === 'moof')); assert(!track.some(b => b.tag === 'edts'));
  const media = children(one(track, 'mdia'));
  assert.equal(bytes.toString('ascii', one(media, 'hdlr').start + 8, one(media, 'hdlr').start + 12), 'vide');
  const mdhd = one(media, 'mdhd'), version = bytes[mdhd.start]; assert([0, 1].includes(version));
  const scale = bytes.readUInt32BE(mdhd.start + (version ? 20 : 12));
  const duration = version ? Number(bytes.readBigUInt64BE(mdhd.start + 24)) : bytes.readUInt32BE(mdhd.start + 16);
  const table = children(one(children(one(media, 'minf')), 'stbl')); assert(!table.some(b => b.tag === 'ctts'));
  const stts = one(table, 'stts'), stsz = one(table, 'stsz'), count = bytes.readUInt32BE(stsz.start + 8);
  const entries = bytes.readUInt32BE(stts.start + 4), times: number[] = []; let ticks = 0;
  assert(entries > 0 && count >= 2 && count <= 1800);
  for (let i = 0; i < entries; i++) {
    assert(stts.start + 16 + i * 8 <= stts.end);
    const n = bytes.readUInt32BE(stts.start + 8 + i * 8), delta = bytes.readUInt32BE(stts.start + 12 + i * 8);
    assert(n > 0 && delta > 0 && times.length + n <= count);
    for (let j = 0; j < n; j++) { times.push(ticks / scale); ticks += delta; }
  }
  assert.equal(times.length, count); assert.equal(ticks, duration);
  return { times, durationSeconds: duration / scale };
}
const decoder = resolve(values.decoder!); await original(decoder);
const decodes: { path: string; times: number[]; logSha256: string }[] = [];
async function decode(path: string) {
  path = resolve(path); const found = decodes.find(d => d.path === path); if (found) return found.times;
  await original(path);
  const log = await new Promise<string>((done, reject) => {
    const child = spawn(decoder, ['-xerror', '-copyts', '-i', path, '-map', '0:v:0', '-an',
      '-vf', 'showinfo', '-vsync', '0', '-f', 'null', '-'], { stdio: ['ignore', 'ignore', 'pipe'] });
    const chunks: Buffer[] = []; let bytes = 0; const timer = setTimeout(() => child.kill('SIGKILL'), 30000);
    child.on('error', e => { clearTimeout(timer); reject(e); });
    child.stderr.on('data', (b: Buffer) => { bytes += b.length; if (bytes > 4_000_000) child.kill('SIGKILL'); else chunks.push(b); });
    child.on('close', (code, signal) => { clearTimeout(timer); const text = Buffer.concat(chunks).toString();
      if (code || signal) reject(Error(text.slice(-1000))); else done(text); });
  });
  const bases = [...log.matchAll(/config in time_base:\s*(\d+)\/(\d+)/g)];
  assert(bases.length && new Set(bases.map(b => b[1] + '/' + b[2])).size === 1);
  const unit = Number(bases[0][1]) / Number(bases[0][2]);
  const entries = [...log.matchAll(/\bn:\s*(\d+)\s+pts:\s*(-?\d+)\s+pts_time:/g)];
  entries.forEach((e, i) => assert.equal(Number(e[1]), i));
  const times = entries.map(e => Number(e[2]) * unit); assert(times.length >= 2);
  decodes.push({ path, times, logSha256: sha(log) }); return times;
}
const close = (a: number, b: number) => Math.abs(a - b) < .00002;
async function audit(path: string) {
  const e = await json(path); assert.equal(e.protocol, 'video-motion-review-native-v1');
  assert.equal(e.passed, true); assert.equal(e.paidCalls, 0); assert.equal(e.fullGoalComplete, false);
  assert.equal(e.semanticSynchronization, 'unverified'); assert.equal(e.failure, '');
  assert.deepEqual(e.sources, e.sourcesAfter);
  for (const source of e.sources) assert.equal(sha(await original(source.path)), source.sha256, source.path);
  const r = await records(join(e.root, 'local.sqlite'), e.owner), c = await records(join(e.root, 'cloud.sqlite'), e.owner);
  const intents = r.list('video-observation-intent'); assert.equal(intents.length, 2);
  const ordinary = intents.find(i => !i.videoReview), motion = intents.find(i => i.videoReview === 'motion');
  assert(ordinary && motion); assert.notEqual(ordinary.id, motion.id); assert.notEqual(ordinary.jobId, motion.jobId);
  assert.deepEqual(ordinary.window, motion.window); assert.deepEqual(ordinary.referenceWindow, motion.referenceWindow);
  assert.equal(e.modelRequests.length, 2);
  assert.equal(e.apiRequests.filter((r: any) => r.method === 'POST' && r.url === '/api/perception').length, 2);
  for (const intent of intents) {
    const job = c.get('perception-job', intent.jobId), input = c.get('perception-input', job.id).input;
    const request = c.get('perception-request', job.id), response = c.get('perception-response', job.id);
    const raw = c.get('perception-output', job.id);
    hashed(request); hashed(response); assert.equal(response.requestArchiveSha256, request.sha256);
    assert.equal(response.httpStatus, 200); assert.equal(response.finishReason, 'stop');
    assert.equal(response.transportOutcome, 'received'); assert.equal(job.status, 'completed');
    assert.equal(hash({ ...input, requestId: undefined }), intent.inputSha256);
    assert.equal(job.inputSha256, intent.inputSha256); assert.equal(sha(raw.text), job.outputSha256);
    assert.equal(response.rawOutput.sha256, job.outputSha256);
    assert.deepEqual(job.inputManifest, intent.expectedManifest);
    const packet = e.modelRequests.find((p: any) => p.sha256 === request.requestBodySha256); assert(packet);
    assert.equal(sha(packet.raw), packet.sha256); assert.equal(sha(packet.reply), packet.replySha256);
    const body = JSON.parse(packet.raw); assert.equal(body.max_tokens, 4096);
    assert.equal(JSON.parse(packet.reply).choices[0].message.content, raw.text);
    const content = body.messages[1].content, prompt = JSON.parse(content[0].text);
    assert.equal(content.filter((p: any) => p.type === 'video_url').length, 2);
    assert.equal(content.filter((p: any) => p.type === 'input_audio').length, 0);
    if (!intent.videoReview) {
      assert.equal(job.videoMotionReview, undefined); assert.equal(prompt.videoMotionReview, undefined);
      assert.equal(job.result.videoMotionReview, undefined);
    } else {
      const context = input.videoMotionReview; assert.deepEqual(context, intent.videoMotionReview);
      assert.deepEqual(prompt.videoMotionReview, context);
      assert.equal(job.videoMotionReview.contextSha256, hash(context));
      assert.equal(context.scope, 'sampled-visible-phases-only'); assert.equal(job.visualScore, undefined);
      assert.equal(context.actual.clock, e.engine === 'Godot' ? 'fixed-engine-time' : 'source-pts');
      const rawReview = JSON.parse(raw.text).videoMotionReview, canonical = job.result.videoMotionReview;
      assert.equal(canonical.decision, 'revise'); assert.equal(canonical.criteria.length, 6);
      const spans = (v: any) => [v.correspondence.actual, v.correspondence.reference,
        ...v.criteria.flatMap((i: any) => [...i.actual, ...i.reference])];
      spans(rawReview).forEach((s: any, i: number) => {
        const actual = spans(canonical)[i], clip = input.videos.find((v: any) => v.id === s.evidenceId);
        if (s.startSeconds === undefined && s.endSeconds === undefined) {
          assert.notEqual(s.visibility, 'visible'); assert.deepEqual(actual, s); return;
        }
        assert.equal(s.timeBasis, 'clip-relative'); assert.equal(actual.timeBasis, 'source-absolute');
        assert(close(actual.startSeconds, s.startSeconds + clip.offsetSeconds));
        assert(close(actual.endSeconds, s.endSeconds + clip.offsetSeconds));
        assert.equal(actual.description, s.description); assert.equal(actual.visibility, s.visibility);
      });
      const independentlyNormalized = structuredClone(rawReview);
      for (const s of spans(independentlyNormalized)) {
        if (s.startSeconds === undefined && s.endSeconds === undefined) continue;
        const clip = input.videos.find((v: any) => v.id === s.evidenceId);
        s.startSeconds += clip.offsetSeconds; s.endSeconds += clip.offsetSeconds; s.timeBasis = 'source-absolute';
      }
      assert.deepEqual(canonical, independentlyNormalized, 'all decisions, corrections and unknowns stay unchanged');
      assert.equal(canonical.criteria.find((i: any) => i.criterion === 'body').status, 'different');
      assert(canonical.criteria.find((i: any) => i.criterion === 'body').correction);
      assert.equal(canonical.criteria.find((i: any) => i.criterion === 'timing').status, 'uncertain');
      assert.equal(canonical.criteria.find((i: any) => i.criterion === 'timing').actual[0].startSeconds, undefined);
      assert(canonical.uncertainties.length);
    }
    for (const [index, clip] of input.videos.entries()) {
      const actual = clip.id === 'actual-video', play = r.get('playtest', intent.playtestId);
      const parentPath = actual ? e.engine === 'Godot'
        ? join(e.root, 'engine-jobs', sha(e.owner), play.engineJobId, 'movie', 'original.avi')
        : join(e.root, 'playtests', e.owner, play.id, intent.clipId + '.webm')
        : join(e.root, 'reference-media', sha(e.owner), intent.referenceId, 'original');
      const parent = await original(parentPath);
      if (actual && e.engine === 'Godot') {
        const moviePath = join(e.root, 'engine-jobs', sha(e.owner), play.engineJobId, 'movie');
        const receipt = await json(join(moviePath, 'receipt.json')); hashed(receipt, 'manifestSha256');
        assert.deepEqual(receipt, play.nativeMedia.movie); assert.equal(receipt.container.sha256, sha(parent));
        assert.equal(receipt.sourceSha256, intent.sourceVersion);
        assert.equal(hash(r.get('engine-input', play.engineJobId).files), intent.sourceVersion);
        assert.equal(sha(await original(join(moviePath, 'commands.json'))), receipt.commandsSha256);
      }
      const selection = actual ? intent.window : intent.referenceWindow;
      const id = hash({ version: 'continuous-video-window-v2', sourceSha256: sha(parent), decoderSha256: sha(await original(decoder)), window: selection });
      const base = join(e.root, 'video-observations', e.owner, id), saved = await json(base + '.json');
      hashed(saved, 'manifestSha256');
      assert.equal(saved.manifestSha256, actual ? intent.windowManifestSha256 : intent.referenceWindowManifestSha256);
      const bytes = await original(base + '.mp4'), table = mp4(bytes), delivered = await decode(base + '.mp4');
      assert(Buffer.from(clip.data, 'base64').equals(bytes));
      assert(Buffer.from(content.filter((p: any) => p.type === 'video_url')[index].video_url.url.split(',')[1], 'base64').equals(bytes));
      assert.equal(content.filter((p: any) => p.type === 'video_url')[index].video_url.fps, clip.fps);
      assert.deepEqual(table.times, saved.mp4.frameSeconds); assert.equal(table.durationSeconds, clip.durationSeconds);
      assert.equal(delivered.length, table.times.length); delivered.forEach((t, i) => assert(close(t, table.times[i])));
      const originalTimes = await decode(parentPath), selected = originalTimes.filter(t =>
        t >= selection.startSeconds - 1e-9 && t < selection.startSeconds + selection.durationSeconds - 1e-9);
      assert.equal(selected.length, saved.sourceFrameSeconds.length);
      selected.forEach((t, i) => assert(close(t, saved.sourceFrameSeconds[i])));
      const manifest = job.inputManifest.find((m: any) => m.id === clip.id);
      assert.equal(manifest.sha256, sha(bytes)); assert.equal(manifest.video.timelineSha256, hash(table.times));
      assert.equal(manifest.video.frameCount, table.times.length); assert.equal(manifest.video.audioCaptured, false);
      if (intent.videoReview) {
        const context = input.videoMotionReview[actual ? 'actual' : 'reference'];
        assert.equal(context.originalSha256, sha(parent)); assert.equal(context.sha256, sha(bytes));
        assert.equal(context.windowManifestSha256, saved.manifestSha256);
      }
    }
  }
  assert.equal(e.denied.length, 5);
  assert(e.denied.every((v: any) => v.result.error));
  assert(e.reads.some((v: any) => v.result.job?.status === 'unknown'));
  assert(e.reads.filter((v: any) => v.result.job?.id === motion.jobId && v.result.job.status === 'completed')
    .some((v: any) => v.summary.includes('correction Fix release pose') && v.summary.includes('timing=uncertain')));
  return { evidence: resolve(path), engine: e.engine, jobs: intents.map(i => i.jobId), refused: e.denied.length,
    mainExecution: 'not-verified', sourceIdentity: 'listed-working-tree-files-only' };
}
const results = [];
for (const path of values.evidence!) results.push(await audit(path));
await original(import.meta.filename);
for (const o of originals.values()) assert.equal(sha(await readFile(o.path)), o.sha256, o.path);
await writeFile(resolve(values.output!), JSON.stringify({ version: 'independent-video-motion-review-audit-v1',
  results, originals: [...originals.values()], decodes, unchanged: true, paidCalls: 0,
  fullGoalComplete: false, semanticSynchronization: 'unverified' }, null, 2));
console.log(JSON.stringify({ results, originalFiles: originals.size, decodes: decodes.length, unchanged: true }));
