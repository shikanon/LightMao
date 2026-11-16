// Ordinary source/built Main and real native media. All model responses are
// explicit unpaid controls; they do not assert recognition or game fidelity.
import test from 'node:test';
import assert from 'node:assert/strict';
import { createHash, randomUUID } from 'node:crypto';
import { createServer } from 'node:http';
import { mkdtemp, realpath, readFile, writeFile, mkdir } from 'node:fs/promises';
import { join } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { createApi as sourceApi } from '../apps/api/server.ts';
import { createLocalAgent as sourceAgent } from '../apps/agent/server.ts';
import { createPerceptionTools } from '../apps/agent/perception-tools.ts';
import { referenceEventCoordinatesContext } from '../apps/agent/reference-event-coordinates.ts';
import { detectFfmpeg, runMediaProcess } from '../apps/agent/media-runtime.ts';
import { captureNativeGatewayBodies } from './native-gateway-capture.ts';
import { writeNativePartialAvFixture } from './native-partial-av-fixture.ts';
import type { Run } from '../packages/shared/types.ts';

const sha = (v: string | Uint8Array) => createHash('sha256').update(v).digest('hex');
const hash = (v: unknown) => sha(JSON.stringify(v));
const monitored = ['apps/agent/reference-event-coordinates.ts', 'apps/agent/reference-audio-observation-signal.ts',
  'apps/agent/reference-media.ts', 'apps/agent/saved-reference-video-window.ts', 'apps/agent/video-evidence.ts',
  'apps/agent/video-observation-times.ts', 'apps/agent/reference-audio-container.ts', 'apps/agent/reference-original-audio.ts',
  'apps/agent/perception-tools.ts', 'apps/agent/tool-context.ts', 'apps/agent/reference-video-page.ts',
  'apps/agent/reference-audio-page.ts', 'packages/shared/agent-model-routing.ts', 'packages/shared/model-budget.ts',
  'packages/shared/game-development-skills.ts', 'dist/agent/server.js', 'dist/api/server.js',
  'dist/runtime/file-worker.cjs', 'tests/reference-event-coordinates-main-native.test.ts',
  'tests/native-partial-av-fixture.ts', 'apps/agent/reference-audio-timeline.ts', 'apps/agent/reference-audio-window.ts',
  'apps/api/server.ts', 'apps/agent/skill-tools.ts', 'apps/agent/game-skill-context.ts'];
const sources = () => Promise.all(monitored.map(async path => ({ path, sha256: sha(await readFile(path)) })));
const value = (v: any) => JSON.parse(v.content[0].text);

test('ordinary Main reads same-original AV coordinates after restart; nonzero native gaps remain separate',
  { timeout: 180000 }, async () => {
  const runtime = process.env.LIGHTMAO_BUILT_REFERENCE_EVENT_TEST === '1' ? 'dist' : 'source';
  const createApi: typeof sourceApi = runtime === 'dist'
    ? (await import(new URL('../dist/api/server.js', import.meta.url).href)).createApi : sourceApi;
  const createLocalAgent: typeof sourceAgent = runtime === 'dist'
    ? (await import(new URL('../dist/agent/server.js', import.meta.url).href)).createLocalAgent : sourceAgent;
  const root = await realpath(await mkdtemp('/tmp/lm-reference-events-main-'));
  const sourceAtStart = await sources(), original = await readFile('examples/游戏录屏.mp4');
  const wires: any[] = [], perceptions: any[] = [], effects: any[] = [], visible: any[] = [], errors: string[] = [];
  const runs: Run[] = [], sessions: string[] = [], pages: any[] = [], controls: any[] = [], negative: any[] = [];
  const boundaries: any[] = [], partialVisibleRows: any[] = [];
  const readPhaseExecutions: any[] = [];
  const design: any = { skillReads: [], observationArchives: [], archiveReads: [], skillHttp: [] };
  let stock: any, designKind: 'video' | 'audio' = 'video', archiveRef = '', archiveOffset = 0, archiveText = '';
  let observationRead: any, selectedVideo: any, selectedAudio: any;
  let owner = '', reference: any, project: any, videoJobId = '', audioJobId = '', parent: any, pair: any;
  let signal: any, phase = 'seed-load', last = '', passed = false, restartEffectOffset = 0;
  let partialRef: any, partialPair: any, legacyPair: any;
  const upstream = createServer(async (req, res) => {
    try {
      const chunks: Buffer[] = []; for await (const c of req) chunks.push(Buffer.from(c));
      const raw = Buffer.concat(chunks).toString(), body = JSON.parse(raw);
      if (!body.stream) {
        const prompt = JSON.parse(body.messages.at(-1).content.find((p: any) => p.type === 'text').text);
        const clip = prompt.evidence[0], video = clip.id === 'reference-video';
        const reply = JSON.stringify({ choices: [{ finish_reason: 'stop', message: { content: JSON.stringify({
          summary: 'Explicit unpaid authored control.',
          observations: [
            { evidenceId: clip.id, text: video ? 'V' : 'A', confidence: .5, startSeconds: 0,
              endSeconds: clip.durationSeconds, ...(video ? { timeBasis: 'clip-relative' } : {}) },
            { evidenceId: clip.id, text: 'Point', confidence: .5, startSeconds: 0,
              ...(video ? { timeBasis: 'clip-relative' } : {}) },
            { evidenceId: clip.id, text: 'End', confidence: .5, startSeconds: clip.durationSeconds,
              ...(video ? { timeBasis: 'clip-relative' } : {}) },
            { evidenceId: clip.id, text: 'Untimed', confidence: .5 },
            { evidenceId: clip.id, text: 'Full authored observation retained in archive. '.repeat(28),
              confidence: .5, startSeconds: 0, ...(video ? { timeBasis: 'clip-relative' } : {}) },
          ],
          unknowns: ['Unknown event and timing.'],
        }) } }] });
        perceptions.push({ body: raw, sha256: sha(raw), reply, replySha256: sha(reply) });
        res.writeHead(200, { 'content-type': 'application/json' }).end(reply); return;
      }
      assert(wires.length < 40);
      const wire: any = { phase, body: raw, sha256: sha(raw) }; wires.push(wire);
      const message = () => {
        const m = body.messages.find((m: any) => m.role === 'tool' && m.tool_call_id === last); assert(m, last);
        return typeof m.content === 'string' ? m.content : m.content.filter((p: any) => p.type === 'text')
          .map((p: any) => p.text).join('\n');
      };
      const page = (version?: string) => {
        const text = message(), p = text.split('\n').map((l: string) => { try { return JSON.parse(l); } catch {} })
          .find((p: any) => p && (version ? p.version === version : p.protocol?.includes('reference-')));
        assert(p, text); assert(JSON.stringify(p).length <= 1580); assert.equal(p.acceptance, false);
        visible.push({ wireSha256: wire.sha256, toolCallId: last, text, page: p }); return p;
      };
      let call: [string, string, any] | undefined;
      if (phase === 'design-skill') {
        const system = body.messages.filter((m: any) => m.role === 'system').map((m: any) =>
          typeof m.content === 'string' ? m.content : m.content.map((p: any) => p.text ?? '').join('\n')).join('\n');
        const discovery = /<available_skills[^>]*>\n([\s\S]*?)\n<\/available_skills>/u.exec(system); assert(discovery);
        const entry = JSON.parse(discovery[1]).find((r: any[]) => r[1] === '游戏玩法设计');
        assert.equal(entry?.[0], stock.id); assert(!system.includes(stock.content));
        design.discovery = { wireSha256: wire.sha256, entry };
        call = ['design-skill', 'read_skill_resource', { skillId: entry[0], path: 'SKILL.md', offset: 0, limit: 4000 }];
        phase = 'design-load';
      } else if (phase === 'design-load') {
        const text = message(), p = text.split('\n').map((l: string) => { try { return JSON.parse(l); } catch {} })
          .find((p: any) => p?.source === 'selected-skill-resource'); assert(p, text);
        assert.equal(p.skillId, stock.id); assert.equal(p.data.text, stock.content);
        assert.equal(p.data.nextOffset, null); assert.equal(p.data.totalChars, stock.content.length);
        assert.equal(p.version, hash([stock.name, stock.description, stock.category, stock.content]));
        design.skillReads.push({ wireSha256: wire.sha256, toolCallId: last, text, page: p });
        call = ['design-load', 'load_capabilities', { groups: ['perception'] }]; phase = 'design-video-index';
      } else if (phase === 'design-video-index') {
        call = ['design-video-index', 'list_references', { view: 'video_windows', referenceId: reference.id }];
        phase = 'design-video-observations';
      } else if (phase === 'design-video-observations') {
        const p = page(); assert.equal(p.rows.length, 1);
        observationRead = p.rows[0].read.parameters;
        assert.equal(observationRead.videoObservation.jobId, videoJobId);
        call = ['design-video-observations', 'list_references', observationRead]; phase = 'design-begin-archive';
      } else if (phase === 'design-audio-index') {
        const p = page(), row = p.rows.find((r: any) => r.jobId === audioJobId);
        if (!row) {
          assert(p.nextOffset !== null);
          call = ['design-audio-index-' + p.nextOffset, 'list_references',
            { view: 'audio_windows', referenceId: reference.id, offset: p.nextOffset, inventorySha256: p.inventorySha256 }];
        } else {
          observationRead = row.read.parameters;
          assert.equal(observationRead.audioObservation.jobId, audioJobId);
          call = ['design-audio-observations', 'list_references', observationRead]; phase = 'design-begin-archive';
        }
      } else if (phase === 'design-begin-archive') {
        const p = page(); assert(p.contextOmittedRows > 0);
        archiveRef = /详情引用 ([a-f0-9]{64})/u.exec(message())?.[1] ?? ''; assert(archiveRef);
        archiveText = ''; archiveOffset = 0;
        call = ['design-' + designKind + '-archive-0', 'read_tool_result',
          { ref: archiveRef, view: 'result', offset: archiveOffset, limit: 4000 }]; phase = 'design-archive';
      } else if (phase === 'design-archive') {
        const text = message(), match = /\{\n  "ref": "[a-f0-9]{64}",[\s\S]*?\n\}/u.exec(text); assert(match, text);
        const h = JSON.parse(match[0]), fragment = text.slice(match.index + match[0].length + 1);
        assert.equal(h.ref, archiveRef); assert.equal(h.offset, archiveOffset);
        assert.equal(fragment.length, (h.nextOffset ?? h.totalChars) - h.offset);
        archiveText += fragment;
        design.archiveReads.push({ kind: designKind, wireSha256: wire.sha256, toolCallId: last, text, header: h, fragment });
        if (h.nextOffset !== null) {
          archiveOffset = h.nextOffset;
          call = ['design-' + designKind + '-archive-' + archiveOffset, 'read_tool_result',
            { ref: archiveRef, view: 'result', offset: archiveOffset, limit: 4000 }];
        } else {
          assert.equal(h.textSha256, sha(archiveText));
          const p = JSON.parse(archiveText); assert.equal(p.jobStatus, 'completed');
          assert.equal(p.nextOffset, null); assert.equal(p.offset, 0); assert.equal(p.rows.length, p.total);
          assert.equal(p.observationCount, 5); assert.equal(p.unknownCount, 1);
          assert(p.rows.some((r: any) => r.kind === 'unknown' && r.text === 'Unknown event and timing.'));
          // Selection is an explicit authored fixture rule over the actual
          // received descriptions, not an assertion of real-model reasoning.
          const chosen = p.rows.find((r: any) => r.kind === 'observation' &&
            r.observation.text === (designKind === 'video' ? 'V' : 'A')); assert(chosen);
          const selected = { jobId: p.jobId, observationIndex: chosen.observationIndex };
          design.observationArchives.push({ kind: designKind, ref: archiveRef, sha256: sha(archiveText),
            text: archiveText, page: p, selected, selectionBasis: chosen.observation.text });
          if (designKind === 'video') {
            selectedVideo = selected; designKind = 'audio';
            call = ['design-audio-index', 'list_references', { view: 'audio_windows', referenceId: reference.id }];
            phase = 'design-audio-index';
          } else {
            selectedAudio = selected;
            pair = { view: 'av_event_coordinates', referenceId: reference.id,
              videoObservation: selectedVideo, audioObservation: selectedAudio };
            design.pair = pair;
            const point = (kind: string) => {
              const a = design.observationArchives.find((a: any) => a.kind === kind);
              const r = a.page.rows.find((r: any) => r.kind === 'observation' && r.observation.text === 'Point'); assert(r);
              assert.notEqual(r.observationIndex, 0);
              return { jobId: a.page.jobId, observationIndex: r.observationIndex };
            };
            design.pointPair = { ...pair, videoObservation: point('video'), audioObservation: point('audio') };
            phase = 'design-done';
          }
        }
      } else if (phase === 'calibrate-long-archive') {
        call = ['calibrate-long-archive-0', 'read_tool_result',
          { ref: design.longCoordinateRef, view: 'result', offset: 0, limit: 4000 }];
        archiveRef = design.longCoordinateRef; archiveOffset = 0; archiveText = ''; phase = 'calibrate-archive';
      } else if (phase === 'calibrate-archive') {
        const text = message(), match = /\{\n  "ref": "[a-f0-9]{64}",[\s\S]*?\n\}/u.exec(text); assert(match, text);
        const h = JSON.parse(match[0]), fragment = text.slice(match.index + match[0].length + 1);
        assert.equal(h.ref, archiveRef); assert.equal(h.offset, archiveOffset);
        assert.equal(fragment.length, (h.nextOffset ?? h.totalChars) - h.offset);
        archiveText += fragment;
        design.archiveReads.push({ kind: 'long-coordinate', wireSha256: wire.sha256, toolCallId: last, text, header: h, fragment });
        if (h.nextOffset !== null) {
          archiveOffset = h.nextOffset;
          call = ['calibrate-long-archive-' + archiveOffset, 'read_tool_result',
            { ref: archiveRef, view: 'result', offset: archiveOffset, limit: 4000 }];
        } else {
          assert.equal(h.textSha256, sha(archiveText));
          const p = JSON.parse(archiveText); assert.equal(p.version, 'reference-event-coordinates-v1');
          assert.equal(p.nextOffset, null); assert.equal(p.eventIdentity, 'unknown');
          assert.deepEqual(p.audio.unknowns, ['Unknown event and timing.']); assert(p.audio.observation.text.length > 1200);
          design.longCoordinateArchive = { ref: archiveRef, sha256: sha(archiveText), text: archiveText, page: p };
          call = ['calibrate-load', 'load_capabilities', { groups: ['perception'] }]; phase = 'calibrate-point';
        }
      } else if (phase === 'calibrate-point') {
        call = ['calibrate-point', 'list_references', design.pointPair]; phase = 'calibrate-done';
      } else if (phase === 'calibrate-done') {
        const p = page('reference-event-coordinates-v1'); assert.equal(p.status, 'bounded');
        assert.equal(p.eventIdentity, 'unknown'); assert.equal(p.semanticSynchronization, 'unverified');
        (design.pointCoordinates ??= []).push(p);
        if (p.nextOffset !== null) call = ['calibrate-point-page-' + p.nextOffset, 'list_references',
          { ...design.pointPair, offset: p.nextOffset, inventorySha256: p.inventorySha256 }];
      } else if (phase === 'seed-load' || phase === 'read-load' || phase === 'boundary-load') {
        call = [phase, 'load_capabilities', { groups: ['perception'] }];
        phase = phase === 'seed-load' ? 'seed-video' : phase === 'read-load' ? 'read-pair' : 'boundary-legacy';
      } else if (phase === 'boundary-legacy') {
        call = ['read-legacy', 'list_references', legacyPair]; phase = 'read-legacy';
      } else if (phase === 'seed-video' || phase === 'seed-audio') {
        const video = phase === 'seed-video';
        call = [phase, 'analyze_reference', { referenceId: reference.id, purpose: video ? 'vision' : 'audio',
          ...(video ? { videoWindow: { startSeconds: 12.005, durationSeconds: .1, fps: 2 } }
            : { audioWindow: { startSeconds: 12.005, durationSeconds: .1 } }) }];
        phase = video ? 'seed-video-wait' : 'seed-audio-wait';
      } else if (phase === 'seed-video-wait' || phase === 'seed-audio-wait') {
        const source = message(), json = source.split('\n').map((l: string) => { try { return JSON.parse(l); } catch {} })
          .find((p: any) => p?.id || p?.job?.id);
        const jobId = json?.id ?? json?.job?.id ?? source.match(/任务 ([a-f0-9-]{36}) ·/)?.[1]; assert(jobId, source);
        if (phase === 'seed-video-wait') videoJobId = jobId; else audioJobId = jobId;
        call = [phase, 'get_perception_result', { jobId, waitSeconds: 25 }];
        phase = phase === 'seed-video-wait' ? 'seed-audio' : 'seed-parent';
      } else if (phase === 'seed-parent') {
        call = [phase, 'list_references', { view: 'audio_signal_parent', referenceId: reference.id }]; phase = 'seed-done';
      } else if (phase === 'seed-done') {
        parent = page('reference-original-audio-parent-page-v1').parent;
      } else if (phase === 'read-pair') {
        assert(JSON.stringify(body.tools).includes('av_event_coordinates'));
        assert.deepEqual(pair, design.pair);
        call = [phase, 'list_references', pair]; phase = 'read-coordinate-pages';
      } else if (phase === 'read-coordinate-pages') {
        const p = page('reference-event-coordinates-v1'); assert.equal(p.status, 'bounded');
        assert(p.rows.length > 0, JSON.stringify(p)); assert.equal(p.eventIdentity, 'unknown');
        assert.deepEqual(p.audio.unknowns, ['Unknown event and timing.']);
        assert.deepEqual(p.video.unknowns, ['Unknown event and timing.']);
        assert.equal(p.nextOffset, p.offset + p.rows.length < p.total ? p.offset + p.rows.length : null);
        const audio = p.rows.find((r: any) => r.kind === 'audio'); if (audio) {
          signal = { ...p.signalParent, ...audio.audioSignal, blockSamples: 1024, rmsThreshold: .02 };
        }
        if (p.nextOffset !== null) call = ['pair-page-' + p.nextOffset, 'list_references',
          { ...pair, offset: p.nextOffset, inventorySha256: p.inventorySha256 }];
        else {
          assert(signal); call = ['read-signal', 'list_references',
            { view: 'audio_signal', referenceId: reference.id, audioSignal: signal }]; phase = 'read-long';
        }
      } else if (phase === 'read-long') {
        const p = page('reference-original-audio-signal-page-v1'); assert(p.rows.length > 0);
        const a = design.observationArchives.find((a: any) => a.kind === 'audio');
        const r = a.page.rows.find((r: any) => r.kind === 'observation' &&
          r.observation.text.startsWith('Full authored observation retained in archive.')); assert(r);
        call = [phase, 'list_references', { ...pair, audioObservation: { jobId: a.page.jobId, observationIndex: r.observationIndex } }];
        phase = 'read-done';
      } else if (phase === 'read-done') {
        const p = page('reference-event-coordinates-v1'); assert.equal(p.rows.length, 0);
        assert.equal(p.observationsInArchive, true); assert.equal(p.nextOffset, 0);
        design.longCoordinateRef = /详情引用 ([a-f0-9]{64})/u.exec(message())?.[1]; assert(design.longCoordinateRef);
      } else if (phase === 'read-legacy') {
        const p = page('reference-event-coordinates-v1'); assert.equal(p.status, 'unavailable');
        assert.equal(p.reason, 'audio:legacy-input-without-native-map'); assert(!p.mappedDeltaRangeSeconds);
        call = ['read-partial', 'list_references', partialPair]; phase = 'read-partial';
      } else if (phase === 'read-partial') {
        const p = page('reference-event-coordinates-v1'); assert.equal(p.status, 'unavailable');
        assert.equal(p.reason, 'audio:partially-unmapped-native-branches'); assert(!p.mappedDeltaRangeSeconds);
        assert(p.rows.length); partialVisibleRows.push(...p.rows);
        if (p.nextOffset !== null) call = ['partial-page-' + p.nextOffset, 'list_references',
          { ...partialPair, offset: p.nextOffset, inventorySha256: p.inventorySha256 }];
        else {
          assert(partialVisibleRows.some(r => r.kind === 'audio' && r.status === 'mapped'));
          assert(partialVisibleRows.some(r => r.kind === 'audio' && r.status === 'unmapped' && !r.audioSignal));
        }
      }
      if (call) assert(body.tools.some((t: any) => t.function.name === call![1]));
      const delta = call ? { role: 'assistant', tool_calls: [{ index: 0, id: call[0], type: 'function',
        function: { name: call[1], arguments: JSON.stringify(call[2]) } }] }
        : { role: 'assistant', content: '已读原片坐标和信号；事件同一、起点、同步与整片复刻尚未验证。' };
      const frame = (delta: object, finish: string | null) => 'data: ' + JSON.stringify({
        choices: [{ index: 0, delta, finish_reason: finish }],
      }) + '\n\n';
      wire.reply = frame(delta, null) + frame({}, call ? 'tool_calls' : 'stop') + 'data: [DONE]\n\n';
      wire.replySha256 = sha(wire.reply); if (call) last = call[0];
      res.writeHead(200, { 'content-type': 'text/event-stream' }).end(wire.reply);
    } catch (e) { errors.push(e instanceof Error ? e.stack! : String(e)); res.writeHead(500).end('Unpaid control failed'); }
  });
  await new Promise<void>(done => upstream.listen(0, '127.0.0.1', done));
  const api = await createApi({ dataDir: join(root, 'api'), demo: true, arkKey: 'explicit-unpaid-reference-events',
    arkBase: `http://127.0.0.1:${(upstream.address() as { port: number }).port}/api/v3` });
  const gatewayWires = captureNativeGatewayBodies(api.app);
  api.app.addHook('onSend', async (req, reply, payload) => {
    if (/^\/api\/skills\//u.test(req.url)) design.skillHttp.push({
      method: req.method, url: req.url, status: reply.statusCode,
      response: typeof payload === 'string' ? payload : undefined,
    });
    if (/^\/api\/(?:perception|assets|generations)(?:\/|$)/u.test(req.url)) effects.push({
      method: req.method, url: req.url, status: reply.statusCode, request: req.body,
      response: typeof payload === 'string' ? payload : undefined,
    }); return payload;
  });
  await api.app.listen({ host: '127.0.0.1', port: 0 });
  let local = await createLocalAgent({ dataDir: join(root, 'agent'), apiUrl: api.app.listeningOrigin, tickMs: 3600000 });
  let savedBefore: any, savedAfter: any;
  const files = async () => {
    const paths: string[] = [];
    for (const r of local.store.list<any>('reference-media', owner)) {
      const folder = join(root, 'agent/reference-media', sha(owner), r.id);
      paths.push(...['original', 'audio-container-v2/receipt.json', 'audio-container-v2/native-frames.json',
        'audio-container-v2/audio.wav', 'reference-original-audio-v1/receipt.json', 'reference-original-audio-v1/frames.json',
        'reference-original-audio-v1/audio.wav'].map(n => join(folder, n)));
    }
    for (const i of local.store.list<any>('video-observation-intent', owner)) {
      const dir = join(root, 'agent/video-observations', owner);
      // Locate by the authenticated manifest, never guess the decoder ID.
      const { readdir } = await import('node:fs/promises');
      for (const n of await readdir(dir)) if (n.endsWith('.json')) {
        const p = join(dir, n), b = await readFile(p), j = JSON.parse(b.toString());
        if (j.manifestSha256 === i.windowManifestSha256) paths.push(p, join(dir, j.id + '.mp4'));
      }
    }
    for (const t of local.store.list<any>('reference-audio-timeline', owner)) if (t.timeline?.pipelineVersion === 'reference-audio-timeline-v1') {
      const folder = join(root, 'agent/reference-media', sha(owner), t.referenceId, 'audio-timeline-v1');
      paths.push(join(folder, 'receipt.json'), join(folder, 'audio.wav'));
    }
    return Promise.all([...new Set(paths)].map(async path => {
      const b = await readFile(path); return { path, sha256: sha(b), bytes: b.length };
    }));
  };
  const snapshot = async () => ({
    records: ['reference-media', 'video-observation-intent', 'reference-window-observation-intent',
      'reference-audio-timeline', 'reference-original-audio'].map(kind => ({
        kind, records: local.store.list<any>(kind, owner).toSorted((a, b) => a.id.localeCompare(b.id)),
      })),
    jobs: api.store.list('perception-job', owner), assets: api.store.list('asset', owner), files: await files(),
  });
  try {
    const login = (await api.app.inject({ method: 'POST', url: '/api/auth/demo', payload: {} })).json();
    owner = login.user.id; const headers = { authorization: 'Bearer ' + login.token };
    for (const id of ['workspace', 'perception']) assert.equal((await api.app.inject({ method: 'PATCH',
      url: '/api/plugins/' + id, headers, payload: { installed: true, enabled: true } })).statusCode, 200);
    await local.app.inject({ url: '/local/bootstrap', headers });
    stock = api.store.list<any>('skill', owner).find(s => s.slug === 'gameplay-design'); assert(stock);
    design.stock = stock;
    design.permissionsBefore = api.store.list('permissions', owner);
    design.pluginsBefore = api.store.list('plugin', owner);
    design.stageStateBefore = local.store.list('agent-goal', owner);
    project = (await local.app.inject({ method: 'POST', url: '/local/projects', headers,
      payload: { name: 'Unpaid original event coordinates', engine: 'Web' } })).json();
    reference = await local.references.upload(owner, project.id, 'original.mp4', 'video/mp4',
      (async function* () { yield original; })());
    reference = await local.references.wait(owner, reference.id); assert.equal(reference.status, 'ready');
    const run = async (existingSession?: string) => {
      const sessionId = existingSession ?? (await local.app.inject({ method: 'POST', url: '/local/sessions', headers,
        payload: { projectId: project.id } })).json().id;
      if (!existingSession) sessions.push(sessionId);
      const response = await local.app.inject({ method: 'POST', url: `/local/sessions/${sessionId}/runs`, headers,
        payload: { mode: 'ark', workMode: 'act', referenceIds: [reference.id, ...(partialRef ? [partialRef.id] : [])],
          prompt: phase === 'seed-load' ? '保存所选原片短音视频窗口和原信号。'
            : phase === 'design-skill' ? '按设计职责读可用指导，找回原音视频观察并按原描述选择索引，保留未知供后续校准。'
            : '找回所选原片保存的音视频观察，校准原坐标并检查信号，保留未知。' } });
      assert.equal(response.statusCode, 200, response.body); const r: Run = response.json();
      const deadline = Date.now() + 60000;
      while (!errors.length && Date.now() < deadline && local.store.get<Run>('run', r.id, owner)?.status === 'running')
        await delay(25);
      assert.deepEqual(errors, []); const final = local.store.get<Run>('run', r.id, owner)!;
      runs.push(final); assert.equal(final.status, 'completed', final.error);
    };
    await run();
    // A separate native control with original PTS beginning at 2 seconds and
    // alternating audio gaps/overlaps. It is not a game or semantic event.
    const binary = await detectFfmpeg(); assert(binary); const service = local.references as any;
    await runMediaProcess(service.executor, binary, root, [
      '-f', 'lavfi', '-i', 'testsrc2=size=160x90:rate=30:duration=0.7',
      '-f', 'lavfi', '-i', 'sine=frequency=880:duration=0.7:sample_rate=44100',
      '-vf', 'setpts=PTS+2/TB', '-af', "asetpts='PTS+2/TB+0.008*mod(floor(N/1024),2)/TB'",
      '-c:v', 'libx264', '-bf', '0', '-vsync', '0', '-c:a', 'pcm_s16le', 'native-control.nut',
    ], undefined, 60000, { maxOutputBytes: 1024 * 1024, stderrLine: () => {} });
    const bytes = await readFile(join(root, 'native-control.nut')), controlRef = { id: randomUUID(),
      projectId: project.id, name: 'Explicit nonzero AV native control', mime: 'video/x-control',
      sha256: sha(bytes), bytes: bytes.length, createdAt: new Date().toISOString(), status: 'ready',
      width: 160, height: 90, hasAudio: true, durationSeconds: 2.7, frames: [], audios: [] };
    const controlFolder = join(root, 'agent/reference-media', sha(owner), controlRef.id);
    await mkdir(controlFolder, { recursive: true }); await writeFile(join(controlFolder, 'original'), bytes);
    local.store.put('reference-media', owner, { ...controlRef, ownerId: owner });
    const seedTool = createPerceptionTools({ references: local.references, playtests: local.playtests, owner,
      project: project.id, session: sessions[0], run: runs[0].id, token: login.token, runs: new Set(runs.map(r => r.id)),
      referenceIds: new Set([controlRef.id]), allowed: ['analyze_reference', 'list_references'],
    });
    const seed = async (video: boolean, ref = controlRef, startSeconds = 2, durationSeconds = .7) => {
      const t = ref === controlRef ? seedTool : createPerceptionTools({
        references: local.references, playtests: local.playtests, owner, project: project.id,
        session: sessions[0], run: runs[0].id, token: login.token, runs: new Set(runs.map(r => r.id)),
        referenceIds: new Set([ref.id]), allowed: ['analyze_reference', 'list_references'],
      });
      const p = value(await t.find(t => t.name === 'analyze_reference')!.execute('native-seed', {
        referenceId: ref.id, purpose: video ? 'vision' : 'audio',
        ...(video ? { videoWindow: { startSeconds, durationSeconds, fps: 2 } }
          : { audioWindow: { startSeconds, durationSeconds } }),
      })); assert(!p.error, p.error); const id = p.id ?? p.job?.id; assert(id);
      const deadline = Date.now() + 15000;
      while (Date.now() < deadline && ['queued', 'running'].includes(api.store.get<any>('perception-job', id, owner)?.status))
        await delay(25);
      const final = api.store.get<any>('perception-job', id, owner);
      assert.equal(final?.status, 'completed', final?.error); return id;
    };
    const controlPair = { view: 'av_event_coordinates', referenceId: controlRef.id,
      videoObservation: { jobId: await seed(true), observationIndex: 0 },
      audioObservation: { jobId: await seed(false), observationIndex: 0 } };
    const cp = value(await seedTool.find(t => t.name === 'list_references')!.execute('native-parent',
      { view: 'audio_signal_parent', referenceId: controlRef.id })); assert(!cp.error, cp.error);
    // Use the genuine legacy decoder/submission route, not an authored saved
    // job. Every input and raw model response remains in the ordinary API.
    await local.references.audioTimelineReceipt(owner, project.id, reference.id, undefined, true);
    legacyPair = { view: 'av_event_coordinates', referenceId: reference.id,
      videoObservation: { jobId: videoJobId, observationIndex: 0 },
      audioObservation: { jobId: await seed(false, reference, 0, .1), observationIndex: 0 } };
    const partialPath = await writeNativePartialAvFixture(service.executor, binary, root);
    const partialBytes = await readFile(partialPath);
    partialRef = { ...controlRef, id: randomUUID(), name: 'Explicit partial native AV branches',
      mime: 'video/x-matroska', sha256: sha(partialBytes), bytes: partialBytes.length, durationSeconds: 2.22 };
    const partialFolder = join(root, 'agent/reference-media', sha(owner), partialRef.id);
    await mkdir(partialFolder, { recursive: true }); await writeFile(join(partialFolder, 'original'), partialBytes);
    local.store.put('reference-media', owner, { ...partialRef, ownerId: owner });
    partialPair = { view: 'av_event_coordinates', referenceId: partialRef.id,
      videoObservation: { jobId: await seed(true, partialRef, 2, .12), observationIndex: 0 },
      audioObservation: { jobId: await seed(false, partialRef, 2, .12), observationIndex: 0 } };
    const partialParent = value(await createPerceptionTools({
      references: local.references, playtests: local.playtests, owner, project: project.id,
      session: sessions[0], run: runs[0].id, token: login.token, runs: new Set(runs.map(r => r.id)),
      referenceIds: new Set([partialRef.id]), allowed: ['list_references'],
    }).find(t => t.name === 'list_references')!.execute('partial-parent',
      { view: 'audio_signal_parent', referenceId: partialRef.id }));
    assert(!partialParent.error, partialParent.error);
    savedBefore = await snapshot(); restartEffectOffset = effects.length; assert.equal(perceptions.length, 7);
    await local.app.close();
    local = await createLocalAgent({ dataDir: join(root, 'agent'), apiUrl: api.app.listeningOrigin, tickMs: 3600000 });
    await local.app.inject({ url: '/local/bootstrap', headers });
    const reader = local.references as any; await reader.readiness;
    reader.binary = runtime === 'source' ? undefined : { path: '/unavailable/reference-events', sha256: 'a'.repeat(64) };
    const originalSpawn = reader.executor.spawn;
    reader.executor.spawn = (...args: unknown[]) => { readPhaseExecutions.push(args); assert.fail('Read cannot spawn'); };
    phase = 'design-skill'; last = ''; await run();
    assert.equal(design.skillReads.length, 1); assert.equal(design.observationArchives.length, 2);
    // Continue the same session with the received guidance/observations. A
    // normal subsequent run preserves the original per-run 12-turn limit.
    phase = 'read-load'; last = ''; await run(sessions.at(-1));
    phase = 'calibrate-long-archive'; last = ''; await run(sessions.at(-1));
    // Continue in a separate ordinary run under the unchanged 12-turn cap.
    // The original coordinate/signal run has already finished its checks.
    phase = 'boundary-load'; last = ''; await run();
    const tool = (account = owner, selected = new Set([reference.id, controlRef.id, partialRef.id])) =>
      createPerceptionTools({ references: local.references, playtests: local.playtests, owner: account,
        project: project.id, session: sessions[1], run: runs[1].id, token: login.token,
        referenceIds: selected, runs: new Set(runs.map(r => r.id)), allowed: ['list_references'],
      }).find(t => t.name === 'list_references')!;
    const read = async (args: any = pair, t = tool()) => value(await t.execute('native-direct', args));
    for (const [name, args] of [['supplied', pair], ['nonzero-gap-overlap', controlPair],
      ['partially-unmapped-native', partialPair]] as const) {
      const originalPages = [], contexts = []; let inventorySha256 = '';
      for (let offset = 0; ;) {
        const p = await read({ ...args, offset, inventorySha256: inventorySha256 || undefined });
        assert(!p.error, p.error); assert.equal(p.status, name === 'partially-unmapped-native' ? 'unavailable' : 'bounded');
        originalPages.push(p);
        inventorySha256 ||= p.inventorySha256; contexts.push(JSON.parse(referenceEventCoordinatesContext('list_references', p, 1580)!));
        if (p.nextOffset === null) break; offset = p.nextOffset;
      }
      const rows = originalPages.flatMap(p => p.rows);
      if (name === 'nonzero-gap-overlap') {
        assert(rows.filter(r => r.kind === 'video').every(r => r.sourceSeconds >= 2));
        assert(originalPages[0].hasInputPtsGap); assert(originalPages[0].hasInputPtsOverlap);
        assert(rows.filter(r => r.kind === 'audio').length > 16);
      }
      if (name === 'partially-unmapped-native') {
        assert.equal(originalPages[0].reason, 'audio:partially-unmapped-native-branches');
        assert(!originalPages[0].mappedDeltaRangeSeconds); assert.equal(rows.filter(r => r.kind === 'audio').length, 2);
        assert(rows.some(r => r.kind === 'audio' && r.status === 'mapped' && r.audioSignal));
        assert(rows.some(r => r.kind === 'audio' && r.status === 'unmapped' && !r.audioSignal));
      }
      controls.push({ name, pair: args, pages: originalPages, contexts });
    }
    const legacy = await read(legacyPair); assert(!legacy.error, legacy.error); assert.equal(legacy.status, 'unavailable');
    assert.equal(legacy.reason, 'audio:legacy-input-without-native-map'); assert(!legacy.mappedDeltaRangeSeconds);
    assert.equal(legacy.audioSegmentCount, 0); assert(legacy.rows.every((r: any) => r.kind === 'video'));
    boundaries.push({ name: 'legacy-v1', pair: legacyPair, result: legacy });
    // A valid single-input API cannot produce a completed other-evidence
    // observation. Explicit counterfactual saved-result edits exercise this
    // downstream boundary, and are restored before the authoritative audit.
    for (const kind of ['video', 'audio'] as const) {
      const id = kind === 'video' ? videoJobId : audioJobId;
      const original = api.store.get<any>('perception-job', id, owner), result = structuredClone(original.result);
      result.observations[0].evidenceId = 'explicit-other-evidence';
      const altered = { ...original, result };
      try {
        api.store.put('perception-job', owner, altered); const p = await read();
        assert(!p.error, p.error); assert.equal(p.status, 'unavailable'); assert(!p.mappedDeltaRangeSeconds);
        assert.equal(p[kind].observation.evidenceId, 'explicit-other-evidence');
        assert.equal(p.reason, kind === 'video' ? 'video:different-evidence' : 'audio:此观测未引用实际参考音频输入');
        negative.push({ name: 'different-' + kind + '-evidence', result: p, authoredCounterfactual: true,
          originalJobSha256: hash(original), alteredJob: altered, alteredJobSha256: hash(altered) });
      } finally { api.store.put('perception-job', owner, original); }
    }
    for (let index = 1; index <= 4; index++) {
      const p = await read({ ...pair, videoObservation: { jobId: videoJobId, observationIndex: index },
        audioObservation: { jobId: audioJobId, observationIndex: index } });
      assert(!p.error, p.error); pages.push(p);
      if (index === 1 || index === 4) {
        assert.equal(p.status, 'bounded'); const a = p.rows.find((r: any) => r.kind === 'audio');
        assert.equal(a.ptsStartSample, a.ptsEndSample); assert.equal(a.audioSignal.endSample - a.audioSignal.startSample, 1);
      } else { assert.equal(p.status, 'unavailable'); assert(!p.mappedDeltaRangeSeconds); }
    }
    const refuse = async (name: string, a: any = pair, t = tool()) => {
      const p = await read(a, t); assert(p.error, name); negative.push({ name, result: p });
    };
    await refuse('unselected', pair, tool(owner, new Set())); await refuse('external-account', pair, tool(randomUUID()));
    await refuse('unknown-job', { ...pair, videoObservation: { jobId: randomUUID(), observationIndex: 0 } });
    await refuse('missing-index', { ...pair, audioObservation: { jobId: audioJobId } });
    await refuse('over-limit', { ...pair, limit: 17 }); await refuse('bad-offset', { ...pair, offset: 999999 });
    await refuse('missing-inventory', { ...pair, offset: 1 }); await refuse('wrong-inventory', { ...pair, inventorySha256: 'f'.repeat(64) });
    const originalRead = reader.readOriginalForWindow.bind(reader); let readCount = 0;
    reader.readOriginalForWindow = async (...args: any[]) => { readCount++; return originalRead(...args); };
    for (const [name, extra] of [['signal', { audioSignal: signal }], ['still', { stillObservation: { jobId: videoJobId } }],
      ['timeline', { timelineView: 'frames' }]] as const) await refuse('mixed-' + name, { ...pair, ...extra });
    assert.equal(readCount, 0); reader.readOriginalForWindow = originalRead;
    const originalParent = local.store.get<any>('reference-original-audio', parent.id, owner);
    try {
      local.store.db.prepare('DELETE FROM records WHERE kind=? AND id=? AND owner=?').run('reference-original-audio', parent.id, owner);
      const p = await read(); assert.equal(p.status, 'unavailable'); assert.equal(p.reason, 'audio:original-parent-not-sealed');
      negative.push({ name: 'missing-parent', result: p });
    } finally { local.store.put('reference-original-audio', owner, originalParent); }
    const receiptPath = join(root, 'agent/reference-media', sha(owner), reference.id, 'reference-original-audio-v1/receipt.json');
    const receiptBytes = await readFile(receiptPath), { manifestSha256: _, ...parentBody } = originalParent;
    const changedBody = { ...parentBody, decoderSha256: 'b'.repeat(64) }, changedParent = { ...changedBody, manifestSha256: hash(changedBody) };
    try {
      await writeFile(receiptPath, JSON.stringify(changedParent)); local.store.put('reference-original-audio', owner, changedParent);
      const p = await read(); assert.equal(p.status, 'unavailable'); assert(!p.mappedDeltaRangeSeconds);
      negative.push({ name: 'different-independent-decoder', result: p });
    } finally { await writeFile(receiptPath, receiptBytes); local.store.put('reference-original-audio', owner, originalParent); }
    const originalJob = api.store.get<any>('perception-job', videoJobId, owner);
    try {
      const result = structuredClone(originalJob.result); result.observations[0].text = 'Different saved result';
      api.store.put('perception-job', owner, { ...originalJob, result, outputSha256: hash(result) });
      await refuse('changed-result-between-pages', { ...pair, offset: 1, inventorySha256: controls[0].pages[0].inventorySha256 });
    } finally { api.store.put('perception-job', owner, originalJob); }
    readCount = 0; reader.readOriginalForWindow = async (...args: any[]) => { readCount++; return originalRead(...args); };
    assert.equal((await read()).status, 'bounded'); const lastReadCount = readCount; reader.readOriginalForWindow = originalRead;
    const selectedFiles = savedBefore.files.filter((f: any) =>
      f.path.includes(reference.id) && !f.path.includes('/audio-timeline-v1/'));
    const videoIntent = local.store.list<any>('video-observation-intent', owner).find(i => i.jobId === videoJobId);
    for (const f of savedBefore.files.filter((f: any) => f.path.includes('video-observations') && f.path.endsWith('.json'))) {
      const r = JSON.parse((await readFile(f.path)).toString());
      if (r.manifestSha256 === videoIntent.windowManifestSha256)
        selectedFiles.push(f, savedBefore.files.find((g: any) => g.path.endsWith(r.id + '.mp4')));
    }
    for (const f of selectedFiles) {
      const b = await readFile(f.path), altered = Buffer.from(b); altered[altered.length - 1] ^= 1; readCount = 0;
      reader.readOriginalForWindow = async (...args: any[]) => {
        const p = await originalRead(...args); if (++readCount === lastReadCount) await writeFile(f.path, altered); return p;
      };
      try { await refuse('final-source-mutation:' + f.path.split('/').slice(-2).join('/')); }
      finally { reader.readOriginalForWindow = originalRead; await writeFile(f.path, b); }
    }
    for (const [kind, originalIntent] of [['video-observation-intent', videoIntent],
      ['reference-window-observation-intent', local.store.list<any>('reference-window-observation-intent', owner)
        .find(i => i.jobId === audioJobId)]] as const) {
      readCount = 0; reader.readOriginalForWindow = async (...args: any[]) => {
        const p = await originalRead(...args); if (++readCount === lastReadCount)
          local.store.put(kind, owner, { ...originalIntent, status: 'failed' }); return p;
      };
      try { await refuse('final-intent-mutation:' + kind); }
      finally { reader.readOriginalForWindow = originalRead; local.store.put(kind, owner, originalIntent); }
    }
    savedAfter = await snapshot(); assert.deepEqual(savedAfter, savedBefore);
    assert.deepEqual(readPhaseExecutions, []); reader.executor.spawn = originalSpawn;
    assert.equal(perceptions.length, 7); assert(effects.slice(restartEffectOffset).every(e => e.method === 'GET'));
    assert.equal(local.store.list('playtest', owner).length, 0); assert.equal(api.store.list('generation', owner).length, 0);
    design.permissionsAfter = api.store.list('permissions', owner);
    design.pluginsAfter = api.store.list('plugin', owner);
    design.stageStateAfter = local.store.list('agent-goal', owner);
    assert.deepEqual(design.permissionsAfter, design.permissionsBefore);
    assert.deepEqual(design.pluginsAfter, design.pluginsBefore);
    assert.deepEqual(design.stageStateAfter, design.stageStateBefore);
    assert.deepEqual(api.store.get('skill', stock.id, owner), stock);
    passed = true;
  } finally {
    await local.app.close(); await api.app.close(); upstream.closeAllConnections();
    await new Promise<void>(done => upstream.close(() => done()));
    const sourceAtEnd = await sources(), evidence = join(root, 'evidence.private.json');
    await writeFile(evidence, JSON.stringify({ protocol: 'native-reference-event-coordinates-main-v1',
      runtime, root, owner, project, reference, sessions, runs, wires, gatewayWires, perceptions, effects,
      restartEffectOffset, visible, pair, parent, signal, pages, controls, boundaries, negative, partialVisibleRows, design, savedBefore, savedAfter,
      sourceAtStart, sourceAtEnd, readPhaseExecutions, errors, passed, fixtureAuthored: true,
      realProviderCalls: 0, evaluatedCaseWrites: 0, grantsAcceptance: false, fullGoalComplete: false,
    }, null, 2) + '\n', { flag: 'wx', mode: 0o600 });
    console.log(JSON.stringify({ evidence, passed, requests: wires.length, errors }));
    assert.deepEqual(sourceAtEnd, sourceAtStart);
  }
});
