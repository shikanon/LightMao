// Read-only system-library audit of ordinary Main's installed skill read.
// No production Store, formatter, controller, mapper or model is imported.
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { readFile, writeFile } from 'node:fs/promises';
import { resolve, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { DatabaseSync } from 'node:sqlite';
import { parseArgs } from 'node:util';

const { values } = parseArgs({ options: {
  source: { type: 'string' }, built: { type: 'string' }, log: { type: 'string' }, output: { type: 'string' },
  'current-state-guidance': { type: 'boolean', default: false },
} });
assert(values.source && values.built && values.log && values.output);
const sha = (v: string | Uint8Array) => createHash('sha256').update(v).digest('hex');
const digest = (v: unknown) => sha(JSON.stringify(v));
const originals = new Map<string, { path: string; sha256: string; bytes: number }>();
async function read(path: string) {
  path = resolve(path); const b = await readFile(path), previous = originals.get(path);
  if (previous) assert.equal(sha(b), previous.sha256);
  else originals.set(path, { path, sha256: sha(b), bytes: b.length });
  return b;
}
const json = async (path: string) => JSON.parse((await read(path)).toString());
const text = (v: any): string => typeof v === 'string' ? v : v.filter((p: any) => p.type === 'text').map((p: any) => p.text).join('\n');
async function records(path: string, owner: string) {
  await read(path);
  assert.equal((await readFile(path + '-wal').catch(() => Buffer.alloc(0))).length, 0);
  const db = new DatabaseSync(path, { readOnly: true }); let all: any[];
  try { all = db.prepare('SELECT kind,id,data FROM records WHERE owner=? ORDER BY rowid').all(owner)
    .map((r: any) => ({ ...r, value: JSON.parse(r.data) })); } finally { db.close(); }
  return {
    list: (kind: string) => all.filter(r => r.kind === kind).map(r => r.value),
    get: (kind: string, id: string) => {
      const found = all.filter(r => r.kind === kind && r.id === id); assert.equal(found.length, 1, kind + ':' + id); return found[0].value;
    },
  };
}
await read(fileURLToPath(import.meta.url));
const log = (await read(values.log!)).toString();
for (const [key, n] of [['tests', 2], ['pass', 2], ['fail', 0], ['cancelled', 0], ['skipped', 0]] as const)
  assert(new RegExp(`(?:^|\\n)ℹ ${key} ${n}(?:\\n|$)`).test(log), key);
const cases: any[] = [];
for (const [runtime, path] of [['source', values.source!], ['built', values.built!]] as const) {
  const e = await json(path);
  assert(log.includes(path)); assert(e.passed); assert.equal(e.runtime, runtime); assert.equal(e.protocol, 'native-main-player-skill-v1');
  assert.deepEqual(e.errors, []); assert.equal(e.paidCalls, 0); assert.equal(e.fullGoalComplete, false);
  assert.equal(e.realModelSkillSelection, 'unverified'); assert.equal(e.mediaCapture, false);
  assert.deepEqual(e.sourceAtStart, e.sourceAtEnd);
  for (const p of e.sourceAtStart) assert.equal(sha(await read(p.path)), p.sha256);
  const cloud = await records(join(e.root, 'api/server.sqlite'), e.owner);
  const local = await records(join(e.root, 'agent/local.sqlite'), e.owner);
  const stock = cloud.get('skill', e.stock.id);
  assert.deepEqual(stock, e.stock); assert.equal(sha(stock.content), e.stockContentSha256);
  if (values['current-state-guidance']) {
    assert(stock.content.length > 0 && stock.content.length <= 4000);
    assert.match(stock.content, /view:"actions"/u); assert.match(stock.content, /view:"state"/u);
    assert.match(stock.content, /stateSelection\.kind/u);
    assert.match(stock.content, /snapshot\/nextOffset/u);
    assert.match(stock.content, /失败\/缺档unknown/u);
    assert.match(stock.content, /mapped不证对应\/起点\/同步/u);
  } else {
    // Keep the exact historical 4000-character audit intact by default.
    assert.equal(stock.content.length, 4000);
    assert.match(stock.content, /mapped不证对应\/起点\/对齐\/同步，不验收/);
  }
  assert(stock.enabled);
  assert.equal(stock.slug, 'game-player-testing');
  assert.match(stock.content, /eventEvidence:\{referenceId,video,audio,audioClipId\}/);
  assert.match(stock.content, /actualObservationIndex,referenceObservationIndex/);
  assert.match(stock.content, /独立时钟不能直接相减/);
  assert.match(stock.content, /expectedRecipeSha256/);
  const events = local.list('trace-event'), details = local.list('tool-detail');
  const payload = (event: any) => {
    const p = local.get('trace-payload', event.payloadRef);
    assert.equal(sha(p.text), p.sha256); assert.equal(p.sha256, event.payloadSha256); return JSON.parse(p.text);
  };
  let total = 0;
  for (const h of local.list('trace-head')) {
    const chain = events.filter(ev => ev.traceId === h.id).sort((a, b) => a.sequence - b.sequence);
    let previous = '';
    for (const [i, ev] of chain.entries()) {
      const { hash, ...body } = ev;
      assert.equal(digest(body), hash); assert.equal(ev.previousHash, previous); assert.equal(ev.sequence, i + 1);
      if (ev.payloadRef) payload(ev); previous = hash; total++;
    }
    assert.equal(h.lastHash, previous); assert.equal(h.sequence, chain.length);
  }
  assert.equal(total, events.length); assert.equal(details.length, 1);
  const d = details[0], t = local.get('tool-payload', d.id);
  assert.equal(d.name, 'read_skill_resource'); assert.equal(d.isError, false);
  assert.equal(d.id, sha(`${d.projectId}\0${d.runId}\0${d.toolCallId}`));
  assert.equal(sha(t.text), d.sha256); assert.equal(t.text.length, d.payloadChars);
  assert.equal(events.filter(ev => ev.kind === 'tool.finished' && ev.toolDetailRef === d.id).length, 1);
  const original = JSON.parse(t.text), page = JSON.parse(text(original.result.content));
  assert.deepEqual(original.arguments, { skillId: stock.id, path: 'SKILL.md', offset: 0, limit: 4000 });
  assert.deepEqual(page, e.pages[0].page); assert.equal(page.data.text, stock.content); assert.equal(page.data.nextOffset, null);
  assert.equal(page.version, digest([stock.name, stock.description, stock.category, stock.content]));
  const requests = new Set<string>(), gateways = new Set<number>();
  assert.equal(e.wires.length, 2); assert.equal(e.pages.length, 1);
  for (const [wi, wire] of e.wires.entries()) {
    assert.equal(sha(wire.body), wire.sha256); assert.equal(Buffer.byteLength(wire.body), wire.bytes);
    const body = JSON.parse(wire.body);
    const req = events.find(ev => ev.kind === 'model.request' && !requests.has(ev.id) &&
      digest([payload(ev).messages, payload(ev).tools]) === digest([body.messages, body.tools]));
    assert(req); requests.add(req.id);
    for (const ev of events.filter(ev => ev.kind === 'model.http_request' && ev.traceId === req.traceId && ev.spanId === req.spanId)) {
      const p = payload(ev).requestBody;
      const i = e.gatewayWires.findIndex((g: any, i: number) => !gateways.has(i) && g.sha256 === p.sha256);
      assert(i >= 0); gateways.add(i); const g = e.gatewayWires[i];
      assert.equal(sha(g.body), g.sha256); assert.equal(Buffer.byteLength(g.body), g.bytes); assert.equal(p.bytes, g.bytes);
      const gateway = JSON.parse(g.body);
      assert.equal(digest([gateway.messages, gateway.tools]), digest([body.messages, body.tools]));
    }
    const frames = wire.reply.split('\n').filter((s: string) => s.startsWith('data: {')).map((s: string) => JSON.parse(s.slice(6)));
    assert.equal(frames.length, 2);
    const delta = frames[0].choices[0].delta;
    if (!wi) {
      const system = body.messages.filter((m: any) => m.role === 'system').map((m: any) => text(m.content)).join('\n');
      const discovery = /<available_skills[^>]*>\n([\s\S]*?)\n<\/available_skills>/u.exec(system); assert(discovery);
      assert(JSON.parse(discovery[1]).some((s: any[]) => s[0] === stock.id && s[1] === stock.name));
      assert(!system.includes(stock.content)); assert.equal(delta.tool_calls.length, 1);
      assert.equal(delta.tool_calls[0].id, d.toolCallId);
      assert.equal(delta.tool_calls[0].function.name, d.name);
      assert.deepEqual(JSON.parse(delta.tool_calls[0].function.arguments), original.arguments);
      assert.equal(frames[1].choices[0].finish_reason, 'tool_calls');
    } else {
      const m = body.messages.find((m: any) => m.role === 'tool' && m.tool_call_id === d.toolCallId); assert(m);
      assert(text(m.content).includes(JSON.stringify(page)));
      assert.equal(delta.tool_calls, undefined); assert.equal(frames[1].choices[0].finish_reason, 'stop');
    }
  }
  assert.equal(requests.size, 2); assert.equal(gateways.size, e.gatewayWires.length);
  assert.deepEqual(local.get('run', e.run.id), e.run);
  for (const kind of ['generation', 'perception-job']) assert.equal(cloud.list(kind).length, 0);
  for (const kind of ['playtest', 'subagent-task', 'agent-goal']) assert.equal(local.list(kind).length, 0);
  cases.push({ runtime, skillContentSha256: sha(stock.content), characters: stock.content.length,
    mainRequests: requests.size, gatewayAttempts: gateways.size, traceEvents: events.length, archives: details.length,
    actualInstalledSkillRead: true, modelSkillSelection: 'explicit-unpaid-fixture', repairExecutionVerified: false });
}
for (const p of originals.values()) assert.equal(sha(await readFile(p.path)), p.sha256);
const report = { protocol: values['current-state-guidance']
  ? 'original-state-player-skill-independent-audit-v1' : 'four-side-player-skill-independent-audit-v1',
  passed: true, cases,
  originals: [...originals.values()], independentBuiltinOnly: true, originalBytesUnchanged: true,
  paidCalls: 0, realModelAutonomy: false, fourSideRepairChainVerified: false, fullGoalComplete: false };
await writeFile(resolve(values.output!), JSON.stringify(report, null, 2) + '\n');
console.log(JSON.stringify({ output: resolve(values.output!), passed: true, cases, originals: originals.size }));
