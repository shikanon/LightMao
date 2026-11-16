import test from 'node:test';
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { createServer } from 'node:http';
import { spawnSync } from 'node:child_process';
import { mkdtemp, mkdir, readFile, realpath, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { createApi } from '../apps/api/server.ts';
import { createLocalAgent } from '../apps/agent/server.ts';
import { IsolatedExecutor } from '../apps/agent/isolation.ts';
import { detectFfmpeg, runMediaProcess } from '../apps/agent/media-runtime.ts';
import { captureNativeGatewayBodies } from './native-gateway-capture.ts';
import type { Run } from '../packages/shared/types.ts';

const sha = (v: string | Uint8Array) => createHash('sha256').update(v).digest('hex');
const text = (v: any): string => typeof v === 'string' ? v : Array.isArray(v)
  ? v.filter(p => p.type === 'text').map(p => text(p.text)).join('\n') : '';
const monitored = [
  'apps/agent/audio-fidelity-context.ts', 'apps/agent/tool-context.ts', 'apps/agent/perception-tools.ts',
  'apps/agent/reference-media.ts', 'apps/agent/playtests.ts', 'apps/agent/saved-playtest-audio-context.ts',
  'apps/desktop/playtest-worker.cjs', 'dist/runtime/file-worker.cjs',
  'tests/main-audio-fidelity-decision-native.test.ts',
];
const sources = () => Promise.all(monitored.map(async path => ({ path, sha256: sha(await readFile(path)) })));
const source = `<!doctype html><meta charset="utf-8"><title>Unpaid audio diagnostic fixture</title>
<canvas width="320" height="240"></canvas><script type="application/json" data-lightmao-playtest></script>
<script>
let inputs=0,pressedAt;const c=document.querySelector('canvas').getContext('2d');
const ac=new AudioContext(),o=ac.createOscillator(),g=ac.createGain();o.frequency.value=440;g.gain.value=.06;
o.connect(g).connect(ac.destination);o.start();ac.resume();
addEventListener('keydown',e=>{if(e.code==='Space'&&!e.repeat&&!inputs){inputs++;pressedAt=performance.now();ac.resume()}});
function draw(t){c.fillStyle=inputs?'#f00':'#000';c.fillRect(0,0,320,240);
document.querySelector('[data-lightmao-playtest]').textContent=JSON.stringify({state:{inputs,
phase:inputs?'hit':'ready',finished:!!inputs&&t-pressedAt>1600},
actions:inputs?[]:[{id:'hit',label:'Hit',key:'SPACE',holdMs:20}]});requestAnimationFrame(draw)}
requestAnimationFrame(draw);
</script>`;
type Call = { id: string; name: string; args: any };
function toolText(body: any, id: string) {
  const m = body.messages.find((m: any) => m.role === 'tool' && m.tool_call_id === id);
  assert(m, 'Required actual Main tool result: ' + id); return text(m.content);
}
function wireJson(s: string): any {
  for (const line of s.split('\n')) {
    try { const v = JSON.parse(line); if (v && typeof v === 'object') return v; } catch {}
  }
}
function archivePage(s: string) {
  const m = /\{\n  "ref": "[a-f0-9]{64}",[\s\S]*?\n\}/u.exec(s); assert(m);
  const header = JSON.parse(m[0]), fragment = s.slice(m.index + m[0].length + 1);
  assert.equal(fragment.length, (header.nextOffset ?? header.totalChars) - header.offset);
  return { header, fragment };
}

// The Main selector sees only actual upstream HTTP messages. Store is used
// solely after execution to authenticate evidence. Semantic model judgments
// are explicit unpaid fixtures; the submitted WAV/PCM and browser input are real.
test('Main recovers an independent audio mismatch from its wire and repairs before replaying real input', {
  skip: process.platform !== 'darwin', timeout: 480000,
}, async () => {
  const root = await realpath(await mkdtemp('/tmp/lm-main-audio-fidelity-decision-'));
  const before = await sources(), decoder = await detectFfmpeg(); assert(decoder);
  const input = join(root, 'input'); await mkdir(input);
  const executor = new IsolatedExecutor(join(root, 'source-sandbox'));
  try {
    assert.equal((await executor.ready()).available, true);
    await runMediaProcess(executor, decoder, input, [
      '-f', 'lavfi', '-i', 'sine=frequency=880:duration=0.8:sample_rate=24000',
      '-c:a', 'pcm_s16le', 'reference.wav',
    ]);
  } finally { await executor.close(); }
  const original = await readFile(join(input, 'reference.wav'));
  const wires: any[] = [], decisions: any[] = [], apiWires: any[] = [], errors: string[] = [], runs: Run[] = [];
  const initial: any[] = [], recovered: any[] = [], archiveReads: any[] = [], probes: any[] = [];
  let local: Awaited<ReturnType<typeof createLocalAgent>>, owner = '', passed = false;
  let stage = 'references', round = 0, calls = 0, serial = 0, last: Call | undefined;
  let referenceId = '', selection: any, baseline = '', current = '', playtestId = '', parent: any;
  let resultRef = '', archive = '', offset: number | null = 0, archiveKind = '', review: any;
  let originalJob = '', fileSha = '', oldText = '', newText = '', previewSha = '', finalReview: any, historical: any;
  const actualWindow = { startSample: 4800, endSample: 16800 };
  const upstream = createServer(async (req, res) => {
    try {
      const chunks: Buffer[] = []; for await (const chunk of req) chunks.push(Buffer.from(chunk));
      const raw = Buffer.concat(chunks).toString(), body = JSON.parse(raw);
      const parts = body.messages.flatMap((m: any) => Array.isArray(m.content) ? m.content : []);
      const audio = parts.filter((p: any) => p.type === 'input_audio');
      const wire: any = { kind: audio.length ? 'audio' : body.stream ? 'main' : 'review',
        round, stage, body: raw, sha256: sha(raw), bytes: Buffer.byteLength(raw) }; wires.push(wire);
      const finishJson = (content: object) => {
        const reply = JSON.stringify({ choices: [{ message: { role: 'assistant', content: JSON.stringify(content) },
          finish_reason: 'stop' }], usage: { total_tokens: 100 } });
        wire.reply = { body: reply, sha256: sha(reply), bytes: Buffer.byteLength(reply) };
        res.writeHead(200, { 'content-type': 'application/json' }).end(reply);
      };
      if (audio.length) {
        assert.equal(audio.length, 2);
        const context = JSON.parse(parts.find((p: any) => p.type === 'text').text), protocol = context.audioFidelityReview;
        assert(protocol); assert.deepEqual(context.evidence.map((e: any) => e.id), ['actual-audio', 'reference-audio']);
        const tones = audio.map((a: any, index: number) => {
          const bytes = Buffer.from(a.input_audio.data, 'base64');
          assert.equal(sha(bytes), protocol[index ? 'reference' : 'actual'].sha256);
          const decoded = spawnSync(decoder.path, ['-v', 'error', '-i', 'pipe:0', '-ac', '1', '-ar', '24000',
            '-f', 's16le', 'pipe:1'], { input: bytes, timeout: 10000 });
          assert.equal(decoded.status, 0, decoded.stderr.toString());
          const crossings: number[] = [];
          for (let i = 2; i < decoded.stdout.length; i += 2)
            if (decoded.stdout.readInt16LE(i - 2) <= 0 && decoded.stdout.readInt16LE(i) > 0) crossings.push(i / 2);
          assert(crossings.length > 100);
          const hz = Math.round(24000 * (crossings.length - 1) / (crossings.at(-1)! - crossings[0]));
          const tone = Math.abs(hz - 440) < 8 ? 440 : Math.abs(hz - 880) < 8 ? 880 : 0;
          assert(tone); probes.push({ wireSha256: wire.sha256, evidenceId: context.evidence[index].id,
            sha256: sha(bytes), frames: decoded.stdout.length / 2, crossings: crossings.length, measuredHz: hz, tone });
          return tone;
        });
        assert.equal(tones[1], 880); assert.equal(tones[0], probes.length === 2 ? 440 : 880);
        const differs = tones[0] !== tones[1];
        finishJson({
          summary: 'Explicit unpaid PCM tone comparison fixture; no semantic model judgment. '.repeat(20),
          observations: context.evidence.map((e: any, i: number) => ({ evidenceId: e.id,
            text: 'fixture-tone-hz=' + tones[i], confidence: 1, startSeconds: e.seconds, endSeconds: e.seconds + e.durationSeconds })),
          unknowns: ['Semantic event identity, autonomous real-model reasoning and complete game fidelity remain unverified.'],
          audioFidelityReview: {
            version: protocol.version, decision: differs ? 'revise' : 'faithful',
            criteria: ['music', 'effects', 'speech', 'mix', 'timing'].map(criterion => ({
              criterion, status: criterion === 'effects' && differs ? 'different' : 'matched', confidence: 1,
              ...Object.fromEntries(['actual', 'reference'].map((side, index) => {
                const c = protocol[side];
                return [side, { evidenceId: c.evidenceId,
                  description: criterion === 'effects' ? 'fixture-tone-hz=' + tones[index]
                    : 'Explicit deterministic protocol fixture for this dimension. '.repeat(3),
                  startSeconds: c.offsetSeconds, endSeconds: c.offsetSeconds + c.durationSeconds }];
              })),
            })), uncertainties: [],
          },
        }); return;
      }
      if (!body.stream) {
        finishJson({ action: 'continue', summary: '继续实际音频回执驱动的修复核验，完整游戏未验收。',
          newAttempts: [{ hypothesis: '原双音轨评审可进入源码修复。', steps: ['读取原回执和源码后复验。'], successSignal: '真实录音进入修复决策。' }],
          completionAssessment: { status: 'not_ready', explanation: '完整目标未验证。', missingEvidence: ['完整游戏音画与真实模型自主决策'] } });
        return;
      }
      const decision: any = { round, stage, wireSha256: wire.sha256, inputs: [] };
      const beginArchive = (kind: string, s: string) => {
        resultRef = /详情引用 ([a-f0-9]{64})/u.exec(s)?.[1] || ''; assert(resultRef);
        archive = ''; offset = 0; archiveKind = kind; stage = 'archive';
      };
      if (last) {
        const s = toolText(body, last.id), p = wireJson(s);
        decision.inputs.push({ callId: last.id, textSha256: sha(s) });
        if (last.name === 'list_references' && !last.args.view) {
          const ids = [...new Set([...s.matchAll(/"id":\s*"([a-f0-9-]{36})"/gu)].map(m => m[1]))];
          assert.equal(ids.length, 1); referenceId = ids[0]; stage = 'segments';
        } else if (last.args.timelineView === 'segments') {
          assert(p?.selections.length === 1 && p.nextOffset === null); selection = p.selections[0]; stage = 'capture';
        } else if (last.name === 'run_browser_playtest') {
          playtestId = /^([a-f0-9-]{36}) · passed ·/mu.exec(s)?.[1] || ''; assert(playtestId);
          if (!baseline) baseline = playtestId; else current = playtestId;
          beginArchive('capture', s);
        } else if (last.name === 'inspect_playtest_capture') {
          assert.equal(p?.version, 'playtest-audio-review-context-v1');
          assert.equal(p.observation.status, 'completed'); assert.equal(p.wholeGameAcceptance, false);
          const diagnostic = p.fidelityDiagnostics?.criteria?.find((c: any) => c.criterion === 'effects');
          initial.push({ playtestId, page: p, hasMismatch: diagnostic?.status === 'different',
            wireSha256: wire.sha256, callId: last.id });
          if (!current && diagnostic?.status === 'different') {
            review = { ...p, diagnostic, fromInitial: true };
            originalJob = p.observation.id; stage = 'read-source';
          } else beginArchive(current ? 'current-review' : 'review', s);
        } else if (last.name === 'read_tool_result') {
          const page = archivePage(s); assert.equal(page.header.ref, resultRef);
          assert.equal(page.header.offset, archive.length); archive += page.fragment; offset = page.header.nextOffset;
          archiveReads.push({ kind: archiveKind, ref: resultRef, header: page.header,
            fragmentSha256: sha(page.fragment), wireSha256: wire.sha256, callId: last.id });
          if (offset === null) {
            const v = JSON.parse(archive);
            if (archiveKind === 'capture') {
              assert.equal(v.id, playtestId); parent = (v.runtimeSummary?.audioCapture ?? v.audioCapture).samples[0];
              assert(parent.frameCount >= actualWindow.endSample); stage = 'inspect';
            } else if (archiveKind === 'review' || archiveKind === 'current-review') {
              assert.equal(v.playtestId, playtestId); assert.equal(v.observation.status, 'completed');
              const verdict = v.fidelityVerdict; assert.deepEqual(verdict, v.observation.result.audioFidelityReview);
              recovered.push({ archiveRef: resultRef, value: v, wireSha256: wire.sha256 });
              if (!current) {
                review = { ...v, diagnostic: verdict.criteria.find((c: any) => c.criterion === 'effects'), fromInitial: false };
                originalJob = v.observation.id; stage = 'read-source';
              } else { finalReview = v; stage = 'historical'; }
            } else {
              assert.equal(v.id, originalJob); assert.equal(v.status, 'completed');
              historical = v; assert.equal(v.result.audioFidelityReview.decision, 'revise');
              assert.equal(v.result.audioFidelityReview.criteria.find((c: any) => c.criterion === 'effects').actual.description,
                'fixture-tone-hz=440'); stage = 'done';
            }
          }
        } else if (last.name === 'read_file') {
          const header = wireJson(s); assert.equal(header?.path, 'index.html');
          const code = s.split('\n<file_contents untrusted="true">\n')[1]?.split('\n</file_contents>')[0]; assert(code);
          fileSha = header.sha256; assert.equal(sha(code), fileSha);
          assert.equal(review.diagnostic.status, 'different');
          const actual = /fixture-tone-hz=(\d+)/u.exec(review.diagnostic.actual.description)?.[1];
          const reference = /fixture-tone-hz=(\d+)/u.exec(review.diagnostic.reference.description)?.[1];
          assert(actual && reference && actual !== reference);
          oldText = 'o.frequency.value=' + actual; newText = 'o.frequency.value=' + reference;
          assert(code.includes(oldText));
          decision.repairEvidence = { jobId: originalJob, fromInitial: review.fromInitial,
            diagnostic: review.diagnostic, fileSha, oldText, newText }; stage = 'edit';
        } else if (last.name === 'edit_file') {
          assert(!p?.error); stage = 'preview';
        } else if (last.name === 'start_game_preview') {
          assert(p?.sourceSha256); previewSha = p.sourceSha256; stage = 'replay';
        } else if (last.name === 'get_perception_result') {
          beginArchive('historical', s);
        }
      }
      let call: Call | undefined;
      const emit = (name: string, args: any) => { call = { id: 'wire-audio-decision-' + ++serial, name, args }; };
      if (!calls) emit('load_capabilities', { groups: ['game', 'perception', 'project'] });
      else if (calls >= 8 || stage === 'done') {}
      else if (stage === 'references') emit('list_references', {});
      else if (stage === 'segments') emit('list_references', { referenceId, view: 'audio_timeline', timelineView: 'segments', limit: 16 });
      else if (stage === 'capture') emit('run_browser_playtest', {
        goal: 'Capture actual sound and one Space input', videoSample: { seconds: 4, includeAudio: true },
        maxDurationSeconds: 30, viewport: { width: 320, height: 240 },
        actionRules: [{ when: [{ field: 'inputs', op: 'eq', value: 0 }], actionId: 'hit' }],
        stopWhen: { all: [{ field: 'finished', op: 'eq', value: true }] },
        assertions: [{ field: 'inputs', op: 'eq', value: 1 }],
      });
      else if (stage === 'archive') emit('read_tool_result', { ref: resultRef, view: 'result', offset, limit: 4000 });
      else if (stage === 'inspect') emit('inspect_playtest_capture', {
        playtestId, captureKind: 'audio', audioClipId: parent.id, audioWindow: actualWindow,
        referenceAudio: { referenceId, window: selection }, audioReview: 'fidelity',
      });
      else if (stage === 'read-source') emit('read_file', { path: 'index.html', limit: 4000 });
      else if (stage === 'edit') emit('edit_file', { path: 'index.html', expectedSha256: fileSha, oldText, newText });
      else if (stage === 'preview') emit('start_game_preview', {});
      else if (stage === 'replay') emit('run_browser_playtest', { replayOf: baseline, expectedSourceSha256: previewSha });
      else if (stage === 'historical') emit('get_perception_result', { jobId: originalJob });
      else assert.fail('Unexpected Main stage ' + stage);
      if (call) { assert(body.tools.some((t: any) => t.function.name === call!.name), call.name); calls++; }
      decision.call = call; decisions.push(decision); last = call;
      const delta = call ? { role: 'assistant', tool_calls: [{ index: 0, id: call.id, type: 'function',
        function: { name: call.name, arguments: JSON.stringify(call.args) } }] }
        : { role: 'assistant', content: '已从原音频评审修复并重放真实输入。协议夹具不证明完整游戏保真。' };
      const frame = (delta: object, finish: string | null) => 'data: ' + JSON.stringify({
        id: 'explicit-unpaid-audio-decision', choices: [{ index: 0, delta, finish_reason: finish }],
        ...(finish ? { usage: { prompt_tokens: 1000, completion_tokens: 50, total_tokens: 1050 } } : {}),
      }) + '\n\n';
      const reply = frame(delta, null) + frame({}, call ? 'tool_calls' : 'stop') + 'data: [DONE]\n\n';
      wire.reply = { body: reply, sha256: sha(reply), bytes: Buffer.byteLength(reply) };
      res.writeHead(200, { 'content-type': 'text/event-stream' }).end(reply);
    } catch (error) {
      errors.push(error instanceof Error ? error.message : String(error));
      if (!res.headersSent) res.writeHead(500); res.end('Explicit unpaid audio decision fixture failed');
    }
  });
  await new Promise<void>(done => upstream.listen(0, '127.0.0.1', done));
  const api = await createApi({ dataDir: root, demo: true, arkKey: 'explicit-unpaid-audio-decision',
    arkBase: `http://127.0.0.1:${(upstream.address() as { port: number }).port}` });
  const gatewayWires = captureNativeGatewayBodies(api.app);
  api.app.addHook('onSend', async (req, reply, payload) => {
    if (/^\/api\/perception(?:\/|$)/u.test(req.url)) apiWires.push({ method: req.method, url: req.url,
      request: req.body, status: reply.statusCode, response: typeof payload === 'string' ? payload : String(payload) });
    return payload;
  });
  await api.app.listen({ host: '127.0.0.1', port: 0 });
  local = await createLocalAgent({ dataDir: root, tickMs: 3600000, apiUrl: api.app.listeningOrigin });
  await local.app.listen({ host: '127.0.0.1', port: 0 });
  let project: any, session: any;
  try {
    const login = (await api.app.inject({ method: 'POST', url: '/api/auth/demo', payload: {} })).json();
    owner = login.user.id; const headers = { authorization: 'Bearer ' + login.token };
    for (const id of ['workspace', 'writer', 'playtest', 'perception']) assert.equal((await api.app.inject({
      method: 'PATCH', url: '/api/plugins/' + id, headers, payload: { installed: true, enabled: true },
    })).statusCode, 200);
    await local.app.inject({ url: '/local/bootstrap', headers });
    const call = async (url: string, payload: object) => {
      const r = await local.app.inject({ method: 'POST', url, headers, payload }); assert.equal(r.statusCode, 200, r.body); return r.json();
    };
    const until = async (check: () => boolean) => {
      const deadline = Date.now() + 65000;
      while (!check() && !errors.length && Date.now() < deadline) await delay(20);
      assert.deepEqual(errors, []); assert(check(), 'Native audio decision did not settle: ' + root);
    };
    project = await call('/local/projects', { name: 'Main original audio mismatch repair', engine: 'Web' });
    await writeFile(join(project.root, 'index.html'), source);
    const form = new FormData(); form.append('file', new Blob([new Uint8Array(original)], { type: 'audio/wav' }), 'reference.wav');
    const uploaded = await fetch(local.app.listeningOrigin + `/local/projects/${project.id}/references`,
      { method: 'POST', headers, body: form });
    assert.equal(uploaded.status, 202, await uploaded.clone().text()); const imported = await uploaded.json() as any;
    await until(() => ['ready', 'failed', 'interrupted'].includes(local.store.get<any>('reference-media', imported.id, owner)?.status));
    assert.equal(local.store.get<any>('reference-media', imported.id, owner)?.status, 'ready');
    session = await call('/local/sessions', { projectId: project.id });
    while (stage !== 'done') {
      calls = 0; last = undefined; assert(++round <= 8);
      const started = await call(`/local/sessions/${session.id}/runs`, { mode: 'ark', workMode: 'act',
        prompt: '检查真实浏览器输出音轨，读取原双音轨评审的偏离及原源码SHA，修复后重放原输入，并只读原历史评审。协议结果不能批准游戏。',
        referenceIds: [imported.id] });
      await until(() => local.store.get<Run>('run', started.id, owner)?.status !== 'running');
      const run = local.store.get<Run>('run', started.id, owner)!; runs.push(run); assert.equal(run.status, 'completed', run.error);
    }
    assert(baseline && current && originalJob);
    assert.equal(review.fromInitial, true, 'The first native summary must now carry the repair mismatch');
    assert.equal(archiveReads.filter(r => r.kind === 'review').length, 0);
    assert.equal(finalReview.fidelityVerdict.decision, 'faithful');
    assert.equal(historical.result.audioFidelityReview.decision, 'revise');
    assert.equal(await readFile(join(project.root, 'index.html'), 'utf8'), source.replace(oldText, newText));
    const plays = local.store.list<any>('playtest', owner);
    assert.equal(plays.length, 2); assert(plays.every(p => p.inputActions === 1 && p.assertions[0].passed));
    assert.notEqual(plays[0].sourceSha256, plays[1].sourceSha256);
    assert.equal(api.store.list('perception-job', owner).length, 2);
    assert.equal(apiWires.filter(w => w.method === 'POST' && w.url === '/api/perception').length, 2);
    assert.equal(api.store.list('generation', owner).length, 0);
    assert.deepEqual(await sources(), before); passed = true;
  } finally {
    const evidence = { protocol: 'main-audio-fidelity-decision-native-v1', root, ownerId: owner, passed, project, session,
      runs, stage, baseline, current, originalJob, review, finalReview, historical, selection, actualWindow,
      initial, recovered, archiveReads, wires, gatewayWires, apiWires, decisions, probes, errors,
      source, fileSha, oldText, newText, previewSha, reference: { path: join(input, 'reference.wav'), sha256: sha(original) },
      sourceAtStart: before, sourceAtEnd: await sources(),
      playtests: local.store.list('playtest', owner), tools: local.store.list('tool-detail', owner),
      jobs: api.store.list('perception-job', owner), intents: local.store.list('playtest-audio-observation-intent', owner),
      paidCalls: 0, semanticSynchronization: 'unverified', fullGoalComplete: false, grantsAcceptance: false };
    await local.app.close(); await api.app.close(); upstream.closeAllConnections();
    await new Promise<void>(done => upstream.close(() => done()));
    await writeFile(join(root, 'evidence.json'), JSON.stringify(evidence, null, 2));
    console.log('Main audio fidelity decision evidence: ' + join(root, 'evidence.json'));
  }
});
