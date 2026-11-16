import test from 'node:test';
import assert from 'node:assert/strict';
import { createServer } from 'node:http';
import type { AddressInfo } from 'node:net';
import { mkdtemp, rm } from 'node:fs/promises';
import { createHash } from 'node:crypto';
import { join } from 'node:path';
import { Agent, type AgentMessage, type AgentTool } from '@earendil-works/pi-agent-core';
import { getCurrentTools, getCurrentSystemPrompt } from '@earendil-works/pi-ai';
import { Store } from '../packages/shared/store.ts';
import { SessionService } from '../apps/agent/sessions.ts';
import { ConversationContext, contextSegments } from '../apps/agent/conversation-context.ts';
import {
  claimGameAssetHandoffFocus, hasGameAssetHandoffFocus, type GameAssetHandoffFocus,
} from '../apps/agent/game-asset-handoff-focus.ts';
import { mainPreflightTools, mainRequestFocusPayload } from '../apps/agent/main-preflight-focus.ts';
import { arkStream, gatewayModel } from '../apps/agent/provider.ts';
import { finalModelRequestPayload } from '../apps/agent/model-request-budget.ts';
import type { Session } from '../packages/shared/types.ts';

const sha = (v: string) => createHash('sha256').update(v).digest('hex');
// A deterministic fixed-policy pressure fixture, with no old case, credentials,
// paid provider, source replacement or purported historical private reasoning.
for (const focused of [false, true]) {
  test(`native Pi budgets the final declaration before sending or claiming (${focused ? 'focused' : 'broad'})`,
    { timeout: 15000 }, async () => {
      const dir = await mkdtemp('/tmp/lm-preflight-native-');
      const store = new Store(join(dir, 'isolated.sqlite'));
      const source = 'export const scene = "battle";\n';
      const focus: GameAssetHandoffFocus = {
        key: sha('metadata'), goalId: 'goal', contractHash: sha('contract'),
        sourceVersion: sha(source), taskId: 'task', taskSha256: sha('task'),
        manifestPath: 'assets/pack.json', manifestSha256: sha('pack'),
        mode: 'metadata-verify', tools: ['verify_subagent_result'],
        metadataTask: { taskId: 'task', tool: 'verify_subagent_result' },
        merge: { playtestId: 'playtest', consumed: [] },
        text: 'NATIVE_VERIFIED_METADATA_HANDOFF',
      };
      const declarations = Array.from({ length: 58 }, (_, i) => ({
        name: i === 0 ? 'verify_subagent_result' : 'authorized_fixture_' + i,
        description: 'Fixed authorized declaration ' + 'd'.repeat(1600),
        parameters: { type: 'object', properties: { taskId: { type: 'string' } } },
      }));
      const input: AgentMessage[] = [
        { role: 'system', content: 'PREFLIGHT_FIXED_POLICY\n' + 'x'.repeat(170000),
          sections: { currentFocus: focus.text }, toolsAdded: declarations, timestamp: 1 },
        { role: 'user', content: 'Continue the same source:\n' + source, timestamp: 2 },
      ];
      const inputHash = sha(JSON.stringify(input));
      const session: Session = {
        id: 'session', projectId: 'project', title: 'Native preflight',
        messages: [], transcript: [], status: 'completed', revision: 1,
        createdAt: new Date().toISOString(), updatedAt: new Date().toISOString(),
      };
      store.put('session', 'owner', session);
      const sessions = new SessionService({
        store, key: Buffer.alloc(32, 5), normalize: m => m,
        checkRef: () => assert.fail('No source dispatch is authorized by this fixture'),
      });
      const wires: { messages: { role: string; content: string }[];
        tools: { function: { name: string } }[]; max_tokens: number }[] = [];
      const reports: { workingByteBudgetBytes?: number; contextFootprintBytes?: number }[] = [];
      let claims = 0, executions = 0;
      const history = new ConversationContext({
        store, sessions,
        scope: { ownerId: 'owner', projectId: 'project', sessionId: 'session', runId: 'run' },
        apiUrl: 'http://127.0.0.1:1', token: 'unbilled-fixture', mode: 'ark',
        continuous: true, signal: new AbortController().signal,
        report: stats => { reports.push(stats); },
      });
      const server = createServer(async (req, res) => {
        const chunks: Buffer[] = [];
        for await (const chunk of req) chunks.push(Buffer.from(chunk));
        wires.push(JSON.parse(Buffer.concat(chunks).toString()));
        res.writeHead(200, { 'content-type': 'text/event-stream' });
        res.end('data: ' + JSON.stringify({
          id: 'unbilled-native-preflight', choices: [{
            index: 0, delta: { role: 'assistant', content: 'Request received; no game acceptance.' },
            finish_reason: 'stop',
          }], usage: { prompt_tokens: 1000, completion_tokens: 20, total_tokens: 1020 },
        }) + '\n\ndata: [DONE]\n\n');
      });
      try {
        await new Promise<void>(resolve => server.listen(0, '127.0.0.1', resolve));
        const model = gatewayModel('http://127.0.0.1:' +
          (server.address() as AddressInfo).port, 258000, 128000, 'deepseek-v4-1-flash-261017', 0);
        const broadFootprint = contextSegments(input, getCurrentTools(input))
          .reduce((n, segment) => n + segment.bytes, 0);
        const focusedFootprint = contextSegments(input, mainPreflightTools(input, { handoff: focus }))
          .reduce((n, segment) => n + segment.bytes, 0);
        assert(broadFootprint > 237520);
        assert(focusedFootprint < 237520);
        const agent = new Agent({
          initialState: {
            systemPrompt: '', messages: input, model,
            tools: declarations.map((t): AgentTool => ({
              ...t, label: t.name, execute: async () => {
                executions++;
                assert.fail('Tool dispatch forbidden');
              },
            })),
          },
          transformContext: messages => {
            assert.equal(hasGameAssetHandoffFocus(store, 'owner', focus), false);
            return history.prepare(messages, {
              modelId: 'deepseek-v4-1-flash-261017', contextWindowTokens: 258000,
              maxOutputTokens: 128000,
            }, {
              tools: focused ? mainPreflightTools(messages, { handoff: focus }) : getCurrentTools(messages),
            });
          },
          onPayload: payload => {
            const projected = mainRequestFocusPayload(payload, { handoff: focus })!;
            assert(projected);
            const viable = finalModelRequestPayload(projected.payload, model);
            assert(claimGameAssetHandoffFocus(store, 'owner', 'run', focus));
            claims++;
            return viable;
          },
          streamFn: arkStream('unbilled-loopback-fixture'),
        });
        await agent.continue();
        if (focused) {
          assert.equal(agent.state.errorMessage, undefined);
          assert.equal(wires.length, 1);
          assert.equal(claims, 1);
          assert.deepEqual(wires[0].tools.map(t => t.function.name), focus.tools);
          assert.equal(wires[0].max_tokens, 8192);
          assert.equal(wires[0].messages[0].content, getCurrentSystemPrompt(input));
          assert(wires[0].messages.some(m => m.role === 'user' && m.content.includes(source)));
          assert.equal(reports.at(-1)?.workingByteBudgetBytes, 237520);
          assert(reports.at(-1)!.contextFootprintBytes! < 237520);
        } else {
          assert(agent.state.errorMessage?.includes('超出上下文预算'), agent.state.errorMessage);
          assert.equal(wires.length, 0);
          assert.equal(claims, 0);
        }
        assert.equal(executions, 0);
        assert.equal(sha(JSON.stringify(input)), inputHash);
        assert.equal(store.list('conversation-attempt').length, 0);
        console.log(JSON.stringify({
          nativePreflight: focused ? 'focused' : 'broad', broadFootprint, focusedFootprint,
          workingByteBudget: 237520, unbilledRequests: wires.length, claims, executions,
        }));
      } finally {
        if (server.listening) await new Promise<void>(resolve => server.close(() => resolve()));
        store.close();
        await rm(dir, { recursive: true, force: true });
      }
    });
}
