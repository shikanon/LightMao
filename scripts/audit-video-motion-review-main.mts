import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { spawn } from 'node:child_process';
import { readFile, writeFile } from 'node:fs/promises';
import { join, resolve } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { parseArgs } from 'node:util';

// Read original SQLite/HTTP/Trace/media independently of production schemas,
// inbox binding, tool summarizers and decoders. Never launch an Agent or POST.
const { values } = parseArgs({ options: {
  evidence: { type: 'string' }, decoder: { type: 'string' }, output: { type: 'string' },
  'require-skill-guidance': { type: 'boolean', default: false },
} });
assert(values.evidence && values.decoder && values.output);
const sha = (v: string | Uint8Array) => createHash('sha256').update(v).digest('hex');
const hash = (v: unknown) => sha(JSON.stringify(v));
const originals = new Map<string, { path: string; sha256: string; bytes: number }>();
async function original(path: string) {
  path = resolve(path); const bytes = await readFile(path), prior = originals.get(path);
  if (prior) assert.equal(sha(bytes), prior.sha256, path);
  else originals.set(path, { path, sha256: sha(bytes), bytes: bytes.length });
  return bytes;
}
const json = async (path: string) => JSON.parse((await original(path)).toString());
function sealed(v: any, field = 'sha256') {
  const { [field]: expected, ...body } = v; assert.equal(hash(body), expected);
}
async function records(path: string, owner: string) {
  await original(path); const db = new DatabaseSync(path, { readOnly: true });
  let rows: any[];
  try { rows = db.prepare('SELECT kind,id,data FROM records WHERE owner=? ORDER BY rowid').all(owner); }
  finally { db.close(); }
  const parsed = rows.map(r => ({ ...r, value: JSON.parse(r.data) }));
  return {
    list: (kind: string) => parsed.filter(r => r.kind === kind).map(r => r.value),
    get: (kind: string, id: string) => {
      const found = parsed.filter(r => r.kind === kind && r.id === id); assert.equal(found.length, 1, `${kind}:${id}`);
      return found[0].value;
    },
  };
}
const decoder = resolve(values.decoder!); await original(decoder);
async function media(args: string[]) {
  return new Promise<{ out: Buffer; log: string }>((done, reject) => {
    const child = spawn(decoder, args, { stdio: ['ignore', 'pipe', 'pipe'] });
    const out: Buffer[] = [], err: Buffer[] = []; let bytes = 0;
    const timer = setTimeout(() => child.kill('SIGKILL'), 30000);
    const add = (array: Buffer[], b: Buffer) => { bytes += b.length;
      if (bytes > 4_000_000) child.kill('SIGKILL'); else array.push(b); };
    child.stdout.on('data', b => add(out, b)); child.stderr.on('data', b => add(err, b));
    child.on('error', e => { clearTimeout(timer); reject(e); });
    child.on('close', (code, signal) => { clearTimeout(timer); const log = Buffer.concat(err).toString();
      if (code || signal) reject(Error(log.slice(-1200))); else done({ out: Buffer.concat(out), log }); });
  });
}
const decodes: { path: string; times: number[]; logSha256: string }[] = [];
async function decode(path: string) {
  const prior = decodes.find(d => d.path === path); if (prior) return prior.times;
  await original(path);
  const { log } = await media(['-xerror', '-copyts', '-i', path, '-map', '0:v:0', '-an',
    '-vf', 'showinfo', '-vsync', '0', '-f', 'null', '-']);
  const bases = [...log.matchAll(/config in time_base:\s*(\d+)\/(\d+)/g)];
  assert(bases.length && new Set(bases.map(b => b[1] + '/' + b[2])).size === 1);
  const unit = Number(bases[0][1]) / Number(bases[0][2]);
  const entries = [...log.matchAll(/\bn:\s*(\d+)\s+pts:\s*(-?\d+)\s+pts_time:/g)];
  entries.forEach((e, i) => assert.equal(Number(e[1]), i));
  const times = entries.map(e => Number(e[2]) * unit); assert(times.length >= 2);
  decodes.push({ path, times, logSha256: sha(log) }); return times;
}
type Box = { tag: string; start: number; end: number };
function mp4(bytes: Buffer) {
  const boxes = (start: number, end: number) => {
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
  const one = (list: Box[], tag: string) => { const all = list.filter(b => b.tag === tag); assert.equal(all.length, 1, tag); return all[0]; };
  const kids = (b: Box) => boxes(b.start, b.end);
  const top = boxes(0, bytes.length), tracks = kids(one(top, 'moov')), track = kids(one(tracks, 'trak'));
  assert(!top.some(b => b.tag === 'moof')); assert(!track.some(b => b.tag === 'edts'));
  const mdia = kids(one(track, 'mdia')), mdhd = one(mdia, 'mdhd');
  const handler = one(mdia, 'hdlr'); assert.equal(bytes.toString('ascii', handler.start + 8, handler.start + 12), 'vide');
  const version = bytes[mdhd.start]; assert([0, 1].includes(version));
  const scale = bytes.readUInt32BE(mdhd.start + (version ? 20 : 12));
  const duration = version ? Number(bytes.readBigUInt64BE(mdhd.start + 24)) : bytes.readUInt32BE(mdhd.start + 16);
  const table = kids(one(kids(one(mdia, 'minf')), 'stbl')); assert(!table.some(b => b.tag === 'ctts'));
  const stts = one(table, 'stts'), stsz = one(table, 'stsz'), count = bytes.readUInt32BE(stsz.start + 8);
  const entries = bytes.readUInt32BE(stts.start + 4), times: number[] = []; let ticks = 0;
  assert(count >= 2 && count <= 1800 && entries > 0);
  for (let i = 0; i < entries; i++) {
    assert(stts.start + 16 + i * 8 <= stts.end);
    const n = bytes.readUInt32BE(stts.start + 8 + i * 8), delta = bytes.readUInt32BE(stts.start + 12 + i * 8);
    assert(n > 0 && delta > 0 && times.length + n <= count);
    for (let j = 0; j < n; j++) { times.push(ticks / scale); ticks += delta; }
  }
  assert.equal(times.length, count); assert.equal(ticks, duration);
  return { times, durationSeconds: duration / scale };
}
const close = (a: number, b: number) => Math.abs(a - b) < .00002;
const e = await json(values.evidence!);
assert.equal(e.protocol, 'video-motion-review-main-native-v1'); assert.equal(e.passed, true);
assert.equal(e.failure, ''); assert.deepEqual(e.errors, []); assert.equal(e.paidCalls, 0);
assert.equal(e.realModelJudgement, 'unverified'); assert.equal(e.semanticSynchronization, 'unverified');
assert.equal(e.fullGoalComplete, false); assert.deepEqual(e.sources, e.sourcesAfter);
for (const source of e.sources) assert.equal(sha(await original(source.path)), source.sha256, source.path);
const r = await records(join(e.root, 'agent', 'local.sqlite'), e.owner);
const c = await records(join(e.root, 'api', 'server.sqlite'), e.owner);
const intents = r.list('video-observation-intent'); assert.equal(intents.length, 3);
const ordinary = intents.find(i => i.mode === 'playtest' && !i.videoReview), motion = intents.find(i => i.videoReview === 'motion');
assert(ordinary && motion); assert.notEqual(ordinary.id, motion.id); assert.notEqual(ordinary.jobId, motion.jobId);
assert.equal(motion.jobId, e.motionId); assert.equal(motion.sessionId, e.session);
assert.equal(motion.sourceVersion, e.sourceSha); assert.equal(motion.videoMotionReview.actual.clock, 'fixed-engine-time');
const submissions = e.requests.filter((q: any) => q.call?.name === 'inspect_playtest_capture' &&
  q.call.args.videoReview === 'motion'); assert.equal(submissions.length, 1);
const submission = submissions[0], declaration = JSON.parse(submission.body).tools
  .find((t: any) => t.function.name === 'inspect_playtest_capture').function.parameters;
assert.equal(declaration.properties.videoReview.const, 'motion');
assert.equal(submission.call.args.playtestId, motion.playtestId);
assert.equal(submission.call.args.captureKind, 'video'); assert.equal(submission.call.args.videoClipId, 'native-video');
assert.deepEqual(submission.call.args.videoWindow, motion.window);
assert.equal(submission.call.args.referenceVideo.referenceId, motion.referenceId);
assert.deepEqual(submission.call.args.referenceVideo.window, motion.referenceWindow);
assert.equal(e.perceptions.length, 3); assert.equal(e.transport.filter((t: any) => t.method === 'POST').length, 3);
assert(e.transport.filter((t: any) => ['readback', 'correction'].includes(t.phase)).every((t: any) => t.method === 'GET'));
const firstPlay = r.get('playtest', motion.playtestId);
const movieBase = join(e.root, 'agent', 'engine-jobs', sha(e.owner), firstPlay.engineJobId, 'movie');
const originalMovie = join(movieBase, 'original.avi');
const receipt = await json(join(movieBase, 'receipt.json')); sealed(receipt, 'manifestSha256');
assert.deepEqual(receipt, firstPlay.nativeMedia.movie); assert.equal(receipt.container.sha256, sha(await original(originalMovie)));
assert.equal(receipt.sourceSha256, e.sourceSha);
assert.equal(hash(r.get('engine-input', firstPlay.engineJobId).files), e.sourceSha);
const nativeParent = {
  id: 'native-video', playtestId: firstPlay.id, projectId: firstPlay.projectId, sessionId: firstPlay.sessionId,
  sourceSha256: firstPlay.sourceSha256, engineJobId: receipt.engineJobId,
  movieManifestSha256: receipt.manifestSha256, container: receipt.container,
  timeline: { ...receipt.video, firstSeconds: receipt.video.frameSeconds[0], lastSeconds: receipt.video.frameSeconds.at(-1) },
  provenance: 'godot-movie-writer', clock: 'fixed-engine-time', audioCaptured: true, acceptance: false,
};
assert.equal(hash(nativeParent), motion.parentManifestSha256);
const inputs: any[] = [];
for (const intent of intents) {
  assert.equal(intent.id, hash({
    version: intent.version, ownerId: intent.ownerId, backendSha256: intent.backendSha256,
    projectId: intent.projectId, sessionId: intent.sessionId, mode: intent.mode,
    sourceVersion: intent.sourceVersion, originalSha256: intent.originalSha256,
    ...(intent.mode === 'playtest' ? {
      parentManifestSha256: intent.parentManifestSha256, playtestId: intent.playtestId, clipId: intent.clipId,
      ...(intent.parentProvenance ? { parentProvenance: intent.parentProvenance, parentClock: intent.parentClock } : {}),
    } : {}),
    ...(intent.videoReview ? { videoReview: intent.videoReview } : {}),
    ...(intent.referenceId ? { referenceId: intent.referenceId, ...(intent.mode === 'playtest'
      ? { referenceVersion: intent.referenceVersion, referenceWindow: intent.referenceWindow } : {}) } : {}),
    window: intent.window,
  }));
  assert.equal(intent.ownerId, e.owner); assert.equal(intent.projectId, e.project.id);
  assert.equal(intent.sessionId, e.session);
  const job = c.get('perception-job', intent.jobId), input = c.get('perception-input', job.id).input;
  const request = c.get('perception-request', job.id), response = c.get('perception-response', job.id);
  const output = c.get('perception-output', job.id); sealed(request); sealed(response);
  assert.equal(response.requestArchiveSha256, request.sha256); assert.equal(response.httpStatus, 200);
  assert.equal(response.transportOutcome, 'received'); assert.equal(response.finishReason, 'stop');
  assert.equal(job.status, 'completed'); assert.equal(sha(output.text), job.outputSha256);
  assert.equal(hash({ ...input, requestId: undefined }), intent.inputSha256);
  assert.equal(job.inputSha256, intent.inputSha256); assert.deepEqual(job.inputManifest, intent.expectedManifest);
  const packet = e.perceptions.find((p: any) => p.sha256 === request.requestBodySha256); assert(packet);
  assert.equal(sha(packet.body), packet.sha256); assert.equal(Buffer.byteLength(packet.body), packet.bytes);
  const body = JSON.parse(packet.body), rawReply = JSON.parse(packet.reply); assert.equal(body.max_tokens, 4096);
  assert.equal(rawReply.choices[0].message.content, output.text);
  const content = body.messages[1].content, prompt = JSON.parse(content[0].text);
  assert.equal(content.filter((p: any) => p.type === 'video_url').length, intent.mode === 'reference' ? 1 : 2);
  assert(!content.some((p: any) => p.type === 'input_audio'));
  if (intent.videoReview) {
    assert.deepEqual(input.videoMotionReview, intent.videoMotionReview);
    assert.deepEqual(prompt.videoMotionReview, intent.videoMotionReview);
    assert.equal(job.videoMotionReview.contextSha256, hash(intent.videoMotionReview));
    const raw = JSON.parse(output.text).videoMotionReview, canonical = job.result.videoMotionReview;
    const spans = (v: any) => [v.correspondence.actual, v.correspondence.reference,
      ...v.criteria.flatMap((c: any) => [...c.actual, ...c.reference])];
    const normalized = structuredClone(raw);
    for (const s of spans(normalized)) {
      if (s.startSeconds === undefined && s.endSeconds === undefined) { assert.notEqual(s.visibility, 'visible'); continue; }
      assert.equal(s.timeBasis, 'clip-relative');
      const clip = input.videos.find((v: any) => v.id === s.evidenceId); assert(clip);
      s.startSeconds += clip.offsetSeconds; s.endSeconds += clip.offsetSeconds; s.timeBasis = 'source-absolute';
    }
    assert.deepEqual(canonical, normalized);
    assert.equal(canonical.scope, 'sampled-visible-phases-only'); assert.equal(canonical.decision, 'revise');
    assert.equal(canonical.criteria.find((c: any) => c.criterion === 'body').correction, e.correction);
    assert.equal(canonical.criteria.find((c: any) => c.criterion === 'timing').status, 'uncertain');
    assert.equal(canonical.criteria.find((c: any) => c.criterion === 'timing').actual[0].startSeconds, undefined);
    assert.equal(job.visualScore, undefined);
  } else { assert.equal(job.videoMotionReview, undefined); assert.equal(prompt.videoMotionReview, undefined); }
  for (const [i, clip] of input.videos.entries()) {
    const actual = clip.id === 'actual-video', parentPath = actual ? originalMovie
      : join(e.root, 'agent', 'reference-media', sha(e.owner), intent.referenceId, 'original');
    const parent = await original(parentPath), selection = actual ? intent.window : intent.referenceWindow;
    const window = intent.mode === 'reference' ? intent.window : selection;
    const id = hash({ version: 'continuous-video-window-v2', sourceSha256: sha(parent),
      decoderSha256: sha(await original(decoder)), window });
    const base = join(e.root, 'agent', 'video-observations', e.owner, id);
    const saved = await json(base + '.json'); sealed(saved, 'manifestSha256');
    assert.equal(saved.manifestSha256, actual || intent.mode === 'reference' ? intent.windowManifestSha256 : intent.referenceWindowManifestSha256);
    const bytes = await original(base + '.mp4'), table = mp4(bytes), delivered = await decode(base + '.mp4');
    assert(bytes.equals(Buffer.from(clip.data, 'base64')));
    assert(bytes.equals(Buffer.from(content.filter((p: any) => p.type === 'video_url')[i].video_url.url.split(',')[1], 'base64')));
    assert.deepEqual(table.times, saved.mp4.frameSeconds); assert.equal(table.durationSeconds, clip.durationSeconds);
    assert.equal(delivered.length, table.times.length); delivered.forEach((t, j) => assert(close(t, table.times[j])));
    const parentTimes = await decode(parentPath), selected = parentTimes.filter(t =>
      t >= window.startSeconds - 1e-9 && t < window.startSeconds + window.durationSeconds - 1e-9);
    assert.equal(selected.length, saved.sourceFrameSeconds.length);
    selected.forEach((t, j) => assert(close(t, saved.sourceFrameSeconds[j])));
    const manifest = job.inputManifest.find((m: any) => m.id === clip.id);
    assert.equal(manifest.sha256, sha(bytes)); assert.equal(manifest.video.timelineSha256, hash(table.times));
    assert.equal(manifest.video.frameCount, table.times.length); assert.equal(manifest.video.audioCaptured, false);
    if (intent.videoReview) {
      const context = input.videoMotionReview[actual ? 'actual' : 'reference'];
      assert.equal(context.originalSha256, sha(parent)); assert.equal(context.windowManifestSha256, saved.manifestSha256);
    }
  }
  inputs.push({ jobId: job.id, requestSha256: request.requestBodySha256, inputSha256: job.inputSha256 });
}
const usedRequests = new Set<number>(), usedGateway = new Set<number>();
const usedSummaries = new Set<number>();
const summaryGatewayWaits: { spanId: string; attempt: number; code: string; retryAfterMs: number; requestSha256: string }[] = [];
const requestBindings = new Map<number, { runId: string; sourceVersion: string; projection: any; observation: any }>();
const skillGuidanceChecks: { request: number; skillId: string; version: string; chars: number; tool: string }[] = [];
const signature = (b: any) => hash([b.messages, b.tools]);
let traceEvents = 0;
for (const run of e.runs) {
  const authoritative = r.get('run', run.id); assert.equal(authoritative.status, 'completed');
  assert.equal(authoritative.goalId, e.goal.id); assert.equal(authoritative.sessionId, e.session);
  const chain = r.list('trace-event').filter(t => t.traceId === run.id).sort((a, b) => a.sequence - b.sequence);
  let previous = '';
  for (const [i, event] of chain.entries()) {
    assert.equal(event.sequence, i + 1); assert.equal(event.previousHash, previous); sealed(event, 'hash');
    previous = event.hash; traceEvents++;
    if (event.payloadRef) {
      const payload = r.get('trace-payload', event.payloadRef);
      assert.equal(sha(payload.text), payload.sha256); assert.equal(event.payloadSha256, payload.sha256);
    }
  }
  const head = r.get('trace-head', run.id); assert.equal(head.lastHash, previous); assert.equal(head.sequence, chain.length);
  for (const event of chain.filter(t => t.kind === 'model.request')) {
    const declared = JSON.parse(r.get('trace-payload', event.payloadRef).text);
    const summaryIndex = (e.summaryRequests || []).findIndex((q: any, i: number) =>
      !usedSummaries.has(i) && signature(JSON.parse(q.body)) === signature(declared));
    if (summaryIndex >= 0) {
      usedSummaries.add(summaryIndex);
      const q = e.summaryRequests[summaryIndex], wire = JSON.parse(q.body);
      assert.equal(sha(q.body), q.sha256); assert.deepEqual(wire.tools || [], []);
      assert(wire.messages[0].content.startsWith('LIGHTMAO_SUMMARY_V1\n'));
      const text = wire.messages.at(-1).content.filter((p: any) => p.type === 'text').map((p: any) => p.text).join('\n');
      const input = r.list('conversation-summary-input').find(i => i.text === text); assert(input); sealed(input);
      assert.equal(input.systemPrompt, wire.messages[0].content);
      assert.equal(hash(text), input.inputHash);
      const response = r.get('conversation-summary-response', input.id); sealed(response);
      assert.equal(response.outcome, 'complete'); assert.equal(response.stopReason, 'stop');
      assert.equal(response.inputArchiveSha256, input.sha256); assert.equal(response.text, q.outputText);
      assert.equal(response.textHash, hash(response.text));
      const parsedInput = JSON.parse(text), reply = JSON.parse(response.text);
      assert(response.text.length <= parsedInput.maxChars);
      for (const item of reply.items) for (const ref of item.sourceRefs) {
        const source = parsedInput.sourceParts.find((s: any) => s.sourceRef === ref); assert(source);
        assert(source.text.startsWith(item.text));
        if (item.kind === 'goal' || item.kind === 'constraint') assert.equal(source.authority, 'user');
      }
      const emitted = q.reply.split('\n').filter((l: string) => l.startsWith('data: {'))
        .map((l: string) => JSON.parse(l.slice(6)).choices[0].delta.content || '').join('');
      assert.equal(emitted, response.text);
      const http = chain.filter(t => t.kind === 'model.http_request' && t.spanId === event.spanId);
      assert(http.length > 0);
      let requestSha256 = '';
      for (const [attempt, h] of http.entries()) {
        const fetch = JSON.parse(r.get('trace-payload', h.payloadRef).text);
        assert.equal(fetch.attempt, attempt + 1);
        if (!requestSha256) requestSha256 = fetch.requestBody.sha256;
        assert.equal(fetch.requestBody.sha256, requestSha256, 'Gateway wait must preserve the original summary bytes');
        const gatewayIndex = e.gatewayRequests.findIndex((g: any, i: number) =>
          !usedGateway.has(i) && g.sha256 === fetch.requestBody.sha256); assert(gatewayIndex >= 0);
        usedGateway.add(gatewayIndex);
        const g = e.gatewayRequests[gatewayIndex];
        assert.equal(g.path, '/api/v1/chat/completions');
        assert.equal(sha(g.body), g.sha256); assert.equal(g.bytes, Buffer.byteLength(g.body));
        assert.equal(g.bytes, fetch.requestBody.bytes);
        assert.equal(signature(JSON.parse(g.body)), signature(wire));
        if (attempt < http.length - 1) {
          const replies = chain.filter(t => t.kind === 'model.http_response' && t.spanId === event.spanId &&
            JSON.parse(r.get('trace-payload', t.payloadRef).text).attempt === attempt + 1);
          assert.equal(replies.length, 1);
          assert(h.sequence < replies[0].sequence && replies[0].sequence < http[attempt + 1].sequence);
          const wait = JSON.parse(r.get('trace-payload', replies[0].payloadRef).text);
          assert.equal(wait.status, 429); assert.equal(wait.body.complete, true);
          assert(['MODEL_RATE_WAIT', 'MODEL_CAPACITY_WAIT'].includes(wait.body.receipt.code));
          assert.equal(wait.body.receipt.submission, 'not_started');
          assert(Number.isInteger(wait.body.receipt.retryAfterMs) &&
            wait.body.receipt.retryAfterMs >= 1 && wait.body.receipt.retryAfterMs <= 60000);
          summaryGatewayWaits.push({ spanId: event.spanId, attempt: attempt + 1,
            code: wait.body.receipt.code, retryAfterMs: wait.body.receipt.retryAfterMs, requestSha256 });
        }
      }
      continue;
    }
    const index = e.requests.findIndex((q: any, i: number) => !usedRequests.has(i) &&
      q.phase === run.fixturePhase && signature(JSON.parse(q.body)) === signature(declared));
    assert(index >= 0, 'Every Main model request requires actual upstream bytes'); usedRequests.add(index);
    const request = e.requests[index]; assert.equal(sha(request.body), request.sha256);
    if (values['require-skill-guidance'] && request.consumedSkill) {
      const bodies = JSON.parse(request.body).messages.filter((m: any) => m.role === 'system')
        .flatMap((m: any) => [...String(m.content).matchAll(
          /<activated_game_skill permissions="unchanged">\n([\s\S]*?)\n<\/activated_game_skill>/gu)])
        .map((match: RegExpMatchArray) => JSON.parse(match[1]));
      assert.equal(bodies.length, 1);
      const active = bodies[0], stock = c.get('skill', active.skillId);
      assert.equal(stock.enabled, true); assert.equal(stock.format, 'agent-skill');
      assert.equal(stock.slug, 'game-development-orchestration');
      assert.equal(active.text, stock.content);
      assert.equal(active.version, hash([stock.name, stock.description, stock.category, stock.content]));
      assert(active.text.length <= 4000); assert.equal(active.nextOffset, null);
      assert(active.text.includes('perception-result-inbox-v1'));
      assert(active.text.includes('videoReview:"motion"+videoMotionReview'));
      assert(active.text.includes('按read.parameters.jobId用get_perception_result读原任务'));
      assert(active.text.includes('原归档用read_tool_result沿nextOffset'));
      for (const boundary of ['matches_current仅原样本', 'different_source仅历史诊断',
        'unknown/省略不代表未提交', 'matched仅sampled-visible-phases-only', '音画同步未知'])
        assert(active.text.includes(boundary), boundary);
      assert.deepEqual(request.consumedSkill, { skillId: active.skillId, version: active.version,
        textSha256: sha(active.text), category: 'motion', readTool: 'get_perception_result', archiveTool: 'read_tool_result',
        source: 'actual-main-http-role-body' });
      const activation = chain.filter(t => t.kind === 'skill.activated' && t.sequence < event.sequence)
        .map(t => JSON.parse(r.get('trace-payload', t.payloadRef).text)).find(p =>
          p.skillId === active.skillId && p.version === active.version && p.text === active.text);
      assert(activation, 'Actual role HTTP body must match the previously recorded host skill activation');
      assert.equal(activation.origin, 'host-domain-routing'); assert.equal(activation.grantsPermissions, false);
      assert(request.call);
      skillGuidanceChecks.push({ request: index, skillId: active.skillId, version: active.version,
        chars: active.text.length, tool: request.call.name });
    }
    const checkpoints = chain.filter(t => t.kind === 'goal.checkpoint' && t.sequence < event.sequence)
      .map(t => JSON.parse(r.get('trace-payload', t.payloadRef).text)).filter(p => p.input?.sourceVersion);
    assert(checkpoints.length);
    const projection = chain.filter(t => t.kind === 'goal.perception_result.projected' && t.sequence < event.sequence).at(-1);
    const observations = chain.filter(t => t.kind === 'goal.perception_result.observed');
    assert(observations.length <= 1, 'Request reprojection cannot perform another inbox observation');
    requestBindings.set(index, { runId: run.id, sourceVersion: checkpoints.at(-1).input.sourceVersion,
      projection: projection && JSON.parse(r.get('trace-payload', projection.payloadRef).text),
      observation: observations.length && JSON.parse(r.get('trace-payload', observations[0].payloadRef).text) });
    const http = chain.filter(t => t.kind === 'model.http_request' && t.spanId === event.spanId); assert(http.length > 0);
    for (const [attempt, h] of http.entries()) {
      const transport = JSON.parse(r.get('trace-payload', h.payloadRef).text);
      assert.equal(transport.attempt, attempt + 1);
      const gatewayIndex = e.gatewayRequests.findIndex((q: any, i: number) =>
        !usedGateway.has(i) && q.sha256 === transport.requestBody.sha256);
      assert(gatewayIndex >= 0, 'Every Main request needs its native gateway HTTP bytes'); usedGateway.add(gatewayIndex);
      const gateway = e.gatewayRequests[gatewayIndex]; assert.equal(sha(gateway.body), gateway.sha256);
      assert.equal(Buffer.byteLength(gateway.body), transport.requestBody.bytes);
      assert.equal(signature(JSON.parse(gateway.body)), signature(JSON.parse(request.body)));
      if (attempt < http.length - 1) {
        const reply = chain.filter(t => t.kind === 'model.http_response' && t.spanId === event.spanId)
          .map(t => JSON.parse(r.get('trace-payload', t.payloadRef).text)).find(p => p.attempt === attempt + 1);
        assert.equal(reply.status, 429); assert.equal(reply.body.complete, true);
        assert(['MODEL_RATE_WAIT', 'MODEL_CAPACITY_WAIT'].includes(reply.body.receipt.code));
        assert.equal(reply.body.receipt.submission, 'not_started');
      }
    }
    if (request.call) {
      const responseLines = request.reply.split('\n').filter((l: string) => l.startsWith('data: {'));
      const wireCall = JSON.parse(responseLines[0].slice(6)).choices[0].delta.tool_calls[0];
      assert.equal(wireCall.function.name, request.call.name);
      assert.deepEqual(JSON.parse(wireCall.function.arguments), request.call.args);
      const d = r.list('tool-detail').find(d => d.runId === run.id && d.toolCallId === wireCall.id); assert(d);
      assert.equal(d.name, request.call.name); assert.equal(d.state, 'completed'); assert.equal(d.isError, false);
      const payload = r.get('tool-payload', d.id); assert.equal(sha(payload.text), d.sha256);
      assert.deepEqual(JSON.parse(payload.text).arguments, request.call.args);
    }
  }
}
assert.equal(usedRequests.size, e.requests.length);
assert.equal(usedSummaries.size, e.summaryRequests.length);
if (values['require-skill-guidance']) {
  for (const tool of ['inspect_playtest_capture', 'get_perception_result', 'read_tool_result',
    'edit_file', 'run_godot_playtest'])
    assert(skillGuidanceChecks.some(s => s.tool === tool), 'Missing actual guidance consumption for ' + tool);
  const selection = e.requests.find((q: any) => q.consumedInbox);
  assert(selection?.consumedSkill); assert.equal(selection.call.name, selection.consumedSkill.readTool);
  assert.equal(selection.call.args.jobId, selection.consumedInbox.jobId);
  const submission = e.requests.find((q: any) => q.call?.args.videoReview === 'motion');
  assert(submission?.consumedSkill);
  assert.equal(submission.call.args.videoReview, submission.consumedSkill.category);
}
assert.equal(e.contractRequests.length, 1);
const canonical = (v: unknown): string => {
  if (Array.isArray(v)) return '[' + v.map(canonical).join(',') + ']';
  if (v && typeof v === 'object') return '{' + Object.entries(v).filter(([, v]) => v !== undefined)
    .sort(([a], [b]) => a < b ? -1 : a > b ? 1 : 0)
    .map(([k, v]) => JSON.stringify(k) + ':' + canonical(v)).join(',') + '}';
  return JSON.stringify(v);
};
const canonicalHash = (v: unknown) => sha(canonical(v));
const contractRequests = r.list('game-contract-review-request'); assert.equal(contractRequests.length, 1);
for (const contract of contractRequests) {
  const { sha256, ...body } = contract; assert.equal(canonicalHash(body), sha256);
  const packet = e.contractRequests[0], wire = JSON.parse(packet.body);
  assert.equal(sha(packet.body), packet.sha256); assert.equal(signature(wire), signature(contract.request));
  const gatewayIndex = e.gatewayRequests.findIndex((q: any, i: number) => !usedGateway.has(i) &&
    signature(JSON.parse(q.body)) === signature(wire));
  assert(gatewayIndex >= 0); usedGateway.add(gatewayIndex);
  assert.equal(sha(e.gatewayRequests[gatewayIndex].body), e.gatewayRequests[gatewayIndex].sha256);
  const response = r.get('game-contract-review-response', contract.id);
  const { sha256: responseHash, ...responseBody } = response;
  assert.equal(canonicalHash(responseBody), responseHash); assert.equal(response.requestSha256, contract.sha256);
  assert.equal(sha(response.responseText), response.responseSha256); assert.equal(response.responseText, packet.reply);
  const result = r.get('game-contract-review-result', contract.id);
  assert.equal(result.outcome.status, 'approved'); assert.equal(result.outcome.goalContractHash, e.contractHash);
}
const children = r.list('subagent-task'); assert.equal(children.length, 1);
assert.equal(children[0].role.id, 'assets'); assert.equal(children[0].changes.length, 1);
const childProject = r.get('project', children[0].branchProjectId);
const reportBytes = await original(join(childProject.root, children[0].assetProduction.path));
assert.equal(sha(reportBytes), children[0].assetProduction.fileSha256);
assert.equal(children[0].changes[0].path, children[0].assetProduction.path);
assert.equal(children[0].changes[0].after, sha(reportBytes));
const report = JSON.parse(reportBytes.toString());
assert.equal(report.origin, 'host_terminal_fallback'); assert.equal(report.status, 'needs_parent');
assert.equal(report.grantsAcceptance, false);
assert.deepEqual(report.packs, []); assert.deepEqual(report.mediaBatches, []); assert.deepEqual(report.slots, []);
assert(report.requiredMainWork.length > 0);
assert.equal(e.childRequests.length, 1);
const child = children[0], chain = r.list('trace-event').filter(t => t.traceId === child.id).sort((a, b) => a.sequence - b.sequence);
let childPrevious = '';
for (const [i, event] of chain.entries()) {
  sealed(event, 'hash'); assert.equal(event.previousHash, childPrevious); assert.equal(event.sequence, i + 1);
  childPrevious = event.hash; traceEvents++;
  if (event.payloadRef) {
    const p = r.get('trace-payload', event.payloadRef); assert.equal(sha(p.text), p.sha256);
    assert.equal(p.sha256, event.payloadSha256);
  }
}
const childHead = r.get('trace-head', child.id); assert.equal(childHead.lastHash, childPrevious);
assert.equal(childHead.sequence, chain.length);
const childModels = chain.filter(t => t.kind === 'model.request'); assert.equal(childModels.length, 1);
const childRequest = JSON.parse(r.get('trace-payload', childModels[0].payloadRef).text);
assert.equal(signature(childRequest), signature(JSON.parse(e.childRequests[0].body)));
assert.equal(sha(e.childRequests[0].body), e.childRequests[0].sha256);
const childHttp = chain.filter(t => t.kind === 'model.http_request' && t.spanId === childModels[0].spanId);
assert.equal(childHttp.length, 1);
const childHttpPayload = JSON.parse(r.get('trace-payload', childHttp[0].payloadRef).text);
const childGatewayIndex = e.gatewayRequests.findIndex((q: any, i: number) =>
  !usedGateway.has(i) && q.sha256 === childHttpPayload.requestBody.sha256);
assert(childGatewayIndex >= 0); usedGateway.add(childGatewayIndex);
assert.equal(sha(e.gatewayRequests[childGatewayIndex].body), e.gatewayRequests[childGatewayIndex].sha256);
assert.equal(signature(JSON.parse(e.gatewayRequests[childGatewayIndex].body)), signature(childRequest));
assert.equal(usedGateway.size, e.gatewayRequests.length);
const systemValues = (body: any) => body.messages.filter((m: any) => m.role === 'system')
  .flatMap((m: any) => String(m.content).split('\n')).flatMap((line: string) => {
    try { const v = JSON.parse(line); return v && typeof v === 'object' && !Array.isArray(v) ? [v] : []; }
    catch { return []; }
  });
const inboxesFrom = (body: any) => systemValues(body).filter(v => v.protocol === 'perception-result-inbox-v1');
const expectedMotionContext = {
  version: motion.videoMotionReview.version, contextSha256: hash(motion.videoMotionReview),
  scope: motion.videoMotionReview.scope, playtestId: motion.playtestId, clipId: motion.clipId,
  referenceId: motion.referenceId, parentManifestSha256: motion.parentManifestSha256,
};
let motionCategoryItems = 0, ordinaryVideoItems = 0, currentSourceRequests = 0;
for (const [index, q] of e.requests.entries()) for (const inbox of inboxesFrom(JSON.parse(q.body))) {
  // The Main envelope omits run/source fields. Bind them to the separate
  // authenticated host-tool and current-goal contexts in the same HTTP body.
  const contexts = systemValues(JSON.parse(q.body));
  const hostTools = contexts.filter(v => v.protocol === 'LIGHTMAO_HOST_TOOLS_V1');
  const goalContexts = contexts.filter(v => v.goalId === e.goal.id && v.sourceVersion && v.contractHash);
  assert.equal(hostTools.length, 1); assert.equal(goalContexts.length, 1);
  const current = goalContexts[0], run = r.get('run', hostTools[0].runId);
  const binding = requestBindings.get(index)!;
  assert.equal(binding.runId, run.id); assert.equal(current.sourceVersion, binding.sourceVersion);
  assert.equal(binding.projection.currentSourceSha256, binding.sourceVersion);
  assert.equal(binding.projection.requestRefresh, true); assert.equal(binding.projection.networkRequests, 0);
  assert.equal(binding.projection.grantsAcceptance, false); assert.equal(binding.projection.progressGranted, false);
  assert.equal(binding.projection.unobservedCandidates, binding.observation.diagnostics.unobservedCandidates);
  assert.equal(binding.projection.omitted, inbox.omitted);
  assert.deepEqual(q.inboxSource, { runId: run.id, sourceVersion: binding.sourceVersion,
    items: inbox.items.map((item: any) => ({ receiptRef: item.receiptRef,
      nativeJobId: item.nativeJobId, sourceRelation: item.sourceRelation })) });
  assert.equal(run.goalId, e.goal.id); assert.equal(run.projectId, e.project.id);
  assert.equal(run.sessionId, e.session); assert.equal(current.contractHash, e.contractHash);
  assert(Buffer.byteLength(JSON.stringify(inbox)) <= 4000);
  currentSourceRequests++;
  assert.equal(inbox.grantsAcceptance, false); assert.equal(inbox.grantsPermissions, false);
  for (const item of inbox.items) {
    if (item.originalSubmission.intentKind !== 'video-observation-intent') continue;
    const intent = r.get('video-observation-intent', item.originalSubmission.intentId);
    const v = r.get('perception-result-inbox-v1', item.receiptRef); sealed(v);
    assert.equal(v.intentKind, 'video-observation-intent'); assert.equal(v.intentId, intent.id);
    assert.equal(v.nativeJobId, intent.jobId); assert.equal(item.nativeJobId, intent.jobId);
    assert.equal(v.scope.runId, run.id); assert.equal(v.scope.goalId, e.goal.id);
    assert.equal(v.scope.contractHash, e.contractHash); assert.equal(v.scope.projectId, e.project.id);
    assert.equal(v.scope.sessionId, e.session); assert.equal(v.scope.ownerId, e.owner);
    assert.equal(item.status, v.status); assert.equal(item.sourceVersion, intent.sourceVersion);
    assert.equal(item.observedSourceSha256, v.scope.currentSourceSha256);
    assert.equal(item.observedAt, v.observedAt);
    assert.equal(item.sourceRelation, intent.mode === 'reference' ? 'reference_bytes'
      : intent.sourceVersion === current.sourceVersion ? 'matches_current' : 'different_source');
    assert.deepEqual(item.read, { tool: 'get_perception_result', parameters: { jobId: intent.jobId } });
    const archive = r.get('perception-result-inbox-response-v1', v.responseRef);
    assert.equal(sha(archive.text), archive.sha256); assert.equal(archive.sha256, v.responseRef);
    const native = JSON.parse(archive.text);
    assert.equal(hash(native), v.responseSha256); assert.equal(native.inputSha256, intent.inputSha256);
    assert.equal(native.id, intent.jobId); assert.equal(native.requestId, intent.requestId);
    assert.equal(native.projectId, intent.projectId); assert.equal(native.sessionId, intent.sessionId);
    assert.equal(native.runId, intent.runId); assert.equal(native.sourceVersion, intent.sourceVersion);
    assert.equal(native.referenceVersion, intent.referenceVersion);
    assert.deepEqual(native.inputManifest, intent.expectedManifest);
    assert.equal(v.videoReview, undefined); assert.equal(v.videoMotionReview, undefined,
      'Category projection must not change durable receipt identity');
    if (intent.videoReview === 'motion') {
      assert.equal(item.videoReview, 'motion'); assert.deepEqual(item.videoMotionReview, expectedMotionContext);
      assert.deepEqual(native.videoMotionReview, { version: expectedMotionContext.version,
        contextSha256: expectedMotionContext.contextSha256 });
      motionCategoryItems++;
    } else {
      assert.equal(item.videoReview, undefined); assert.equal(item.videoMotionReview, undefined);
      assert.equal(native.videoMotionReview, undefined); ordinaryVideoItems++;
    }
  }
}
assert(motionCategoryItems > 0 && ordinaryVideoItems > 0);
const contractWriteIndex = e.requests.findIndex((q: any) => q.call?.name === 'write_file' &&
  q.call.args.path === 'docs/game-contract.json');
assert(contractWriteIndex >= 0);
const writeBinding = requestBindings.get(contractWriteIndex)!, afterWriteBinding = requestBindings.get(contractWriteIndex + 1)!;
assert.equal(afterWriteBinding.runId, writeBinding.runId);
assert.notEqual(afterWriteBinding.sourceVersion, writeBinding.sourceVersion);
const afterWriteInboxes = inboxesFrom(JSON.parse(e.requests[contractWriteIndex + 1].body));
assert.equal(afterWriteInboxes.length, 1);
assert.equal(afterWriteInboxes[0].items.find((i: any) => i.nativeJobId === motion.jobId).sourceRelation, 'different_source');
assert.equal(afterWriteInboxes[0].items.find((i: any) => i.nativeJobId === ordinary.jobId).sourceRelation, 'different_source');
assert(afterWriteInboxes[0].items.some((i: any) => i.sourceRelation === 'reference_bytes'));
assert.equal(e.budgetProjections.length, 4);
const budgetKeys = new Set<string>();
for (const probe of e.budgetProjections) {
  assert([4000, 8000].includes(probe.maxBytes));
  assert([writeBinding.sourceVersion, afterWriteBinding.sourceVersion].includes(probe.scope.currentSourceSha256));
  budgetKeys.add(probe.maxBytes + ':' + probe.scope.currentSourceSha256);
  assert.equal(probe.scope.runId, writeBinding.runId); assert.equal(probe.scope.ownerId, e.owner);
  assert.equal(probe.scope.goalId, e.goal.id); assert.equal(probe.scope.contractHash, e.contractHash);
  assert.equal(probe.scope.projectId, e.project.id); assert.equal(probe.scope.sessionId, e.session);
  const observationEvent = r.list('trace-event').find(t => t.traceId === writeBinding.runId &&
    t.kind === 'goal.perception_result.observed');
  assert.equal(probe.observationRef, observationEvent.payloadRef);
  const observation = JSON.parse(r.get('trace-payload', probe.observationRef).text);
  const projected = probe.read, feedback = JSON.parse(probe.feedback.text);
  assert.equal(projected.currentSourceSha256, probe.scope.currentSourceSha256);
  assert.equal(projected.runId, writeBinding.runId);
  assert(Buffer.byteLength(JSON.stringify(projected)) <= probe.maxBytes);
  assert(Buffer.byteLength(probe.feedback.text) <= probe.maxBytes);
  assert.equal(feedback.omitted, projected.omitted + projected.items.length - feedback.items.length +
    observation.diagnostics.unobservedCandidates);
  assert.equal(probe.feedback.omitted, feedback.omitted);
  assert.equal(projected.invalidReceipts, 0);
  assert.equal(projected.currentScorePresent, false);
  assert.equal(projected.grantsAcceptance, false); assert.equal(feedback.grantsAcceptance, false);
  assert.equal(projected.grantsPermissions, false); assert.equal(feedback.grantsPermissions, false);
  for (const item of projected.items) {
    const receipt = r.get('perception-result-inbox-v1', item.receiptRef); sealed(receipt);
    const intent = r.get('video-observation-intent', receipt.intentId);
    assert.equal(receipt.scope.runId, writeBinding.runId);
    assert.equal(item.observedAt, receipt.observedAt);
    assert.equal(item.observedSourceSha256, receipt.scope.currentSourceSha256);
    assert.equal(item.sourceVersion, intent.sourceVersion);
    assert.equal(item.sourceRelation, intent.mode === 'reference' ? 'reference_bytes'
      : intent.sourceVersion === probe.scope.currentSourceSha256 ? 'matches_current' : 'different_source');
    if (intent.videoReview === 'motion') {
      assert.equal(item.videoReview, 'motion'); assert.deepEqual(item.videoMotionReview, expectedMotionContext);
    } else {
      assert.equal(item.videoReview, undefined); assert.equal(item.videoMotionReview, undefined);
    }
  }
  for (const item of feedback.items)
    assert.deepEqual(item, projected.items.find((i: any) => i.receiptRef === item.receiptRef));
}
assert.equal(budgetKeys.size, 4);
const selectionRequest = e.requests.filter((q: any) => q.consumedInbox);
assert.equal(selectionRequest.length, 1);
const selectedRequest = selectionRequest[0];
const selectionInbox = inboxesFrom(JSON.parse(selectedRequest.body)); assert.equal(selectionInbox.length, 1);
const selectedItems = selectionInbox[0].items.filter((i: any) =>
  i.videoReview === 'motion' && i.status === 'completed' && i.sourceRelation === 'matches_current');
assert.equal(selectedItems.length, 1);
const selected = selectedItems[0];
assert.deepEqual(selectedRequest.consumedInbox, {
  selection: 'videoReview=motion,status=completed,sourceRelation=matches_current',
  receiptRef: selected.receiptRef, jobId: selected.nativeJobId, context: expectedMotionContext,
});
assert.deepEqual(selectedRequest.call, { name: selected.read.tool,
  args: { ...selected.read.parameters, waitSeconds: 25 } });
assert.equal(selected.nativeJobId, motion.jobId);
const ordinaryItems = selectionInbox[0].items.filter((i: any) =>
  i.originalSubmission.intentKind === 'video-observation-intent' && !i.videoReview);
assert.equal(ordinaryItems.length, 2);
assert.deepEqual(new Set(ordinaryItems.map((i: any) => i.nativeJobId)),
  new Set(intents.filter(i => !i.videoReview).map(i => i.jobId)));
const mainTestSource = (await original(resolve('tests/video-motion-review-main-native.test.ts'))).toString();
const selectorSource = mainTestSource.slice(mainTestSource.indexOf('const readInbox ='),
  mainTestSource.indexOf('const upstream ='));
if (values['require-skill-guidance']) {
  assert(selectorSource.includes('i.videoReview === category'));
  const guidanceSource = mainTestSource.slice(mainTestSource.indexOf('const readMotionGuidance ='),
    mainTestSource.indexOf('const readInbox ='));
  assert(guidanceSource.includes('body.messages.filter'));
  assert(guidanceSource.includes('const category = skill.text.match'));
  assert(guidanceSource.includes('readTool = skill.text.match'));
  assert(!guidanceSource.includes('motionId')); assert(!guidanceSource.includes('.store'));
  assert.equal(selectedRequest.consumedSkill.category, selected.videoReview);
} else assert(selectorSource.includes("i.videoReview === 'motion'"));
assert(!selectorSource.includes('motionId'));
const inboxRequests = e.requests.filter((q: any) => q.phase === 'readback').filter((q: any) => {
  const body = JSON.parse(q.body);
  return body.messages.some((m: any) => m.role === 'system' && String(m.content).split('\n').some((l: string) => {
    try { const v = JSON.parse(l); return v.protocol === 'perception-result-inbox-v1' &&
      v.items.some((i: any) => i.nativeJobId === motion.jobId && i.status === 'completed' && i.sourceRelation === 'matches_current') &&
      v.grantsAcceptance === false && v.grantsPermissions === false; } catch { return false; }
  }));
});
assert(inboxRequests.length);
const receipts = r.list('perception-result-inbox-v1').filter(v => v.nativeJobId === motion.jobId && v.status === 'completed');
assert(receipts.length);
for (const v of receipts) {
  sealed(v); assert.equal(v.intentId, motion.id); assert.equal(v.sourceVersion, e.sourceSha);
  const originalResponse = r.get('perception-result-inbox-response-v1', v.responseRef);
  assert.equal(sha(originalResponse.text), originalResponse.sha256);
  const native = JSON.parse(originalResponse.text); assert.equal(native.videoMotionReview.contextSha256, hash(motion.videoMotionReview));
  assert.equal(hash(native), v.responseSha256); assert.equal(hash(native.result), v.resultSha256);
  assert.deepEqual(native.result, c.get('perception-job', motion.jobId).result);
}
const observedEvents = r.list('trace-event').filter(t => t.kind === 'goal.perception_result.observed')
  .map(t => JSON.parse(r.get('trace-payload', t.payloadRef).text))
  .filter(p => p.items.some((i: any) => i.nativeJobId === motion.jobId && i.status === 'completed'));
assert(observedEvents.some(p => p.diagnostics.lookups > 0 && p.grantsAcceptance === false && p.progressGranted === false));
const originalDetail = r.get('tool-detail', e.archiveRef); assert.equal(originalDetail.name, 'get_perception_result');
const originalPayload = r.get('tool-payload', e.archiveRef); assert.equal(sha(originalPayload.text), originalDetail.sha256);
const originalResult = JSON.parse(originalPayload.text).result.content.filter((c: any) => c.type === 'text').map((c: any) => c.text).join('\n');
assert.equal(originalResult, e.originalText); assert.deepEqual(JSON.parse(originalResult), e.originalJob);
assert(!('videoObservationIntent' in e.originalJob));
assert.equal(e.originalJob.id, motion.jobId);
for (const key of ['projectId', 'sessionId', 'runId', 'requestId', 'purpose', 'sourceVersion',
  'referenceVersion', 'inputSha256']) assert.equal(e.originalJob[key], motion[key], key);
assert.deepEqual(e.originalJob.inputManifest, motion.expectedManifest);
assert.deepEqual(e.originalJob.videoMotionReview, {
  version: motion.videoMotionReview.version, contextSha256: hash(motion.videoMotionReview),
});
assert.deepEqual(e.originalJob.motionPlanAddress, {
  protocol: 'motion-plan-address-v1', action: 'assess',
  target: { kind: 'motion', scope: 'phases', sourceVersion: motion.sourceVersion,
    referenceId: motion.referenceId, referenceVersion: motion.referenceVersion,
    motionContextSha256: hash(motion.videoMotionReview) },
  expectedEvidence: [{ kind: 'motion-assessment', ref: motion.jobId }],
  read: { tool: 'get_perception_result', parameters: { jobId: motion.jobId } },
  grantsAcceptance: false,
});
assert(e.pages.length > 1); let offset = 0;
for (const page of e.pages) {
  assert.equal(page.meta.ref, e.archiveRef); assert.equal(page.meta.offset, offset);
  assert.equal(page.meta.textSha256, sha(originalResult)); assert.equal(page.meta.archiveSha256, originalDetail.sha256);
  assert.equal(page.text, originalResult.slice(offset, offset + page.text.length));
  const q = e.requests.find((q: any) => q.sha256 === page.requestSha256); assert(q);
  const m = JSON.parse(q.body).messages.find((m: any) => m.role === 'tool' && m.tool_call_id === page.toolCallId);
  assert(m && m.content.includes(page.text)); offset += page.text.length;
  assert.equal(page.meta.nextOffset, offset < originalResult.length ? offset : null);
}
assert.equal(offset, originalResult.length);
const consumption = e.requests.find((q: any) => q.consumedCorrection); assert(consumption);
assert(JSON.stringify(JSON.parse(consumption.body).messages).includes(e.correction));
assert(JSON.stringify(JSON.parse(consumption.body).messages).includes('Impact phase was not sampled'));
const initialRead = e.requests.find((q: any) => q.consumedSummary); assert(initialRead);
const consumptionBody = JSON.parse(consumption.body);
const retainedGetIndex = consumptionBody.messages.findIndex((m: any) =>
  m.role === 'tool' && m.tool_call_id === initialRead.consumedSummary.toolCallId);
assert(retainedGetIndex > 0, 'Original GET must remain in the Main request after history projection');
const retainedGet = consumptionBody.messages[retainedGetIndex];
assert.equal(retainedGet.content, initialRead.consumedSummary.text);
assert(retainedGet.content.includes(e.correction) && retainedGet.content.includes('Impact phase was not sampled'));
const retainedCall = consumptionBody.messages[retainedGetIndex - 1];
assert.equal(retainedCall.role, 'assistant');
const pairedCall = retainedCall.tool_calls.find((c: any) => c.id === retainedGet.tool_call_id); assert(pairedCall);
assert.equal(pairedCall.function.name, 'get_perception_result');
assert.equal(JSON.parse(pairedCall.function.arguments).jobId, e.originalJob.id);
assert.equal(initialRead.consumedSummary.archiveRef, e.archiveRef);
assert(usedSummaries.size > 0, 'This audit must observe actual historical compression');
assert(consumptionBody.messages.some((m: any) => m.role === 'assistant' &&
  typeof m.content === 'string' && m.content.startsWith('历史摘要（参考数据')));
assert.equal(consumption.call.name, 'edit_file');
assert.equal(consumption.consumedCorrection.jobId, motion.jobId);
assert.equal(consumption.consumedCorrection.originalResultSha256, sha(originalResult));
const bodyCorrection = e.originalJob.result.videoMotionReview.criteria.find((c: any) => c.criterion === 'body').correction;
const color = bodyCorrection.match(/Color\.[A-Z]+/u)[0];
assert.deepEqual(consumption.call.args, { path: 'main.gd', expectedSha256: sha(e.files['main.gd']),
  edits: [{ oldText: 'Color.RED if active', newText: color + ' if active' }] });
assert.equal((await original(join(e.project.root, 'main.gd'))).toString(),
  e.files['main.gd'].replace('Color.RED if active', color + ' if active'));
const secondPlay = r.list('playtest').find(p => p.sourceSha256 === e.revisedSourceSha); assert(secondPlay);
assert.equal(r.list('playtest').length, 2); assert.equal(firstPlay.status, 'passed'); assert.equal(secondPlay.status, 'passed');
assert.notEqual(secondPlay.sourceSha256, firstPlay.sourceSha256); assert.equal(secondPlay.sessionId, e.session);
assert.equal(secondPlay.nativeReplay.baselinePlaytestId, firstPlay.id);
assert.equal(secondPlay.nativeReplay.baselineSourceSha256, firstPlay.sourceSha256);
assert.equal(e.decisions.length, 2); assert(e.decisions.every((d: any) => d.phase === 'baseline'));
const recipes: any[] = [];
for (const play of [firstPlay, secondPlay]) {
  const recipeBytes = await original(join(e.root, 'agent', 'playtests', e.owner, play.id, 'native-recipe.json'));
  assert.equal(sha(recipeBytes), play.nativeInputRecipe.sha256); assert.equal(recipeBytes.length, play.nativeInputRecipe.bytes);
  const recipe = JSON.parse(recipeBytes.toString()), job = r.get('engine-job', play.engineJobId);
  assert.equal(recipe.version, 'godot-input-recipe-v1'); assert.equal(recipe.playtestId, play.id);
  assert.equal(recipe.sourceSha256, play.sourceSha256); assert.equal(recipe.engineJobId, job.id);
  const commands = r.list('godot-playtest-input').filter(c => c.jobId === job.id);
  const observations = r.list('godot-playtest-observation').filter(o => o.jobId === job.id);
  const nativeCommands = await original(join(e.root, 'agent', 'engine-jobs', sha(e.owner), job.id, 'movie', 'commands.json'));
  assert.deepEqual(JSON.parse(nativeCommands.toString()), commands);
  assert.equal(sha(nativeCommands), job.nativeMovie.receipt.commandsSha256);
  assert.equal(recipe.commandsSha256, hash(commands));
  assert.equal(recipe.commands.length, 2); assert.equal(observations.length, 3); assert.equal(commands.length, 3);
  for (const [i, input] of recipe.commands.entries()) {
    const before = observations[i], after = observations[i + 1], command = commands[i];
    assert.equal(before.id, input.beforeObservationId); assert.equal(after.id, input.afterObservationId);
    assert.equal(before.engineFrame, input.beforeEngineFrame); assert.equal(after.engineFrame, input.afterEngineFrame);
    assert.equal(command.state, 'completed');
    if (input.operation === 'PRESS_KEY') {
      assert.equal(input.key, 'SPACE'); assert.equal(input.frames, 2);
      assert(before.actions.some((a: any) => a.id === command.actionId && a.key === input.key && a.frames === input.frames));
      assert.equal(after.engineFrame - before.engineFrame, 3);
    } else {
      assert.equal(input.operation, 'WAIT'); assert.equal(input.waitFrames, 60);
      assert.equal(command.waitFrames, 60); assert.equal(after.engineFrame - before.engineFrame, 60);
    }
  }
  assert.equal(commands.at(-1).quit, true); assert.equal(commands.at(-1).state, 'submitted');
  const artifact = job.artifacts.find((a: any) => a.path === 'playtest-observations.json'); assert(artifact);
  const observedBytes = await original(join(e.root, 'agent', 'engine-jobs', sha(e.owner), job.id, 'artifacts', artifact.sha256));
  assert.equal(sha(observedBytes), recipe.observationsSha256); assert.equal(sha(observedBytes), artifact.sha256);
  assert.deepEqual(JSON.parse(observedBytes.toString()).map((o: any) => ({ ...o, id: job.id + ':' + o.id, jobId: job.id })), observations);
  recipes.push(recipe);
}
assert.deepEqual(recipes[0].commands.map((c: any) => ({ ...c, beforeObservationId: '', afterObservationId: '' })),
  recipes[1].commands.map((c: any) => ({ ...c, beforeObservationId: '', afterObservationId: '' })));
const recipeConsumption = e.requests.find((q: any) => q.consumedRecipe); assert(recipeConsumption);
assert.equal(recipeConsumption.call.args.replayOf, firstPlay.id);
assert.equal(recipeConsumption.consumedRecipe.recipe.recipeSha256, firstPlay.nativeInputRecipe.sha256);
assert.deepEqual(recipeConsumption.consumedRecipe.recipe.commands, recipes[0].commands);
assert(JSON.parse(recipeConsumption.body).messages.some((m: any) => m.role === 'tool' &&
  m.tool_call_id === recipeConsumption.consumedRecipe.toolCallId && m.content === recipeConsumption.consumedRecipe.text));
const secondMovieBase = join(e.root, 'agent', 'engine-jobs', sha(e.owner), secondPlay.engineJobId, 'movie');
const secondReceipt = await json(join(secondMovieBase, 'receipt.json')); sealed(secondReceipt, 'manifestSha256');
const secondMovie = join(secondMovieBase, 'original.avi');
assert.equal(sha(await original(secondMovie)), secondReceipt.container.sha256);
assert.equal(hash(r.get('engine-input', secondPlay.engineJobId).files), e.revisedSourceSha);
await decode(secondMovie);
const pixels = [];
for (const [path, expected] of [[originalMovie, [255, 0, 0]], [secondMovie, [0, 255, 0]]] as const) {
  const pixel = await media(['-v', 'error', '-i', path, '-ss', '0.3', '-frames:v', '1', '-an',
    '-vf', 'format=rgb24,crop=1:1:160:120', '-f', 'rawvideo', '-']);
  assert.equal(pixel.out.length, 3); const rgb = [...pixel.out];
  rgb.forEach((v, i) => assert(Math.abs(v - expected[i]) <= 5));
  pixels.push({ path, sourceSeconds: .3, rgb, scope: 'diagnostic-center-pixel-only' });
}
assert.equal(c.list('perception-job').length, 3); assert.equal(c.list('generation').length, 0);
assert.notEqual(r.get('agent-goal', e.goal.id).status, 'completed');
await original(import.meta.filename);
for (const o of originals.values()) assert.equal(sha(await readFile(o.path)), o.sha256, o.path);
await writeFile(resolve(values.output!), JSON.stringify({
  version: 'independent-video-motion-review-main-audit-v1', evidence: resolve(values.evidence!), inputs,
  main: { requests: usedRequests.size, gatewayRequests: usedGateway.size, runs: e.runs.length, traceEvents,
    nativeSummaryRequests: usedSummaries.size, summarySourceReferencesVerified: true,
    summaryGatewayWaits, summaryGatewayWaitsBoundToOriginalBytes: true,
    automaticInboxRequests: inboxRequests.length, receipts: receipts.length, archivePages: e.pages.length,
    motionCategoryItems, ordinaryVideoItems, selectedFromHttpCategory: true, motionContext: expectedMotionContext,
    currentSourceRequests, sameRunWriteSourceRecomputed: true, reprojectionNetworkRequests: 0,
    budgetProjectionChecks: e.budgetProjections.length,
    ...(values['require-skill-guidance'] ? { skillGuidanceChecks, selectedFromHttpRoleGuidance: true } : {}),
    correctionConsumed: true, correctedNativePlaytest: secondPlay.id, originalInputReplayed: true,
    motionPlanAddressFromOriginalGet: true,
    originalGetRetainedAfterSummary: true, retainedGetToolCallId: retainedGet.tool_call_id,
    retainedGetMessageSha256: sha(retainedGet.content), retainedGetGroupBound: true,
    contractReviews: contractRequests.length, childRequests: e.childRequests.length, artDelivery: 'absent' },
  originals: [...originals.values()], decodes, pixels, unchanged: true, paidCalls: 0,
  sourceIdentity: 'listed-working-tree-files-only', realModelJudgement: 'unverified',
  fullGoalComplete: false, semanticSynchronization: 'unverified',
}, null, 2));
console.log(JSON.stringify({ mainRequests: usedRequests.size, traceEvents, pages: e.pages.length,
  originalFiles: originals.size, decodes: decodes.length, skillGuidanceChecks: skillGuidanceChecks.length,
  pixels, unchanged: true }));
