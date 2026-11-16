import test from 'node:test';
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { createServer } from 'node:http';
import { Agent } from '@earendil-works/pi-agent-core';
import { getCurrentSystemPrompt } from '@earendil-works/pi-ai';
import { collaborationPlanContext } from '../apps/agent/collaboration-plan-context.ts';
import { collaborationInstructions, defaultGameCollaborationPlan } from '../apps/agent/collaboration-policy.ts';
import { durableGoalSection } from '../apps/agent/request-context.ts';
import { arkStream, gatewayModel } from '../apps/agent/provider.ts';

const sha = (v: string) => createHash('sha256').update(v).digest('hex');
const objective = '复刻完整游戏，保持规则、角色身份、连续动作与完整音画同步。' +
  '保留每项原目标。'.repeat(180) + '\nCOMPLETE_OBJECTIVE_TERMINAL';
const plan = { ...defaultGameCollaborationPlan({ objective }), id: 'original-plan', revision: 3, window: 2 };

test('exact canonical plan projection preserves all other original fields and complete navigation', () => {
  const original = JSON.stringify(plan);
  const canonical = { objective, goalId: 'goal', contractHash: sha('current-contract') };
  const projected = collaborationPlanContext(plan, canonical);
  assert('objectiveRef' in projected);
  const { objective: _, ...fields } = plan;
  const { objectiveRef, ...kept } = projected;
  assert.deepEqual(kept, fields);
  assert.deepEqual(objectiveRef, {
    section: 'durableGoal', field: 'objective', goalId: 'goal', contractHash: canonical.contractHash,
    sha256: sha(objective), bytes: Buffer.byteLength(objective), chars: objective.length,
    relation: 'exact-current-canonical-objective', grantsAcceptance: false,
  });
  assert.equal(JSON.stringify(plan), original);
  assert.equal(JSON.stringify(canonical), JSON.stringify({ objective, goalId: 'goal', contractHash: sha('current-contract') }));
});

for (const canonical of [undefined, { objective: objective + '\nIndependent remaining task.' }]) {
  test('missing or different canonical objective retains the original complete plan: ' +
    (canonical ? 'different' : 'absent'), () => {
    assert.equal(collaborationPlanContext(plan, canonical), plan);
  });
}

for (const projected of [false, true]) {
  test(`actual Pi wire preserves complete Goal and tools with ${projected ? 'referenced' : 'duplicated'} plan objectives`,
    { timeout: 15000 }, async () => {
      const canonical = { objective, goalId: 'goal', contractHash: sha('current-contract') };
      const constraints = ['FIRST_COMPLETE_CONSTRAINT_TERMINAL', 'SECOND_COMPLETE_CONSTRAINT_TERMINAL'];
      const policy = collaborationInstructions({ objective, goal: true });
      // Reconstruct only the prior example in this new free fixture. Production
      // state and historical capture files are never replaced or repaired.
      const pattern = /默认规划参考[^\n]*：([^\n]*)\nmaxTurns/u;
      const currentExample = policy.match(pattern);
      assert(currentExample);
      const legacyPolicy = policy.replace(currentExample[0],
        '默认规划参考（规划内容仍须匹配已观察事实）：' +
        JSON.stringify(defaultGameCollaborationPlan({ objective })) + '\nmaxTurns');
      const messages = [
        { role: 'system' as const, content: '', timestamp: 1, sections: {
          agentPolicy: 'Preserve the current full Goal, actual source and unknown game acceptance.',
          collaborationPolicy: projected ? policy : legacyPolicy,
          durableGoal: durableGoalSection({ ...canonical, userConstraints: constraints }),
          collaborationState: JSON.stringify({ plan: projected ? collaborationPlanContext(plan, canonical) : plan }),
        } },
        { role: 'user' as const, content: '继续原目标并核验真实交付。', timestamp: 2 },
      ];
      const originals = JSON.stringify(messages);
      const wires: any[] = [];
      const server = createServer(async (req, res) => {
        const chunks: Buffer[] = [];
        for await (const part of req) chunks.push(Buffer.from(part));
        wires.push(JSON.parse(Buffer.concat(chunks).toString()));
        res.writeHead(200, { 'content-type': 'text/event-stream' });
        res.end('data: ' + JSON.stringify({
          id: 'explicit-unbilled-plan-objective-projection', choices: [{
            index: 0, delta: { role: 'assistant', content: 'Free protocol observation; game remains unaccepted.' },
            finish_reason: 'stop',
          }], usage: { prompt_tokens: 100, completion_tokens: 20, total_tokens: 120 },
        }) + '\n\ndata: [DONE]\n\n');
      });
      try {
        await new Promise<void>(done => server.listen(0, '127.0.0.1', done));
        const tool = { name: 'read_tool_result', label: 'Read original receipt',
          description: 'Read authentic original receipt only.', parameters: {
            type: 'object', properties: { ref: { type: 'string' } },
          }, execute: async () => assert.fail('This fixture executes no tool') };
        const agent = new Agent({
          initialState: { systemPrompt: '', messages, tools: [tool],
            model: gatewayModel('http://127.0.0.1:' + (server.address() as { port: number }).port,
              258000, 128000, 'deepseek-v4-1-flash-261017', 0) },
          streamFn: arkStream('explicit-unbilled-objective-fixture'),
        });
        await agent.continue();
        assert.equal(agent.state.errorMessage, undefined);
        assert.equal(wires.length, 1);
        const system = wires[0].messages.find((m: any) => m.role === 'system').content;
        assert.equal(system, getCurrentSystemPrompt(messages));
        assert.equal(system.split(JSON.stringify(objective).slice(1, -1)).length - 1, projected ? 1 : 3);
        assert.equal(system.split('COMPLETE_OBJECTIVE_TERMINAL').length - 1, projected ? 1 : 3);
        assert.equal(system.split('exact-current-canonical-objective').length - 1, projected ? 2 : 0);
        for (const constraint of constraints) assert(system.includes(constraint));
        assert.deepEqual(wires[0].tools.map((t: any) => t.function.name), [tool.name]);
        assert.equal(JSON.stringify(messages), originals);
        assert.equal(plan.objective, objective);
      } finally {
        server.closeAllConnections();
        if (server.listening) await new Promise<void>(done => server.close(() => done()));
      }
    });
}

test('ordinary non-Goal collaboration retains the complete example objective', () => {
  assert(collaborationInstructions({ objective }).includes('COMPLETE_OBJECTIVE_TERMINAL'));
});
