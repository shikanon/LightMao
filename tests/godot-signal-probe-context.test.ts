import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { mkdtemp, readFile } from 'node:fs/promises';
import { join } from 'node:path';
import { test } from 'node:test';
import type { AgentMessage } from '@earendil-works/pi-agent-core';
import type { AssistantMessage, ToolCall } from '@earendil-works/pi-ai';
import { godotSignalProbeSchema } from '../packages/shared/godot-signal-probe.ts';
import { godotSignalProbeHarness, godotSignalProbePrefix, readGodotSignalProbe, godotSignalProbePointer } from '../apps/agent/godot-signal-probe.ts';
import { godotSignalProbeContext } from '../apps/agent/godot-signal-probe-context.ts';
import { ToolContextArchive } from '../apps/agent/tool-context.ts';
import { Store } from '../packages/shared/store.ts';
import { createApi } from '../apps/api/server.ts';
import { gameDevelopmentSkills } from '../packages/shared/game-development-skills.ts';
import type { Skill } from '../packages/shared/types.ts';
import { producerSource, consumerSource, probeCase } from './fixtures/godot-signal-probe.ts';
import { producedCase } from './fixtures/godot-produced-signal-probe.ts';

const hash = (v: string) => createHash('sha256').update(v).digest('hex');
const files = [{ path: probeCase.producer, bytes: producerSource.length, sha256: hash(producerSource) },
  { path: probeCase.consumer, bytes: consumerSource.length, sha256: hash(consumerSource) }];
const source = { files, sha256: hash(JSON.stringify(files)), totalBytes: files.reduce((n, f) => n + f.bytes, 0),
  excluded: [], excludedCount: 0 };
const input = godotSignalProbeSchema.parse({ ...probeCase, sourceSha256: source.sha256 });
const nonce = hash('context-diagnostic'), driver = godotSignalProbeHarness(input, nonce);
const wire = { protocol: 'godot-signal-probe-wire-v1', nonce, reason: '',
  signature: [{ name: 'payload', type: 27, className: '' }], capturedArgs: [input.args], before: {},
  after: { actor: 'too-large-actor'.repeat(150), target: '', damage: 0, critical: false }, unsupported: false };
const read = (value: unknown, driverSha = hash(driver), givenNonce = nonce) =>
  readGodotSignalProbe(input, source, driverSha, givenNonce, godotSignalProbePrefix + JSON.stringify(value));
const probeReport = read(wire);
const job = { source: 'godot-engine', id: 'native-job', logRef: 'native-job', action: 'probe_signal',
  status: 'failed', code: 'ENGINE_SIGNAL_PROBE_ASSERTIONS_FAILED', verification: 'process_only',
  snapshot: { sha256: source.sha256, fileCount: files.length, totalBytes: source.totalBytes },
  signalProbeReport: probeReport };
const producedInput = godotSignalProbeSchema.parse({ ...producedCase, sourceSha256: source.sha256 });
const producedWire = { protocol: 'godot-produced-signal-probe-wire-v1', nonce, reason: '',
  signature: [{ name: 'payload', type: 27, className: '' }],
  capturedArgs: [[{ caster: 'hero', damages: [{ unit_id: 'foe-1', amount: 37 }] }]],
  methodCalls: [{ index: 0, iteration: 0, result: { count: 1 } }],
  before: {}, after: { caster: 'hero', damages: [] }, unsupported: false };
const readProduced = (value: unknown) => readGodotSignalProbe(producedInput, source,
  hash(godotSignalProbeHarness(producedInput, nonce)), nonce, godotSignalProbePrefix + JSON.stringify(value));
const producedJob = { ...job, signalProbeReport: readProduced(producedWire) };

test('produced event context preserves actual expected and consumed values with their distinct origin', () => {
  const shown = JSON.parse(godotSignalProbeContext('run_godot', producedJob, 1800)!);
  const row = shown.signalProbeReport.assertions.find((a: any) => a.path === '/damages');
  assert(row && !row.passed);
  assert.deepEqual(row.observed, []);
  assert.deepEqual(row.expected, [{ unit_id: 'foe-1', amount: 37 }]);
  assert.equal(shown.signalProbeReport.inputOrigin, 'host-called-producer-methods');
  assert.equal(Object.hasOwn(shown.signalProbeReport, 'injectedArgs'), false);
  assert(Buffer.byteLength(JSON.stringify(shown)) <= 1800);
});

test('produced response cannot pass missing events, incomplete methods, unknown event fields or a wrong mode', () => {
  assert.equal(readProduced({ ...producedWire, capturedArgs: [] }).reason, 'produced_signal_event_count_mismatch');
  assert.equal(readProduced({ ...producedWire, methodCalls: [] }).reason, 'incomplete_producer_method_calls');
  assert.equal(readProduced({ ...producedWire, methodCalls: [
    ...producedWire.methodCalls, ...producedWire.methodCalls,
  ] }).reason, 'incomplete_producer_method_calls');
  assert.equal(readProduced({ ...producedWire, capturedArgs: [[]] }).reason, 'produced_signal_arity_mismatch');
  assert.equal(readProduced({ ...producedWire, protocol: 'godot-signal-probe-wire-v1' }).reason, 'invalid_probe_response');
  const missing = readProduced({ ...producedWire, capturedArgs: [[{ caster: 'hero' }]] });
  assert.equal(missing.status, 'mismatch');
  assert.equal(missing.assertions[1].expectedMissing, true);
  assert.equal(Object.hasOwn(missing.assertions[1], 'expected'), false);
});

test('bounded event context retains small failed values even when the first field cannot fit', () => {
  const shown = JSON.parse(godotSignalProbeContext('run_godot', job, 1800)!);
  assert(Buffer.byteLength(JSON.stringify(shown)) <= 1800);
  assert(shown.signalProbeReport.assertions.some((a: any) => a.path === '/damage' && a.observed === 0));
  assert(shown.signalProbeReport.omittedAssertions > 0);
  assert.equal(shown.signalProbeReport.sourceSha256, source.sha256);
  assert.equal(shown.signalProbeReport.grantsAcceptance, false);
  assert.equal(godotSignalProbeContext('run_godot', { ...job,
    signalProbeReport: { ...probeReport, grantsAcceptance: true } }, 1800), undefined);
});

test('native response identity, captured arguments and missing fields cannot become passing diagnostic assertions', () => {
  assert.equal(read({ ...wire, nonce: hash('other') }).reason, 'probe_identity_mismatch');
  assert.equal(read({ ...wire, capturedArgs: [] }).reason, 'captured_signal_arguments_mismatch');
  assert.equal(read({ ...wire, capturedArgs: [[{ damage: 0 }]] }).reason, 'captured_signal_arguments_mismatch');
  assert.equal(read({ ...wire, unsupported: true }).status, 'unavailable');
  assert.throws(() => read(wire, hash('other driver')));
  assert.equal(godotSignalProbePointer({}, '/absent').missing, true);
  assert.deepEqual(godotSignalProbePointer({ absent: null }, '/absent'), { missing: false, observed: null });
  assert.deepEqual(godotSignalProbePointer({ 'a/b': { '~c': 3 } }, '/a~1b/~0c'), { missing: false, observed: 3 });
  assert.equal(godotSignalProbePointer([], '/length').missing, true);
  assert.equal(godotSignalProbePointer(Object.create({ inherited: 1 }), '/inherited').missing, true);
  assert.equal(godotSignalProbePointer([1], '/01').missing, true);
});

test('a failed event diagnostic and its historical reread retire after current source mutation', async () => {
  for (const currentJob of [job, producedJob]) {
  const dir = await mkdtemp('/tmp/lm-signal-context-'), store = new Store(join(dir, 'db'));
  try {
    const scope = { ownerId: 'owner', projectId: 'project', sessionId: 'session', runId: 'run' };
    const archive = new ToolContextArchive(store), messages: AgentMessage[] = [];
    const append = (id: string, name: string, args: ToolCall['arguments'], value: unknown, at: number, failed = false) => {
      const call: ToolCall = { type: 'toolCall', id, name, arguments: args };
      messages.push({ role: 'assistant', api: 'openai-completions', provider: 'fixture', model: 'fixture',
        timestamp: at, content: [call], stopReason: 'toolUse',
        usage: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, totalTokens: 0,
          cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 } } } satisfies AssistantMessage);
      const detail = archive.save(scope, call, { content: [{ type: 'text', text: JSON.stringify(value) }],
        details: failed ? { failed: true } : {} }, failed, new Date(at + 1).toISOString());
      messages.push({ role: 'toolResult', toolCallId: id, toolName: name, timestamp: at + 1,
        ...archive.result(detail), isError: failed });
      return detail;
    };
    const original = append('probe', 'run_godot', { action: 'probe_signal', signalProbe:
      currentJob === job ? input : producedInput }, currentJob, 1000, true);
    const ids = (m: AgentMessage[]) => m.flatMap(v => v.role === 'toolResult' ? [v.toolCallId] : []);
    assert(ids(archive.normalize(messages, scope)).includes('probe'));
    append('edit', 'edit_file', { path: probeCase.consumer, oldText: 'old', newText: 'new' }, {}, 1002);
    append('history', 'read_tool_result', { ref: original.id }, currentJob, 1004);
    assert(!ids(archive.normalize(messages, scope)).includes('probe'));
    assert(!ids(archive.normalize(messages, scope)).includes('history'));
    assert.equal(hash(store.get<{ text: string }>('tool-payload', original.id, scope.ownerId)!.text), original.sha256);
  } finally { store.close(); }
  }
});

test('actual-method skills migrate only exact previous bodies while retaining custom content and disabled state', async () => {
  const dir = await mkdtemp('/tmp/lm-produced-skill-'), api = await createApi({ dataDir: dir, demo: true });
  try {
    const login = (await api.app.inject({ method: 'POST', url: '/api/auth/demo', payload: {} })).json();
    const owner = login.user.id, headers = { authorization: 'Bearer ' + login.token };
    const previousHashes: Record<string, string> = {
      'game-architecture': '8903fb49acb2e8a6449fa32a7716624fb20f96f56d24e89485eba4a325f1521b',
      'game-implementation': '0dbc5f615a9c6f3c41b8e72dfcf2749a8ff5c69d2758e2272f0bc7caf9c92b8c',
      'game-static-audit': 'fd3001caea72ba8a791a7d7ae7f67acdf18c83046bec16989745a897c42c7d95',
    };
    const custom = { ...api.store.list<Skill>('skill', owner).find(s => s.slug === 'game-implementation')!,
      id: 'custom-produced', enabled: false, content: 'Preserve my event contract notes', revision: 9 };
    api.store.put('skill', owner, custom);
    for (const [slug, previousSha] of Object.entries(previousHashes)) {
      const stock = api.store.list<Skill>('skill', owner).find(s => s.slug === slug && s.id !== custom.id)!;
      const original = slug === 'game-implementation'
        ? (await readFile(new URL('./fixtures/game-implementation-pre-json-selection.md', import.meta.url), 'utf8')).trimEnd()
        : stock.content;
      const previous = original.split('\n')
        .filter(line => !line.startsWith('Godot事件接口取证（实际方法）') &&
          !line.startsWith('Godot状态返回交接取证')).join('\n');
      assert.equal(hash(previous), previousSha);
      api.store.put('skill', owner, { ...stock, content: previous, enabled: false, revision: 10 });
    }
    api.store.remove('skill-upgrade', owner + ':game-godot-produced-signal-probe-v1', owner);
    assert.equal((await api.app.inject({ url: '/api/bootstrap', headers })).statusCode, 200);
    for (const slug of Object.keys(previousHashes)) {
      const stock = api.store.list<Skill>('skill', owner).find(s => s.slug === slug && s.id !== custom.id)!;
      assert.equal(stock.content, gameDevelopmentSkills.find(s => s.slug === slug)!.content);
      assert.equal(stock.enabled, false); assert.equal(stock.revision, 11);
    }
    assert.deepEqual(api.store.get('skill', custom.id, owner), custom);
  } finally { await api.app.close(); }
});

test('event interface skills upgrade exact previous stock while retaining custom and disabled settings', async () => {
  const dir = await mkdtemp('/tmp/lm-signal-skill-'), api = await createApi({ dataDir: dir, demo: true });
  try {
    const login = (await api.app.inject({ method: 'POST', url: '/api/auth/demo', payload: {} })).json();
    const owner = login.user.id, headers = { authorization: 'Bearer ' + login.token };
    const oldHashes: Record<string, string> = {
      'game-architecture': 'df9773eebd7916f9502885abdc9cdd25737ce8dab6562f53755476a822077680',
      'game-implementation': '671be03c463e5e47b592e45c37c186deb8ff6138f7d207fb2241ea2624e5d0e6',
      'game-static-audit': '29b09235371c166dc4e872e60d3a8e546b500483c8bc564ca44cde285a907e42',
    };
    const custom = { ...api.store.list<Skill>('skill', owner).find(s => s.slug === 'game-implementation')!,
      id: 'custom-signal', enabled: false, content: 'User interface notes', revision: 9 };
    api.store.put('skill', owner, custom);
    for (const [slug, previousSha] of Object.entries(oldHashes)) {
      const stock = api.store.list<Skill>('skill', owner).find(s => s.slug === slug && s.id !== custom.id)!;
      const original = slug === 'game-implementation'
        ? (await readFile(new URL('./fixtures/game-implementation-pre-json-selection.md', import.meta.url), 'utf8')).trimEnd()
        : stock.content;
      const previous = original.split('\n').filter(line =>
        !line.startsWith('Godot事件接口取证') && !line.startsWith('Godot状态返回交接取证')).join('\n');
      assert.equal(hash(previous), previousSha);
      api.store.put('skill', owner, { ...stock, content: previous, enabled: false, revision: 10 });
    }
    api.store.remove('skill-upgrade', owner + ':game-godot-signal-probe-v1', owner);
    assert.equal((await api.app.inject({ url: '/api/bootstrap', headers })).statusCode, 200);
    for (const slug of Object.keys(oldHashes)) {
      const stock = api.store.list<Skill>('skill', owner).find(s => s.slug === slug && s.id !== custom.id)!;
      assert.equal(stock.content, gameDevelopmentSkills.find(s => s.slug === slug)!.content);
      assert.equal(stock.enabled, false); assert.equal(stock.revision, 11);
    }
    assert.deepEqual(api.store.get('skill', custom.id, owner), custom);
  } finally { await api.app.close(); }
});
