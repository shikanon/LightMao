import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { readFile, writeFile } from 'node:fs/promises';
import { resolve, join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { inflateSync } from 'node:zlib';
import { parseArgs } from 'node:util';
import { fileURLToPath } from 'node:url';

// Independent, read-only audit: no production Store, comparison, context,
// provider, engine or acceptance code. Original case projects are never run.
const { values } = parseArgs({ options: {
  before: { type: 'string' }, after: { type: 'string' }, output: { type: 'string' },
} });
assert(values.before && values.after && values.output);
const sha = (v: string | Uint8Array) => createHash('sha256').update(v).digest('hex');
const digest = (v: unknown) => sha(JSON.stringify(v));
const originals = new Map<string, string>();
async function original(path: string) {
  path = resolve(path);
  const bytes = await readFile(path), hash = sha(bytes);
  if (originals.has(path)) assert.equal(hash, originals.get(path)); else originals.set(path, hash);
  return bytes;
}
const text = (v: any): string => typeof v === 'string' ? v : Array.isArray(v)
  ? v.filter(p => p.type === 'text').map(p => text(p.text)).join('\n') : '';
function rows(db: DatabaseSync, kind: string, owner: string): any[] {
  return db.prepare('SELECT id,data FROM records WHERE kind=? AND owner=? ORDER BY rowid')
    .all(kind, owner).map(r => { const value = JSON.parse(String(r.data)); assert.equal(value.id, r.id); return value; });
}
function authenticate(db: DatabaseSync, owner: string) {
  const events = rows(db, 'trace-event', owner), heads = rows(db, 'trace-head', owner);
  const payloads = new Map(rows(db, 'trace-payload', owner).map(v => [v.id, v]));
  let count = 0;
  for (const head of heads) {
    let previous = '';
    const chain = events.filter(e => e.traceId === head.id).sort((a, b) => a.sequence - b.sequence);
    for (const [i, e] of chain.entries()) {
      const { hash, ...body } = e;
      assert.equal(e.sequence, i + 1); assert.equal(e.previousHash, previous);
      assert.equal(hash, digest(body)); previous = hash; count++;
      if (e.payloadRef) {
        const p = payloads.get(e.payloadRef); assert(p);
        assert.equal(sha(p.text), p.sha256); assert.equal(e.payloadSha256, p.sha256);
      }
    }
    assert.equal(head.sequence, chain.length); assert.equal(head.lastHash, previous);
  }
  assert.equal(events.length, count);
  const details = rows(db, 'tool-detail', owner), payloadsByTool = new Map(rows(db, 'tool-payload', owner).map(v => [v.id, v]));
  for (const d of details) {
    const p = payloadsByTool.get(d.id); assert(p);
    assert.equal(d.ownerId, owner); assert.equal(d.id, sha(`${d.projectId}\0${d.runId}\0${d.toolCallId}`));
    assert.equal(sha(p.text), d.sha256); assert.equal(p.text.length, d.payloadChars);
    const terminal = events.filter(e => e.kind === 'tool.finished' && e.toolDetailRef === d.id);
    assert.equal(terminal.length, 1); assert.equal(terminal[0].name, d.name);
  }
  assert.equal(details.length, payloadsByTool.size);
  return { events, details, count, payload: (e: any) => JSON.parse(payloads.get(e.payloadRef).text),
    tool: (callId: string) => {
      const d = details.find(d => d.toolCallId === callId); assert(d);
      const raw = JSON.parse(payloadsByTool.get(d.id).text);
      return { d, raw, result: text(raw.result.content) };
    } };
}
function wire(w: any) {
  assert.equal(sha(w.body), w.sha256);
  if (w.reply) assert.equal(sha(w.reply.body), w.reply.sha256);
  return JSON.parse(w.body);
}
function toolText(body: any, callId: string) {
  const m = body.messages.find((m: any) => m.role === 'tool' && m.tool_call_id === callId); assert(m);
  return text(m.content);
}
function png(bytes: Buffer) {
  assert.equal(bytes.subarray(0, 8).toString('hex'), '89504e470d0a1a0a');
  let width = 0, height = 0, channels = 0;
  const chunks: Buffer[] = [];
  for (let at = 8; at + 12 <= bytes.length;) {
    const length = bytes.readUInt32BE(at), kind = bytes.toString('ascii', at + 4, at + 8);
    const body = bytes.subarray(at + 8, at + 8 + length); assert.equal(body.length, length);
    if (kind === 'IHDR') {
      width = body.readUInt32BE(0); height = body.readUInt32BE(4);
      assert.equal(body[8], 8); assert([2, 6].includes(body[9])); channels = body[9] === 6 ? 4 : 3;
      assert.equal(body[10], 0); assert.equal(body[11], 0); assert.equal(body[12], 0);
    }
    if (kind === 'IDAT') chunks.push(body);
    at += 12 + length;
  }
  assert(width > 0 && height > 0 && width * height <= 4 * 1024 * 1024);
  const raw = inflateSync(Buffer.concat(chunks)), stride = width * channels, data = Buffer.alloc(stride * height);
  assert.equal(raw.length, (stride + 1) * height);
  const paeth = (a: number, b: number, c: number) => {
    const p = a + b - c, pa = Math.abs(p - a), pb = Math.abs(p - b), pc = Math.abs(p - c);
    return pa <= pb && pa <= pc ? a : pb <= pc ? b : c;
  };
  for (let y = 0; y < height; y++) {
    const filter = raw[y * (stride + 1)]; assert(filter <= 4);
    for (let x = 0; x < stride; x++) {
      const i = y * stride + x, a = x >= channels ? data[i - channels] : 0;
      const b = y ? data[i - stride] : 0, c = y && x >= channels ? data[i - stride - channels] : 0;
      data[i] = raw[y * (stride + 1) + x + 1] +
        (filter === 0 ? 0 : filter === 1 ? a : filter === 2 ? b : filter === 3 ? Math.floor((a + b) / 2) : paeth(a, b, c));
    }
  }
  const pixel = (x: number, y: number) => [...data.subarray((y * width + x) * channels, (y * width + x) * channels + 3)];
  return { width, height, pixel };
}
const cases: any[] = [];
await original(fileURLToPath(import.meta.url));
for (const [path, enhanced] of [[values.before, false], [values.after, true]] as const) {
  const e = JSON.parse((await original(path)).toString()), owner = e.ownerId;
  assert.equal(e.protocol, 'playtest-array-state-main-native-v1');
  assert.equal(e.passed, enhanced); assert.equal(e.paidCalls, 0);
  assert.equal(e.fullGoalComplete, false); assert.equal(e.grantsAcceptance, false);
  assert.deepEqual(e.sourceAtStart, e.sourceAtEnd);
  if (enhanced) for (const s of e.sourceAtStart) assert.equal(sha(await original(s.path)), s.sha256);
  const localPath = join(e.root, 'local.sqlite'), cloudPath = join(e.root, 'server.sqlite');
  await original(localPath); await original(cloudPath);
  const db = new DatabaseSync(localPath, { readOnly: true }), cloud = new DatabaseSync(cloudPath, { readOnly: true });
  try {
    db.exec('BEGIN'); cloud.exec('BEGIN');
    const n = authenticate(db, owner), plays = rows(db, 'playtest', owner);
    assert.deepEqual(plays, e.playtests); assert.deepEqual(n.details, e.tools);
    for (const kind of ['generation', 'perception-job', 'goal-completion-candidate', 'agent-goal'])
      assert.equal(rows(db, kind, owner).length + rows(cloud, kind, owner).length, 0);
    if (enhanced) { assert.deepEqual(e.errors, []); assert.deepEqual(rows(db, 'run', owner), e.runs); }
    else { assert(e.errors.length === 1 && e.errors[0].includes('must match pattern')); assert.equal(plays.length, 1); }
    const usedRequests = new Set<string>(), usedGateway = new Set<number>();
    for (const w of e.wires) {
      const body = wire(w); assert.equal(body.stream, true);
      for (const t of body.tools.filter((t: any) => ['run_browser_playtest', 'run_godot_playtest'].includes(t.function.name))) {
        const condition = t.function.parameters.properties.assertions.items.properties;
        assert.equal(new RegExp(condition.field.pattern).test('units.0.hp'), enhanced);
        if (enhanced) {
          assert(condition.field.description.includes('units.0.id'));
          assert(condition.value.anyOf.some((s: any) => s.type === 'null'));
        }
      }
      const request = n.events.find(ev => ev.kind === 'model.request' && !usedRequests.has(ev.id) &&
        digest([n.payload(ev).messages, n.payload(ev).tools]) === digest([body.messages, body.tools]));
      assert(request); usedRequests.add(request.id);
      const attempts = n.events.filter(ev => ev.kind === 'model.http_request' &&
        ev.traceId === request.traceId && ev.spanId === request.spanId); assert(attempts.length);
      for (const ev of attempts) {
        const h = n.payload(ev).requestBody;
        const index = e.gatewayWires.findIndex((g: any, i: number) => !usedGateway.has(i) && g.sha256 === h.sha256);
        assert(index >= 0); usedGateway.add(index);
        const g = e.gatewayWires[index]; assert.equal(sha(g.body), g.sha256);
        assert.equal(Buffer.byteLength(g.body), g.bytes); assert.equal(h.bytes, g.bytes);
        const actual = JSON.parse(g.body);
        assert.equal(digest([actual.messages, actual.tools]), digest([body.messages, body.tools]));
      }
      if (!w.reply) { assert.equal(enhanced, false); continue; }
      const first = w.reply.body.split('\n').find((s: string) => s.startsWith('data: {')); assert(first);
      const delta = JSON.parse(first.slice(6)).choices[0].delta;
      const finished = n.events.find(ev => ev.kind === 'model.attempt.finished' &&
        ev.traceId === request.traceId && ev.spanId === request.spanId); assert(finished);
      for (const call of delta.tool_calls ?? []) {
        const t = n.tool(call.id); assert.equal(t.d.name, call.function.name);
        assert.deepEqual(t.raw.arguments, JSON.parse(call.function.arguments));
        assert(n.payload(finished).content.some((part: any) => part.type === 'toolCall' &&
          part.id === call.id && digest(part.arguments) === digest(t.raw.arguments)));
      }
    }
    assert.equal(usedRequests.size, e.wires.length); assert.equal(usedGateway.size, e.gatewayWires.length);
    assert.equal(n.events.filter(ev => ev.kind === 'model.request').length, e.wires.length);
    const bodyFor = (hash: string) => wire(e.wires.find((w: any) => w.sha256 === hash));
    const assemblies = new Map<string, string>();
    for (const page of e.pages) {
      const body = bodyFor(page.wireSha256), s = toolText(body, page.callId);
      const raw = page.kind.endsWith('-trace');
      const m = raw ? /<playtest_trace untrusted="true">\n([\s\S]*)\n<\/playtest_trace>/u.exec(s)
        : /\{\n  "ref": "[a-f0-9]{64}",[\s\S]*?\n\}/u.exec(s); assert(m);
      const rawHeader = raw ? s.split('\n').find((line: string) => line.startsWith('{"view":"raw"')) : undefined;
      if (raw) assert(rawHeader);
      const h = raw ? JSON.parse(rawHeader!) : JSON.parse(m[0]);
      const fragment = raw ? m[1] : s.slice(m.index + m[0].length + 1);
      for (const key of ['offset', 'nextOffset', 'totalChars']) assert.deepEqual(h[key], page[key]);
      const key = raw ? page.kind : h.ref, previous = assemblies.get(key) ?? '';
      assert.equal(h.offset, previous.length); const assembled = previous + fragment; assemblies.set(key, assembled);
      assert.equal(fragment.length, (h.nextOffset ?? h.totalChars) - h.offset);
      if (h.nextOffset === null && !raw) {
        const d = n.details.find(d => d.id === h.ref); assert(d);
        assert.equal(assembled, n.tool(d.toolCallId).result); assert.equal(sha(assembled), h.textSha256);
      }
    }
    const scout = plays.find(p => p.id === e.scout); assert(scout);
    assert.equal(scout.status, 'failed'); assert.equal(scout.error, '未取得实际输入证据'); assert.equal(scout.inputActions, 0);
    const initial = e.initial; assert.equal(initial.gameState.units.length, 2);
    const scoutTrace = e.traces.find((t: any) => t.kind === 'scout'); assert(scoutTrace);
    assert.deepEqual(initial, scoutTrace.records.map((r: any) => r.stopMatch ?? r.observation ?? r.finalObservation)
      .find((o: any) => o?.id === initial.id));
    const observedAttack = initial.actions.find((a: any) => a.operation === 'PRESS_KEY'); assert(observedAttack);
    assert.equal(e.recipe.actionRules[0].actionId, observedAttack.id);
    assert.deepEqual(e.recipe.actionRules[0].when, [
      { field: 'units.0.id', op: 'eq', value: initial.gameState.units[0].id },
      { field: 'units.1.id', op: 'eq', value: initial.gameState.units[1].id },
      { field: 'units.0.energy', op: 'eq', value: initial.gameState.units[0].energy },
    ]);
    const sourceBytes = await original(join(e.project.root, 'index.html')); assert.equal(sourceBytes.toString(), e.source);
    const sourceRead = e.selections[1]; assert(toolText(bodyFor(sourceRead.wireSha256), sourceRead.callId).includes(e.source));
    const actCall = e.decisions.find((d: any) => d.call?.name === 'run_browser_playtest' && d.stage === 'act'); assert(actCall);
    assert.deepEqual(n.tool(actCall.call.id).raw.arguments, e.recipe);
    if (!enhanced) {
      const rejected = n.tool(actCall.call.id); assert.equal(rejected.raw.isError, true);
      assert(rejected.result.includes('assertions.0.field: must match pattern'));
    }
    const actual: any[] = [];
    let palette: { red: number[]; green: number[]; blue: number[]; black: number[] } | undefined;
    for (const play of plays) {
      const folder = join(e.root, 'playtests', owner, play.id);
      const traceBytes = await original(join(folder, 'trace.json')), records = JSON.parse(traceBytes.toString());
      const held = e.traces.find((t: any) => t.playtestId === play.id); assert(held);
      assert.equal(held.sha256, sha(traceBytes)); assert.equal(held.snapshot, sha(traceBytes));
      assert.deepEqual(held.records, records);
      assert.equal(assemblies.get(held.kind + '-trace'), traceBytes.toString());
      const executed = records.filter((r: any) => r.after).map((r: any) => ({ after: r.after, executed: r.executed }));
      const decisions = records.filter((r: any) => r.decision?.operation === 'PRESS_KEY');
      const screenshot = await original(join(folder, 'screenshot.png')), image = png(screenshot);
      const viewport = play.runtimeDiagnostics.viewportReceipt;
      assert.equal(viewport.innerWidth, 320); assert.equal(viewport.innerHeight, 240);
      assert.equal(viewport.viewportMatchesRequest, true); assert.equal(viewport.capture.matchesViewport, true);
      assert.equal(image.width, viewport.capture.width); assert.equal(image.height, viewport.capture.height);
      assert.equal(image.width, Math.round(viewport.innerWidth * viewport.devicePixelRatio));
      assert.equal(image.height, Math.round(viewport.innerHeight * viewport.devicePixelRatio));
      assert.equal(play.runtimeDiagnostics.captureKind, 'final-png');
      assert.equal(play.runtimeDiagnostics.captureSha256, sha(screenshot));
      const pixel = (x: number, y: number) => image.pixel(Math.floor((x + 0.5) * image.width / viewport.innerWidth),
        Math.floor((y + 0.5) * image.height / viewport.innerHeight));
      // Body margin is 8px. Independent visible bars/slot pixels accompany
      // the declared state; this synthetic fixture is not fidelity scoring.
      if (play.id === e.scout) {
        assert.equal(executed.length, 0);
        // Native macOS PNG bytes can carry a display profile. Compare the
        // actual encoded palette across captures; do not assume sRGB bytes.
        palette = { red: pixel(28, 38), green: pixel(28, 78), blue: pixel(28, 138), black: pixel(200, 100) };
        assert(palette.red[0] > 2 * palette.red[1] && palette.red[0] > 2 * palette.red[2]);
        assert(palette.green[1] > 2 * palette.green[0] && palette.green[1] > 2 * palette.green[2]);
        assert(palette.blue[2] > 2 * palette.blue[0] && palette.blue[2] > 2 * palette.blue[1]);
        assert.deepEqual(pixel(108, 38), palette.red);
      } else {
        assert(palette);
        assert.equal(enhanced, true); assert.equal(play.status, 'passed'); assert.equal(play.inputActions, 2);
        assert(play.assertions.every((a: any) => a.passed === true));
        assert.equal(executed.length, 2);
        assert.equal(decisions.length, 2);
        for (const [i, row] of decisions.entries()) {
          assert.equal(row.decision.source, 'action-rules'); assert.equal(row.decision.ruleIndex, i);
          assert.equal(row.decision.observationId, row.observation.id);
          assert.deepEqual(row.observation.actions.find((a: any) => a.id === row.decision.action.id), row.decision.action);
          assert.equal(executed[i].executed, 'PRESS_KEY');
        }
        assert.deepEqual(decisions.map((r: any) => [r.decision.action.key, r.decision.action.holdMs]),
          [['SPACE', 20], ['ENTER', 20]]);
        assert.equal(executed[0].after.gameState.units[0].energy, 0);
        assert.equal(executed[0].after.gameState.units[1].hp, 89);
        assert.equal(executed[1].after.gameState.lineup[3], initial.gameState.units[0].id);
        for (const evidence of [play.assertions[0].evidence, play.stopEvidence.match]) {
          const bytes = await original(join(folder, evidence.evidenceRef));
          assert.equal(sha(bytes), evidence.evidenceSha256); assert.equal(bytes.length, evidence.evidenceBytes);
          const value = JSON.parse(bytes.toString());
          assert.equal(value.sourceSha256, play.sourceSha256);
          assert.equal(value.observationId, evidence.observationId);
          const observation = records.map((r: any) => r.after ?? r.stopMatch ?? r.observation ?? r.finalObservation)
            .find((o: any) => o?.id === evidence.observationId); assert(observation);
          assert.deepEqual(value.state, observation.gameState);
          assert.equal(value.state.units[1].hp, 89);
        }
        assert.deepEqual(pixel(28, 38), palette.red);
        assert.deepEqual(pixel(28, 78), palette.black);
        assert.deepEqual(pixel(28, 138), palette.black);
        assert.deepEqual(pixel(178, 138), palette.blue);
        assert.deepEqual(pixel(108, 38), palette.black); // beyond 89px enemy bar
        assert.equal(play.assertions[3].value, null); assert.equal(play.assertions[3].observed, null);
        assert.equal(play.assertions[3].observedMissing, false);
        assert.equal(play.assertions[3].sampledObservations.last.value, null);
        actual.push({ id: play.id, sourceSha256: play.sourceSha256, inputActions: play.inputActions,
          executed, physicalKeys: decisions.map((r: any) => ({ key: r.decision.action.key, holdMs: r.decision.action.holdMs })),
          screenshotSha256: sha(screenshot) });
      }
    }
    if (enhanced) {
      assert.equal(actual.length, 2); assert.equal(actual[0].sourceSha256, actual[1].sourceSha256);
      const a = plays.find(p => p.id === e.baseline), b = plays.find(p => p.id === e.replay); assert(a && b);
      assert.deepEqual(a.actionRules, b.actionRules); assert.deepEqual(a.stopWhen, b.stopWhen);
      assert.deepEqual(a.assertions.map(({ field, op, value, timing }: any) => ({ field, op, value, timing })),
        b.assertions.map(({ field, op, value, timing }: any) => ({ field, op, value, timing })));
      assert.deepEqual(b.replay, { baselinePlaytestId: a.id, baselineSourceSha256: a.sourceSha256, change: 'same-source' });
      assert.equal(e.previewSha, a.sourceSha256);
      assert.deepEqual(actual.find(v => v.id === a.id).physicalKeys, actual.find(v => v.id === b.id).physicalKeys);
    }
    cases.push({ enhanced, root: e.root, events: n.count, toolArchives: n.details.length,
      mainRequests: e.wires.length, gatewayAttempts: e.gatewayWires.length,
      arrayControlsRejected: !enhanced, actualPlays: actual.length, totalNativeInputs: actual.reduce((sum, p) => sum + p.inputActions, 0),
      screenshots: actual.map(p => ({ id: p.id, sha256: p.screenshotSha256 })), grantsAcceptance: false });
    db.exec('COMMIT'); cloud.exec('COMMIT');
  } finally { db.close(); cloud.close(); }
}
const terminal = JSON.parse((await original('docs/engine-pair11-terminal-audit-20261114.json')).toString());
const originalCases: any[] = [];
for (const engine of ['three', 'godot']) {
  const root = '/private/tmp/lightmao-engine-evaluation-tools/' + engine + '-recording-11';
  const bytes = await original(join(root, 'receipt.json')), receipt = JSON.parse(bytes.toString());
  const prior = terminal.cases.find((c: any) => c.engine === receipt.engine); assert(prior);
  assert.equal(sha(bytes), prior.receiptSha256);
  for (const file of receipt.finalSource.files) {
    const bytes = await original(join(receipt.project.root, file.path));
    assert.equal(sha(bytes), file.sha256); assert.equal(bytes.length, file.bytes);
  }
  originalCases.push({ engine: receipt.engine, receiptSha256: sha(bytes), sourceFiles: receipt.finalSource.files.length });
}
for (const [path, hash] of originals) assert.equal(sha(await readFile(path)), hash);
await writeFile(resolve(values.output), JSON.stringify({ protocol: 'playtest-array-state-main-audit-v1',
  verified: true, readOnly: true, paidCalls: 0, evaluatedCaseWrites: 0, grantsAcceptance: false,
  cases, originalCases, unchangedOriginals: [...originals].map(([path, sha256]) => ({ path, sha256 })),
}, null, 2) + '\n', { flag: 'wx' });
console.log(JSON.stringify({ output: resolve(values.output), cases, unchangedFiles: originals.size }, null, 2));
