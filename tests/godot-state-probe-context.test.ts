import { gameRule } from './helpers/game-scope.ts';
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { mkdtemp, readFile, rm } from 'node:fs/promises';
import { join } from 'node:path';
import { test } from 'node:test';
import type { AgentMessage } from '@earendil-works/pi-agent-core';
import type { AssistantMessage, ToolCall } from '@earendil-works/pi-ai';
import { godotStateProbeSchema } from '../packages/shared/godot-state-probe.ts';
import { godotStateProbeHarness, godotStateProbePrefix, readGodotStateProbe } from '../apps/agent/godot-state-probe.ts';
import { godotStateProbeContext } from '../apps/agent/godot-state-probe-context.ts';
import { ToolContextArchive } from '../apps/agent/tool-context.ts';
import { Store } from '../packages/shared/store.ts';
import { createApi } from '../apps/api/server.ts';
import { gameDevelopmentSkills } from '../packages/shared/game-development-skills.ts';
import type { Skill } from '../packages/shared/types.ts';
import { stateProducer, stateConsumer, stateCase } from './fixtures/godot-state-probe.ts';
import { godotStateProbeGuidance } from '../packages/shared/godot-state-probe-guidance.ts';
import { createSkillReader } from '../apps/agent/skill-tools.ts';
import { activateGameRoleSkill } from '../apps/agent/game-skill-context.ts';
import { skillSummary } from '../packages/skills/format.ts';
import type { LocalSkills } from '../apps/agent/skills.ts';

const hash = (v: string) => createHash('sha256').update(v).digest('hex');
const files = [{ path: stateCase.producer, bytes: stateProducer.length, sha256: hash(stateProducer) },
  { path: stateCase.consumer, bytes: stateConsumer.length, sha256: hash(stateConsumer) }];
const source = { files, sha256: hash(JSON.stringify(files)),
  totalBytes: files.reduce((n, f) => n + f.bytes, 0), excluded: [], excludedCount: 0 };
const input = godotStateProbeSchema.parse({ ...stateCase, sourceSha256: source.sha256 });
const nonce = hash('state-context-fixture'), driver = godotStateProbeHarness(input, nonce);
const wire = { protocol: 'godot-state-probe-wire-v1', nonce, reason: '', unsupported: false, before: {},
  steps: [{ index: 0, method: 'snapshot', result: { units: [{ id: 'hero', key: 'monk', hp: 99 }] },
    consumeMethod: 'accept', consumerResult: null,
    after: { units: [{ id: 'hero', kind: 'goblin', hp: 99 }] } }] };
const read = (value: unknown, driverSha = hash(driver)) =>
  readGodotStateProbe(input, source, driverSha, nonce, godotStateProbePrefix + JSON.stringify(value));
const report = read(wire);
const job = { source: 'godot-engine', id: 'state-job', logRef: 'state-job', action: 'probe_state',
  status: 'failed', code: 'ENGINE_STATE_PROBE_ASSERTIONS_FAILED', verification: 'process_only',
  snapshot: { sha256: source.sha256 }, stateProbeReport: report };

test('state diagnostics retain real failed identities and cannot accept missing, duplicate or wrong transfer steps', () => {
  const shown = JSON.parse(godotStateProbeContext('run_godot', job, 1400)!);
  const mismatch = shown.stateProbeReport.assertions.find((a: any) => !a.passed);
  assert.equal(mismatch.observed, 'goblin'); assert.equal(mismatch.expected, 'monk');
  assert.equal(shown.stateProbeReport.transferOrigin, 'native-producer-return');
  assert(Buffer.byteLength(JSON.stringify(shown)) <= 1400);
  assert.equal(read({ ...wire, steps: [] }).reason, 'incomplete_state_transfer_steps');
  assert.equal(read({ ...wire, steps: [...wire.steps, ...wire.steps] }).reason, 'incomplete_state_transfer_steps');
  const { consumerResult, ...missingResult } = wire.steps[0];
  assert.equal(consumerResult, null);
  assert.equal(read({ ...wire, steps: [missingResult] }).reason, 'incomplete_state_transfer_steps');
  assert.equal(read({ ...wire, nonce: hash('another') }).reason, 'probe_identity_mismatch');
  assert.equal(read({ ...wire, steps: [{ ...wire.steps[0], method: 'other' }] }).reason, 'incomplete_state_transfer_steps');
  assert.equal(read({ ...wire, unsupported: true }).status, 'unavailable');
  assert.throws(() => read(wire, hash('wrong-driver')));
  const missing = read({ ...wire, steps: [{ ...wire.steps[0], result: {}, after: {} }] });
  assert.equal(missing.status, 'mismatch');
  assert(missing.assertions.every(a => a.observedMissing && 'equalsResult' in a && a.expectedMissing));
  assert.equal(godotStateProbeContext('run_godot', { ...job, stateProbeReport: {
    ...report, grantsAcceptance: true,
  } }, 1400), undefined);
});

test('a source edit retires the state diagnostic and its historical reread while preserving original archive bytes', async () => {
  const root = await mkdtemp('/tmp/lm-state-context-'), store = new Store(join(root, 'db'));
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
    const saved = append('state', 'run_godot', { action: 'probe_state', stateProbe: input }, job, 1000, true);
    const ids = () => archive.normalize(messages, scope).flatMap(m => m.role === 'toolResult' ? [m.toolCallId] : []);
    assert(ids().includes('state'));
    append('edit', 'edit_file', { path: stateCase.consumer, oldText: 'old', newText: 'new' }, {}, 1002);
    append('history', 'read_tool_result', { ref: saved.id }, job, 1004);
    assert(!ids().includes('state')); assert(!ids().includes('history'));
    assert.equal(hash(store.get<{ text: string }>('tool-payload', saved.id, scope.ownerId)!.text), saved.sha256);
  } finally { store.close(); }
});

// These migrations predate JSON selection and the Canvas tile runtime.
// Use the stock body from that release before checking each pinned digest.
async function stateEraSkill(stock: Skill) {
  if (stock.slug === 'game-implementation')
    return (await readFile(new URL('./fixtures/game-implementation-pre-json-selection.md', import.meta.url), 'utf8')).trimEnd();
  if (stock.slug === 'game-architecture')
    return stock.content.split('\n').filter(line => !line.startsWith('Canvas已处理静态角色')).join('\n');
  return stock.content;
}

test('state transfer guidance upgrades exact stock once and preserves customized and disabled skills', async () => {
  const root = await mkdtemp('/tmp/lm-state-skill-'), api = await createApi({ dataDir: root, demo: true });
  try {
    const login = (await api.app.inject({ method: 'POST', url: '/api/auth/demo', payload: {} })).json();
    const owner = login.user.id, headers = { authorization: 'Bearer ' + login.token };
    const oldHashes: Record<string, string> = {
      'game-architecture': '1542a2f82226a65e3bcfce4d65a698df32c9ecacb4b838228c08125d7ded367e',
      'game-implementation': '28cc98698b6a9d151841768c625688ebb6b68bd15aebf13f05300ffec3085865',
      'game-static-audit': '9a3dc523aae77226de75bade8c308534543d8b870a8bc851afdc8099fe6eda0f',
    };
    const custom = { ...api.store.list<Skill>('skill', owner).find(s => s.slug === 'game-implementation')!,
      id: 'custom-state', content: 'Keep my state transfer rules', enabled: false, revision: 9 };
    api.store.put('skill', owner, custom);
    for (const [slug, oldHash] of Object.entries(oldHashes)) {
      const stock = api.store.list<Skill>('skill', owner).find(s => s.slug === slug && s.id !== custom.id)!;
      const original = await stateEraSkill(stock);
      const previous = original.split('\n').filter(l => !l.startsWith('Godot状态返回交接取证')).join('\n');
      assert.equal(hash(previous), oldHash);
      api.store.put('skill', owner, { ...stock, content: previous, enabled: false, revision: 10 });
    }
    api.store.remove('skill-upgrade', owner + ':game-godot-state-probe-v1', owner);
    for (let i = 0; i < 2; i++) {
      assert.equal((await api.app.inject({ url: '/api/bootstrap', headers })).statusCode, 200);
      for (const slug of Object.keys(oldHashes)) {
        const stock = api.store.list<Skill>('skill', owner).find(s => s.slug === slug && s.id !== custom.id)!;
        assert.equal(stock.content, gameDevelopmentSkills.find(s => s.slug === slug)!.content);
        assert.equal(stock.enabled, false); assert.equal(stock.revision, 11);
      }
    }
    assert.deepEqual(api.store.get('skill', custom.id, owner), custom);
  } finally { await api.app.close(); }
});

test('exact oversized state-era stock upgrades once and the ordinary implementation role receives the complete first page', async () => {
  const previousGuide = (await readFile(new URL('./fixtures/godot-state-probe-guidance-v1.md', import.meta.url), 'utf8')).trimEnd();
  assert.equal(previousGuide.length, 988);
  const root = await mkdtemp('/tmp/lm-state-page-skill-'), api = await createApi({ dataDir: root, demo: true });
  try {
    const login = (await api.app.inject({ method: 'POST', url: '/api/auth/demo', payload: {} })).json();
    const owner = login.user.id, headers = { authorization: 'Bearer ' + login.token };
    const prior: Record<string, string> = {
      'game-architecture': '788b03be7f1c81345501e20235812c0f2d1acd500b750ffe9468a6f0fd917308',
      'game-implementation': '482f72fb06e68a5e3eb7cf484df4634878e482c1b666ec83b2c4dc78cad2e133',
      'game-static-audit': 'c6c572280135ece8fb3a7d9aad872ed27d57b614c781852b95edfb963865c9c0',
    };
    const custom: Skill[] = [];
    for (const [slug, before] of Object.entries(prior)) {
      const current = api.store.list<Skill>('skill', owner).find(skill => skill.slug === slug)!;
      const original = await stateEraSkill(current);
      const content = original.replace(godotStateProbeGuidance, previousGuide);
      assert.equal(hash(content), before, 'migration binds actual pre-change bytes');
      const old = { ...current, content, enabled: slug === 'game-implementation', revision: 8 };
      api.store.put('skill', owner, old);
      const edited = { ...old, id: old.id + '-custom', content: content + '\nUser policy' };
      custom.push(edited); api.store.put('skill', owner, edited);
    }
    const markerId = owner + ':game-godot-state-guidance-v2';
    api.store.remove('skill-upgrade', markerId, owner);
    const originalMarker = api.store.get('skill-upgrade', owner + ':game-godot-state-probe-v1', owner);
    assert.equal((await api.app.inject({ url: '/api/bootstrap', headers })).statusCode, 200);
    for (const slug of Object.keys(prior)) {
      const current = api.store.list<Skill>('skill', owner).find(skill => skill.slug === slug && !skill.id.endsWith('-custom'))!;
      assert.equal(current.content, gameDevelopmentSkills.find(skill => skill.slug === slug)!.content);
      assert.equal(current.revision, 9);
      assert.equal(current.enabled, slug === 'game-implementation');
      assert(current.content.length <= 4000);
    }
    for (const edited of custom) assert.deepEqual(api.store.get('skill', edited.id, owner), edited);
    assert.deepEqual(api.store.get('skill-upgrade', owner + ':game-godot-state-probe-v1', owner), originalMarker);
    assert.equal(api.store.get<{ changed: unknown[] }>('skill-upgrade', markerId, owner)?.changed.length, 3);
    const skill = api.store.list<Skill>('skill', owner).find(row => row.slug === 'game-implementation' && !row.id.endsWith('-custom'))!;
    const summaries = [skillSummary(skill)];
    const reader = createSkillReader(summaries, {} as LocalSkills, owner, async id => {
      const response = await api.app.inject({ url: '/api/skills/' + id, headers });
      assert.equal(response.statusCode, 200); return response.json();
    });
    const role = { id: 'gameplay', name: '玩法实现', kind: 'implementer' as const,
      writePaths: ['gameplay/'], capabilities: ['project' as const] };
    const activated = await activateGameRoleSkill({
      objective: '复刻这个游戏视频，交付完整可玩游戏', constraints: [gameRule('playtest', '复刻这个游戏视频，交付完整可玩游戏')], goal: true, role, skills: summaries, reader, engine: 'Godot',
    });
    assert.equal(activated?.text, skill.content);
    assert.equal(activated?.nextOffset, null);
    assert(activated?.text.endsWith('冲突保留修改并协调。'));
    const rows = api.store.list('skill', owner);
    await api.app.inject({ url: '/api/bootstrap', headers });
    assert.deepEqual(api.store.list('skill', owner), rows);
  } finally { await api.app.close(); await rm(root, { recursive: true, force: true }); }
});
