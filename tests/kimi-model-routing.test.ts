import assert from 'node:assert/strict';
import { createServer } from 'node:http';
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { Agent, type AgentTool } from '@earendil-works/pi-agent-core';
import { Type } from 'typebox';
import { createApi } from '../apps/api/server.ts';
import { arkStream, gatewayModel } from '../apps/agent/provider.ts';
import { ToolContextArchive } from '../apps/agent/tool-context.ts';
import { planningRequestPayload } from '../apps/agent/planning-request.ts';
import {
  DEFAULT_AGENT_MODEL,
  modelDefaults,
  workingContextWindow,
  workingOutputTokenBudget,
} from '../packages/shared/model-budget.ts';

const kimi = 'kimi-k3-1-pro-261024';

test('the Kimi parameter guard does not replace native capabilities or other models budgets', () => {
  assert.equal(modelDefaults(kimi).contextWindowTokens, 1024000);
  assert.equal(modelDefaults(kimi).outputLimit, 1024000);
  assert.equal(modelDefaults(kimi).maxOutputTokens, 32768);
  assert.equal(workingContextWindow(kimi), 258000);
  assert.equal(workingOutputTokenBudget(1024000, 128000, kimi), 65536);
  assert.equal(workingOutputTokenBudget(32768, 128000, kimi), 24576);
  assert.equal(workingOutputTokenBudget(1024000, 128000, DEFAULT_AGENT_MODEL), 128000);
  assert.equal(gatewayModel('http://127.0.0.1', undefined, 128000, kimi).maxTokens, 65536);
});

test('Kimi uses an explicit combined output budget and preserves private same-model reasoning through real Pi tool execution', async () => {
  const root = await mkdtemp(join(tmpdir(), 'lightmao-kimi-protocol-'));
  const requests: Record<string, any>[] = [];
  const privateReasoning = 'fixture-only-kimi-private-tool-reasoning';
  let called = false;
  const native = createServer(async (req, res) => {
    const chunks = [];
    for await (const c of req) chunks.push(c);
    const body = JSON.parse(Buffer.concat(chunks).toString());
    requests.push(body);
    const canCall = !called && body.tools?.some((t: any) => t.function?.name === 'observe_fixture');
    called ||= canCall;
    const message = canCall
      ? {
          role: 'assistant',
          reasoning_content: privateReasoning,
          content: null,
          tool_calls: [
            {
              id: 'fixture-call',
              type: 'function',
              function: { name: 'observe_fixture', arguments: '{}' },
            },
          ],
        }
      : { role: 'assistant', content: 'Verified the fixture; no game acceptance is granted.' };
    if (!body.stream) {
      res.setHeader('content-type', 'application/json');
      res.end(
        JSON.stringify({
          id: 'fixture-response',
          model: body.model,
          choices: [{ index: 0, message, finish_reason: canCall ? 'tool_calls' : 'stop' }],
          usage: { prompt_tokens: 100, completion_tokens: 20, total_tokens: 120 },
        }),
      );
      return;
    }
    const chunk = (delta: object, finish_reason: string | null) =>
      'data: ' +
      JSON.stringify({
        id: 'fixture-response',
        model: body.model,
        object: 'chat.completion.chunk',
        choices: [{ index: 0, delta, finish_reason }],
      }) +
      '\n\n';
    res.setHeader('content-type', 'text/event-stream');
    const { tool_calls, ...content } = message as Record<string, any>;
    res.write(
      chunk(
        tool_calls
          ? { ...content, tool_calls: tool_calls.map((t: any, index: number) => ({ ...t, index })) }
          : content,
        null,
      ),
    );
    res.write(chunk({}, canCall ? 'tool_calls' : 'stop'));
    res.end(
      'data: {"choices":[],"usage":{"prompt_tokens":100,"completion_tokens":20,"total_tokens":120}}\n\ndata: [DONE]\n\n',
    );
  });
  await new Promise<void>((r) => native.listen(0, '127.0.0.1', r));
  const api = await createApi({
    dataDir: root,
    arkKey: 'kimi-routing-fixture-key',
    arkBase: `http://127.0.0.1:${(native.address() as { port: number }).port}`,
    modelId: kimi,
    contextWindowTokens: 1024000,
    maxOutputTokens: 32768,
    adminEmail: 'kimi-routing@example.test',
    adminPassword: 'Kimi-routing-fixture-2026',
  });
  await api.app.listen({ host: '127.0.0.1', port: 0 });
  try {
    const auth = (
      await api.app.inject({
        method: 'POST',
        url: '/api/auth/login',
        payload: {
          email: 'kimi-routing@example.test',
          password: 'Kimi-routing-fixture-2026',
        },
      })
    ).json();
    const headers = { authorization: 'Bearer ' + auth.token };
    const url = `http://127.0.0.1:${(api.app.server.address() as { port: number }).port}`;
    let observed = 0;
    const tool: AgentTool = {
      name: 'observe_fixture',
      label: 'Observe fixture',
      description: 'Write and independently read the fixture receipt.',
      parameters: Type.Object({}),
      execute: async () => {
        observed++;
        const path = join(root, 'actual-tool-receipt.txt');
        await writeFile(path, 'actual-tool-effect');
        return { content: [{ type: 'text', text: await readFile(path, 'utf8') }], details: {} };
      },
    };
    const archive = new ToolContextArchive(api.store);
    const model = gatewayModel(url, 1024000, 32768, kimi, 0);
    assert.equal(model.contextWindow, 258000);
    assert.equal(model.reasoning, true);
    assert.equal(model.compat?.maxTokensField, 'max_completion_tokens');
    const agent = new Agent({
      initialState: {
        model,
        tools: [tool],
        systemPrompt: 'Observe the actual fixture before reporting.',
      },
      identity: { attribution: null },
      streamFn: arkStream(auth.token),
      prepareRequest: ({ context }) => ({
        context: {
          ...context,
          messages: archive.normalize(context.messages, {
            ownerId: auth.user.id,
            projectId: 'fixture-project',
            sessionId: 'fixture-session',
            runId: 'fixture-run',
          }),
        },
      }),
    });
    await agent.prompt('Use the authorized fixture observation.');
    assert.equal(observed, 1);
    assert.equal(requests.length, 2);
    for (const body of requests) {
      assert.equal(body.model, kimi);
      assert.equal(body.max_tokens, undefined);
      assert.equal(body.max_completion_tokens, 32768);
      assert.equal(
        body.thinking,
        undefined,
        'Exact Kimi always thinks and must not receive thinking=disabled',
      );
      assert.equal(body.reasoning_effort, 'max', 'Kimi keeps its exact-profile default');
      assert.equal(body.temperature, 1);
      assert.equal(body.top_p, 0.95);
    }
    assert.equal(
      requests[1].messages.find((m: any) => m.role === 'assistant')?.reasoning_content,
      privateReasoning,
    );
    assert(
      requests[1].messages.some(
        (m: any) => m.role === 'tool' && m.content.includes('actual-tool-effect'),
      ),
    );

    for (const effort of ['low', 'high', 'max'] as const) {
      const explicit = new Agent({
        initialState: {
          model,
          thinkingLevel: effort,
          tools: [],
          systemPrompt: 'Return the fixture status without tools.',
        },
        identity: { attribution: null },
        streamFn: arkStream(auth.token),
      });
      await explicit.prompt('Report the fixture status.');
      const sent = requests.at(-1)!;
      assert.equal(sent.reasoning_effort, effort, 'Explicit effort survives SDK and gateway');
      assert.equal(sent.max_completion_tokens, 32768);
      assert.equal(sent.max_tokens, undefined);
    }

    const plan = planningRequestPayload(
      {
        model: 'doubao',
        messages: [{ role: 'user', content: 'Refresh the current plan.' }],
        tools: [
          { type: 'function', function: { name: 'update_plan', parameters: { type: 'object' } } },
        ],
        max_completion_tokens: 32768,
      },
      { needsPlanRefresh: true },
    );
    const planned = await api.app.inject({
      method: 'POST',
      url: '/api/v1/chat/completions',
      headers,
      payload: plan,
    });
    assert.equal(planned.statusCode, 200);
    const p = requests.at(-1)!;
    assert.equal(p.thinking, undefined);
    assert.equal(
      p.reasoning_effort,
      'low',
      'Host off is adapted explicitly to the lowest supported Kimi effort',
    );
    assert.equal(p.max_tokens, undefined);
    assert.equal(p.max_completion_tokens, 8192);
    assert.equal(
      p.tool_choice,
      'auto',
      'Always-thinking Kimi uses auto; the host plan gate still restricts the allowed tool',
    );
    assert.equal(p.tools.length, 1);
    assert.equal(p.tools[0].function.name, 'update_plan');

    const before = requests.length;
    const wrong = await api.app.inject({
      method: 'POST',
      url: '/api/v1/chat/completions',
      headers: { ...headers, 'x-lightmao-expected-model': DEFAULT_AGENT_MODEL },
      payload: {
        model: 'doubao',
        messages: [{ role: 'user', content: 'Do not route under a stale identity.' }],
      },
    });
    assert.equal(wrong.statusCode, 409);
    assert.equal(requests.length, before);
    const duplicate = await api.app.inject({
      method: 'POST',
      url: '/api/v1/chat/completions',
      headers,
      payload: {
        model: 'doubao',
        messages: [{ role: 'user', content: 'Ambiguous caller budget' }],
        max_tokens: 1,
        max_completion_tokens: 1,
      },
    });
    assert.equal(duplicate.statusCode, 400);
    assert.equal(requests.length, before);

    const switched = await api.app.inject({
      method: 'PATCH',
      url: '/api/admin/model',
      headers,
      payload: {
        modelId: DEFAULT_AGENT_MODEL,
        maxOutputTokens: 128000,
        contextWindowTokens: 1024000,
        revision: 0,
      },
    });
    assert.equal(switched.statusCode, 200);
    agent.state.model = gatewayModel(url, 1024000, 128000, DEFAULT_AGENT_MODEL, 1);
    await agent.prompt('Report the existing observed fixture after the physical model switch.');
    const ds = requests.at(-1)!;
    assert.equal(ds.model, DEFAULT_AGENT_MODEL);
    assert.equal(ds.thinking.type, 'enabled');
    assert.equal(ds.max_tokens, 128000);
    assert.equal(ds.max_completion_tokens, undefined);
    assert(
      !JSON.stringify(ds).includes(privateReasoning),
      'A different physical model cannot receive Kimi private reasoning',
    );
  } finally {
    await api.app.close();
    native.closeAllConnections();
    await new Promise<void>((r) => native.close(() => r()));
    await rm(root, { recursive: true, force: true });
  }
});
