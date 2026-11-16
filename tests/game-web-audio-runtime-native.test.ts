import test from 'node:test';
import assert from 'node:assert/strict';
import { createServer } from 'node:http';
import { mkdtemp, mkdir, readFile, writeFile, rm, realpath } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { pathToFileURL } from 'node:url';
import { createHash, randomBytes } from 'node:crypto';
import { createGameAssetTools } from '../apps/agent/game-asset-tools.ts';
import { IsolatedExecutor } from '../apps/agent/isolation.ts';
import { BrowserDriver } from '../apps/agent/browser-driver.ts';
import { inspectCapturedWav } from '../apps/agent/playtest-audio.ts';
import { createApi } from '../apps/api/server.ts';
import { createLocalAgent } from '../apps/agent/server.ts';
import { captureNativeGatewayBodies } from './native-gateway-capture.ts';
import type { Run, ToolDetail } from '../packages/shared/types.ts';
import { authenticateReferenceRuntime } from '../scripts/reference-game-runtime.mjs';

const hash = (bytes: Buffer | string) => createHash('sha256').update(bytes).digest('hex');
const native = { skip: process.platform !== 'darwin', timeout: 45000 };
const artifactDir = process.env.LIGHTMAO_AUDIO_RUNTIME_ARTIFACT_DIR;
const runtimeRoot = process.env.LIGHTMAO_AUDIO_RUNTIME_ROOT;
const runtime = runtimeRoot ? await authenticateReferenceRuntime(
  runtimeRoot, process.env.LIGHTMAO_AUDIO_RUNTIME_SHA256,
) : { mode: 'working-tree' };
const legacy = process.env.LIGHTMAO_AUDIO_RUNTIME_CONTROL === 'legacy';
const apiModule = runtimeRoot ? await import(pathToFileURL(join(resolve(runtimeRoot), 'dist/api/server.js')).href) : undefined;
const agentModule = runtimeRoot ? await import(pathToFileURL(join(resolve(runtimeRoot), 'dist/agent/server.js')).href) : undefined;
class AudioFixtureExecutor extends IsolatedExecutor {
  override async file<T>(root: string, writable: boolean, operation: string, args: Record<string, unknown>,
    signal?: AbortSignal, beforeWrite?: () => Promise<void>): Promise<T> {
    if (!runtimeRoot) return super.file(root, writable, operation, args, signal, beforeWrite);
    root = await realpath(root);
    const work = async () => {
      const status = await this.ready(); assert(status.available, status.error);
      signal?.throwIfAborted(); if (writable && beforeWrite) await beforeWrite();
      const source = await readFile(join(resolve(runtimeRoot), 'dist/runtime/file-worker.cjs'));
      const response = await this.runJSON<{ ok: boolean; value: T; error?: string }>(
        process.execPath, [], { root, writable, sensitive: false },
        { root, operation, args }, signal, { source, extension: 'cjs' },
      );
      if (!response.ok) throw Error(response.error);
      return response.value;
    };
    return writable ? this.exclusive(root, work) : work();
  }
}

/** Independent fixture PCM; the generated playback module and native recorder
 * are exercised without replacing AudioContext, decodeAudioData or sources. */
function wav(frequency: number, seconds = 0.55) {
  const rate = 24000, frames = Math.round(seconds * rate), bytes = Buffer.alloc(44 + frames * 2);
  bytes.write('RIFF'); bytes.writeUInt32LE(bytes.length - 8, 4); bytes.write('WAVEfmt ', 8);
  bytes.writeUInt32LE(16, 16); bytes.writeUInt16LE(1, 20); bytes.writeUInt16LE(1, 22);
  bytes.writeUInt32LE(rate, 24); bytes.writeUInt32LE(rate * 2, 28);
  bytes.writeUInt16LE(2, 32); bytes.writeUInt16LE(16, 34); bytes.write('data', 36);
  bytes.writeUInt32LE(frames * 2, 40);
  for (let i = 0; i < frames; i++)
    bytes.writeInt16LE(Math.round(0.24 * Math.sin(2 * Math.PI * frequency * i / rate) * 32767), 44 + i * 2);
  return bytes;
}
function maxBand(bytes: Buffer, frequency: number) {
  const frames = (bytes.length - 44) / 2, size = 3600;
  assert(frames >= size, 'Actual captured PCM must contain a measurement window');
  let max = 0;
  for (let start = 0; start + size <= frames; start += 1200) {
    let real = 0, imag = 0, weight = 0;
    for (let i = 0; i < size; i++) {
      const window = 0.5 - 0.5 * Math.cos(2 * Math.PI * i / (size - 1));
      const sample = bytes.readInt16LE(44 + (start + i) * 2) / 32768 * window;
      const angle = 2 * Math.PI * frequency * i / 24000;
      real += sample * Math.cos(angle); imag += sample * Math.sin(angle); weight += window;
    }
    max = Math.max(max, 2 * Math.hypot(real, imag) / weight);
  }
  return max;
}
function deferred<T = void>() {
  let resolve!: (value: T | PromiseLike<T>) => void;
  const promise = new Promise<T>(done => { resolve = done; });
  return { promise, resolve };
}
async function fixture(name: string, run: (value: {
  root: string; module: string; driver: BrowserDriver;
  serve: (html: string, handler: (path: string) => Promise<{ status: number; bytes: Buffer }> | undefined) => Promise<void>;
  click: (label: string) => Promise<void>; save: (extra: object) => Promise<void>;
}) => Promise<void>) {
  const dir = await mkdtemp(join(tmpdir(), 'lm-web-audio-runtime-')), root = join(dir, 'project');
  await mkdir(root);
  const executor = new AudioFixtureExecutor(join(dir, 'isolation'));
  const [tool] = createGameAssetTools({ root, executor, allowed: ['prepare_game_asset'] });
  const args = { mode: 'web-audio-runtime', outputDir: 'runtime/audio' };
  const result = await tool.execute('actual-audio-module', args);
  assert(!result.details.failed, JSON.stringify(result));
  assert.equal(result.content[0].type, 'text');
  if (result.content[0].type !== 'text') throw Error('Missing real installer receipt');
  const receipt = JSON.parse(result.content[0].text), bytes = await readFile(join(root, receipt.path));
  assert.equal(hash(bytes), receipt.sha256);
  const driver = new BrowserDriver(join(dir, 'profile'), undefined,
    runtimeRoot ? join(resolve(runtimeRoot), 'dist/agent') : undefined);
  const prefix = '/' + randomBytes(24).toString('hex') + '/';
  let server: ReturnType<typeof createServer> | undefined;
  const requests: string[] = [];
  const replies: { path: string; status: number; file: string; bytes: number; sha256: string }[] = [];
  let replyIndex = 0;
  try {
    await run({
      root, module: './' + receipt.path, driver,
      serve: async (html, handler) => {
        await writeFile(join(root, 'index.html'), html);
        server = createServer(async (req, res) => {
          try {
            const fullPath = new URL(req.url!, 'http://fixture.local').pathname;
            if (!fullPath.startsWith(prefix)) { res.writeHead(404).end(); return; }
            const path = '/' + fullPath.slice(prefix.length);
            requests.push(path);
            if (path === '/' || path === '/index.html') res.writeHead(200, { 'content-type': 'text/html' }).end(html);
            else if (path === '/' + receipt.path) res.writeHead(200, { 'content-type': 'text/javascript' }).end(bytes);
            else {
              const reply = await handler(path);
              if (reply) {
                const file = 'http-reply-' + ++replyIndex + '.bin';
                await writeFile(join(root, file), reply.bytes, { flag: 'wx' });
                replies.push({ path, status: reply.status, file, bytes: reply.bytes.length, sha256: hash(reply.bytes) });
              }
              res.writeHead(reply?.status ?? 404, { 'content-type': 'audio/wav' }).end(reply?.bytes);
            }
          } catch { res.writeHead(500).end(); }
        });
        await new Promise<void>(done => server!.listen(0, '127.0.0.1', done));
        await driver.init(`http://127.0.0.1:${(server.address() as { port: number }).port}${prefix}index.html`, false, { width: 640, height: 480 });
      },
      click: async (label) => {
        const observation = await driver.observe(), action = observation.actions.find(candidate => candidate.label === label);
        assert(action, 'Observed native input: ' + label);
        await driver.act(observation.id, action.id);
      },
      save: async (extra) => {
        if (!artifactDir) return;
        await mkdir(join(artifactDir, name), { recursive: true });
        await writeFile(join(artifactDir, name, 'web-audio.mjs'), bytes, { flag: 'wx' });
        await writeFile(join(artifactDir, name, 'index.html'), await readFile(join(root, 'index.html')), { flag: 'wx' });
        await writeFile(join(artifactDir, name, 'receipt.json'), JSON.stringify({
          dir, runtime, runtimeRoot: runtimeRoot ?? null, legacyControl: legacy,
          toolWrapper: 'current-source-with-authenticated-frozen-file-worker-and-desktop',
          args, result, receipt,
          requests, replies, ...extra, modelCalls: 0, mediaGenerationCalls: 0, gameFidelityAcceptance: false,
        }, null, 2) + '\n', { flag: 'wx' });
      },
    });
  } finally {
    await driver.close();
    await executor.close();
    server?.closeAllConnections();
    if (server) await new Promise<void>(done => server!.close(() => done()));
    if (!artifactDir) await rm(dir, { recursive: true, force: true });
  }
}
function page(module: string, body: string) {
  return `<!doctype html><meta charset="utf-8"><button>Start</button><button>Dispose</button><button>Retry</button>
<script type="application/json" data-lightmao-playtest></script><script type="module">
import {createGameAudio} from '${module}';
const audio=createGameAudio({music:'./music.wav',musicGain:0.4,effects:{hit:{url:'./hit.wav',gain:0.5,maxVoices:1}}});
let phase='idle',error='',played=null,blocked=null,firstReport=null,attempts=0;
function publish(){document.querySelector('[data-lightmao-playtest]').textContent=JSON.stringify({
state:{phase,error,played,blocked,firstReport,attempts,audio:audio.report()},actions:[]})}
async function start(){attempts++;phase='loading';publish();try{await audio.unlock();played=audio.play('hit');blocked=audio.play('hit');firstReport=audio.report();phase='started'}
catch(e){error=String(e);phase='failed'}publish();await fetch('./settled');
setTimeout(()=>{publish();fetch('./done')},700)}
document.querySelectorAll('button')[0].onclick=()=>{audio.startBgm();start()};
document.querySelectorAll('button')[1].onclick=async()=>{await audio.dispose();phase='disposed';publish();await fetch('./disposed')};
document.querySelectorAll('button')[2].onclick=start;
${body}
publish();</script>`;
}
async function saveAudio(name: string, capture: Extract<Awaited<ReturnType<BrowserDriver['finishAudioCapture']>>, { status: 'captured' }>) {
  if (!artifactDir) return;
  await mkdir(join(artifactDir, name), { recursive: true });
  await writeFile(join(artifactDir, name, 'actual.wav'), Buffer.from(capture.wavBase64, 'base64'), { flag: 'wx' });
  await writeFile(join(artifactDir, name, 'actual.webm'), Buffer.from(capture.webmBase64, 'base64'), { flag: 'wx' });
}

test('native first awaited unlock plays decoded event PCM after delayed HTTP instead of dropping it', native, async () =>
  fixture('first-event', async ({ module, driver, serve, click, save }) => {
    const requested = deferred(), release = deferred(), done = deferred();
    await serve(page(module, ''), async path => {
      if (path === '/music.wav' || path === '/hit.wav') {
        requested.resolve(); await release.promise;
        return { status: 200, bytes: wav(path === '/music.wav' ? 440 : 880) };
      }
      if (path === '/done') done.resolve();
      return { status: 200, bytes: Buffer.alloc(0) };
    });
    const started = await driver.startAudioCapture({ maxSeconds: 5 });
    assert.equal(started.status, 'started');
    await click('Start'); await requested.promise;
    const pending = await driver.observe();
    release.resolve(); await done.promise;
    const observation = await driver.observe();
    const result = await driver.finishAudioCapture();
    assert.equal(result.status, 'captured', JSON.stringify(result));
    if (result.status !== 'captured') throw Error('Actual audio not captured');
    const pcm = Buffer.from(result.wavBase64, 'base64'), webm = Buffer.from(result.webmBase64, 'base64');
    assert.equal(hash(pcm), result.wavSha256); assert.equal(hash(webm), result.webmSha256);
    const inspected = inspectCapturedWav(pcm);
    const bands = { music: maxBand(pcm, 440), firstEvent: maxBand(pcm, 880) };
    await saveAudio('first-event', result);
    const { wavBase64: _, webmBase64: __, ...capture } = result;
    await save({ pending, observation, started, capture, inspected, bands });
    assert.equal(observation.gameState?.error, '');
    assert.equal(observation.gameState?.played, !legacy, 'First effect after awaited unlock must be ready');
    assert.equal(observation.gameState?.blocked, false, 'Second overlapping voice is bounded');
    if (!legacy) assert.equal((observation.gameState?.firstReport as any).effects.hit.voices, 1);
    assert.equal((observation.gameState?.audio as any).effects.hit.voices, 0, 'Finished event releases its voice');
    assert(bands.music > 0.04, 'Existing late-start BGM still reaches actual capture');
    if (legacy) assert(bands.firstEvent < 0.004, 'Old module lost the only event; actual capture confirms absence');
    else {
      assert.equal(pending.gameState?.phase, 'loading', 'Gameplay waits while actual resources load');
      assert(bands.firstEvent > 0.06, 'Actual capture contains the first 880Hz event');
    }
  }));

test('native dispose while HTTP is pending prevents late music or event replay', native, async () =>
  fixture('dispose-pending', async ({ module, driver, serve, click, save }) => {
    const requested = deferred(), release = deferred(), disposed = deferred(), done = deferred();
    let released = false;
    await serve(page(module, ''), async path => {
      if (path === '/music.wav' || path === '/hit.wav') {
        requested.resolve(); await release.promise; released = true;
        return { status: 200, bytes: wav(path === '/music.wav' ? 440 : 880) };
      }
      if (path === '/disposed') disposed.resolve();
      if (path === '/done') done.resolve();
      return { status: 200, bytes: Buffer.alloc(0) };
    });
    assert.equal((await driver.startAudioCapture({ maxSeconds: 5 })).status, 'started');
    await click('Start'); await requested.promise; await click('Dispose'); await disposed.promise;
    release.resolve(); await done.promise;
    const observation = await driver.observe(), capture = await driver.finishAudioCapture();
    assert.equal(capture.status, 'captured');
    if (capture.status !== 'captured') throw Error('Actual audio not captured');
    const pcm = Buffer.from(capture.wavBase64, 'base64');
    await saveAudio('dispose-pending', capture);
    assert.equal(inspectCapturedWav(pcm).silent, true);
    assert.equal(observation.gameState?.audio && (observation.gameState.audio as any).state, 'closed');
    await save({ observation, released, capture: { ...capture, wavBase64: undefined, webmBase64: undefined } });
  }));

test('native HTTP failure rejects awaited readiness and retries only failed resources on the same player', native, async () =>
  fixture('failed-retry', async ({ module, driver, serve, click, save }) => {
    const settled = [deferred(), deferred()], done = [deferred(), deferred()];
    let settledCount = 0, doneCount = 0, hits = 0, music = 0;
    await serve(page(module, ''), async path => {
      if (path === '/hit.wav') return { status: ++hits === 1 ? 503 : 200, bytes: hits === 1 ? Buffer.alloc(0) : wav(880) };
      if (path === '/music.wav') { music++; return { status: 200, bytes: wav(440) }; }
      if (path === '/settled') settled[settledCount++]?.resolve();
      if (path === '/done') done[doneCount++]?.resolve();
      return { status: 200, bytes: Buffer.alloc(0) };
    });
    await click('Start'); await settled[0].promise; await done[0].promise;
    const failed = await driver.observe();
    assert.equal(failed.gameState?.phase, legacy ? 'started' : 'failed');
    if (!legacy) assert.match(String(failed.gameState?.error), /Audio HTTP 503/);
    assert.equal((await driver.startAudioCapture({ maxSeconds: 5 })).status, 'started');
    await click('Retry'); await settled[1].promise; await done[1].promise;
    const retried = await driver.observe(), capture = await driver.finishAudioCapture();
    assert.equal(hits, 2); assert.equal(music, 1, 'Already decoded music is reused');
    assert.equal(retried.gameState?.played, !legacy);
    assert.equal(capture.status, 'captured');
    if (capture.status !== 'captured') throw Error('Actual audio not captured');
    const pcm = Buffer.from(capture.wavBase64, 'base64'), band = maxBand(pcm, 880);
    await saveAudio('failed-retry', capture);
    await save({ failed, retried, hits, music, band, capture: { ...capture, wavBase64: undefined, webmBase64: undefined } });
    if (!legacy) assert(band > 0.06, 'Retried first event is heard in native PCM');
  }));

test('ordinary Main API Pi request receives readiness instructions and reads the actual installed audio module', native, async () => {
  const dir = await mkdtemp(join(tmpdir(), 'lm-audio-main-native-'));
  const requests: { body: string; sha256: string }[] = [], errors: string[] = [];
  const upstream = createServer(async (req, res) => {
    try {
      const chunks: Buffer[] = []; for await (const chunk of req) chunks.push(Buffer.from(chunk));
      const raw = Buffer.concat(chunks).toString('utf8'), body = JSON.parse(raw);
      const n = requests.push({ body: raw, sha256: hash(raw) });
      const calls: [string, object][] = [
        ['load_capabilities', { groups: ['image'] }],
        ['prepare_game_asset', { mode: 'web-audio-runtime', outputDir: 'runtime/audio' }],
        ['read_file', { path: 'runtime/audio/web-audio.mjs', line: 65, limit: 1700 }],
      ];
      const call = calls[n - 1];
      if (call) assert(body.tools.some((tool: any) => tool.function.name === call[0]));
      if (n === 2 && !legacy) assert(raw.includes('await其完成再进入玩法及触发首个声音'));
      if (n === 3) assert(raw.includes('lightmao-web-audio-v1'));
      if (n === 4 && !legacy) {
        assert(raw.includes('await Promise.all'));
        assert(raw.includes('Audio player disposed'));
      }
      assert(n <= 4);
      const delta = call ? { role: 'assistant', tool_calls: [{ index: 0, id: 'audio-main-' + n,
        type: 'function', function: { name: call[0], arguments: JSON.stringify(call[1]) } }] }
        : { role: 'assistant', content: '已读取安装的实际播放模块；进入玩法前等待音频解码，实际声音与同步仍需试玩核对。' };
      res.writeHead(200, { 'content-type': 'text/event-stream' });
      for (const final of [false, true]) res.write('data: ' + JSON.stringify({
        id: 'explicit-unpaid-audio-main-fixture', object: 'chat.completion.chunk', created: 1,
        model: 'explicit-local-unpaid-fixture', choices: [{ index: 0, delta: final ? {} : delta,
          finish_reason: final ? call ? 'tool_calls' : 'stop' : null }],
        ...(final ? { usage: { prompt_tokens: 100, completion_tokens: 10, total_tokens: 110 } } : {}),
      }) + '\n\n');
      res.end('data: [DONE]\n\n');
    } catch (error) { errors.push(String(error)); if (!res.headersSent) res.writeHead(500); res.end('{"error":"native fixture failed"}'); }
  });
  await new Promise<void>(done => upstream.listen(0, '127.0.0.1', done));
  const makeApi = apiModule?.createApi ?? createApi, makeAgent = agentModule?.createLocalAgent ?? createLocalAgent;
  const api = await makeApi({ dataDir: join(dir, 'api'), demo: true, arkKey: 'explicit-unpaid-fixture',
    arkBase: `http://127.0.0.1:${(upstream.address() as { port: number }).port}/api/v3` });
  const gateway = captureNativeGatewayBodies(api.app);
  await api.app.listen({ host: '127.0.0.1', port: 0 });
  const local = await makeAgent({ dataDir: join(dir, 'agent'), apiUrl: api.app.listeningOrigin, tickMs: 3600000 });
  try {
    const login = (await api.app.inject({ method: 'POST', url: '/api/auth/demo', payload: {} })).json();
    const owner = login.user.id, headers = { authorization: 'Bearer ' + login.token };
    for (const id of ['workspace', 'writer', 'image-generation'])
      assert.equal((await api.app.inject({ method: 'PATCH', url: '/api/plugins/' + id, headers,
        payload: { installed: true, enabled: true } })).statusCode, 200);
    await local.app.inject({ url: '/local/bootstrap', headers });
    const project = (await local.app.inject({ method: 'POST', url: '/local/projects', headers,
      payload: { name: 'First event audio utility', engine: 'Three.js', description: '' } })).json();
    const session = (await local.app.inject({ method: 'POST', url: '/local/sessions', headers,
      payload: { projectId: project.id } })).json();
    const started = await local.app.inject({ method: 'POST', url: `/local/sessions/${session.id}/runs`, headers,
      payload: { prompt: '为当前项目安装可复用的Web音频播放模块，读取实际源码并说明首次操作如何等待配乐和音效就绪。',
        mode: 'ark', workMode: 'act' } });
    assert.equal(started.statusCode, 200, started.body);
    const run: Run = started.json(), deadline = Date.now() + 30000;
    while (local.store.get('run', run.id, owner)?.status === 'running' && Date.now() < deadline && !errors.length)
      await new Promise<void>(done => setTimeout(done, 25));
    assert.deepEqual(errors, []);
    const final: Run = local.store.get('run', run.id, owner);
    assert.equal(final.status, 'completed', final.error); assert.equal(requests.length, 4); assert.equal(gateway.length, 4);
    const details: ToolDetail[] = local.store.list('tool-detail', owner).filter((detail: ToolDetail) => detail.runId === run.id);
    assert.deepEqual(details.map(detail => detail.name), ['load_capabilities', 'prepare_game_asset', 'read_file']);
    assert(details.every(detail => !detail.isError && detail.state === 'completed'));
    const detail = details[1], raw = local.store.get('tool-payload', detail.id, owner);
    assert.equal(hash(raw.text), detail.sha256);
    const receipt = JSON.parse(JSON.parse(raw.text).result.content[0].text);
    assert.equal(hash(await readFile(join(project.root, receipt.path))), receipt.sha256);
    if (artifactDir) {
      await mkdir(join(artifactDir, 'main'), { recursive: true });
      await writeFile(join(artifactDir, 'main', 'receipt.json'), JSON.stringify({
        dir, runtime, runtimeRoot: runtimeRoot ?? null, owner, projectId: project.id, projectRoot: project.root,
        sessionId: session.id, runId: run.id, final, receipt, requests, gateway,
        modelFixtureRequests: requests.length, paidCalls: 0, gameFidelityAcceptance: false,
      }, null, 2) + '\n', { flag: 'wx' });
    }
  } finally {
    await local.app.close(); await api.app.close(); upstream.closeAllConnections();
    await new Promise<void>(done => upstream.close(() => done()));
    if (!artifactDir) await rm(dir, { recursive: true, force: true });
  }
});
