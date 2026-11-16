// Read-only builtin-only original evidence audit. No production mapper, Store,
// controller, formatter, model or task submitter is imported.
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { spawnSync } from 'node:child_process';
import { readFile, readdir, writeFile } from 'node:fs/promises';
import { join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { DatabaseSync } from 'node:sqlite';
import { parseArgs } from 'node:util';

const { values } = parseArgs({ options: {
  source: { type: 'string' }, built: { type: 'string' }, log: { type: 'string' }, output: { type: 'string' },
  runtime: { type: 'string' },
} });
assert(values.log && values.output);
assert(!values.runtime || ['source', 'built'].includes(values.runtime));
assert(values.runtime === 'source' ? values.source : values.runtime === 'built' ? values.built : values.source && values.built);
const sha = (v: string | Uint8Array) => createHash('sha256').update(v).digest('hex');
const digest = (v: unknown) => sha(JSON.stringify(v));
const originals = new Map<string, { path: string; bytes: number; sha256: string }>();
async function read(path: string) {
  path = resolve(path); const b = await readFile(path), previous = originals.get(path);
  if (previous) assert.equal(sha(b), previous.sha256);
  else originals.set(path, { path, bytes: b.length, sha256: sha(b) });
  return b;
}
const json = async (path: string) => JSON.parse((await read(path)).toString());
const text = (v: any): string => typeof v === 'string' ? v : v.filter((p: any) => p.type === 'text').map((p: any) => p.text).join('\n');
async function records(path: string, owner: string) {
  await read(path); assert.equal((await readFile(path + '-wal').catch(() => Buffer.alloc(0))).length, 0);
  const db = new DatabaseSync(path, { readOnly: true }); let entries: any[];
  try { entries = db.prepare('SELECT kind,id,data FROM records WHERE owner=? ORDER BY rowid').all(owner)
    .map((r: any) => ({ ...r, value: JSON.parse(r.data) })); } finally { db.close(); }
  const list = (kind: string) => entries.filter(e => e.kind === kind).map(e => e.value);
  const get = (kind: string, id: string) => {
    const found = entries.filter(e => e.kind === kind && e.id === id); assert.equal(found.length, 1, kind + ':' + id); return found[0].value;
  };
  const events = list('trace-event'), details = list('tool-detail');
  const payload = (e: any) => {
    const p = get('trace-payload', e.payloadRef); assert.equal(sha(p.text), p.sha256);
    assert.equal(p.sha256, e.payloadSha256); return JSON.parse(p.text);
  };
  let count = 0;
  for (const h of list('trace-head')) {
    let previous = ''; const chain = events.filter(e => e.traceId === h.id).sort((a, b) => a.sequence - b.sequence);
    for (const [i, e] of chain.entries()) {
      const { hash, ...body } = e; assert.equal(digest(body), hash); assert.equal(e.previousHash, previous);
      assert.equal(e.sequence, i + 1); previous = hash; count++; if (e.payloadRef) payload(e);
    }
    assert.equal(h.sequence, chain.length); assert.equal(h.lastHash, previous);
  }
  assert.equal(count, events.length);
  const tool = (id: string) => {
    const d = details.find(d => d.toolCallId === id); assert(d);
    assert.equal(d.id, sha(`${d.projectId}\0${d.runId}\0${d.toolCallId}`));
    const p = get('tool-payload', d.id); assert.equal(sha(p.text), d.sha256); assert.equal(p.text.length, d.payloadChars);
    assert.equal(events.filter(e => e.kind === 'tool.finished' && e.toolDetailRef === d.id).length, 1);
    const raw = JSON.parse(p.text); assert.equal(raw.isError, d.isError); return { d, raw, result: text(raw.result.content) };
  };
  for (const d of details) tool(d.toolCallId);
  return { list, get, events, details, payload, tool };
}
function wav(b: Buffer) {
  assert.equal(b.toString('ascii', 0, 4), 'RIFF'); assert.equal(b.toString('ascii', 8, 12), 'WAVE');
  assert.equal(b.readUInt32LE(4) + 8, b.length);
  let rate = 0, channels = 0, data: Buffer | undefined;
  for (let at = 12; at + 8 <= b.length;) {
    const n = b.readUInt32LE(at + 4), start = at + 8; assert(start + n <= b.length);
    const tag = b.toString('ascii', at, at + 4);
    if (tag === 'fmt ') {
      assert.equal(b.readUInt16LE(start), 1); assert.equal(b.readUInt16LE(start + 14), 16);
      channels = b.readUInt16LE(start + 2); rate = b.readUInt32LE(start + 4);
    }
    if (tag === 'data') { assert(!data); data = b.subarray(start, start + n); }
    at = start + n + n % 2;
  }
  assert(data && rate && channels); return { rate, channels, data, samples: data.length / channels / 2 };
}
function rows(pages: any[]) {
  assert(pages.length); let offset = 0, header = ''; const result: any[] = [];
  for (const [i, p] of pages.entries()) {
    const { rows: rr, offset: _, nextOffset: __, ...body } = p;
    assert(!header || digest(body) === header); header = digest(body); assert.equal(p.offset, offset);
    rr.forEach((r: any, j: number) => assert.equal(r.index, offset + j)); result.push(...rr); offset = result.length;
    assert.equal(p.nextOffset, offset < p.total ? offset : null); assert.equal(p.nextOffset === null, i === pages.length - 1);
    assert.equal(p.acceptance, false); assert.equal(p.semanticSynchronization, 'unverified');
  }
  assert.equal(result.length, pages[0].total); return result;
}
const decodes: any[] = [], decodedCache = new Map<string, { bytes: Buffer; log: string }>();
function decode(decoder: string, input: string | Buffer, args: string[]) {
  const key = digest([decoder, typeof input === 'string' ? input : sha(input), args]);
  if (decodedCache.has(key)) return decodedCache.get(key)!;
  const command = ['-nostdin', '-v', 'info', '-copyts', '-i', typeof input === 'string' ? input : 'pipe:0', ...args];
  const r = spawnSync(decoder, command, { input: typeof input === 'string' ? undefined : input,
    timeout: 60000, maxBuffer: 64 * 1024 * 1024 });
  assert.equal(r.status, 0, r.stderr.toString().slice(-2000));
  const out = { bytes: r.stdout, log: r.stderr.toString() }; decodedCache.set(key, out);
  decodes.push({ command, inputSha256: typeof input === 'string' ? undefined : sha(input),
    outputSha256: sha(out.bytes), outputBytes: out.bytes.length, logSha256: sha(out.log) }); return out;
}
function pictures(decoder: string, input: string | Buffer) {
  const d = decode(decoder, input, ['-an', '-vf', 'scale=1:1,showinfo', '-vsync', '0', '-pix_fmt', 'rgb24', '-f', 'rawvideo', 'pipe:1']);
  const bases = [...d.log.matchAll(/config in time_base:\s*(\d+)\/(\d+)/g)]; assert(bases.length);
  const times = [...d.log.matchAll(/\bn:\s*(\d+)\s+pts:\s*(-?\d+)\s+pts_time:\S+/g)].map((m, i) => {
    assert.equal(Number(m[1]), i); return Number(m[2]) * Number(bases[0][1]) / Number(bases[0][2]);
  });
  assert.equal(d.bytes.length, times.length * 3);
  return { times, pixels: times.map((_, i) => [...d.bytes.subarray(i * 3, i * 3 + 3)]) };
}
function audioFrames(decoder: string, input: string) {
  const d = decode(decoder, input, ['-vn', '-af', 'asettb=1/sr,ashowinfo', '-c:a', 'pcm_s16le', '-f', 's16le', 'pipe:1']);
  let firstSample = 0, rate = 0;
  const frames = [...d.log.matchAll(/Parsed_ashowinfo_\d+[^\n]*?\bn:(\d+)\s+pts:(-?\d+)[^\n]*?\brate:(\d+)\s+nb_samples:(\d+)/g)]
    .map((m, i) => {
      assert.equal(Number(m[1]), i); if (rate) assert.equal(Number(m[3]), rate); else rate = Number(m[3]);
      const f = { ptsSamples: Number(m[2]), firstSample, frameCount: Number(m[4]) }; firstSample += f.frameCount; return f;
    });
  assert(frames.length && rate); return { ...d, frames, rate };
}
function tone(decoder: string, bytes: Buffer) {
  const pcm = decode(decoder, bytes, ['-vn', '-ac', '1', '-ar', '24000', '-f', 's16le', 'pipe:1']).bytes;
  // Independent 1ms RMS plus positive zero crossings, rather than the fixture
  // policy's 10ms 880Hz Fourier threshold.
  let first = -1;
  for (let i = 0; i + 24 <= pcm.length / 2; i += 24) {
    let sum = 0; for (let j = 0; j < 24; j++) sum += (pcm.readInt16LE((i + j) * 2) / 32768) ** 2;
    if (Math.sqrt(sum / 24) > .035) { first = i; break; }
  }
  assert(first > 0); const crossings: number[] = [];
  for (let i = first + 300; i < Math.min(first + 4000, pcm.length / 2); i++)
    if (pcm.readInt16LE((i - 1) * 2) <= 0 && pcm.readInt16LE(i * 2) > 0) crossings.push(i);
  assert(crossings.length > 50);
  const hz = 24000 * (crossings.length - 1) / (crossings.at(-1)! - crossings[0]); assert(Math.abs(hz - 880) < 5);
  return { firstBlockSample: first, measuredHz: hz, rmsBlockSamples: 24 };
}
await read(fileURLToPath(import.meta.url));
const log = (await read(values.log!)).toString();
if (!values.runtime) for (const [key, n] of [['tests', 2], ['pass', 2], ['fail', 0], ['cancelled', 0], ['skipped', 0]] as const)
  assert(new RegExp(`(?:^|\\n)(?:ℹ |# )${key} ${n}(?:\\n|$)`).test(log), key);
else assert(log.includes('✔ ordinary ' + values.runtime + ' Main calibrates four originals'));
const cases: any[] = [];
const inputs = [['source', values.source!], ['built', values.built!]] as const;
for (const [runtime, path] of inputs.filter(([runtime]) => !values.runtime || values.runtime === runtime)) {
  const e = await json(path); assert(log.includes(path)); assert(e.passed); assert.equal(e.runtime, runtime);
  assert.equal(e.protocol, 'four-side-player-repair-main-native-v1'); assert.deepEqual(e.errors, []);
  assert.equal(e.paidCalls, 0); assert.equal(e.evaluatedCaseWrites, 0); assert.equal(e.fullGoalComplete, false);
  assert.equal(e.realModelSemantics, 'unverified'); assert.deepEqual(e.sourceAtStart, e.sourceAtEnd);
  for (const p of e.sourceAtStart) assert.equal(sha(await read(p.path)), p.sha256);
  await read(e.decoderPath);
  const local = await records(join(e.root, 'agent/local.sqlite'), e.owner), cloud = await records(join(e.root, 'api/server.sqlite'), e.owner);
  const jobs = cloud.list('perception-job'), plays = [local.get('playtest', e.baseline.id), local.get('playtest', e.played.id)];
  assert.equal(jobs.length, 6); assert.equal(local.list('playtest').length, 2);
  assert.equal(cloud.list('generation').length, 0);
  for (const kind of ['agent-goal', 'subagent-task', 'goal-completion-candidate']) assert.equal(local.list(kind).length, 0);
  const stock = cloud.get('skill', e.stock.id); assert.deepEqual(stock, e.stock); assert.equal(stock.content.length, 4000);
  const skill = local.details.filter(d => d.name === 'read_skill_resource'); assert.equal(skill.length, 1);
  const page = JSON.parse(local.tool(skill[0].toolCallId).result); assert.equal(page.data.text, stock.content);
  assert.equal(page.data.nextOffset, null); assert.equal(page.data.sha256, page.version);
  assert.deepEqual(page, e.skillReads[0]);
  const usedRequests = new Set<string>(), usedGateways = new Set<number>();
  for (const w of e.wires) {
    assert.equal(sha(w.body), w.sha256); assert.equal(sha(w.reply.body), w.reply.sha256);
    const body = JSON.parse(w.body), request = local.events.find(ev => ev.kind === 'model.request' && !usedRequests.has(ev.id) &&
      digest([local.payload(ev).messages, local.payload(ev).tools]) === digest([body.messages, body.tools]));
    assert(request); usedRequests.add(request.id);
    for (const ev of local.events.filter(ev => ev.kind === 'model.http_request' && ev.traceId === request.traceId && ev.spanId === request.spanId)) {
      const p = local.payload(ev).requestBody;
      const i = e.gatewayWires.findIndex((g: any, i: number) => !usedGateways.has(i) && g.sha256 === p.sha256); assert(i >= 0);
      usedGateways.add(i); const g = e.gatewayWires[i]; assert.equal(sha(g.body), g.sha256); assert.equal(g.bytes, p.bytes);
      const gateway = JSON.parse(g.body); assert.equal(digest([gateway.messages, gateway.tools]), digest([body.messages, body.tools]));
    }
    const delta = JSON.parse(w.reply.body.split('\n').find((s: string) => s.startsWith('data: {'))!.slice(6)).choices[0].delta;
    for (const c of delta.tool_calls ?? []) {
      const t = local.tool(c.id); assert.equal(t.d.name, c.function.name);
      assert.deepEqual(t.raw.arguments, JSON.parse(c.function.arguments)); assert.equal(t.d.isError, false);
    }
  }
  assert.equal(usedRequests.size, e.wires.length); assert.equal(usedGateways.size, e.gatewayWires.length);
  for (const a of e.archives) {
    const d = local.details.find(d => d.id === a.ref); assert(d); const t = local.tool(d.toolCallId);
    assert.equal(sha(t.result), a.sha256); assert.deepEqual(JSON.parse(t.result), a.value);
    let assembled = '', complete = false;
    for (const w of e.wires) for (const m of JSON.parse(w.body).messages.filter((m: any) => m.role === 'tool')) {
      const s = text(m.content), match = /\{\n  "ref": "[a-f0-9]{64}",[\s\S]*?\n\}/u.exec(s); if (!match) continue;
      const h = JSON.parse(match[0]); if (h.ref !== a.ref || complete || h.offset !== assembled.length) continue;
      const fragment = s.slice(match.index + match[0].length + 1);
      assert.equal(fragment.length, (h.nextOffset ?? h.totalChars) - h.offset);
      assembled += fragment; complete = h.nextOffset === null;
    }
    assert(complete, a.ref); assert.equal(assembled, t.result);
  }
  for (const j of jobs) {
    const input = cloud.get('perception-input', j.id).input, output = cloud.get('perception-output', j.id);
    assert.equal(digest({ ...input, requestId: undefined }), j.inputSha256); assert.equal(sha(output.text), j.outputSha256);
    const normalized = JSON.parse(output.text);
    for (const o of normalized.observations) if (o.timeBasis === 'clip-relative') {
      const clip = j.inputManifest.find((m: any) => m.id === o.evidenceId); assert(clip);
      o.startSeconds += clip.seconds; o.endSeconds += clip.seconds; o.timeBasis = 'source-absolute';
    }
    assert.deepEqual(normalized, j.result);
    const request = cloud.get('perception-request', j.id), response = cloud.get('perception-response', j.id);
    const { sha256: rh, ...rb } = request, { sha256: sh, ...sb } = response;
    assert.equal(digest(rb), rh); assert.equal(digest(sb), sh); assert.equal(response.requestArchiveSha256, rh);
    const w = e.perceptions.find((w: any) => w.sha256 === request.requestBodySha256); assert(w);
    assert.equal(sha(w.body), w.sha256); assert.equal(sha(w.reply.body), w.reply.sha256);
    assert.equal(JSON.parse(w.reply.body).choices[0].message.content, output.text);
    assert.equal(Boolean(input.videos?.length), !Boolean(input.audios?.length)); // Separate modalities.
    assert.equal((input.videos || input.audios).length, 2);
  }
  assert.equal(e.apiWires.filter((w: any) => w.method === 'POST' && w.url === '/api/perception').length, 6);
  const refs = new Map<string, any>();
  for (const r of [e.reference, e.suppliedReference]) {
    const folder = join(e.root, 'agent/reference-media', sha(e.owner), r.id), originalPath = join(folder, 'original');
    assert.equal(sha(await read(originalPath)), r.sha256);
    assert.equal(r.sha256, sha(await read(r.id === e.reference.id ? e.fixturePath : 'examples/游戏录屏.mp4')));
    const originalAudio = audioFrames(e.decoderPath, originalPath);
    const native = await json(join(folder, 'audio-container-v2/native-frames.json'));
    assert.deepEqual(native.frames, originalAudio.frames);
    const receipt = await json(join(folder, 'audio-container-v2/receipt.json'));
    assert.equal(receipt.timeline.decodedFramesSha256, digest(originalAudio.frames));
    const pcm = wav(await read(join(folder, 'audio-container-v2/audio.wav')));
    const model = decode(e.decoderPath, originalPath, ['-vn', '-af',
      'asettb=1/sr,asetpts=N,aresample=24000:async=0,aformat=sample_fmts=s16:channel_layouts=mono', '-c:a', 'pcm_s16le', '-f', 's16le', 'pipe:1']);
    assert(model.bytes.equals(pcm.data));
    refs.set(r.id, { originalPath, audio: originalAudio, pcm });
  }
  const media = new Map<string, any>(), recipes = new Map<string, any>();
  for (const play of plays) {
    assert.equal(play.status, 'passed'); assert.equal(play.inputActions, 1);
    const folder = join(e.root, 'agent/playtests', e.owner, play.id), preview = local.get('game-preview', play.previewId);
    assert.equal(digest(preview.snapshot.files), play.sourceSha256); assert.equal(preview.sourceSha256, play.sourceSha256);
    for (const f of preview.snapshot.files) {
      const b = await read(join(preview.folder, 'project', f.path)); assert.equal(sha(b), f.sha256); assert.equal(b.length, f.bytes);
      if (play.id === e.played.id) assert.equal(sha(await read(join(e.project.root, f.path))), f.sha256);
    }
    const v = play.videoCapture.samples[0], a = play.audioCapture.samples[0], parentPath = join(folder, v.id + '.webm');
    assert.equal(sha(await read(parentPath)), v.webm.sha256);
    const video = pictures(e.decoderPath, parentPath), audio = audioFrames(e.decoderPath, parentPath);
    assert.deepEqual(video.times, v.timeline.frameSeconds); assert.deepEqual(audio.frames, v.audio.frames);
    const native = wav(await read(join(folder, v.id + '.audio-source.wav'))), pcm = wav(await read(join(folder, a.id + '.wav')));
    assert(audio.bytes.equals(native.data));
    assert(decode(e.decoderPath, join(folder, v.id + '.audio-source.wav'),
      ['-vn', '-ac', '1', '-ar', '24000', '-f', 's16le', 'pipe:1']).bytes.equals(pcm.data));
    media.set(play.id, { video, audio, pcm, a, v });
    const inputBytes = await read(join(folder, 'browser-inputs.json')), input = JSON.parse(inputBytes.toString());
    const traceBytes = await read(join(folder, 'trace.json')), trace = JSON.parse(traceBytes.toString());
    assert.equal(sha(inputBytes), play.browserInputLog.sha256); assert.equal(input.playtestId, play.id);
    const transitions = trace.filter((t: any) => t.executed); assert.equal(input.receipts.length, transitions.length);
    const observations = new Map<string, any>();
    for (const row of trace) for (const key of ['observation', 'after', 'stopMatch', 'stopHoldObservation', 'finalObservation', 'observedState'])
      if (row?.[key]?.id) observations.set(row[key].id, row[key]);
    for (const [i, r] of input.receipts.entries()) {
      assert.equal(r.protocol, 'browser-input-receipt-v1'); assert.equal(r.provenance, 'host-browser-rpc');
      assert.equal(r.commandIndex, i + 1); assert(r.rpcCommandId > 0 && r.sourceWebContentsId > 0);
      assert(BigInt(r.endedMonotonicNs) >= BigInt(r.startedMonotonicNs));
      if (i) { assert(r.rpcCommandId > input.receipts[i - 1].rpcCommandId);
        assert(BigInt(r.startedMonotonicNs) >= BigInt(input.receipts[i - 1].endedMonotonicNs)); }
      assert.deepEqual(transitions[i].receipt, r);
      const before = observations.get(r.observationId), after = observations.get(r.afterObservationId); assert(before && after);
      assert.equal(transitions[i].after.id, after.id);
      const c = r.command, action = before.actions.find((a: any) => a.id === c.actionId); assert(action);
      assert.equal(c.operation, action.operation);
      if (c.operation === 'PRESS_KEY') { assert.equal(c.key, 'Space'); assert.equal(c.holdMs, 20);
        assert.equal(action.key, 'SPACE'); assert.equal(before.gameState.inputs, 0); assert.equal(after.gameState.inputs, 1); }
      else { assert.equal(c.operation, 'WAIT'); assert(c.waitMs > 0); }
    }
    const request = local.get('browser-playtest-request', play.id);
    assert.equal(digest(request.request), request.sha256); assert.equal(request.sha256, play.browserRequestSha256);
    const recipeBytes = await read(join(folder, 'browser-recipe.json')), recipe = JSON.parse(recipeBytes.toString());
    assert.equal(sha(recipeBytes), play.browserInputRecipe.sha256); assert.equal(recipe.requestSha256, request.sha256);
    assert.equal(recipe.receiptsSha256, sha(inputBytes)); assert.equal(recipe.traceSha256, sha(traceBytes));
    assert.deepEqual(recipe.commands, input.receipts.map((r: any) => r.command));
    assert.equal(recipe.commandsSha256, digest(recipe.commands)); assert.deepEqual(recipe.request, request.request);
    assert.equal(recipe.sourceSha256, play.sourceSha256); assert.equal(recipe.timing, 'host-command-durations-only');
    assert.equal(recipe.commands.filter((c: any) => c.operation === 'PRESS_KEY').length, 1);
    const stop = play.stopEvidence.match, stopBytes = await read(join(folder, stop.evidenceRef));
    assert.equal(sha(stopBytes), stop.evidenceSha256); assert.equal(JSON.parse(stopBytes.toString()).state.finished, true);
    for (const a of play.assertions) { assert(a.passed); assert.equal(a.field, 'inputs'); assert.equal(a.observed, 1); }
    recipes.set(play.id, { recipe, sha256: sha(recipeBytes) });
  }
  const originalRecipe = recipes.get(e.baseline.id), replayRecipe = recipes.get(e.played.id);
  assert.deepEqual(originalRecipe.recipe.commands, replayRecipe.recipe.commands);
  const core = (r: any) => {
    const { requestId: _, maxDurationSeconds: __, videoSample: ___, audioSampleSeconds: ____, audioSampleWhen: _____,
      captureTargets: ______, motionProbe: _______, ...v } = r; return v;
  };
  assert.deepEqual(core(originalRecipe.recipe.request), core(replayRecipe.recipe.request));
  assert.equal(e.played.inputReplay.recipeSha256, originalRecipe.sha256); assert.equal(e.played.requestIds.length, 0);
  assert.equal(e.played.inputReplay.confirmedCommands, originalRecipe.recipe.commands.length);
  assert.equal(e.played.inputReplay.acceptance, false);
  const recipeTool = local.details.filter(d => d.name === 'read_playtest_log'); assert.equal(recipeTool.length, 1);
  const recipeView = JSON.parse(local.tool(recipeTool[0].toolCallId).result);
  assert.deepEqual(recipeView, e.recipe); assert.deepEqual(recipeView.commands, originalRecipe.recipe.commands);
  assert.equal(recipeView.recipeSha256, originalRecipe.sha256);
  const edit = local.details.filter(d => d.name === 'edit_file'); assert.equal(edit.length, 1);
  const editArgs = local.tool(edit[0].toolCallId).raw.arguments;
  const sourceReads = local.details.filter(d => d.name === 'read_file'); assert.equal(sourceReads.length, 1);
  const sourceRead = local.tool(sourceReads[0].toolCallId);
  const sourceContents = sourceRead.result.split('\n<file_contents untrusted="true">\n')[1]?.split('\n</file_contents>')[0];
  assert.equal(sourceContents, e.source);
  const sourceHeader = JSON.parse(sourceRead.result.split('\n').find((s: string) => s.startsWith('{'))!);
  assert.equal(sourceHeader.sha256, sha(e.source)); assert.equal(sourceRead.raw.arguments.path, 'index.html');
  assert.equal(editArgs.expectedSha256, sha(e.source)); assert.equal(editArgs.oldText, 'const SOUND_DELAY_SECONDS=.65;');
  assert.equal(editArgs.newText, 'const SOUND_DELAY_SECONDS=.1;');
  assert.equal((await read(join(e.project.root, 'index.html'))).toString(), e.source.replace(editArgs.oldText, editArgs.newText));
  const replay = e.decisions.find((d: any) => d.call?.args?.replayOf).call.args;
  assert.deepEqual(replay, { replayOf: e.baseline.id, expectedSourceSha256: e.played.sourceSha256,
    expectedRecipeSha256: originalRecipe.sha256 });
  const videoSeals: any[] = [];
  const videoFolder = join(e.root, 'agent/video-observations', e.owner);
  for (const f of await readdir(videoFolder)) if (f.endsWith('.json'))
    videoSeals.push({ path: join(videoFolder, f.slice(0, -5)), manifest: await json(join(videoFolder, f)) });
  let totalRows = 0; const signalMeasurements: any[] = [];
  for (const item of e.packets) {
    const p = item.value, { inventorySha256, ...body } = p; assert.equal(digest(body), inventorySha256);
    assert.equal(p.status, 'mapped'); assert.equal(p.eventIdentity, 'unknown'); assert.equal(p.onsetAccuracy, 'unknown');
    assert.equal(p.clockAlignment, 'unverified'); assert.equal(p.semanticSynchronization, 'unverified'); assert.equal(p.acceptance, false);
    assert(!('mappedDeltaRangeSeconds' in p));
    const selection = e.packetRequests.find((r: any) => r.mode === item.mode); assert.deepEqual(selection.args.eventEvidence, p.selection);
    // Ordinary permission/bootstrap refresh can precede the two media GETs.
    // Match media effects specifically; do not call bootstrap a resubmission.
    assert.deepEqual(e.effects.slice(selection.effectOffset).filter((e: any) => e.url.startsWith('/api/perception/')).slice(0, 2), [
      { method: 'GET', url: '/api/perception/' + p.selection.video.jobId },
      { method: 'GET', url: '/api/perception/' + p.selection.audio.jobId },
    ]);
    const m = media.get(p.parent.playtestId), r = refs.get(p.reference.id); assert(m && r);
    assert.equal(p.parent.sourceSha256, plays.find(j => j.id === p.parent.playtestId).sourceSha256);
    const observedTimes: any = {};
    for (const kind of ['actualVideo', 'referenceVideo', 'actualAudio', 'referenceAudio']) {
      const b = p.observations[kind], rr = rows(p.mappingPages[kind]); totalRows += rr.length;
      assert.equal(b.mappingPagesSha256, digest(p.mappingPages[kind])); assert.equal(b.rowCount, rr.length);
      const j = jobs.find(j => j.id === b.jobId); assert(j); assert.deepEqual(b.observation, j.result.observations[b.observationIndex]);
      assert.equal(b.observationSha256, digest(b.observation)); assert.deepEqual(b.unknowns, j.result.unknowns);
      assert(b.observationIndex > 0); assert(!b.observation.text.startsWith('Untimed'));
      const input = cloud.get('perception-input', j.id).input;
      if (kind.endsWith('Video')) {
        const vi = local.list('video-observation-intent').find(i => i.jobId === j.id); assert(vi);
        const actual = kind === 'actualVideo', mh = actual ? vi.windowManifestSha256 : vi.referenceWindowManifestSha256;
        const seal = videoSeals.find(s => s.manifest.manifestSha256 === mh); assert(seal);
        const { manifestSha256, ...sb } = seal.manifest; assert.equal(digest(sb), manifestSha256);
        const bytes = await read(seal.path + '.mp4'); assert.equal(sha(bytes), seal.manifest.mp4.sha256);
        const clip = input.videos.find((v: any) => v.id === b.evidenceId); assert(clip);
        assert.equal(sha(Buffer.from(clip.data, 'base64')), sha(bytes));
        assert.equal(clip.offsetSeconds, seal.manifest.offsetSeconds);
        assert.equal(seal.manifest.sourceSha256, actual ? p.parent.containerSha256 : p.reference.sourceSha256);
        const parentPictures = actual ? m.video : pictures(e.decoderPath, r.originalPath);
        const originalTimes = parentPictures.times.filter((t: number) =>
          t >= seal.manifest.window.startSeconds - 1e-9 &&
          t < seal.manifest.window.startSeconds + seal.manifest.window.durationSeconds - 1e-9);
        assert.deepEqual(seal.manifest.sourceFrameSeconds, originalTimes);
        const pic = pictures(e.decoderPath, bytes);
        pic.times.forEach((t, i) => assert(Math.abs(t - seal.manifest.mp4.frameSeconds[i]) < .00002));
        // The delivered clip starts at its first original frame, which can be
        // later than a requested non-frame-aligned window boundary.
        const point = b.observation.startSeconds - clip.offsetSeconds;
        const delivered = pic.times.findIndex(t => Math.abs(t - point) < .00002);
        assert(delivered >= 0); assert.equal(rr.length, 1); assert.equal(rr[0].sourceSeconds, seal.manifest.sourceFrameSeconds[delivered]);
        observedTimes[kind] = rr[0].sourceSeconds;
        if (item.mode !== 'unrelated' || actual) {
          const first = pic.pixels.findIndex(c => c[0] > 200 && c[1] < 30 && c[2] < 30); assert(first > 0);
          assert.equal(delivered, first); assert(pic.pixels.slice(0, first).every(c => c[0] < 30));
        }
      } else if (kind === 'actualAudio') {
        const ai = local.list('playtest-audio-observation-intent').find(i => i.jobId === j.id); assert(ai);
        const a = input.audios.find((a: any) => a.id === b.evidenceId), bytes = Buffer.from(a.data, 'base64'), delivered = wav(bytes);
        const win = ai.actualAudioWindow.window;
        assert(delivered.data.equals(m.pcm.data.subarray(win.startSample * 2, win.endSample * 2)));
        const sample = Math.round((b.observation.startSeconds - m.a.offsetSeconds) * 24000);
        const frameIndex = m.audio.frames.findIndex((f: any) => sample * m.audio.rate / 24000 >= f.firstSample &&
          sample * m.audio.rate / 24000 < f.firstSample + f.frameCount); assert(frameIndex >= 0);
        const f = m.audio.frames[frameIndex], point = (f.ptsSamples + Math.floor(sample * m.audio.rate / 24000) - f.firstSample) / m.audio.rate;
        assert.equal(rr.length, 1); assert.equal(rr[0].frameIndex, frameIndex); assert.equal(rr[0].seconds, point); assert.equal(rr[0].endSeconds, point);
        observedTimes[kind] = point;
        const measured = tone(e.decoderPath, bytes); signalMeasurements.push({ mode: item.mode, side: kind, ...measured });
      } else {
        const ai = local.list('playtest-audio-observation-intent').find(i => i.jobId === j.id), sample = ai.reference.sample;
        const bytes = Buffer.from(input.audios.find((a: any) => a.id === b.evidenceId).data, 'base64'), delivered = wav(bytes);
        const selected = Buffer.concat(sample.segments.map((s: any) => r.pcm.data.subarray(s.parentStartSample * 2, s.parentEndSample * 2)));
        assert(delivered.data.equals(selected)); assert.equal(digest(sample.segments), sample.mappingSha256);
        const target = Math.round(b.observation.startSeconds * 24000);
        const segmentIndex = sample.segments.findIndex((s: any) => target >= s.firstSample && target < s.firstSample + s.frameCount); assert(segmentIndex >= 0);
        const s = sample.segments[segmentIndex], point = Math.floor(s.ptsSamples + (target - s.firstSample) * r.audio.rate / 24000) / r.audio.rate;
        assert.equal(rr.length, 1); assert.equal(rr[0].segmentIndex, segmentIndex); assert.equal(rr[0].seconds, point); assert.equal(rr[0].endSeconds, point);
        observedTimes[kind] = point;
        if (item.mode !== 'unrelated') signalMeasurements.push({ mode: item.mode, side: kind, ...tone(e.decoderPath, bytes) });
      }
    }
    if (item.mode !== 'unrelated') {
      const association = e.associations.find((a: any) => a.mode === item.mode).value;
      assert.equal(association.acceptance, false); assert.equal(association.parent.playtestId, p.parent.playtestId);
      const delta = observedTimes.actualAudio - observedTimes.actualVideo;
      assert.deepEqual(association.mappedDeltaRangeSeconds, [delta, delta]);
      if (item.mode === 'baseline') assert(delta > .2);
      else assert(e.associations.find((a: any) => a.mode === 'baseline').value.mappedDeltaRangeSeconds[0] - delta > .35);
    }
  }
  const correspondence = e.decisions.filter((d: any) => d.correspondence).map((d: any) => d.correspondence);
  assert.equal(correspondence.length, 3);
  assert.equal(correspondence[0].identity, 'unsupported'); assert.equal(correspondence[0].mayReadSchedulingSource, false);
  for (const c of correspondence) {
    const p = e.packets.find((p: any) => p.value.inventorySha256 === c.packetInventorySha256).value;
    for (const [kind, b] of Object.entries(p.observations) as [string, any][]) {
      assert.equal(c.descriptions[kind].description, b.observation.text);
      assert.equal(c.descriptions[kind].descriptionSha256, b.observationSha256); assert.deepEqual(c.descriptions[kind].unknowns, b.unknowns);
    }
    assert.equal(c.acceptance, false); assert.equal(c.clockAlignment, 'unverified'); assert(c.deferred.includes('subtract independent reference/actual clocks'));
  }
  assert.deepEqual(e.history, e.completedJobs.map((j: any) => j.id));
  for (const b of e.boundaries) assert(b.effects.every((e: any) => e.method === 'GET'));
  for (const name of ['old-packet-cannot-verify-changed-source', 'wrong-selected-reference', 'swapped-video-indices', 'changed-parent-seal'])
    assert(e.boundaries.find((b: any) => b.name === name).result.error);
  const unknown = e.boundaries.find((b: any) => b.name === 'unknown-audio-keeps-unavailable').result;
  assert.equal(unknown.status, 'unavailable');
  for (const kind of ['actualAudio', 'referenceAudio']) {
    assert(!unknown.observations[kind].observation); assert.deepEqual(unknown.observations[kind].unknowns, []);
    assert.deepEqual(rows(unknown.mappingPages[kind]), []);
  }
  for (const run of e.runs) assert.deepEqual(local.get('run', run.id), run);
  cases.push({ runtime, mainRequests: usedRequests.size, gatewayAttempts: usedGateways.size, traceEvents: local.events.length,
    toolArchives: local.details.length, fullArchivesConsumed: e.archives.length, pairedJobs: jobs.length, fourSidePackets: e.packets.length,
    originalRows: totalRows, originalPlaytests: plays.length, originalCommands: originalRecipe.recipe.commands.length,
    confirmedReplayCommands: e.played.inputReplay.confirmedCommands, newReplayDecisionRequests: e.played.requestIds.length,
    historicalGETs: e.history.length, boundaryCases: e.boundaries.length, skillContentSha256: sha(stock.content),
    unrelatedReferenceRepairAuthorized: false, sourceCASVerified: true, originalCommandsVerified: true,
    fixtureCorrespondence: 'controlled-fixture-only', signalMeasurements, fullGoalComplete: false });
}
for (const p of originals.values()) assert.equal(sha(await readFile(p.path)), p.sha256);
const report = { protocol: 'four-side-player-repair-independent-audit-v1', passed: true, cases, decodes,
  originals: [...originals.values()], independentBuiltinOnly: true, originalBytesUnchanged: true,
  runtimeScope: cases.map(c => c.runtime), bothRuntimesVerified: cases.length === 2,
  paidCalls: 0, evaluatedCaseWrites: 0, realModelAutonomy: false, semanticSynchronization: 'unverified',
  exactOnsetVerified: false, crossClockAlignmentVerified: false, wholeGameFidelityVerified: false, fullGoalComplete: false };
await writeFile(resolve(values.output!), JSON.stringify(report, null, 2) + '\n');
console.log(JSON.stringify({ output: resolve(values.output!), passed: true, cases, originals: originals.size }));
