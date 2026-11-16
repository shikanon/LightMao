import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { spawn } from 'node:child_process';
import { readFile, writeFile } from 'node:fs/promises';
import { join, resolve } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { parseArgs } from 'node:util';

// Independent read-only auditor: no production mapper, Store, decoder wrapper,
// perception client, input driver or task submitter. Never opens a network port.
const { values } = parseArgs({ options: {
  main: { type: 'string' }, direct: { type: 'string', multiple: true },
  historical: { type: 'string' }, decoder: { type: 'string' }, output: { type: 'string' },
} });
assert(values.main && values.direct?.length === 2 && values.historical && values.decoder && values.output);
const sha = (v: string | Uint8Array) => createHash('sha256').update(v).digest('hex');
const digest = (v: unknown) => sha(JSON.stringify(v));
const originals = new Map<string, { path: string; sha256: string; bytes: number }>();
async function original(path: string) {
  const absolute = resolve(path), b = await readFile(absolute), prior = originals.get(absolute);
  if (prior) assert.equal(sha(b), prior.sha256, absolute);
  else originals.set(absolute, { path: absolute, sha256: sha(b), bytes: b.length });
  return b;
}
const json = async (path: string) => JSON.parse((await original(path)).toString());
function hashed(v: any, field = 'sha256') {
  const { [field]: expected, ...body } = v; assert.equal(digest(body), expected);
}
async function database(path: string, owner?: string) {
  await original(path);
  const d = new DatabaseSync(path, { readOnly: true });
  d.exec('BEGIN');
  let rows: { kind: string; id: string; owner: string; data: string }[];
  try { rows = d.prepare('SELECT kind,id,owner,data FROM records ORDER BY rowid').all() as typeof rows; }
  finally { d.exec('ROLLBACK'); d.close(); }
  const all = rows.map(r => ({ ...r, value: JSON.parse(r.data) }));
  return {
    list: (kind: string) => all.filter(r => r.kind === kind && (!owner || r.owner === owner)).map(r => r.value),
    get: (kind: string, id: string) => {
      const found = all.filter(r => r.kind === kind && r.id === id && (!owner || r.owner === owner));
      assert.equal(found.length, 1, `${kind}:${id}`); return found[0].value;
    },
  };
}
type Records = Awaited<ReturnType<typeof database>>;
function trace(r: Records) {
  const events = r.list('trace-event');
  const payload = (e: any) => {
    const p = r.get('trace-payload', e.payloadRef);
    assert.equal(sha(p.text), p.sha256); assert.equal(p.sha256, e.payloadSha256); return JSON.parse(p.text);
  };
  let count = 0;
  for (const head of r.list('trace-head')) {
    const chain = events.filter(e => e.traceId === head.id).sort((a, b) => a.sequence - b.sequence);
    let previous = '';
    for (const [i, e] of chain.entries()) {
      hashed(e, 'hash'); assert.equal(e.sequence, i + 1); assert.equal(e.previousHash, previous);
      previous = e.hash; count++; if (e.payloadRef) payload(e);
    }
    assert.equal(head.sequence, chain.length); assert.equal(head.lastHash, previous);
  }
  assert.equal(count, events.length);
  const archives = r.list('tool-detail').map(d => {
    const p = r.get('tool-payload', d.id); assert.equal(sha(p.text), d.sha256);
    assert.equal(events.filter(e => e.kind === 'tool.finished' && e.toolDetailRef === d.id).length, 1);
    return { detail: d, value: JSON.parse(p.text) };
  });
  return { events, payload, archives };
}
const decoder = resolve(values.decoder); await original(decoder);
const decoded = new Map<string, number[]>();
const decodeProofs: any[] = [];
async function decode(path: string) {
  const absolute = resolve(path); if (decoded.has(absolute)) return decoded.get(absolute)!;
  await original(absolute);
  const args = ['-xerror', '-copyts', '-i', absolute, '-map', '0:v:0', '-an',
    '-vf', 'showinfo', '-vsync', '0', '-f', 'null', '-'];
  const log = await new Promise<string>((done, reject) => {
    const child = spawn(decoder, args, { stdio: ['ignore', 'ignore', 'pipe'] }), chunks: Buffer[] = [];
    let size = 0;
    const timer = setTimeout(() => child.kill('SIGKILL'), 60000);
    child.on('error', e => { clearTimeout(timer); reject(e); });
    child.stderr.on('data', (b: Buffer) => { size += b.length;
      if (size > 4_000_000) child.kill('SIGKILL'); else chunks.push(b); });
    child.on('close', (code, signal) => { clearTimeout(timer);
      const log = Buffer.concat(chunks).toString();
      if (code || signal) reject(Error(log.slice(-2000))); else done(log);
    });
  });
  const bases = [...log.matchAll(/config in time_base:\s*(\d+)\/(\d+)/g)];
  assert(bases.length && new Set(bases.map(m => m[1] + '/' + m[2])).size === 1);
  const unit = Number(bases[0][1]) / Number(bases[0][2]);
  const entries = [...log.matchAll(/\bn:\s*(\d+)\s+pts:\s*(-?\d+)\s+pts_time:/g)];
  entries.forEach((m, i) => assert.equal(Number(m[1]), i));
  const times = entries.map(m => Number(m[2]) * unit); assert(times.length >= 2);
  assert(times.every((t, i) => t >= 0 && (!i || t > times[i - 1])));
  decodeProofs.push({ path: absolute, args, logSha256: sha(log), times });
  decoded.set(absolute, times); return times;
}
// Independently inspect timing tables as well as decode them. No B frames or
// edits are permitted in these saved sandbox clips.
function mp4Times(b: Buffer) {
  type Box = { tag: string; start: number; end: number };
  const boxes = (start: number, end: number): Box[] => {
    const result: Box[] = []; let at = start;
    while (at < end) {
      assert(at + 8 <= end); let n = b.readUInt32BE(at), header = 8;
      if (n === 1) { assert(at + 16 <= end); n = Number(b.readBigUInt64BE(at + 8)); header = 16; }
      if (!n) n = end - at;
      assert(Number.isSafeInteger(n) && n >= header && at + n <= end);
      result.push({ tag: b.toString('ascii', at + 4, at + 8), start: at + header, end: at + n }); at += n;
    }
    return result;
  };
  const one = (list: Box[], tag: string) => { const matches = list.filter(x => x.tag === tag);
    assert.equal(matches.length, 1); return matches[0]; };
  const children = (x: Box) => boxes(x.start, x.end), top = boxes(0, b.length);
  const track = children(one(children(one(top, 'moov')), 'trak')); assert(!track.some(x => x.tag === 'edts'));
  const media = children(one(track, 'mdia')), mdhd = one(media, 'mdhd'), version = b[mdhd.start];
  assert([0, 1].includes(version));
  const scale = b.readUInt32BE(mdhd.start + (version ? 20 : 12));
  const duration = version ? Number(b.readBigUInt64BE(mdhd.start + 24)) : b.readUInt32BE(mdhd.start + 16);
  const table = children(one(children(one(media, 'minf')), 'stbl')); assert(!table.some(x => x.tag === 'ctts'));
  const stts = one(table, 'stts'), stsz = one(table, 'stsz'), count = b.readUInt32BE(stsz.start + 8);
  const groups = b.readUInt32BE(stts.start + 4); assert(groups > 0 && groups <= count && count <= 1800);
  const pts: number[] = []; let ticks = 0;
  for (let i = 0; i < groups; i++) {
    assert(stts.start + 16 + i * 8 <= stts.end);
    const samples = b.readUInt32BE(stts.start + 8 + i * 8), delta = b.readUInt32BE(stts.start + 12 + i * 8);
    assert(samples > 0 && delta > 0 && pts.length + samples <= count);
    for (let j = 0; j < samples; j++) { pts.push(ticks / scale); ticks += delta; }
  }
  assert.equal(pts.length, count); assert.equal(ticks, duration);
  return { pts, duration: duration / scale };
}
function aviVideo(b: Buffer) {
  assert.equal(b.toString('ascii', 0, 4), 'RIFF'); assert.equal(b.toString('ascii', 8, 12), 'AVI ');
  let unit = 0, count = 0, indexed = false;
  const chunks: { tag: string; relative: number; offset: number; bytes: number }[] = [];
  const headers = (start: number, end: number) => {
    for (let at = start; at < end;) {
      const n = b.readUInt32LE(at + 4), finish = at + 8 + n; assert(finish <= end);
      const tag = b.toString('ascii', at, at + 4);
      if (tag === 'LIST') headers(at + 12, finish);
      if (tag === 'strh' && b.toString('ascii', at + 8, at + 16) === 'vidsMJPG') {
        assert(!unit); unit = b.readUInt32LE(at + 28) / b.readUInt32LE(at + 32); count = b.readUInt32LE(at + 40);
      }
      at = finish + n % 2;
    }
  };
  for (let at = 12; at < b.length;) {
    const tag = b.toString('ascii', at, at + 4), n = b.readUInt32LE(at + 4), end = at + 8 + n;
    assert(end <= b.length);
    if (tag === 'LIST' && b.toString('ascii', at + 8, at + 12) === 'hdrl') headers(at + 12, end);
    if (tag === 'LIST' && b.toString('ascii', at + 8, at + 12) === 'movi') {
      for (let q = at + 12; q < end;) {
        const bytes = b.readUInt32LE(q + 4), kind = b.toString('ascii', q, q + 4);
        assert(['00db', '01wb'].includes(kind) && q + 8 + bytes <= end);
        chunks.push({ tag: kind, relative: q - at - 8, offset: q + 8, bytes }); q += 8 + bytes + bytes % 2;
      }
    }
    if (tag === 'idx1') {
      assert(!indexed && end === b.length); indexed = true; assert.equal(n, chunks.length * 16);
      chunks.forEach((c, i) => {
        const q = at + 8 + i * 16; assert.equal(b.toString('ascii', q, q + 4), c.tag);
        assert.equal(b.readUInt32LE(q + 8), c.relative); assert.equal(b.readUInt32LE(q + 12), c.bytes + c.bytes % 2);
      });
    }
    at = end + n % 2;
  }
  assert(indexed && unit > 0); const pictures = chunks.filter(c => c.tag === '00db');
  assert.equal(pictures.length, count);
  return pictures.map((c, i) => {
    const jpeg = b.subarray(c.offset, c.offset + c.bytes);
    assert.equal(jpeg.subarray(0, 3).toString('hex'), 'ffd8ff'); assert.equal(jpeg.subarray(-2).toString('hex'), 'ffd9');
    return { frameIndex: i, seconds: i * unit, video: { dataOffset: c.offset, bytes: c.bytes, sha256: sha(jpeg) } };
  });
}
const same = (a: number, b: number, epsilon = 1e-9) => Math.abs(a - b) < epsilon;
async function window(base: string, owner: string, sourcePath: string, selection: any, expectedSha: string) {
  const source = await original(sourcePath), decoderSha256 = sha(await original(decoder));
  const id = digest({ version: 'continuous-video-window-v2', sourceSha256: sha(source), decoderSha256, window: selection });
  const path = join(base, 'video-observations', owner, id);
  const saved = await json(path + '.json'); hashed(saved, 'manifestSha256');
  assert.equal(saved.manifestSha256, expectedSha); assert.equal(saved.sourceSha256, sha(source));
  const b = await original(path + '.mp4'); assert.equal(sha(b), saved.mp4.sha256); assert.equal(b.length, saved.mp4.bytes);
  const tables = mp4Times(b), times = await decode(path + '.mp4'), parents = await decode(sourcePath);
  assert.deepEqual(tables.pts, saved.mp4.frameSeconds); assert.equal(tables.duration, saved.mp4.durationSeconds);
  assert.equal(times.length, tables.pts.length);
  times.forEach((t, i) => assert(same(t, tables.pts[i], .00002)));
  const selected = parents.filter(t => t >= selection.startSeconds - 1e-9 &&
    t < selection.startSeconds + selection.durationSeconds - 1e-9);
  assert.equal(selected.length, saved.sourceFrameSeconds.length);
  selected.forEach((t, i) => {
    assert(same(t, saved.sourceFrameSeconds[i], .00002));
    assert(same(t, saved.offsetSeconds + tables.pts[i], .00002));
  });
  assert.equal(saved.audioAnalyzed, false); assert.equal(saved.acceptance, false);
  return { saved, bytes: b, parents, source };
}
type Window = Awaited<ReturnType<typeof window>>;
function verifyPage(p: any, job: any, intent: any, w: Window, native?: ReturnType<typeof aviVideo>) {
  assert.equal(p.version, 'video-observation-times-v1'); assert.equal(p.jobId, job.id);
  assert.equal(p.inputSha256, job.inputSha256); assert.equal(p.outputSha256, job.outputSha256);
  assert.equal(p.intentId, intent.id); assert.equal(p.windowManifestSha256, w.saved.manifestSha256);
  assert.equal(p.mp4Sha256, sha(w.bytes)); assert.equal(p.sourceSha256, sha(w.source));
  assert.equal(p.modelTimingAccuracy, 'unknown'); assert.equal(p.semanticSynchronization, 'unverified');
  assert.equal(p.acceptance, false); assert.deepEqual(p.unknowns, job.result.unknowns);
  const obs = job.result.observations[p.observationIndex], expected: any[] = [];
  assert.deepEqual(p.observation, obs); assert.equal(p.observationSha256, digest(obs));
  assert.deepEqual(p.normalizationNotes, job.normalizationNotes ?? []);
  const start = obs.startSeconds ?? obs.endSeconds, end = obs.endSeconds ?? obs.startSeconds;
  const point = obs.startSeconds === undefined || obs.endSeconds === undefined || start === end;
  if (start !== undefined) {
    assert.equal(obs.timeBasis, 'source-absolute');
    w.saved.mp4.frameSeconds.forEach((time: number, i: number) => {
      const absolute = w.saved.offsetSeconds + time;
      if (point ? !same(absolute, start) : (absolute < start && !same(absolute, start)) ||
        absolute > end || same(absolute, end)) return;
      const sourceSeconds = w.saved.sourceFrameSeconds[i];
      const sourceFrameIndex = w.parents.findIndex(t => same(t, sourceSeconds, .00002)); assert(sourceFrameIndex >= 0);
      const frame = native?.[sourceFrameIndex]; if (frame) assert(same(frame.seconds, sourceSeconds));
      expected.push({ index: expected.length, deliveredFrameIndex: i, deliveredSeconds: time, sourceSeconds,
        ...(i + 1 < w.saved.sourceFrameSeconds.length ? {
          sourceGapAfterSeconds: w.saved.sourceFrameSeconds[i + 1] - sourceSeconds } : {}),
        ...(p.evidenceId === 'actual-video' ? { sourceFrameIndex, ...(frame ? { nativeFrame: frame.video } : {}) } : {}) });
    });
  }
  assert.equal(p.total, expected.length); assert.deepEqual(p.rows, expected.slice(p.offset, p.offset + p.rows.length));
  assert.equal(p.nextOffset, p.offset + p.rows.length < expected.length ? p.offset + p.rows.length : null);
  if (!expected.length) {
    assert.equal(p.status, 'unmapped');
    if (start === undefined) assert.equal(p.reason, 'observation-without-time');
    else if (point && same(start, w.saved.offsetSeconds + w.saved.mp4.durationSeconds))
      assert.equal(p.reason, 'point-at-exclusive-window-end');
    else assert.equal(p.reason, 'no-frame-pts-at-point');
  } else {
    assert.equal(p.status, 'mapped');
    assert.deepEqual(p.timing, { kind: point ? 'point' : 'interval', startSeconds: start, endSeconds: end });
  }
}
function normalize(job: any, output: any) {
  const raw = JSON.parse(output.text); assert.equal(raw.summary, job.result.summary);
  assert.deepEqual(raw.unknowns, job.result.unknowns); assert.equal(raw.observations.length, job.result.observations.length);
  raw.observations.forEach((o: any, i: number) => {
    const clip = job.inputManifest.find((c: any) => c.id === o.evidenceId); assert(clip);
    const canonical = { ...o };
    if (o.timeBasis === 'clip-relative') canonical.timeBasis = 'source-absolute';
    if (o.startSeconds !== undefined || o.endSeconds !== undefined) {
      assert.equal(o.timeBasis, 'clip-relative');
      for (const key of ['startSeconds', 'endSeconds']) if (o[key] !== undefined)
        canonical[key] = Math.round((o[key] + clip.seconds) * 1e6) / 1e6;
    }
    assert.deepEqual(canonical, job.result.observations[i]);
  });
}
async function jobs(base: string, owner: string, r: Records, c: Records, captured?: any[]) {
  const result = new Map<string, { job: any; intent: any; windows: Map<string, Window>; native?: ReturnType<typeof aviVideo> }>();
  const intents = r.list('video-observation-intent');
  for (const intent of intents) {
    const job = c.get('perception-job', intent.jobId); assert.equal(job.status, 'completed');
    for (const key of ['projectId', 'sessionId', 'runId', 'requestId', 'sourceVersion', 'referenceVersion', 'inputSha256'])
      assert.equal(job[key], intent[key]);
    assert.deepEqual(job.inputManifest, intent.expectedManifest);
    const input = c.get('perception-input', job.id).input, request = c.get('perception-request', job.id);
    const response = c.get('perception-response', job.id), output = c.get('perception-output', job.id);
    hashed(request); hashed(response); assert.equal(digest({ ...input, requestId: undefined }), job.inputSha256);
    assert.equal(response.requestArchiveSha256, request.sha256); assert.equal(response.transportOutcome, 'received');
    assert.equal(response.httpStatus, 200); assert.equal(sha(output.text), job.outputSha256);
    assert.equal(response.rawOutput.sha256, job.outputSha256); normalize(job, output);
    const windows = new Map<string, Window>(); let native: ReturnType<typeof aviVideo> | undefined;
    for (const clip of input.videos) {
      const actual = clip.id === 'actual-video'; let sourcePath: string;
      if (actual) {
        const play = r.get('playtest', intent.playtestId); assert.equal(play.sourceSha256, intent.sourceVersion);
        assert.equal(play.sessionId, intent.sessionId);
        sourcePath = play.engineJobId ? join(base, 'engine-jobs', sha(owner), play.engineJobId, 'movie', 'original.avi')
          : join(base, 'playtests', owner, play.id, intent.clipId + '.webm');
        if (play.engineJobId) {
          const receipt = await json(join(base, 'engine-jobs', sha(owner), play.engineJobId, 'movie', 'receipt.json'));
          hashed(receipt, 'manifestSha256'); assert.deepEqual(receipt, play.nativeMedia.movie);
          const originalBytes = await original(sourcePath); assert.equal(sha(originalBytes), receipt.container.sha256);
          native = aviVideo(originalBytes); assert.equal(native.length, receipt.video.frameCount);
          native.forEach((f, i) => assert(same(f.seconds, receipt.video.frameSeconds[i])));
          const inputRecord = r.get('engine-input', play.engineJobId); assert.equal(digest(inputRecord.files), play.sourceSha256);
          const commands = await original(join(base, 'engine-jobs', sha(owner), play.engineJobId, 'movie', 'commands.json'));
          assert.equal(sha(commands), receipt.commandsSha256);
        }
      } else {
        const ref = r.get('reference-media', intent.referenceId);
        sourcePath = join(base, 'reference-media', sha(owner), ref.id, 'original');
        assert.equal(sha(await original(sourcePath)), ref.sha256);
      }
      const w = await window(base, owner, sourcePath, actual || intent.mode === 'reference' ? intent.window : intent.referenceWindow,
        actual || intent.mode === 'reference' ? intent.windowManifestSha256 : intent.referenceWindowManifestSha256);
      assert(Buffer.from(clip.data, 'base64').equals(w.bytes)); windows.set(clip.id, w);
      const manifest = job.inputManifest.find((m: any) => m.id === clip.id);
      assert.equal(manifest.sha256, sha(w.bytes)); assert.equal(manifest.video.timelineSha256, digest(w.saved.mp4.frameSeconds));
      assert.equal(clip.offsetSeconds, w.saved.offsetSeconds); assert.equal(clip.durationSeconds, w.saved.mp4.durationSeconds);
      if (actual) assert.equal(sha(w.source), intent.originalSha256);
    }
    if (captured) {
      const sent = captured.filter(v => v.sha256 === request.requestBodySha256); assert.equal(sent.length, 1);
      const raw = sent[0].body ?? sent[0].raw, body = JSON.parse(raw), reply = JSON.parse(sent[0].reply);
      assert.equal(sha(raw), request.requestBodySha256); assert.equal(Buffer.byteLength(raw), request.requestBodyBytes);
      assert.equal(reply.choices[0].message.content, output.text);
      const video = body.messages[1].content.filter((p: any) => p.type === 'video_url');
      assert.equal(video.length, input.videos.length);
      video.forEach((p: any, i: number) => assert.equal(p.video_url.url,
        'data:video/mp4;base64,' + input.videos[i].data));
    } else {
      // Historical raw wire is not supplied. Rebuild its exact archived shape
      // from original input and original system text, then compare wire SHA.
      const content: any[] = [{ type: 'text', text: JSON.stringify({ question: input.question,
        evidence: job.inputManifest.map(({ sha256: _, bytes: __, ...m }: any) => m) }) }];
      for (const video of input.videos) content.push({ type: 'text',
        text: `证据 ${video.id}，原始起点 ${video.offsetSeconds} 秒，片段时长 ${video.durationSeconds} 秒。仅视频画面，无声音。` },
      { type: 'video_url', video_url: { url: `data:${video.mime};base64,${video.data}`, fps: video.fps } });
      const body = { model: job.model, messages: [{ role: 'system', content: request.systemPrompt }, { role: 'user', content }],
        stream: false, temperature: 0, max_tokens: 4096, thinking: { type: 'disabled' }, response_format: { type: 'json_object' } };
      assert.equal(digest(body), request.requestBodySha256);
      assert.equal(Buffer.byteLength(JSON.stringify(body)), request.requestBodyBytes);
    }
    result.set(job.id, { job, intent, windows, native });
  }
  return result;
}
async function audit(path: string, main: boolean) {
  const e = await json(path); assert.equal(e.passed, true); assert.equal(e.paidCalls, 0);
  assert.equal(e.protocol, main ? 'video-observation-times-main-v1' : 'video-observation-times-native-v1');
  assert.deepEqual(e.sourcesAfter, e.sources);
  for (const s of e.sources) assert.equal(sha(await original(s.path)), s.sha256);
  const base = main ? join(e.root, 'agent') : e.root;
  const r = await database(join(base, 'local.sqlite'), e.owner);
  const c = await database(join(e.root, main ? 'api/server.sqlite' : 'cloud.sqlite'), e.owner);
  const t = trace(r), j = await jobs(base, e.owner, r, c, main ? e.perceptions : e.modelRequests);
  assert.equal(j.size, 2); assert.equal(c.list('perception-job').length, 2);
  assert.equal(r.list('playtest').length, 1); assert.deepEqual(r.list('subagent-task'), []); assert.deepEqual(c.list('generation'), []);
  const pages = main ? t.archives.flatMap(a => {
    if (!a.value.arguments.videoObservation) return [];
    assert.equal(a.detail.isError, false);
    return [{ args: a.value.arguments, result: JSON.parse(a.value.result.content[0].text) }];
  }) : e.pages;
  for (const p of pages) {
    const saved = j.get(p.result.jobId)!; assert(saved);
    verifyPage(p.result, saved.job, saved.intent, saved.windows.get(p.result.evidenceId)!,
      p.result.evidenceId === 'actual-video' ? saved.native : undefined);
  }
  let mainRequests = 0;
  const refusedAttempts: any[] = [];
  if (main) {
    assert.equal(e.fullGoalComplete, false); assert.deepEqual(e.errors, []); assert.notEqual(e.goal.status, 'completed');
    assert.deepEqual(r.get('agent-goal', e.goal.id), e.goal); assert.equal(e.goal.supervision.enabled, true);
    for (const run of e.runs) { assert.equal(run.status, 'completed'); assert.deepEqual(r.get('run', run.id), run); }
    for (const review of e.reviews) {
      hashed(review); const result = r.get('goal-review-result', review.id); hashed(result);
      assert.equal(result.result.action, 'continue'); assert.equal(result.intentHash, review.sha256);
    }
    const wire = (v: any) => JSON.stringify([v.messages, v.tools, v.tool_choice, v.max_tokens,
      v.max_completion_tokens, v.parallel_tool_calls]);
    const gateways = new Set<any>(e.gatewayRequests), upstreams = new Set<any>(e.requests);
    for (const event of t.events.filter(v => v.kind === 'model.request')) {
      const http = t.events.filter(v => v.kind === 'model.http_request' && v.traceId === event.traceId && v.spanId === event.spanId);
      assert(http.length > 0);
      for (const h of http.slice(0, -1)) {
        const attempted = t.payload(h);
        const returned = t.events.filter(v => v.kind === 'model.http_response' && v.traceId === event.traceId &&
          v.spanId === event.spanId && t.payload(v).attempt === attempted.attempt); assert.equal(returned.length, 1);
        const response = t.payload(returned[0]);
        assert.equal(response.status, 429); assert.equal(response.body.receipt.code, 'MODEL_RATE_WAIT');
        assert.equal(response.body.receipt.submission, 'not_started');
        const denied = [...gateways].find(v => v.sha256 === attempted.requestBody.sha256); assert(denied);
        gateways.delete(denied); assert.equal(sha(denied.body), denied.sha256);
        assert.equal(wire(t.payload(event)), wire(JSON.parse(denied.body)));
        refusedAttempts.push({ eventId: h.id, attempt: attempted.attempt, requestSha256: denied.sha256,
          responseEventId: returned[0].id, status: 429, code: 'MODEL_RATE_WAIT', submission: 'not_started' });
      }
      const sent = t.payload(http.at(-1));
      const g = [...gateways].find(v => v.sha256 === sent.requestBody.sha256); assert(g); gateways.delete(g);
      assert.equal(sha(g.body), g.sha256); const body = JSON.parse(g.body);
      const u = [...upstreams].find(v => wire(JSON.parse(v.body)) === wire(body)); assert(u); upstreams.delete(u);
      assert.equal(sha(u.body), u.sha256); assert.equal(wire(t.payload(event)), wire(body));
      const frames = u.reply.split('\n').filter((s: string) => s.startsWith('data: {')).map((s: string) => JSON.parse(s.slice(6)));
      assert.equal(frames.length, 2); assert(u.reply.endsWith('data: [DONE]\n\n'));
      const delta = frames[0].choices[0].delta;
      const finished = t.events.find(v => v.kind === 'model.attempt.finished' && v.traceId === event.traceId && v.spanId === event.spanId);
      assert(finished);
      if (delta.tool_calls) {
        assert.deepEqual(t.payload(finished).content, delta.tool_calls.map((call: any) => ({
          type: 'toolCall', id: call.id, name: call.function.name, arguments: JSON.parse(call.function.arguments) })));
        for (const call of delta.tool_calls) {
          const a = t.archives.find(a => a.detail.toolCallId === call.id); assert(a);
          assert.equal(a.detail.name, call.function.name); assert.deepEqual(a.value.arguments, JSON.parse(call.function.arguments));
        }
      } else assert(t.payload(finished).content.some((v: any) => v.text === delta.content));
      mainRequests++;
    }
    assert.equal(gateways.size, 0); assert.equal(upstreams.size, 0);
    for (const read of e.cursorReads) {
      const u = e.requests.find((v: any) => digest(JSON.parse(v.body)) === read.sourceRequestSha256); assert(u);
      assert(JSON.parse(u.body).messages.some((m: any) => m.role === 'tool' && m.content.includes(JSON.stringify(read.page))));
      assert(JSON.stringify(read.page).length <= 1580);
      const full = pages.find((p: any) => p.result.jobId === read.page.jobId &&
        p.result.observationIndex === read.page.observationIndex && p.result.offset === read.page.offset); assert(full);
      assert.deepEqual(read.page.rows, full.result.rows.slice(0, read.page.rows.length));
      assert.equal(read.page.nextOffset, read.page.offset + read.page.rows.length < read.page.total
        ? read.page.offset + read.page.rows.length : null);
    }
    for (const kind of [0, 1, 2]) {
      const pages = e.cursorReads.filter((p: any) => p.readKind === kind), rows = pages.flatMap((p: any) => p.page.rows);
      assert.equal(rows.length, pages[0].page.total); rows.forEach((r: any, i: number) => assert.equal(r.index, i));
      assert.equal(pages.at(-1).page.nextOffset, null);
    }
    const delivered = new Map<string, number[]>();
    for (const read of e.cursorReads) {
      const pts = delivered.get(read.page.sourceSha256) ?? [];
      for (const row of read.page.rows) if (!pts.some(t => same(t, row.sourceSeconds))) pts.push(row.sourceSeconds);
      delivered.set(read.page.sourceSha256, pts);
    }
    assert.equal(e.goal.runtime.videoReadCoverage.length, delivered.size);
    for (const coverage of e.goal.runtime.videoReadCoverage)
      assert.deepEqual(coverage.frameSeconds, delivered.get(coverage.sourceSha256)!.sort((a, b) => a - b));
    const checkpoints = r.list('goal-checkpoint'), videoChecks = checkpoints.filter(cp => cp.input.videoObservationRead);
    assert.equal(videoChecks.length, e.cursorReads.length);
    for (const cp of videoChecks) {
      hashed(cp);
      const a = t.archives.find(a => digest(a.value.result) === cp.input.operation.resultSha256); assert(a);
      const full = JSON.parse(a.value.result.content[0].text);
      const read = e.cursorReads.find((v: any) => v.page.jobId === full.jobId &&
        v.page.observationIndex === full.observationIndex && v.page.offset === full.offset); assert(read);
      assert.deepEqual(cp.input.videoObservationRead, { kind: 'video-observation-read', jobId: full.jobId,
        sourceSha256: full.sourceSha256, frameSeconds: read.page.rows.map((r: any) => r.sourceSeconds) });
      assert.deepEqual(cp.input.verifiedEvidence, []);
    }
    const played = checkpoints.find(cp => cp.input.operation?.name === 'run_godot_playtest'); assert(played);
    assert.equal(e.goal.runtime.lastProgressCheckpointId, played.id);
    assert(e.goal.runtime.noProgressCheckpoints >= e.cursorReads.length);
    assert(t.events.some(v => v.kind === 'context.tools.declared' &&
      ['list_references', 'inspect_playtest_capture', 'get_perception_result']
        .every(name => t.payload(v).tools.includes(name))));
  } else {
    assert.equal(e.acceptance, false); assert.equal(e.denied.length, 13);
    for (const d of e.denied) {
      assert(d.error); assert(d.newApiRequests.every((v: any) => v.method === 'GET'));
      assert.equal(d.newApiRequests.length, /during GET|receipt after GET/.test(d.label) ? 1 : 0);
      if (d.mutation?.path) {
        assert.equal(sha(await original(d.mutation.path)), d.mutation.originalSha256);
        assert.equal(sha(await original(d.mutation.retained)), d.mutation.changedSha256);
      } else if (d.mutation?.kind) {
        assert.deepEqual(c.get(d.mutation.kind, d.mutation.id), d.mutation.original);
        assert.notDeepEqual(d.mutation.original, d.mutation.changed);
      }
    }
    assert.equal(e.apiRequests.filter((v: any) => v.method === 'POST' && v.url === '/api/perception').length, 2);
  }
  return { evidence: resolve(path), traceEvents: t.events.length, archives: t.archives.length, mainRequests,
    refusedAttempts,
    pages: pages.length, visibleRows: main ? e.cursorReads.map((r: any) => r.page.rows.length) : undefined,
    refusalCases: main ? 0 : e.denied.length, jobs: [...j.keys()], sourceIdentity: 'listed-working-tree-files-only' };
}
const results = [];
for (const path of values.direct!) results.push(await audit(path, false));
results.push(await audit(values.main, true));
const historical = resolve(values.historical);
const hr = await database(join(historical, 'agent/local.sqlite'));
const owner = hr.list('video-observation-intent')[0].ownerId;
const hc = await database(join(historical, 'api/server.sqlite'), owner);
const history = await jobs(join(historical, 'agent'), owner, hr, hc);
assert.equal(history.size, 2);
const historicalProofs = [...history.values()].map(({ job, windows }) => ({
  jobId: job.id, model: job.model, sourceVersion: job.sourceVersion, normalizationNotes: job.normalizationNotes,
  observations: job.result.observations.map((obs: any, index: number) => ({
    index, observationSha256: digest(obs), startSeconds: obs.startSeconds, endSeconds: obs.endSeconds,
    locatedFrameIndices: windows.get(obs.evidenceId)!.saved.mp4.frameSeconds.flatMap((t: number, i: number) => {
      const absolute = t + windows.get(obs.evidenceId)!.saved.offsetSeconds;
      return absolute >= obs.startSeconds - 1e-9 && absolute < obs.endSeconds - 1e-9 ? [i] : [];
    }),
  })), scope: 'original-real-model-result-and-original-window-read-only; no-new-Main-execution',
}));
await original(import.meta.filename);
for (const item of originals.values()) assert.equal(sha(await readFile(item.path)), item.sha256, item.path);
await writeFile(resolve(values.output), JSON.stringify({ version: 'independent-video-observation-times-audit-v1',
  results, historicalProofs, decodes: decodeProofs, originals: [...originals.values()], unchanged: true,
  paidCalls: 0, acceptance: false, semanticSynchronization: 'unverified', fullGoalComplete: false }, null, 2));
console.log(JSON.stringify({ results, historicalJobs: historicalProofs.length, originalFiles: originals.size,
  output: resolve(values.output), paidCalls: 0, fullGoalComplete: false }));
