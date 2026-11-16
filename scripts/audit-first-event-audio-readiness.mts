import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { readFile, writeFile } from 'node:fs/promises';
import { join, resolve } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { parseArgs } from 'node:util';
import { authenticateReferenceRuntime } from './reference-game-runtime.mjs';
import { inspectPcm16Wav } from '../packages/shared/wav.ts';

const { values } = parseArgs({ options: {
  control: { type: 'string' }, candidate: { type: 'string' }, output: { type: 'string' },
} });
assert(values.control && values.candidate && values.output);
const sha = (bytes: Buffer | string) => createHash('sha256').update(bytes).digest('hex');
/** Independent sliding Goertzel measurement of the sealed canonical PCM. */
function band(bytes: Buffer, hz: number) {
  const frames = (bytes.length - 44) / 2, size = 4096;
  assert(frames >= size);
  const omega = 2 * Math.PI * hz / 24000, coefficient = 2 * Math.cos(omega);
  let max = 0;
  for (let start = 0; start + size <= frames; start += 800) {
    let previous = 0, older = 0, weights = 0;
    for (let i = 0; i < size; i++) {
      const weight = 0.5 - 0.5 * Math.cos(2 * Math.PI * i / (size - 1));
      const next = bytes.readInt16LE(44 + 2 * (start + i)) / 32768 * weight + coefficient * previous - older;
      older = previous; previous = next; weights += weight;
    }
    max = Math.max(max, 2 * Math.sqrt(previous ** 2 + older ** 2 - coefficient * previous * older) / weights);
  }
  return max;
}
const groups: any[] = [];
for (const [label, path, legacy] of [['control', values.control, true], ['candidate', values.candidate, false]] as const) {
  const root = resolve(path), cases: any[] = [];
  let runtime: any;
  for (const name of ['first-event', 'dispose-pending', 'failed-retry']) {
    const raw = await readFile(join(root, name, 'receipt.json')), receipt = JSON.parse(raw.toString());
    assert.equal(receipt.legacyControl, legacy); assert.equal(receipt.modelCalls, 0);
    assert.equal(receipt.mediaGenerationCalls, 0); assert.equal(receipt.gameFidelityAcceptance, false);
    const current = await authenticateReferenceRuntime(receipt.runtime.root, receipt.runtime.sha256);
    if (runtime) assert.equal(current.sha256, runtime.sha256); else runtime = current;
    const module = await readFile(join(root, name, 'web-audio.mjs'));
    assert.equal(sha(module), receipt.receipt.sha256);
    assert.equal(sha(await readFile(join(receipt.dir, 'project', receipt.receipt.path))), sha(module));
    assert.deepEqual(receipt.args, { mode: 'web-audio-runtime', outputDir: 'runtime/audio' });
    const nativeReceipt = JSON.parse(receipt.result.content[0].text);
    assert.deepEqual(nativeReceipt, receipt.receipt);
    assert.equal(module.length, nativeReceipt.bytes);
    assert.equal(sha(await readFile(join(root, name, 'index.html'))), sha(await readFile(join(receipt.dir, 'project/index.html'))));
    for (const reply of receipt.replies) {
      const bytes = await readFile(join(receipt.dir, 'project', reply.file));
      assert.equal(bytes.length, reply.bytes); assert.equal(sha(bytes), reply.sha256);
    }
    const wav = await readFile(join(root, name, 'actual.wav')), webm = await readFile(join(root, name, 'actual.webm'));
    const capture = receipt.capture;
    assert.equal(sha(wav), capture.wavSha256); assert.equal(wav.length, capture.wavBytes);
    assert.equal(sha(webm), capture.webmSha256); assert.equal(webm.length, capture.webmBytes);
    assert.equal(webm.readUInt32BE(0), 0x1a45dfa3);
    assert.equal(capture.hostAudioMuted, true); assert.equal(capture.enableLocalEcho, false);
    const pcm = inspectPcm16Wav(wav, 1_800_000, 31, { channels: 1, sampleRate: 24000, mismatch: 'Bad capture PCM' });
    assert.equal(pcm.frameCount, capture.frameCount);
    assert.equal(pcm.durationSeconds, capture.durationSeconds);
    assert(BigInt(capture.endedMonotonicNs) > BigInt(capture.startedMonotonicNs));
    const music = band(wav, 440), event = band(wav, 880);
    if (name === 'first-event') {
      assert.equal(receipt.observation.gameState.played, !legacy);
      assert(music > 0.04);
      assert(legacy ? event < 0.004 : event > 0.06);
      if (!legacy) {
        assert.equal(receipt.pending.gameState.phase, 'loading');
        assert.equal(receipt.observation.gameState.blocked, false);
        assert.equal(receipt.observation.gameState.firstReport.effects.hit.voices, 1);
        assert.equal(receipt.observation.gameState.audio.effects.hit.voices, 0);
      }
    }
    if (name === 'dispose-pending') {
      assert.equal(pcm.silent, true); assert.equal(receipt.observation.gameState.audio.state, 'closed');
    }
    if (name === 'failed-retry') {
      assert.equal(receipt.failed.gameState.phase, legacy ? 'started' : 'failed');
      assert.equal(receipt.retried.gameState.played, !legacy);
      assert.equal(receipt.hits, 2); assert.equal(receipt.music, 1);
      assert.equal(receipt.replies.filter((reply: any) => reply.path === '/hit.wav' && reply.status === 503).length, 1);
      if (!legacy) { assert.match(receipt.failed.gameState.error, /Audio HTTP 503/); assert(event > 0.06); }
    }
    cases.push({ name, receiptSha256: sha(raw), moduleSha256: sha(module), wavSha256: sha(wav),
      webmSha256: sha(webm), pcm, independentBands: { music, event }, replies: receipt.replies.length });
  }
  const raw = await readFile(join(root, 'main/receipt.json')), main = JSON.parse(raw.toString());
  assert.equal(main.paidCalls, 0); assert.equal(main.gameFidelityAcceptance, false);
  assert.equal(main.runtime.sha256, runtime.sha256);
  assert.equal(sha(await readFile(join(main.projectRoot, main.receipt.path))), cases[0].moduleSha256);
  const database = join(main.dir, 'agent/local.sqlite'), before = sha(await readFile(database));
  const db = new DatabaseSync(database, { readOnly: true });
  let events = 0, archives = 0;
  db.exec('BEGIN');
  try {
    const all = (kind: string) => (db.prepare('SELECT data FROM records WHERE kind=? AND owner=?').all(kind, main.owner) as { data: string }[]).map(row => JSON.parse(row.data));
    const get = (kind: string, id: string) => { const row = all(kind).find(row => row.id === id); assert(row); return row; };
    const chain = all('trace-event').filter(row => row.traceId === main.runId).sort((a,b) => a.sequence - b.sequence);
    let previous = '';
    for (const [i, row] of chain.entries()) {
      const { hash, ...body } = row; assert.equal(row.sequence, i + 1); assert.equal(row.previousHash, previous);
      assert.equal(sha(JSON.stringify(body)), hash); previous = hash;
      if (row.payloadRef) {
        const payload = get('trace-payload', row.payloadRef);
        assert.equal(sha(payload.text), payload.sha256); assert.equal(row.payloadSha256, payload.sha256);
      }
      if (row.kind === 'tool.finished') {
        const detail = get('tool-detail', row.toolDetailRef), payload = get('tool-payload', detail.id);
        assert.equal(detail.state, 'completed'); assert.equal(detail.isError, false);
        assert.equal(sha(payload.text), detail.sha256); archives++;
        if (detail.name === 'prepare_game_asset') assert.deepEqual(JSON.parse(JSON.parse(payload.text).result.content[0].text), main.receipt);
      }
    }
    events = chain.length;
    const head = get('trace-head', main.runId); assert.equal(head.sequence, events); assert.equal(head.lastHash, previous);
    const run = get('run', main.runId); assert.equal(run.status, 'completed'); assert.equal(run.projectId, main.projectId);
    const requests = chain.filter(row => row.kind === 'model.request');
    assert.equal(requests.length, 4); assert.equal(archives, 3);
    assert.equal(main.gateway.length, 4); assert.equal(main.requests.length, 4);
    for (const [i, row] of requests.entries()) {
      const declared = JSON.parse(get('trace-payload', row.payloadRef).text);
      const gateway = main.gateway[i], upstream = main.requests[i];
      assert.equal(sha(gateway.body), gateway.sha256); assert.equal(sha(upstream.body), upstream.sha256);
      const gw = JSON.parse(gateway.body), up = JSON.parse(upstream.body);
      assert.deepEqual(gw.messages, up.messages); assert.deepEqual(gw.tools, up.tools);
      assert.deepEqual(declared.messages, up.messages); assert.deepEqual(declared.tools, up.tools);
    }
    if (!legacy) {
      assert(main.requests[1].body.includes('await其完成再进入玩法及触发首个声音'));
      assert(main.requests[3].body.includes('await Promise.all'));
    }
    db.exec('COMMIT');
  } finally { db.close(); }
  assert.equal(sha(await readFile(database)), before);
  await authenticateReferenceRuntime(runtime.root, runtime.sha256);
  groups.push({ label, root, runtime, cases, main: { receiptSha256: sha(raw), events, archives, requests: 4, dbUnchanged: true } });
}
assert.notEqual(groups[0].cases[0].moduleSha256, groups[1].cases[0].moduleSha256);
const originals: any[] = [];
for (const engine of ['three', 'godot']) {
  const root = '/private/tmp/lightmao-engine-evaluation-tools/' + engine + '-recording-11';
  const receipt = JSON.parse((await readFile(join(root, 'receipt.json'))).toString());
  const database = join(root, 'api/server.sqlite'), before = sha(await readFile(database));
  const db = new DatabaseSync(database, { readOnly: true }); db.exec('BEGIN');
  try {
    const rows = (kind: string) => (db.prepare('SELECT data FROM records WHERE kind=? AND owner=?').all(kind, receipt.owner) as { data: string }[]).map(row => JSON.parse(row.data));
    const assets = rows('asset'), generations = rows('generation').filter(row => row.kind === 'audio');
    const clips = [];
    for (const job of generations.filter(row => row.status === 'completed')) {
      const asset = assets.find(row => row.id === job.assetId); assert(asset);
      const bytes = await readFile(join(root, 'api/generation-cache', job.id + '.bin'));
      assert.equal(sha(bytes), asset.sha256);
      const pcm = inspectPcm16Wav(bytes, 12_000_000, 121);
      for (const key of ['durationSeconds', 'sampleRate', 'channels', 'rms', 'peak'] as const) assert.equal(pcm[key], job.audioOutput[key]);
      clips.push({ jobId: job.id, assetId: asset.id, sha256: asset.sha256, pcm });
    }
    originals.push({ engine, clips, states: generations.map(row => ({ jobId: row.id, status: row.status })), dbUnchanged: true });
    db.exec('COMMIT');
  } finally { db.close(); }
  assert.equal(sha(await readFile(database)), before);
}
await writeFile(resolve(values.output), JSON.stringify({
  protocol: 'lightmao-first-event-audio-readiness-audit-v1', verified: true,
  at: new Date().toISOString(), groups, originals, paidCalls: 0,
  originalCaseWrites: 0, gameFidelityAcceptance: false,
  scope: 'frozen-worker-and-desktop-native-pcm-plus-full-frozen-Main-API-protocol; controlled-tones-only',
}, null, 2) + '\n', { flag: 'wx', mode: 0o600 });
console.log(JSON.stringify({ output: resolve(values.output), verified: true,
  mainEvents: groups.reduce((n, group) => n + group.main.events, 0),
  nativeCaptures: groups.reduce((n, group) => n + group.cases.length, 0),
  originalCompletedClips: originals.reduce((n, row) => n + row.clips.length, 0),
  paidCalls: 0, gameFidelityAcceptance: false }));
