import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { once } from 'node:events';
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { createServer } from 'node:http';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { test } from 'node:test';
import { createLocalAgent } from '../apps/agent/server.ts';
import { createApi } from '../apps/api/server.ts';
import { DEFAULT_AGENT_MODEL } from '../packages/shared/model-budget.ts';
import type { TracePage } from '../packages/shared/trace.ts';
import type {
  AgentModelRouting,
  LocalBootstrap,
  Run,
  SessionView,
  Usage,
} from '../packages/shared/types.ts';

test(
  'Workbench GLM selection reaches the exact Ark model and completes a real tool round',
  { timeout: 20000 },
  async () => {
    const glm = 'glm-5-4-261123';
    const root = await mkdtemp(join(tmpdir(), 'lightmao-glm54-'));
    const marker = `GLM-READ-${randomUUID()}`;
    const reasoning = 'fixture-only GLM tool reasoning';
    const requests: Record<string, any>[] = [];
    const upstream = createServer(async (req, res) => {
      let raw = '';
      for await (const chunk of req) raw += chunk;
      requests.push(JSON.parse(raw));
      const first = requests.length === 1;
      const id = `glm-fixture-${requests.length}`;
      res.writeHead(200, { 'content-type': 'text/event-stream', 'x-request-id': id });
      const frame = (data: object) => res.write(`data: ${JSON.stringify({ id, ...data })}\n\n`);
      frame({
        choices: [
          {
            index: 0,
            delta: first
              ? {
                  role: 'assistant',
                  reasoning_content: reasoning,
                  tool_calls: [
                    {
                      index: 0,
                      id: 'glm-fixture-read',
                      type: 'function',
                      function: { name: 'read_file', arguments: '{"path":"glm-marker.txt"}' },
                    },
                  ],
                }
              : { role: 'assistant', content: marker },
            finish_reason: null,
          },
        ],
      });
      frame({ choices: [{ index: 0, delta: {}, finish_reason: first ? 'tool_calls' : 'stop' }] });
      frame({
        choices: [],
        usage: {
          prompt_tokens: 1000,
          prompt_tokens_details: { cached_tokens: first ? 0 : 768 },
          completion_tokens: 40,
          total_tokens: 1040,
        },
      });
      res.end('data: [DONE]\n\n');
    });
    let api: Awaited<ReturnType<typeof createApi>> | undefined;
    let local: Awaited<ReturnType<typeof createLocalAgent>> | undefined;
    try {
      await once(upstream.listen(0, '127.0.0.1'), 'listening');
      api = await createApi({
        dataDir: join(root, 'api'),
        demo: true,
        arkKey: 'unbilled-glm-fixture',
        arkBase: `http://127.0.0.1:${(upstream.address() as { port: number }).port}`,
        contextWindowTokens: 64000,
        maxOutputTokens: 4096,
      });
      const apiUrl = await api.app.listen({ host: '127.0.0.1', port: 0 });
      const auth = (
        await api.app.inject({ method: 'POST', url: '/api/auth/demo', payload: {} })
      ).json();
      const headers = { authorization: 'Bearer ' + auth.token };
      const initial = (
        await api.app.inject({ url: '/api/model-selection', headers })
      ).json<AgentModelRouting>();
      assert.equal(initial.roles.main.modelId, DEFAULT_AGENT_MODEL);
      assert.deepEqual(
        initial.availableModels.find((option) => option.modelId === glm),
        { modelId: glm, label: 'GLM 5.4' },
      );
      const selection = await api.app.inject({
        method: 'PATCH',
        url: '/api/model-selection',
        headers,
        payload: { mode: 'fixed', modelId: glm, revision: initial.revision },
      });
      assert.equal(selection.statusCode, 200, selection.body);
      assert.equal(
        selection.json<AgentModelRouting>().configuredModel.modelId,
        DEFAULT_AGENT_MODEL,
      );

      local = await createLocalAgent({ dataDir: join(root, 'agent'), apiUrl });
      const app = local.app;
      const request = async <T>(url: string, payload?: object) => {
        const response = await app.inject({
          method: payload ? 'POST' : 'GET',
          url,
          headers,
          payload,
        });
        assert.equal(response.statusCode, 200, response.body);
        return response.json<T>();
      };
      const project = (await request<LocalBootstrap>('/local/bootstrap')).projects[0];
      await writeFile(join(project.root, 'glm-marker.txt'), marker);
      const session = await request<SessionView>('/local/sessions', { projectId: project.id });
      const run = await request<Run>(`/local/sessions/${session.id}/runs`, {
        mode: 'ark',
        workMode: 'act',
        prompt: '请用 read_file 读取 glm-marker.txt，然后只回复文件里的标记。',
      });
      let result: Run;
      const deadline = Date.now() + 10000;
      do {
        result = await request<Run>(`/local/runs/${run.id}`);
        if (result.status !== 'running') break;
        await delay(25);
      } while (Date.now() < deadline);

      assert.equal(result.status, 'completed', result.error);
      assert(result.text.includes(marker));
      assert.equal(requests.length, 2);
      for (const wire of requests) {
        assert.equal(wire.model, glm);
        assert.equal(wire.max_completion_tokens, 4096);
        assert.equal(wire.reasoning_effort, 'max');
        assert.equal(wire.stream_options.include_usage, true);
        assert(!Object.hasOwn(wire, 'max_tokens'));
        assert(!Object.hasOwn(wire, 'thinking'));
      }
      const [, next] = requests;
      const priorAssistant = next.messages.find(
        (m: any) => m.role === 'assistant' && m.tool_calls?.length,
      );
      assert.equal(priorAssistant?.reasoning_content, reasoning);
      assert(next.messages.some((m: any) => m.role === 'tool' && m.content.includes(marker)));
      const trace = await request<TracePage>(`/local/traces/${run.id}?limit=100`);
      const modelAttempts = trace.events.filter((e) => e.kind === 'model.attempt.finished');
      const usage = api.store.list<Usage>('usage', 'system').filter((u) => u.traceId === run.id);
      assert.equal(usage.length, 2);
      assert.equal(modelAttempts.length, 2);
      for (const cachedPromptTokens of [0, 768]) {
        const receipt = usage.find((u) => u.cachedPromptTokens === cachedPromptTokens);
        assert(receipt);
        assert.equal(receipt.model, glm);
        assert.equal(receipt.modelSelectionRevision, selection.json<AgentModelRouting>().revision);
        assert.deepEqual(modelAttempts.find((e) => e.spanId === receipt.spanId)?.modelUsage, {
          promptTokens: 1000,
          cachedPromptTokens,
        });
      }
    } finally {
      await local?.app.close();
      await api?.app.close();
      upstream.closeAllConnections();
      await new Promise<void>((resolve) => upstream.close(() => resolve()));
      await rm(root, { recursive: true, force: true });
    }
  },
);
