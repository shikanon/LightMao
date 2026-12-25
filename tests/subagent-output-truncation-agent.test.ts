import test from 'node:test';
import assert from 'node:assert/strict';
import { createServer, type ServerResponse } from 'node:http';
import { mkdtemp, readFile, writeFile, rm } from 'node:fs/promises';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { randomUUID, createHash } from 'node:crypto';
import { createApi } from '../apps/api/server.ts';
import { createLocalAgent } from '../apps/agent/server.ts';
import { bindSubagentMemory } from '../apps/agent/subagent-memory.ts';
import { readSubagentAttemptStop, SUBAGENT_STOP_KIND } from '../apps/agent/subagent-recovery.ts';
import { DEFAULT_AGENT_MODEL } from '../packages/shared/model-budget.ts';
import type { Project, SessionView, Usage, ToolDetail } from '../packages/shared/types.ts';

const hash = (bytes: string | Buffer) => createHash('sha256').update(bytes).digest('hex');
const contentText = (value: unknown): string =>
  typeof value === 'string'
    ? value
    : Array.isArray(value)
      ? value.map((part) => (part?.type === 'text' ? part.text : '')).join('\n')
      : '';
const path = 'character.js';
const original = 'export const character = "original-main";\n';
const partial = 'export const character = "native-private-partial";\n';
const fact = 'PRIVATE_NATIVE_LENGTH_FACT_IS_NOT_A_MAIN_ACCEPTANCE';
const partialReport = 'PARTIAL_NATIVE_REPORT: private module written; verification rem';

function sse(
  response: ServerResponse,
  delta: Record<string, unknown>,
  finish: 'tool_calls' | 'length',
) {
  response.writeHead(200, { 'content-type': 'text/event-stream' });
  for (const [part, reason] of [
    [delta, null],
    [{}, finish],
  ] as const)
    response.write(
      'data: ' +
        JSON.stringify({
          id: 'unbilled-child-length-fixture',
          object: 'chat.completion.chunk',
          model: DEFAULT_AGENT_MODEL,
          choices: [{ index: 0, delta: part, finish_reason: reason }],
          ...(reason
            ? { usage: { prompt_tokens: 100, completion_tokens: 25, total_tokens: 125 } }
            : {}),
        }) +
        '\n\n',
    );
  response.end('data: [DONE]\n\n');
}

test(
  'real createLocalAgent child Pi/gateway length preserves independent memory and private files, seals interruption, never reports/verifies or replays',
  { skip: process.platform !== 'darwin', timeout: 40000 },
  async () => {
    // Actual API TCP, real runChild/Pi and sandboxed file workers. Only the
    // inference endpoint is a fixed local SSE fixture; no paid model is called.
    const dir = await mkdtemp(join(tmpdir(), 'lm-child-native-length-'));
    const requests: Record<string, any>[] = [],
      failures: string[] = [];
    const upstream = createServer(async (request, response) => {
      try {
        assert.equal(request.url, '/chat/completions');
        let raw = '';
        for await (const chunk of request) raw += chunk;
        const body = JSON.parse(raw);
        requests.push(body);
        assert.equal(body.model, DEFAULT_AGENT_MODEL);
        assert.equal(body.stream, true);
        const system = body.messages
          .filter((m: any) => m.role === 'system')
          .map((m: any) => contentText(m.content))
          .join('\n');
        assert(
          system.includes('你是 LightMao 的独立子 Agent，用中文'),
          'The real child provider must run, not a synthetic Main or runChild replacement',
        );
        const available = body.tools.map((tool: any) => tool.function.name);
        assert(available.includes('write_file') && available.includes('update_subagent_memory'));
        assert(!available.includes('delegate_subagent') && !available.includes('complete_goal'));
        const call = (id: string, name: string, args: unknown) => ({
          role: 'assistant',
          reasoning_content: 'SYNTHETIC_CHILD_REASONING_FOR_SAME_MODEL_ONLY',
          tool_calls: [
            { index: 0, id, type: 'function', function: { name, arguments: JSON.stringify(args) } },
          ],
        });
        if (requests.length === 1)
          sse(
            response,
            call('private-file-write', 'write_file', { path, content: partial }),
            'tool_calls',
          );
        else if (requests.length === 2) {
          const revision = [...system.matchAll(/宿主独立记忆revision：(\d+)/g)];
          assert.equal(revision.length, 1);
          const result = body.messages.findLast((message: any) => message.role === 'tool');
          const archiveRef = contentText(result?.content).match(/详情引用\s+([a-f0-9]{64})/)?.[1];
          assert(archiveRef, 'The private write must have executed and acquired its real archive');
          sse(
            response,
            call('private-memory-write', 'update_subagent_memory', {
              expectedRevision: Number(revision[0][1]),
              state: {
                facts: [
                  { id: 'partial-code', text: fact, refs: [{ kind: 'tool', id: archiveRef }] },
                ],
                unknowns: [
                  {
                    id: 'acceptance',
                    text: 'Private work has not been integrated or verified by Main.',
                  },
                ],
                attempts: [
                  {
                    id: 'private-write',
                    hypothesis: 'Implement one permitted private module.',
                    outcome: 'in_progress',
                  },
                ],
                next: [
                  {
                    action:
                      'Read the exact branch and finish its evidence report before acceptance.',
                  },
                ],
                externalTasks: [],
                assetHandoffs: [],
              },
            }),
            'tool_calls',
          );
        } else if (requests.length === 3) {
          assert(
            system.includes(fact),
            'Committed independent semantic memory must reach the following real request',
          );
          sse(response, { role: 'assistant', content: partialReport }, 'length');
        } else assert.fail('A truncated child request must not be automatically replayed');
      } catch (error) {
        failures.push(error instanceof Error ? error.message : String(error));
        if (!response.headersSent) response.writeHead(500, { 'content-type': 'application/json' });
        response.end(
          JSON.stringify({ error: 'Explicit child length fixture rejected the request' }),
        );
      }
    });
    await new Promise<void>((resolve) => upstream.listen(0, '127.0.0.1', resolve));
    const api = await createApi({
      dataDir: dir,
      demo: true,
      arkKey: 'explicit-unbilled-child-length-fixture',
      arkBase: 'http://127.0.0.1:' + (upstream.address() as { port: number }).port,
    });
    await api.app.listen({ host: '127.0.0.1', port: 0 });
    const apiUrl = 'http://127.0.0.1:' + (api.app.server.address() as { port: number }).port;
    let local: Awaited<ReturnType<typeof createLocalAgent>> | undefined;
    try {
      local = await createLocalAgent({ dataDir: dir, apiUrl, tickMs: 50 });
      const login = (
        await api.app.inject({ method: 'POST', url: '/api/auth/demo', payload: {} })
      ).json();
      const owner: string = login.user.id,
        headers = { authorization: 'Bearer ' + login.token };
      for (const plugin of ['writer', 'collaboration']) {
        const reply = await api.app.inject({
          method: 'PATCH',
          url: '/api/plugins/' + plugin,
          headers,
          payload: { installed: true, enabled: true },
        });
        assert.equal(reply.statusCode, 200, reply.body);
      }
      await local.app.inject({ url: '/local/bootstrap', headers });
      const project = (
        await local.app.inject({
          method: 'POST',
          url: '/local/projects',
          headers,
          payload: {
            name: 'Actual child truncation fixture',
            engine: 'Web',
            description: 'Owned isolated test only',
          },
        })
      ).json<Project>();
      const session = (
        await local.app.inject({
          method: 'POST',
          url: '/local/sessions',
          headers,
          payload: { projectId: project.id },
        })
      ).json<SessionView>();
      await writeFile(join(project.root, path), original);
      const parent = randomUUID();
      local.store.put('run', owner, { id: parent, ownerId: owner, sessionId: session.id,
        projectId: project.id, expertTeamId: null, status: 'running', mode: 'ark', workMode: 'act',
        startedAt: new Date().toISOString(), prompt: 'Delegate this private module.', text: '' });
      local.traces.start({ owner, project: project.id, session: session.id, run: parent }, {});
      local.collaboration.setPlan(owner, session.id, project.id, {
        objective: 'Implement a single isolated private module; Main retains integration.',
        milestones: ['Unverified private code and evidence.'],
        roles: [
          {
            id: 'worker',
            name: 'Private module implementer',
            kind: 'implementer',
            capabilities: ['project'],
            writePaths: [path],
          },
        ],
      }, parent);
      // The public CollaborationService uses createLocalAgent's installed real
      // runChild callback, avoiding unrelated synthetic Main-model planning.
      const started = await local.collaboration.delegate(
        owner,
        login.token,
        session.id,
        project.id,
        parent,
        'ark',
        {
          roleId: 'worker',
          objective: 'Implement the permitted private character module and retain its evidence.',
          acceptance: 'Main must review exact branch and complete evidence before acceptance.',
          writePaths: [path],
        },
      );
      let task = await local.collaboration.wait(owner, project.id, started.id, 10);
      assert.deepEqual(failures, []);
      assert.equal(requests.length, 3);
      assert.equal(task.status, 'interrupted', task.summary);
      assert.equal(task.cancellation?.origin, 'host');
      assert.equal(task.cancellation?.code, 'SUBAGENT_OUTPUT_TRUNCATED');
      assert.match(task.summary, /输出被截断/);
      assert(task.summary.includes(partialReport));
      assert(task.runtimeAttempt && task.memory && task.interruptionRef && task.branchSha256);
      assert.equal(task.runtimeAttempt.number, 1);
      const branch = join(dir, 'collaboration', owner, task.id, 'project');
      assert.equal(await readFile(join(branch, path), 'utf8'), partial);
      assert.equal(await readFile(join(project.root, path), 'utf8'), original);
      assert.deepEqual(task.changes, [{ path, before: hash(original), after: hash(partial) }]);
      const binding = bindSubagentMemory(owner, task, { actorId: task.agentId });
      const restored = local.collaboration.memories.restore(binding);
      assert.equal(restored.checkpoint.id, task.memory.checkpointId);
      assert(restored.state.facts.some((entry) => entry.text === fact));
      const last = restored.messages.findLast((message) => message.role === 'assistant');
      assert(last?.role === 'assistant');
      assert.equal(last.stopReason, 'length');
      assert(last.content.some((block) => block.type === 'text' && block.text === partialReport));
      const memoryFile = await readFile(
        join(dir, 'collaboration', owner, task.id, 'memory', 'MEMORY.md'),
      );
      assert(memoryFile.toString('utf8').includes(fact));
      const stop = readSubagentAttemptStop(local.store, owner, task);
      assert.equal(stop?.origin, 'host');
      assert.equal(stop?.code, 'SUBAGENT_OUTPUT_TRUNCATED');
      const stops = local.store.list<any>(SUBAGENT_STOP_KIND, owner);
      assert.equal(stops.length, 1);
      assert.equal(stops[0].attemptId, task.runtimeAttempt.id);
      const originalStop = JSON.stringify(stops[0]);
      assert.equal(local.collaboration.leases.list(owner, project.id).length, 0);
      const toolRows = local.store
        .list<ToolDetail>('tool-detail', owner)
        .filter((detail) => detail.sessionId === task.id);
      assert.equal(toolRows.filter((detail) => detail.name === 'write_file').length, 1);
      assert.equal(toolRows.filter((detail) => detail.name === 'update_subagent_memory').length, 1);
      assert(toolRows.every((detail) => detail.state === 'completed'));
      await assert.rejects(
        local.collaboration.verify(owner, project.id, parent, task.id),
        /只可核验/,
      );
      const events = local.traces.events(owner, task.id).events;
      assert.equal(local.traces.head(owner, task.id).status, 'interrupted');
      assert.equal(
        events.filter((event) => event.kind === 'run.finished').at(-1)?.status,
        'interrupted',
      );
      assert(!events.some((event) => event.status === 'reported'));
      const length = events.find(
        (event) => event.kind === 'model.attempt.finished' && event.status === 'truncated',
      );
      assert(length?.payloadRef);
      const result = local.traces.payloadValue(owner, task.id, length.payloadRef) as {
        stopReason: string;
      };
      assert.equal(result.stopReason, 'length');
      const usage = api.store
        .list<Usage>('usage', 'system')
        .filter((row) => row.userId === owner && row.capability === 'chat');
      assert.equal(usage.length, 3);
      assert(usage.every((row) => row.status === 'completed' && row.totalTokens === 125));
      // Restart/readback is allowed to recover evidence, never to resend the
      // already received length response or relabel this task as reported.
      await local.app.close();
      local = undefined;
      local = await createLocalAgent({ dataDir: dir, apiUrl, tickMs: 50 });
      task = local.collaboration.get(owner, project.id, task.id);
      assert.equal(task.status, 'interrupted');
      assert.equal(task.cancellation?.code, 'SUBAGENT_OUTPUT_TRUNCATED');
      assert.equal(
        JSON.stringify(local.store.get(SUBAGENT_STOP_KIND, task.interruptionRef!, owner)),
        originalStop,
      );
      assert.deepEqual(
        await readFile(join(dir, 'collaboration', owner, task.id, 'memory', 'MEMORY.md')),
        memoryFile,
      );
      assert.equal(await readFile(join(branch, path), 'utf8'), partial);
      assert.equal(await readFile(join(project.root, path), 'utf8'), original);
      assert.equal(
        local.collaboration.memories.restore(
          bindSubagentMemory(owner, task, { actorId: task.agentId }),
        ).checkpoint.id,
        restored.checkpoint.id,
      );
      await local.collaboration.wait(owner, project.id, task.id, 1);
      assert.equal(requests.length, 3);
      assert.deepEqual(failures, []);
    } finally {
      await local?.app.close();
      await api.app.close();
      upstream.closeAllConnections();
      await new Promise<void>((resolve) => upstream.close(() => resolve()));
      await rm(dir, { recursive: true, force: true });
    }
  },
);
