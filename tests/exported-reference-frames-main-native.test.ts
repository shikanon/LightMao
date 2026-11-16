import test from 'node:test';
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { createServer } from 'node:http';
import { mkdtemp, readFile, realpath, writeFile } from 'node:fs/promises';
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
const monitored = ['apps/agent/reference-frame-tools.ts', 'apps/agent/perception-tools.ts',
  'apps/agent/reference-frame-page.ts', 'apps/agent/server.ts', 'apps/agent/tool-context.ts', 'dist/runtime/file-worker.cjs',
  'tests/exported-reference-frames-main-native.test.ts'];
const sources = () => Promise.all(monitored.map(async path => ({ path, sha256: sha(await readFile(path)) })));
type Call = { id: string; name: string; args: any };

// This explicit unpaid policy tests ordinary Main delivery and original PNG
// discovery. It cannot prove real-model planning, recognition or game fidelity.
test('ordinary Main pages all original PNG exports, reads the oldest pixels and rejects a changed inventory', {
  skip: process.platform !== 'darwin', timeout: 240000,
}, async () => {
  const root = await realpath(await mkdtemp('/tmp/lm-reference-frame-pages-')), before = await sources();
  const decoder = await detectFfmpeg(); assert(decoder);
  const generator = new IsolatedExecutor(join(root, 'generator'));
  try {
    assert((await generator.ready()).available);
    await runMediaProcess(generator, decoder, root, ['-f', 'lavfi', '-i', 'testsrc2=s=96x64:r=8:d=2',
      '-an', '-c:v', 'libx264', '-pix_fmt', 'yuv420p', 'original.mp4'], undefined, 30000);
  } finally { await generator.close(); }
  const original = await readFile(join(root, 'original.mp4'));
  const wires: any[] = [], archives: any[] = [], visible: any[] = [], effects: any[] = [], errors: string[] = [];
  const decisions: any[] = [], exports: any[] = [], runs: Run[] = [];
  let stage = 'export', serial = 0, calls = 0, round = 0, ref = '', archive = '', archiveKind = '';
  let archiveOffset: number | null = 0, cursor = 0, inventorySha256 = '', last: Call | undefined;
  let owner = '', reference: any, project: any, session: any, passed = false;
  let changed: any, pixelReport: any, discoveredFrame: any;
  const upstream = createServer(async (req, res) => {
    try {
      const chunks: Buffer[] = []; for await (const b of req) chunks.push(Buffer.from(b));
      const raw = Buffer.concat(chunks).toString(), body = JSON.parse(raw); assert.equal(body.stream, true);
      const wire: any = { body: raw, sha256: sha(raw), bytes: Buffer.byteLength(raw), stage, round }; wires.push(wire);
      const beginArchive = (kind: string, s: string) => {
        ref = /详情引用 ([a-f0-9]{64})/u.exec(s)?.[1] || ''; assert(ref, s);
        archive = ''; archiveOffset = 0; archiveKind = kind; stage = 'archive';
      };
      if (last) {
        const m = body.messages.find((m: any) => m.role === 'tool' && m.tool_call_id === last!.id); assert(m);
        const s = text(m.content);
        if (last.name === 'export_reference_frame') beginArchive(exports.length < 12 ? 'export' : 'changed', s);
        else if (last.name === 'inspect_game_asset_pixels') beginArchive('pixels', s);
        else if (last.name === 'list_references') {
          const p = s.split('\n').map(line => { try { return JSON.parse(line); } catch {} })
            .find(p => p && (p.protocol || p.error)); assert(p, s);
          visible.push({ call: last, sourceWireSha256: wire.sha256, page: p, text: s });
          if (stage === 'stale') {
            assert.match(p.error, /inventory|索引.*变化|清单.*变化/iu); stage = 'done';
          } else {
            assert.equal(p.protocol, 'lightmao-exported-reference-frame-page-v1', s);
            assert.equal(p.offset, cursor); assert.equal(p.total, 12); assert(p.frames.length > 0);
            assert.equal(p.nextOffset, p.offset + p.frames.length < p.total ? p.offset + p.frames.length : null);
            assert(p.frames.every((f: any, i: number) => f.index === p.offset + i));
            inventorySha256 ||= p.inventorySha256; assert.equal(p.inventorySha256, inventorySha256);
            cursor = p.nextOffset ?? p.total; beginArchive('page', s);
          }
        } else if (last.name === 'read_tool_result') {
          const match = /\{\n  "ref": "[a-f0-9]{64}",[\s\S]*?\n\}/u.exec(s); assert(match, s);
          const header = JSON.parse(match[0]), fragment = s.slice(match.index + match[0].length + 1);
          assert.equal(header.offset, archive.length);
          assert.equal(fragment.length, (header.nextOffset ?? header.totalChars) - header.offset);
          archive += fragment; archiveOffset = header.nextOffset;
          if (archiveOffset === null) {
            const value = JSON.parse(archive);
            archives.push({ ref, kind: archiveKind, text: archive, sha256: sha(archive), value });
            if (archiveKind === 'export') {
              assert.equal(value.status, 'completed'); assert.equal(value.scope, 'model-reference-only');
              assert.equal(value.manifest.sourceSha256, sha(original)); exports.push(value);
              stage = exports.length < 12 ? 'export' : 'page';
            } else if (archiveKind === 'page') {
              const shown = visible.at(-1).page;
              assert.equal(value.inventorySha256, shown.inventorySha256);
              assert.deepEqual(value.frames.slice(0, shown.frames.length), shown.frames);
              stage = cursor < 12 ? 'page' : 'pixels';
            } else if (archiveKind === 'pixels') { pixelReport = value; stage = 'change'; }
            else { changed = value; assert.equal(value.status, 'completed'); stage = 'stale'; }
          }
        }
      }
      let call: Call | undefined;
      const emit = (name: string, args: any) => { call = { id: 'frame-page-' + ++serial, name, args }; };
      const names = body.tools.map((t: any) => t.function.name);
      if (!names.includes('export_reference_frame') || !names.includes('inspect_game_asset_pixels'))
        emit('load_capabilities', { groups: ['perception', 'game'] });
      else if (calls >= 8 || stage === 'done') {}
      else if (stage === 'export' || stage === 'change') emit('export_reference_frame', {
        referenceId: reference.id, frameId: reference.frames[0].id, resolution: 'native',
        crop: { x: stage === 'change' ? 20 : exports.length, y: 0, width: 32, height: 32 },
      });
      else if (stage === 'archive') emit('read_tool_result', { ref, view: 'result', offset: archiveOffset, limit: 4000 });
      else if (stage === 'page') emit('list_references', {
        view: 'exported_frames', referenceId: reference.id, offset: cursor, limit: 16,
        ...(cursor ? { inventorySha256 } : {}),
      });
      else if (stage === 'pixels') {
        discoveredFrame = visible.filter(v => v.page.protocol).flatMap(v => v.page.frames)
          .find(f => f.crop?.x === 0 && f.crop?.y === 0);
        assert(discoveredFrame, 'Select the desired crop from received index rows');
        emit('inspect_game_asset_pixels', { assetId: discoveredFrame.assetId });
      }
      else if (stage === 'stale') emit('list_references', {
        view: 'exported_frames', referenceId: reference.id, offset: 1, limit: 16, inventorySha256,
      });
      else assert.fail(stage);
      if (call) { assert(names.includes(call.name), call.name); calls++; }
      decisions.push({ stage, call, sourceWireSha256: wire.sha256 }); last = call;
      const delta = call ? { role: 'assistant', tool_calls: [{ index: 0, id: call.id, type: 'function',
        function: { name: call.name, arguments: JSON.stringify(call.args) } }] }
        : { role: 'assistant', content: '免费本地原片索引协议；真实模型与完整游戏保真仍未验证。' };
      const frame = (delta: object, finish: string | null) => 'data: ' + JSON.stringify({
        choices: [{ index: 0, delta, finish_reason: finish }], ...(finish ? { usage: { total_tokens: 100 } } : {}),
      }) + '\n\n';
      const reply = frame(delta, null) + frame({}, call ? 'tool_calls' : 'stop') + 'data: [DONE]\n\n';
      wire.reply = { body: reply, sha256: sha(reply), bytes: Buffer.byteLength(reply) };
      res.writeHead(200, { 'content-type': 'text/event-stream' }).end(reply);
    } catch (e) {
      errors.push(e instanceof Error ? e.message : String(e));
      res.writeHead(500).end('Explicit unpaid reference-frame paging fixture failed');
    }
  });
  await new Promise<void>(done => upstream.listen(0, '127.0.0.1', done));
  const api = await createApi({ dataDir: root, demo: true, arkKey: 'explicit-unpaid-frame-pages',
    arkBase: `http://127.0.0.1:${(upstream.address() as { port: number }).port}` });
  const gatewayWires = captureNativeGatewayBodies(api.app);
  api.app.addHook('onSend', async (req, reply, payload) => {
    if (/^\/api\/(?:assets|perception|generations)(?:\/|$)/u.test(req.url)) effects.push({
      method: req.method, url: req.url, status: reply.statusCode,
      response: typeof payload === 'string' ? payload : undefined,
    });
    return payload;
  });
  await api.app.listen({ host: '127.0.0.1', port: 0 });
  const local = await createLocalAgent({ dataDir: root, apiUrl: api.app.listeningOrigin, tickMs: 3600000 });
  await local.app.listen({ host: '127.0.0.1', port: 0 });
  try {
    const login = (await api.app.inject({ method: 'POST', url: '/api/auth/demo', payload: {} })).json();
    owner = login.user.id; const headers = { authorization: 'Bearer ' + login.token };
    for (const id of ['workspace', 'perception', 'image-generation']) await api.app.inject({
      method: 'PATCH', url: '/api/plugins/' + id, headers, payload: { installed: true, enabled: true } });
    const good = async (url: string, payload?: object) => {
      const r = await local.app.inject({ method: payload ? 'POST' : 'GET', url, headers, payload });
      assert.equal(r.statusCode, 200, r.body); return r.json();
    };
    await good('/local/bootstrap');
    project = await good('/local/projects', { name: 'Unpaid original PNG discovery', engine: 'Web' });
    const form = new FormData(); form.append('file', new Blob([original], { type: 'video/mp4' }), 'original.mp4');
    const uploaded = await fetch(local.app.listeningOrigin + `/local/projects/${project.id}/references`,
      { method: 'POST', headers, body: form });
    assert.equal(uploaded.status, 202, await uploaded.clone().text()); const id = (await uploaded.json() as any).id;
    reference = await local.references.wait(owner, id); assert.equal(reference.status, 'ready');
    session = await good('/local/sessions', { projectId: project.id });
    while (stage !== 'done') {
      calls = 0; last = undefined; assert(++round <= 20);
      const started = await good(`/local/sessions/${session.id}/runs`, { mode: 'ark', workMode: 'act',
        prompt: '核验原片导出PNG的完整分页并找回最早的原像素，免费本地协议，不验收游戏。', referenceIds: [reference.id] });
      const deadline = Date.now() + 65000;
      while (local.store.get<Run>('run', started.id, owner)?.status === 'running' && !errors.length && Date.now() < deadline)
        await delay(20);
      assert.deepEqual(errors, []); const run = local.store.get<Run>('run', started.id, owner)!; runs.push(run);
      assert.equal(run.status, 'completed', run.error);
    }
    const pages = visible.filter(v => v.page.protocol), frames = pages.flatMap(v => v.page.frames);
    assert(pages.length > 1 && pages.some(v => v.page.contextOmittedRows > 0));
    assert.equal(frames.length, 12); assert.equal(new Set(frames.map(f => f.assetId)).size, 12);
    assert.deepEqual(frames.map(f => f.assetId), exports.map(e => e.asset.id).reverse());
    assert.equal(pixelReport.source.assetId, exports[0].asset.id);
    assert.equal(discoveredFrame.assetId, frames.at(-1).assetId);
    assert.equal(pixelReport.source.sha256, exports[0].asset.sha256);
    assert.equal(effects.filter(e => e.method === 'POST' && e.url === '/api/assets').length, 13);
    assert.equal(api.store.list('perception-job', owner).length, 0);
    assert.equal(api.store.list('generation', owner).length, 0);
    assert.equal(local.store.list('subagent-task', owner).length, 0);
    assert.equal(sha(await readFile(join(root, 'original.mp4'))), sha(original));
    assert.deepEqual(await sources(), before); passed = true;
  } finally {
    const evidence = { protocol: 'exported-reference-frame-pages-main-native-v1', root, ownerId: owner,
      project, reference, session, stage, passed, wires, gatewayWires, archives, visible, decisions, exports,
      changed, pixelReport, discoveredFrame, effects, errors, runs, sourceAtStart: before, sourceAtEnd: await sources(),
      original: { path: join(root, 'original.mp4'), sha256: sha(original), bytes: original.length },
      decoder: { path: decoder.path, sha256: sha(await readFile(decoder.path)) },
      paidCalls: 0, realModelAutonomy: false, fullGoalComplete: false };
    await local.app.close(); await api.app.close(); upstream.closeAllConnections();
    await new Promise<void>(done => upstream.close(() => done()));
    await writeFile(join(root, 'evidence.json'), JSON.stringify(evidence, null, 2));
    console.log('Exported reference frame page Main evidence: ' + join(root, 'evidence.json'));
  }
});
