import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { spawnSync } from 'node:child_process';
import { readFile, writeFile } from 'node:fs/promises';
import { join, resolve } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { fileURLToPath } from 'node:url';
import { parseArgs } from 'node:util';

// Builtin-only original evidence audit. No production index, context, Store,
// PNG parser, submitter or acceptance helper. Original cases are read only.
const { values } = parseArgs({ options: {
  before: { type: 'string' }, after: { type: 'string' },
  originalCase: { type: 'string' }, output: { type: 'string' },
} });
assert(values.before && values.after && values.originalCase && values.output);
const sha = (v: string | Uint8Array) => createHash('sha256').update(v).digest('hex');
const digest = (v: unknown) => sha(JSON.stringify(v));
const text = (v: any): string => typeof v === 'string' ? v : Array.isArray(v)
  ? v.filter(p => p.type === 'text').map(p => text(p.text)).join('\n') : '';
const originals = new Map<string, string>();
async function original(path: string) {
  path = resolve(path); const bytes = await readFile(path), hash = sha(bytes);
  if (originals.has(path)) assert.equal(hash, originals.get(path)); else originals.set(path, hash);
  return bytes;
}
const json = async (path: string) => JSON.parse((await original(path)).toString());
function records(path: string, owner: string) {
  const d = new DatabaseSync(path, { readOnly: true }); d.exec('BEGIN');
  try {
    const rows = d.prepare('SELECT kind,id,data FROM records WHERE owner=? ORDER BY rowid').all(owner)
      .map(r => ({ kind: String(r.kind), id: String(r.id), value: JSON.parse(String(r.data)) }));
    return {
      list: (kind: string) => rows.filter(r => r.kind === kind).map(r => r.value),
      get: (kind: string, id: string) => {
        const matches = rows.filter(r => r.kind === kind && r.id === id);
        assert.equal(matches.length, 1, kind + ':' + id); return matches[0].value;
      },
    };
  } finally { d.exec('ROLLBACK'); d.close(); }
}
type Records = ReturnType<typeof records>;
function authenticate(r: Records) {
  const events = r.list('trace-event'), details = r.list('tool-detail');
  const payload = (event: any) => {
    const p = r.get('trace-payload', event.payloadRef); assert.equal(sha(p.text), p.sha256);
    assert.equal(p.sha256, event.payloadSha256); return JSON.parse(p.text);
  };
  let count = 0;
  for (const head of r.list('trace-head')) {
    let previous = '';
    const chain = events.filter(e => e.traceId === head.id).sort((a, b) => a.sequence - b.sequence);
    for (const [i, e] of chain.entries()) {
      const { hash, ...body } = e; assert.equal(hash, digest(body));
      assert.equal(e.previousHash, previous); assert.equal(e.sequence, i + 1);
      previous = hash; count++; if (e.payloadRef) payload(e);
    }
    assert.equal(head.sequence, chain.length); assert.equal(head.lastHash, previous);
  }
  assert.equal(count, events.length);
  const tool = (callId: string) => {
    const detail = details.find(d => d.toolCallId === callId); assert(detail);
    assert.equal(detail.id, sha(`${detail.projectId}\0${detail.runId}\0${detail.toolCallId}`));
    const p = r.get('tool-payload', detail.id); assert.equal(sha(p.text), detail.sha256);
    assert.equal(p.text.length, detail.payloadChars); const raw = JSON.parse(p.text);
    assert.equal(raw.isError, detail.isError);
    assert.equal(events.filter(e => e.kind === 'tool.finished' && e.toolDetailRef === detail.id).length, 1);
    return { detail, raw, result: text(raw.result.content) };
  };
  for (const d of details) tool(d.toolCallId);
  return { events, details, payload, tool };
}
await original(fileURLToPath(import.meta.url));
const oldReceipt = await json(join(values.originalCase, 'receipt.json'));
const oldDb = join(values.originalCase, 'agent/local.sqlite'); await original(oldDb);
const old = authenticate(records(oldDb, oldReceipt.owner));
const originalFailures = [
  '7466a874d65f1ab1800fb5aabb2d4886e6ab13544c314f0ec7f555b687a51dcb',
  '7bfde1e19eaa74cc1aeaa2e05ee5515fa1a7753b0d9a3d42752716f2593e0cf8',
].map(id => {
  const d = old.details.find(d => d.id === id); assert(d);
  const t = old.tool(d.toolCallId);
  assert.equal(d.name, 'list_references'); assert.equal(t.raw.arguments.view, 'exported_frames');
  assert.equal(t.raw.arguments.limit, 16); assert.equal(d.isError, true);
  assert.match(t.result, /offset\/limit只用于view:audio_timeline/);
  return { archiveRef: id, at: d.at, arguments: t.raw.arguments, result: JSON.parse(t.result) };
});
const cases: any[] = [];
for (const [path, final] of [[values.before, false], [values.after, true]] as const) {
  const e = await json(path), owner = e.ownerId;
  assert.equal(e.protocol, 'exported-reference-frame-pages-main-native-v1');
  assert.equal(e.passed, final); assert.equal(e.paidCalls, 0);
  assert.equal(e.realModelAutonomy, false); assert.equal(e.fullGoalComplete, false);
  assert.deepEqual(e.sourceAtStart, e.sourceAtEnd);
  if (final) for (const s of e.sourceAtStart) assert.equal(sha(await original(s.path)), s.sha256);
  for (const name of ['local.sqlite', 'server.sqlite']) await original(join(e.root, name));
  const local = records(join(e.root, 'local.sqlite'), owner), cloud = records(join(e.root, 'server.sqlite'), owner);
  const n = authenticate(local), usedRequests = new Set<string>(), usedGateway = new Set<number>();
  for (const w of e.wires) {
    assert.equal(sha(w.body), w.sha256); assert.equal(Buffer.byteLength(w.body), w.bytes);
    const body = JSON.parse(w.body);
    const request = n.events.find(ev => ev.kind === 'model.request' && !usedRequests.has(ev.id) &&
      digest([n.payload(ev).messages, n.payload(ev).tools]) === digest([body.messages, body.tools]));
    assert(request); usedRequests.add(request.id);
    for (const ev of n.events.filter(ev => ev.kind === 'model.http_request' &&
      ev.spanId === request.spanId && ev.traceId === request.traceId)) {
      const receipt = n.payload(ev).requestBody;
      const index = e.gatewayWires.findIndex((g: any, i: number) => !usedGateway.has(i) && g.sha256 === receipt.sha256);
      assert(index >= 0); usedGateway.add(index); const g = e.gatewayWires[index], actual = JSON.parse(g.body);
      assert.equal(sha(g.body), g.sha256); assert.equal(g.bytes, receipt.bytes);
      assert.equal(g.bytes, Buffer.byteLength(g.body));
      assert.equal(digest([actual.messages, actual.tools]), digest([body.messages, body.tools]));
    }
    if (!w.reply) { assert(!final); continue; }
    assert.equal(sha(w.reply.body), w.reply.sha256); assert.equal(Buffer.byteLength(w.reply.body), w.reply.bytes);
    const delta = JSON.parse(w.reply.body.split('\n').find((s: string) => s.startsWith('data: {')).slice(6)).choices[0].delta;
    const finish = n.events.find(ev => ev.kind === 'model.attempt.finished' &&
      ev.spanId === request.spanId && ev.traceId === request.traceId); assert(finish);
    for (const c of delta.tool_calls ?? []) {
      const t = n.tool(c.id); assert.equal(t.detail.name, c.function.name);
      assert.deepEqual(t.raw.arguments, JSON.parse(c.function.arguments));
      assert(n.payload(finish).content.some((p: any) => p.type === 'toolCall' && p.id === c.id &&
        digest(p.arguments) === digest(t.raw.arguments)));
    }
  }
  assert.equal(usedRequests.size, e.wires.length); assert.equal(usedGateway.size, e.gatewayWires.length);
  for (const a of e.archives) {
    const d = n.details.find(d => d.id === a.ref); assert(d); const full = n.tool(d.toolCallId).result;
    assert.equal(full, a.text); assert.equal(sha(full), a.sha256); assert.deepEqual(JSON.parse(full), a.value);
    let assembled = '', terminal = false;
    for (const w of e.wires) for (const m of JSON.parse(w.body).messages.filter((m: any) => m.role === 'tool')) {
      const s = text(m.content), match = /\{\n  "ref": "[a-f0-9]{64}",[\s\S]*?\n\}/u.exec(s); if (!match) continue;
      const h = JSON.parse(match[0]); if (terminal || h.ref !== a.ref || h.offset !== assembled.length) continue;
      const fragment = s.slice(match.index + match[0].length + 1);
      assert.equal(fragment.length, (h.nextOffset ?? h.totalChars) - h.offset);
      assembled += fragment; terminal = h.nextOffset === null;
    }
    assert(terminal); assert.equal(assembled, full);
  }
  for (const kind of ['generation', 'perception-job', 'visual-assessment', 'agent-goal', 'subagent-task'])
    assert.equal(local.list(kind).length + cloud.list(kind).length, 0);
  const originalBytes = await original(e.original.path); assert.equal(sha(originalBytes), e.original.sha256);
  assert.equal(originalBytes.length, e.original.bytes);
  const reference = local.get('reference-media', e.reference.id);
  assert.equal(reference.sha256, e.original.sha256); assert.equal(reference.projectId, e.project.id);
  const imported = await original(join(e.root, 'reference-media', sha(owner), reference.id, 'original'));
  assert(imported.equals(originalBytes));
  assert.equal(sha(await original(e.decoder.path)), e.decoder.sha256);
  const decode = (bytes: Buffer, args: string[]) => {
    const result = spawnSync(e.decoder.path, ['-v', 'error', '-i', 'pipe:0', ...args, '-f', 'rawvideo', '-pix_fmt', 'rgba', 'pipe:1'],
      { input: bytes, timeout: 20000, maxBuffer: 4 * 1024 * 1024 });
    assert.equal(result.status, 0, result.stderr.toString()); return result.stdout;
  };
  const sourcePixels = decode(originalBytes, ['-map', '0:v:0', '-frames:v', '1']);
  assert.equal(sourcePixels.length, 96 * 64 * 4);
  assert.equal(e.exports.length, 12);
  const exports = [...e.exports, ...(final ? [e.changed] : [])];
  const frameProofs = [];
  for (const x of exports) {
    const grant = local.get('reference-derived-asset-grant', x.asset.id), m = grant.manifest;
    assert.deepEqual(m, x.manifest); assert.equal(grant.manifestSha256, digest(m));
    assert.equal(grant.ownerId, owner); assert.equal(grant.projectId, e.project.id);
    assert.equal(grant.scope, 'model-reference-only'); assert.equal(m.sourceSha256, sha(originalBytes));
    assert.equal(m.referenceId, reference.id); assert.equal(m.frameId, reference.frames[0].id);
    assert.equal(m.frameSha256, reference.frames[0].sha256); assert.equal(m.nativeFrame.observedSeconds, 0);
    const asset = cloud.get('asset', x.asset.id);
    assert.equal(asset.object.driver, 'local'); assert.equal(asset.object.key, owner + '/' + asset.id);
    const png = await original(join(e.root, 'objects', asset.object.key));
    assert.equal(sha(png), asset.sha256); assert.equal(png.length, asset.size);
    assert.equal(asset.sha256, m.outputSha256); assert.equal(asset.size, m.outputBytes);
    const pixels = decode(png, ['-frames:v', '1']), roi = m.crop; assert.equal(pixels.length, 32 * 32 * 4);
    for (let y = 0; y < 32; y++) assert(pixels.subarray(y * 128, (y + 1) * 128).equals(
      sourcePixels.subarray(((y + roi.y) * 96 + roi.x) * 4, ((y + roi.y) * 96 + roi.x + 32) * 4)));
    frameProofs.push({ assetId: asset.id, sha256: asset.sha256, manifestSha256: grant.manifestSha256, crop: roi });
  }
  assert.equal(local.list('reference-derived-asset-grant').length, exports.length);
  assert.equal(e.effects.filter((x: any) => x.method === 'POST' && x.url === '/api/assets').length, exports.length);
  if (final) {
    assert.deepEqual(e.errors, []);
    const frames = e.exports.slice().reverse().map((x: any) => ({
      assetId: x.asset.id, sha256: x.asset.sha256, referenceId: reference.id, sourceSha256: reference.sha256,
      manifestSha256: digest(x.manifest), frameId: x.manifest.frameId, seconds: x.manifest.seconds,
      crop: x.manifest.crop, width: x.manifest.width, height: x.manifest.height, resolution: x.manifest.resolution,
    }));
    const inventorySha256 = digest({ referenceIds: [reference.id], frames }), displayed: any[] = [];
    const pages = e.visible.filter((v: any) => v.page.protocol);
    assert(pages.length > 1 && pages.some((v: any) => v.page.contextOmittedRows > 0));
    for (const v of pages) {
      const p = v.page; assert.equal(p.offset, displayed.length); assert.equal(p.total, 12);
      assert.equal(p.inventorySha256, inventorySha256); assert.equal(p.acceptance, false);
      assert.deepEqual(p.frames, frames.slice(p.offset, p.offset + p.frames.length).map((f: any, i: number) => ({ ...f, index: p.offset + i })));
      assert.equal(p.nextOffset, p.offset + p.frames.length < p.total ? p.offset + p.frames.length : null);
      const raw = n.tool(v.call.id); assert.deepEqual(raw.raw.arguments, v.call.args);
      const archive = JSON.parse(raw.result); assert.equal(archive.inventorySha256, inventorySha256);
      assert.deepEqual(archive.frames.slice(0, p.frames.length), p.frames);
      const received = e.wires.find((w: any) => w.sha256 === v.sourceWireSha256); assert(received);
      assert(JSON.parse(received.body).messages.some((m: any) => m.tool_call_id === v.call.id && text(m.content) === v.text));
      displayed.push(...p.frames);
    }
    assert.equal(displayed.length, 12);
    const pixels = n.details.find(d => d.name === 'inspect_game_asset_pixels'); assert(pixels);
    const inspection = n.tool(pixels.toolCallId), report = JSON.parse(inspection.result);
    assert.equal(inspection.raw.arguments.assetId, displayed.at(-1).assetId);
    assert.equal(report.source.binding.kind, 'selected-reference-export');
    assert.equal(report.source.sha256, displayed.at(-1).sha256);
    assert.equal(report.inspected, true);
    const stale = e.visible.at(-1); assert.equal(stale.call.args.inventorySha256, inventorySha256);
    assert.match(stale.page.error, /inventory/); assert.equal(n.tool(stale.call.id).detail.isError, true);
  } else {
    assert.equal(e.visible.length, 1); assert.match(e.visible[0].page.error, /offset\/limit只用于view:audio_timeline/);
    assert.equal(n.tool(e.visible[0].call.id).detail.isError, true);
    assert.equal(n.details.filter(d => d.name === 'inspect_game_asset_pixels').length, 0);
  }
  cases.push({ evidence: resolve(path), passed: e.passed, traceEvents: n.events.length,
    archives: n.details.length, mainRequests: e.wires.length, gatewayRequests: e.gatewayWires.length,
    frameProofs, visiblePageCount: e.visible.filter((v: any) => v.page.protocol).length, inspectedOldestPixels: final });
}
for (const [path, hash] of originals) assert.equal(sha(await readFile(path)), hash, path);
await writeFile(resolve(values.output), JSON.stringify({
  version: 'independent-exported-reference-frame-pages-audit-v1', originalFailures, cases,
  originals: [...originals].map(([path, sha256]) => ({ path, sha256 })), unchanged: true, verified: true,
  originalCaseWrites: 0, paidCalls: 0, realModelAutonomy: false, fullGoalComplete: false, grantsAcceptance: false,
}, null, 2));
console.log(JSON.stringify({ output: resolve(values.output), originalFiles: originals.size,
  cases: cases.map(({ frameProofs, ...c }) => ({ ...c, decodedCrops: frameProofs.length })), verified: true }));
