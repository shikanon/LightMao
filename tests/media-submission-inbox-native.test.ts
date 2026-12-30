import test from 'node:test';
import assert from 'node:assert/strict';
import { createServer, type ServerResponse } from 'node:http';
import { createHash } from 'node:crypto';
import { mkdtemp, realpath, readFile, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { createApi } from '../apps/api/server.ts';
import { createLocalAgent } from '../apps/agent/server.ts';
import { loadReferenceRuntime, authenticateReferenceRuntime } from '../scripts/reference-game-runtime.mjs';
import { captureNativeGatewayBodies, type NativeGatewayBody } from './native-gateway-capture.ts';
import type { Run, ToolDetail } from '../packages/shared/types.ts';

const hash = (v: string | Buffer) => createHash('sha256').update(v).digest('hex');
const wav = Buffer.alloc(4844);
wav.write('RIFF'); wav.writeUInt32LE(4836, 4); wav.write('WAVEfmt ', 8);
wav.writeUInt32LE(16, 16); wav.writeUInt16LE(1, 20); wav.writeUInt16LE(1, 22);
wav.writeUInt32LE(24000, 24); wav.writeUInt32LE(48000, 28);
wav.writeUInt16LE(2, 32); wav.writeUInt16LE(16, 34); wav.write('data', 36);
wav.writeUInt32LE(4800, 40);
for (let i = 0; i < 2400; i++) wav.writeInt16LE(Math.round(Math.sin(i / 9) * 6000), 44 + i * 2);
const prompt = { name: 'native_original_tone', prompt: 'An explicit unbilled short synthetic tone.' };
function result(body: any, name: string) {
  const m = body.messages.findLast((m: any) => m.role === 'tool' &&
    typeof m.content === 'string' && m.content.includes('[工具完成] ' + name + '\n'));
  assert(m, 'Original native tool result must be on the wire: ' + name);
  return JSON.parse(m.content.slice(m.content.indexOf('{'), m.content.lastIndexOf('\n详情引用 ')));
}
function sse(res: ServerResponse, count: number, tool?: [string, object]) {
  const delta = tool ? { role: 'assistant', tool_calls: [{ index: 0, id: 'media-inbox-' + count,
    type: 'function', function: { name: tool[0], arguments: JSON.stringify(tool[1]) } }] }
    : { role: 'assistant', content: '已导入原测试音轨；实际游戏播放、时序和保真仍未验证。' };
  res.writeHead(200, { 'content-type': 'text/event-stream' });
  for (const final of [false, true]) res.write('data: ' + JSON.stringify({
    id: 'explicit-unbilled-media-submission-inbox',
    choices: [{ index: 0, delta: final ? {} : delta,
      finish_reason: final ? tool ? 'tool_calls' : 'stop' : null }],
    ...(final ? { usage: { prompt_tokens: 1000, completion_tokens: 50, total_tokens: 1050 } } : {}),
  }) + '\n\n');
  res.end('data: [DONE]\n\n');
}
for (const boundary of ['import', 'permission-revoked', 'get-failed'] as const)
test('native Main refreshes media before request measurement and clears stale data at ' + boundary,
  { timeout: 45000 }, async t => {
    const frozenRoot = process.env.LIGHTMAO_MEDIA_INBOX_NATIVE_RUNTIME_ROOT;
    const frozenSha = process.env.LIGHTMAO_MEDIA_INBOX_NATIVE_RUNTIME_SHA256;
    assert.equal(!!frozenRoot, !!frozenSha, 'frozen media fixture requires its exact runtime hash');
    const frozen = frozenRoot ? await loadReferenceRuntime(frozenRoot, frozenSha) : undefined;
    const dir = await realpath(await mkdtemp('/tmp/lm-native-media-submission-inbox-'));
    let api: Awaited<ReturnType<typeof createApi>> | undefined;
    let local: Awaited<ReturnType<typeof createLocalAgent>> | undefined;
    let owner = '', projectId = '', sessionId = '', jobId = '', runId = '', apiToken = '';
    let audioResponse: ServerResponse | undefined;
    let audioStarted!: () => void;
    const started = new Promise<void>(resolve => audioStarted = resolve);
    const wires: any[] = [], audioRequests: any[] = [], errors: string[] = [];
    let loadAudio = false;
    let gatewayWires: NativeGatewayBody[] = [];
    let originalSubmission: ToolDetail | undefined;
    const upstream = createServer(async (req, res) => {
      try {
        const chunks: Buffer[] = [];
        for await (const c of req) chunks.push(Buffer.from(c));
        const bytes = Buffer.concat(chunks), body = JSON.parse(bytes.toString());
        if (req.url === '/fixture-audio') {
          audioRequests.push({ requestId: req.headers['x-api-request-id'], body });
          audioResponse = res; audioStarted(); return;
        }
        wires.push({ bytes: bytes.length, sha256: hash(bytes), body: bytes.toString() });
        // Current runtimes let the model choose a group. Older frozen runtimes
        // can already expose the tool on the first request.
        if (wires.length === 1)
          loadAudio = !body.tools.some((tool: any) => tool.function.name === 'generate_audio');
        const count = wires.length - Number(loadAudio);
        let call: [string, object] | undefined;
        if (count === 0) call = ['load_capabilities', { groups: ['audio'] }];
        else if (count === 1) {
          assert(body.tools.some((tool: any) => tool.function.name === 'generate_audio'));
          call = ['generate_audio', prompt];
        }
        else if (count === 2) {
          const original = result(body, 'generate_audio');
          assert.equal(original.status, 'created');
          jobId = original.jobId;
          originalSubmission = local!.store.list<ToolDetail>('tool-detail', owner)
            .find(d => d.toolCallId === 'media-inbox-1');
          assert(originalSubmission && !originalSubmission.isError);
          await started;
          audioResponse!.writeHead(200, { 'content-type': 'application/json' }).end(JSON.stringify({
            audio: wav.toString('base64'), duration: 0.1, original_duration: 0.1,
          }));
          assert.equal((await api!.generations.wait(owner, jobId, 5000)).status, 'completed');
          if (boundary === 'permission-revoked') {
            const headers = { authorization: 'Bearer ' + apiToken };
            const current = (await api!.app.inject({ url: '/api/bootstrap', headers })).json();
            for (const plugin of current.plugins)
              if (plugin.installed && plugin.enabled && plugin.tools.includes('get_media_job')) {
                const revoked = await api!.app.inject({
                  method: 'PATCH', url: '/api/plugins/' + plugin.id, headers, payload: { enabled: false },
                });
                assert.equal(revoked.statusCode, 200, revoked.body);
              }
          }
          if (boundary === 'get-failed') api!.generations.get = () => { throw Error('explicit unbilled GET unavailable'); };
          call = ['list_files', { path: '.' }];
        } else if (count === 3) {
          const system = body.messages.filter((m: any) => m.role === 'system').map((m: any) => m.content).join('\n');
          const match = /<lightmao_media_submission_inbox data_only="true">\n([\s\S]*?)\n<\/lightmao_media_submission_inbox>/u.exec(system);
          assert.equal(result(body, 'generate_audio').status, 'created');
          assert.deepEqual(local!.store.get('tool-detail', originalSubmission!.id, owner), originalSubmission);
          if (boundary !== 'import') {
            assert.equal(match, null, 'An unavailable or revoked status must clear the earlier inbox on the wire');
          } else {
          assert(match, 'Latest same-round media status must enter the actual native HTTP request');
          const inbox = JSON.parse(match[1]);
          assert.equal(inbox.protocol, 'media-submission-inbox-v1');
          assert.equal(inbox.grantsAcceptance, false);
          const item = inbox.items.find((v: any) => v.jobId === jobId);
          assert(item);
          assert.equal(item.status, 'completed');
          assert.equal(item.originalSubmission.status, 'created');
          assert.equal(item.asset.sha256, hash(wav));
          assert.equal(item.audioMetadata.durationSeconds, 0.1);
          assert.equal(item.integration, 'not_verified_by_this_inbox');
          call = ['import_generated_asset', { jobId, path: 'audio/actual.wav', expectedSha256: item.asset.sha256 }];
          }
        } else {
          assert.equal(count, 4);
          assert.equal(result(body, 'import_generated_asset').sha256, hash(wav));
        }
        sse(res, count, call);
      } catch (e) {
        errors.push(e instanceof Error ? e.stack ?? e.message : String(e));
        if (!res.headersSent) res.writeHead(500);
        res.end('{}');
      }
    });
    t.after(async () => {
      if (local) {
        await writeFile(join(dir, 'evidence.private.json'), JSON.stringify({
          protocol: 'native-media-submission-inbox-fixture-v1', boundary, wires, gatewayWires, audioRequests, errors,
          runtime: frozen?.identity ?? { mode: 'working-tree' },
          exitAuthentication: frozenRoot ? await authenticateReferenceRuntime(frozenRoot, frozenSha) : undefined,
          owner, projectId, sessionId, runId, jobId, originalSubmission,
          details: local.store.list('tool-detail', owner),
          toolPayloads: local.store.list('tool-payload', owner),
          traces: local.store.list('trace-event', owner),
          traceHeads: local.store.list('trace-head', owner),
          tracePayloads: local.store.list('trace-payload', owner),
          inboxes: local.store.list('media-submission-inbox-v1', owner),
          final: local.store.get('run', runId, owner),
          paidCalls: 0, fullGoalComplete: false, grantsAcceptance: false,
        }, null, 2), { flag: 'wx', mode: 0o600 });
        console.log(JSON.stringify({ evidence: join(dir, 'evidence.private.json'),
          requests: wires.length, audioRequests: audioRequests.length, errors: errors.length }));
      }
      audioResponse?.end(); await local?.app.close(); await api?.app.close();
      upstream.closeAllConnections();
      if (upstream.listening) await new Promise<void>(resolve => upstream.close(() => resolve()));
    });
    await new Promise<void>(resolve => upstream.listen(0, '127.0.0.1', resolve));
    const base = 'http://127.0.0.1:' + (upstream.address() as { port: number }).port;
    api = await (frozen?.createApi ?? createApi)({ dataDir: join(dir, 'api'), demo: true, permissionMode: 'full',
      arkKey: 'explicit-unbilled-fixture', arkBase: base, voiceKey: 'explicit-unbilled-tone',
      voiceEndpoint: base + '/fixture-audio', generationPollMs: 10 });
    gatewayWires = captureNativeGatewayBodies(api.app);
    await api.app.listen({ host: '127.0.0.1', port: 0 });
    local = await (frozen?.createLocalAgent ?? createLocalAgent)({ dataDir: join(dir, 'agent'), apiUrl: api.app.listeningOrigin, tickMs: 3600000 });
    const login = (await api.app.inject({ method: 'POST', url: '/api/auth/demo', payload: {} })).json();
    apiToken = login.token;
    owner = login.user.id;
    const headers = { authorization: 'Bearer ' + login.token };
    await local.app.inject({ url: '/local/bootstrap', headers });
    const project = (await local.app.inject({ method: 'POST', url: '/local/projects', headers,
      payload: { name: 'Explicit independent media fixture', engine: 'Godot' } })).json();
    projectId = project.id;
    const session = (await local.app.inject({ method: 'POST', url: '/local/sessions', headers,
      payload: { projectId } })).json();
    sessionId = session.id;
    const response = await local.app.inject({ method: 'POST', url: '/local/sessions/' + sessionId + '/runs', headers,
      payload: { prompt: '生成一个测试短音效音轨；完成后按原回执导入 audio/actual.wav 并报告实际状态。', mode: 'ark', workMode: 'act' } });
    assert.equal(response.statusCode, 200, response.body);
    runId = response.json().id;
    const deadline = Date.now() + 30000;
    while (local.store.get<Run>('run', runId, owner)!.status === 'running' && Date.now() < deadline && !errors.length)
      await new Promise<void>(resolve => setTimeout(resolve, 20));
    assert.deepEqual(errors, []);
    assert.equal(local.store.get<Run>('run', runId, owner)!.status, 'completed');
    assert.equal(wires.length, (boundary === 'import' ? 4 : 3) + Number(loadAudio)); assert.equal(audioRequests.length, 1);
    if (boundary === 'import') assert.deepEqual(await readFile(join(project.root, 'audio/actual.wav')), wav);
    else {
      await assert.rejects(readFile(join(project.root, 'audio/actual.wav')), { code: 'ENOENT' });
      assert(!local.store.list<ToolDetail>('tool-detail', owner).some(d => d.name === 'import_generated_asset'));
    }
    assert.equal(api.store.list('generation', owner).length, 1);
    assert.equal(local.store.list('playtest', owner).length, 0);
    assert.equal(local.store.list('agent-goal', owner).length, 0);
  });
