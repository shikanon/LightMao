import assert from 'node:assert/strict';
import test from 'node:test';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { AgentTool } from '@earendil-works/pi-agent-core';
import type { ToolCall } from '@earendil-works/pi-ai';
import { Type } from 'typebox';
import { Store } from '../packages/shared/store.ts';
import type { SubAgentTask } from '../packages/shared/collaboration.ts';
import { capabilityLoader } from '../apps/agent/capability-loader.ts';
import { capabilityGuides, isGuidedTool } from '../apps/agent/capability-guides.ts';
import {
  childGuidedTool,
  guidedDeclarations,
  ordinaryPayload,
  QualityDiscovery,
  resolveGuidedCall,
} from '../apps/agent/guided-tools.ts';
import { createSkillReader } from '../apps/agent/skill-tools.ts';
import { createPlaytestTools } from '../apps/agent/playtest-tools.ts';
import type { PlaytestService } from '../apps/agent/playtests.ts';
import type { LocalSkills } from '../apps/agent/skills.ts';
import { TraceService } from '../apps/agent/trace.ts';
import { readSubagentExecutionScope } from '../apps/agent/subagent-no-delivery.ts';

function tool(name: string): AgentTool {
  return {
    name,
    label: name,
    description: 'private-description-' + name,
    parameters: Type.Object({ path: Type.String({ description: 'payload'.repeat(1000) }) }),
    async execute() {
      throw Error('Discovery cannot execute tools');
    },
  };
}
const names = (tools: AgentTool[]) => tools.map((t) => t.name);

test('a quality gap can advise one ordinary request and never widens a focused request', () => {
  const discovery = new QualityDiscovery();
  const tools = [tool('search_capabilities')];
  assert.equal(discovery.take(tools), '');
  discovery.noteGap();
  assert.equal(discovery.take([tool('write_file')]), '');
  assert.match(discovery.take(tools), /能否直接修复.*search_capabilities.*原标准复验/);
  discovery.noteGap();
  assert.equal(discovery.take(tools), '');
  discovery.reset();
  assert.equal(discovery.take(tools), '');
  discovery.noteGap();
  assert.ok(discovery.take(tools));
});

test('playtest discovery distinguishes an actual failed assertion from interrupted or missing input', async () => {
  const run = 'sample';
  for (const name of ['run_browser_playtest', 'run_godot_playtest']) {
    let gaps = 0;
    const final = {
      id: 'job', sourceSha256: 'a'.repeat(64), status: 'failed', completionReason: 'model-done',
      inputActions: 0, assertions: [{ field: 'ready', op: 'eq', value: true, passed: false }],
    };
    const service = {
      start: async () => final, startGodot: async () => final, wait: async () => final,
      priorRulePass: () => undefined,
    } as unknown as PlaytestService;
    const [play] = createPlaytestTools({
      service, owner: 'owner', project: 'project', session: 'session', token: '', run, runs: new Set([run]),
      allowed: [name], authorize: async () => {}, authorizeGodot: async () => {},
      onQualityGap: () => { gaps++; },
    });
    const check = async (call: string) => (await play.execute(call, {})).details as {
      playtest?: { id: string; sourceSha256: string; status: string };
    };
    assert.equal((await check('no-input')).playtest, undefined);
    final.inputActions = 1;
    final.status = 'interrupted';
    assert.equal((await check('stopped')).playtest, undefined);
    final.status = 'failed';
    final.completionReason = '';
    assert.equal((await check('incomplete')).playtest, undefined);
    assert.equal(gaps, 0);
    final.completionReason = 'stop-when';
    assert.equal((await check('checked')).playtest?.status, 'failed');
    final.status = 'passed';
    assert.equal((await check('contradictory')).playtest, undefined);
    final.assertions[0].passed = true;
    assert.deepEqual((await check('passed')).playtest, { id: final.id, status: 'passed', sourceSha256: final.sourceSha256 });
    final.assertions = [];
    assert.equal((await check('no-assertions')).playtest, undefined);
    assert.equal(gaps, 1);
  }
});

test('budget applies to declarations, even after explicit load or a failed focus claim', async () => {
  const builtins = [
    'search_capabilities',
    'read_skill_resource',
    'read_file',
    'generate_image',
    'generate_video',
  ];
  const pool = [...builtins, ...Array.from({ length: 90 }, (_, i) => 'mcp_p_' + i)].map(tool);
  const loader = capabilityLoader(pool, '', false, undefined, {
    gameTeamActive: true,
    guided: isGuidedTool,
  });
  const visible = () => guidedDeclarations(loader.select());
  assert.deepEqual(names(visible()), [
    'search_capabilities',
    'read_skill_resource',
    'read_file',
    'load_capabilities',
    'invoke_capability',
  ]);
  assert(!JSON.stringify(visible()).includes('private-description-generate'));
  assert.equal(loader.catalog().length, pool.length);
  const load = visible().find((t) => t.name === 'load_capabilities')!;
  await load.execute('pin', { tools: ['generate_video', 'mcp_p_88'] });
  assert(names(visible()).includes('mcp_p_88'));
  assert(!names(visible()).includes('generate_video'));
  await load.execute('group', { groups: ['mcp'] });
  assert(names(visible()).length <= 64);
  const candidates = guidedDeclarations(loader.select(), ['generate_image']);
  assert(names(candidates).includes('generate_image'));
  const payload = ordinaryPayload({ tools: candidates.map((t) => ({ function: t })) });
  assert(!JSON.stringify(payload).includes('private-description-generate'));
  assert.deepEqual(names(guidedDeclarations([tool('read_subagent_memory')], [], childGuidedTool)), [
    'read_subagent_memory',
  ]);
  const plan = capabilityLoader(pool, '', true, undefined, {
    gameTeamActive: true,
    guided: isGuidedTool,
  });
  assert(!names(plan.catalog()).includes('generate_image'));
  assert(!names(plan.select()).includes('generate_image'));
});

test('only valid specialist envelopes resolve, without changing call ID or bypassing real argument validation', () => {
  const input: ToolCall = {
    type: 'toolCall',
    id: 'case',
    name: 'invoke_capability',
    arguments: { tool: 'generate_image', arguments: { path: 23 } },
  };
  assert.deepEqual(resolveGuidedCall(input), {
    type: 'toolCall',
    id: 'case',
    name: 'generate_image',
    arguments: { path: 23 },
  });
  const invalid: ToolCall['arguments'][] = [
    { tool: 'bash', arguments: {} },
    { tool: 'process_stop', arguments: {} },
    { tool: 'mcp_unknown', arguments: {} },
    { tool: 'generate_image', arguments: [] },
    { ...input.arguments, injected: true },
  ];
  for (const args of invalid)
    assert.equal(resolveGuidedCall({ ...input, arguments: args }).name, 'invoke_capability');
  assert.equal(
    resolveGuidedCall({ ...input, argumentsError: 'truncated' }).name,
    'invoke_capability',
  );
});

test('read just one authorized schema, follow exact offsets and recheck scope between pages', async () => {
  let pool = ['generate_image', 'generate_video', 'list_game_previews', 'read_file'].map(tool);
  const guides = capabilityGuides({ team: 'game-canvas-2d', skills: [], tools: () => names(pool) });
  const reader = createSkillReader(
    () => guides.skills,
    {} as LocalSkills,
    'owner',
    async () => {
      throw Error('No cloud reads for host chapters');
    },
    false,
    {
      guides,
      tools: () => pool,
      learned() {},
    },
  );
  const read = async (tool: string, offset = 0) =>
    reader.execute('lookup', { skillId: 'builtin:media-generation', tool, offset });
  let content = '',
    offset = 0;
  while (true) {
    const result = await read('generate_image', offset);
    const first = result.content[0];
    assert(first.type === 'text' && first.text.length <= 4800);
    const page = JSON.parse(first.text).data;
    assert.equal(page.offset, content.length);
    content += page.text;
    if (page.nextOffset === null) break;
    offset = page.nextOffset;
  }
  assert(offset > 0);
  assert.deepEqual(JSON.parse(content).parameters, JSON.parse(JSON.stringify(pool[0].parameters)));
  assert(!content.includes('generate_video'));
  pool = pool.slice(1);
  for (const name of ['generate_image', 'list_game_previews', 'read_file', '__proto__'])
    assert.deepEqual((await read(name, offset)).details, { failed: true, outcome: 'failed' });
});

test('a child scope proof needs authenticated specialist names from the same model request', () => {
  const dir = mkdtempSync(join(tmpdir(), 'lm-guided-'));
  const store = new Store(join(dir, 'test.db'));
  try {
    const traces = new TraceService(store);
    function scope(id: string, spanId?: string) {
      const task = {
        id,
        projectId: 'project',
        sessionId: 'session',
        parentRunId: 'parent',
      } as SubAgentTask;
      traces.start(
        { owner: 'owner', project: task.projectId, session: task.sessionId, run: id },
        { kind: 'subagent', parentTraceId: task.parentRunId },
      );
      if (spanId)
        traces.append('owner', id, {
          spanId,
          kind: 'context.tools.declared',
          name: 'projection',
          payload: { tools: ['invoke_capability'], guidedTools: ['generate_image'] },
        });
      traces.append('owner', id, {
        spanId: 'request',
        kind: 'model.request',
        name: 'wire',
        payload: {
          messages: [],
          tools: [{ type: 'function', function: { name: 'invoke_capability' } }],
        },
      });
      traces.append('owner', id, {
        spanId: id,
        kind: 'run.finished',
        name: 'complete',
        status: 'reported',
      });
      return readSubagentExecutionScope(store, 'owner', task);
    }
    assert.deepEqual(scope('valid', 'request')?.tools, ['generate_image']);
    assert.equal(scope('unbound', 'another'), undefined);
    assert.equal(scope('missing'), undefined);
  } finally {
    store.close();
    rmSync(dir, { recursive: true, force: true });
  }
});
