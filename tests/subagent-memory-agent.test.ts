import test from 'node:test';
import assert from 'node:assert/strict';
import { createServer, type ServerResponse } from 'node:http';
import { createHash } from 'node:crypto';
import { mkdtemp, readFile, rm } from 'node:fs/promises';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { setTimeout as delay } from 'node:timers/promises';
import { createApi } from '../apps/api/server.ts';
import { createLocalAgent } from '../apps/agent/server.ts';
import { bindSubagentMemory } from '../apps/agent/subagent-memory.ts';
import type { Project, Run, SessionView, ToolDetail } from '../packages/shared/types.ts';
import type { SubagentMemoryData } from '../packages/shared/subagent-memory.ts';

type Body = {
  stream?: boolean;
  messages: { role: string; content: unknown; tool_call_id?: string }[];
  tools?: { function: { name: string } }[];
};
const textOf = (value: unknown): string =>
  typeof value === 'string'
    ? value
    : Array.isArray(value)
      ? value.map((part) => (part?.type === 'text' ? part.text : JSON.stringify(part))).join('\n')
      : JSON.stringify(value);
const digest = (value: unknown) => createHash('sha256').update(JSON.stringify(value)).digest('hex');
const facts = {
  child: 'CHILD_FACT_RED_BIRD_KNOWN_ONLY_TO_THIS_PRIVATE_AGENT',
  sibling: 'SIBLING_BLUE_MOON_PRIVATE_MEMORY_SECRET',
  main: 'MAIN_OTHER_TASK_PRIVATE_INPUT_SECRET',
  attack: 'MALICIOUS_HOST_PROGRESS_MUST_NOT_COMMIT',
};
const targetPath = 'worker/module.ts',
  siblingPath = 'sibling/private.ts';
const semantic = (text: string, originalJob = false): SubagentMemoryData => ({
  facts: [
    {
      id: 'private-fact',
      text,
      ...(originalJob ? { refs: [{ kind: 'job' as const, id: 'fixture-original-job-ref' }] } : {}),
    },
  ],
  unknowns: [
    { id: 'integration', text: 'Main has not merged or verified the private implementation.' },
  ],
  attempts: [
    {
      id: 'original-method',
      hypothesis: 'Continue the same private module.',
      outcome: 'in_progress',
    },
  ],
  next: [
    {
      action: 'Read the original module before extending it; do not repeat an unknown submission.',
    },
  ],
  // An explicit unbilled data-only reference, not a fake authenticated paid receipt.
  externalTasks: originalJob
    ? [
        {
          kind: 'other',
          requestId: 'fixture-original-request-ref',
          jobId: 'fixture-original-job-ref',
          status: 'completed',
        },
      ]
    : [],
  assetHandoffs: [],
});

test(
  'real Pi resumes a private child with its own durable memory, fresh revision/tools and old evidence without Main/sibling leakage or tool replay',
  { skip: process.platform !== 'darwin', timeout: 65000 },
  async () => {
    // Real TCP API/Pi/file workers, explicit fake upstream. This checks runtime
    // contracts and isolation, not Ark model quality or creative acceptance.
    const dir = await mkdtemp(join(tmpdir(), 'lm-child-memory-pi-'));
    let phase: 'initial' | 'resumed' = 'initial';
    const errors: string[] = [],
      mainRequests: Body[] = [],
      childRequests: Body[] = [],
      siblingRequests: Body[] = [],
      resumedRequests: Body[] = [];
    let mainInitial = 0,
      mainResumed = 0,
      held = false,
      heldClosed = false,
      mediaCreates = 0;
    let lastReadRevision: number | undefined;
    let owner = '',
      targetId = '',
      siblingId = '',
      project!: Project,
      session!: SessionView;
    let local: Awaited<ReturnType<typeof createLocalAgent>> | undefined;
    const initialContent = 'export const stage = "original-private-one";\n';
    const continuedContent = 'export const stage = "original-private-two";\n';
    const finalContent = 'export const stage = "resumed-private-three";\n';
    const observedJobId = '95d9122c-9798-4bf4-a4e9-7da17cd69cc4';
    const observedAssetId = '95d9122c-9798-4bf4-a4e9-7da17cd69cc5';
    const names = (body: Body) => (body.tools || []).map((t) => t.function.name);
    const sse = (response: ServerResponse, delta: Record<string, unknown>) => {
      if (response.destroyed) return;
      response.writeHead(200, { 'content-type': 'text/event-stream' });
      for (const [part, finish] of [
        [delta, null],
        [{}, delta.tool_calls ? 'tool_calls' : 'stop'],
      ] as const)
        response.write(
          'data: ' +
            JSON.stringify({
              id: 'unbilled-memory-pi',
              object: 'chat.completion.chunk',
              choices: [{ index: 0, delta: part, finish_reason: finish }],
              ...(finish
                ? { usage: { prompt_tokens: 100, completion_tokens: 10, total_tokens: 110 } }
                : {}),
            }) +
            '\n\n',
        );
      response.end('data: [DONE]\n\n');
    };
    const calls = (id: string, entries: [string, unknown][]) => ({
      role: 'assistant',
      tool_calls: entries.map(([name, args], index) => ({
        index,
        id: `${id}-${index}`,
        type: 'function',
        function: ['get_media_job', 'plan_subagents', 'delegate_subagent', 'resume_subagent', 'get_subagent_result'].includes(name) ||
          (id.startsWith('main-') && name === 'read_subagent_memory')
          ? { name: 'invoke_capability', arguments: JSON.stringify({ tool: name, arguments: args }) }
          : { name, arguments: JSON.stringify(args) },
      })),
    });
    const text = (response: ServerResponse, content: string) =>
      sse(response, { role: 'assistant', content });
    const tools = (response: ServerResponse, id: string, entries: [string, unknown][]) =>
      sse(response, calls(id, entries));
    const until = async (predicate: () => boolean, label: string) => {
      const deadline = Date.now() + 18000;
      while (!predicate() && !errors.length && Date.now() < deadline) await delay(15);
      assert.deepEqual(errors, [], label);
      assert(
        predicate(),
        label +
          ': ' +
          JSON.stringify({
            mainInitial,
            mainResumed,
            child: childRequests.length,
            sibling: siblingRequests.length,
            resumed: resumedRequests.length,
            tasks:
              owner && local
                ? local.collaboration.tasks(owner, session.id).map((task) => ({
                    id: task.id,
                    status: task.status,
                    turns: task.turns,
                    summary: task.summary,
                  }))
                : [],
          }),
      );
    };
    const memoryRevision = (body: Body) => {
      const matches = [
        ...body.messages
          .filter((m) => m.role === 'system')
          .map((m) => textOf(m.content))
          .join('\n')
          .matchAll(/宿主独立记忆revision：(\d+)/g),
      ];
      assert.equal(matches.length, 1, 'every request gets one fresh host memory footer');
      return Number(matches[0][1]);
    };
    const lastArchiveRef = (body: Body) => {
      const latest = body.messages.findLast((message) => message.role === 'tool');
      const ref = textOf(latest?.content).match(/详情引用\s+([a-f0-9]{64})/)?.[1];
      assert(ref, 'the bounded memory view exposes its actual scoped archive for exact readback');
      return ref;
    };
    const upstream = createServer(async (request, response) => {
      try {
        let raw = '';
        for await (const chunk of request) raw += chunk;
        const body = JSON.parse(raw) as Body;
        assert.equal(
          body.stream,
          true,
          'ordinary runs do not need a Goal supervisor/model summary',
        );
        const system = body.messages
          .filter((m) => m.role === 'system')
          .map((m) => textOf(m.content))
          .join('\n');
        if (system.includes('你是 LightMao 的独立子 Agent，用中文')) {
          assert.match(system, /按需用 search_capabilities.*read_subagent_memory/s);
          assert.doesNotMatch(system, /规划时从交付目标|检查发现交付差距/);
          assert.equal(system.split('索引不全。').length - 1, 1);
          assert.doesNotMatch(system, /用 project_memory 查|用 load_capabilities 加载/);
          const all = JSON.stringify(body.messages);
          assert(!all.includes(facts.main), 'the child cannot see unrelated Main input');
          const assignment =
            body.messages
              .map((m) => textOf(m.content))
              .find((v) => v.includes('全局任务中的角色：')) || '';
          const roleJson = assignment.match(/全局任务中的角色：(\{[^\n]*\})\n当前任务：/)?.[1];
          assert(roleJson, 'actual independent role/assignment must be present');
          const role = JSON.parse(roleJson).id;
          const available = names(body);
          for (const name of ['read_subagent_memory', 'read_file', 'write_file', 'edit_file'])
            assert(available.includes(name), `child needs current authorization for ${name}`);
          const refreshing = role === 'worker' && phase === 'initial' && childRequests.length === 5;
          assert.equal(available.includes('update_subagent_memory'), !refreshing);
          for (const name of [
            'resume_subagent',
            'delegate_subagent',
            'plan_subagents',
            'complete_goal',
            'request_capability',
          ])
            assert(!available.includes(name), `child must not receive ${name}`);
          assert(!available.includes('generate_video'));
          assert(!available.includes('get_media_job'));
          if (role === 'worker') assert(available.includes('invoke_capability'));
          const revision = memoryRevision(body);
          if (role === 'sibling') {
            assert(
              !system.includes(observedJobId),
              'host-observed media stays in its own task memory',
            );
            assert.equal(phase, 'initial', 'only the explicitly requested child may resume');
            siblingRequests.push(body);
            const turn = siblingRequests.length;
            if (turn === 1)
              tools(response, 'sibling-original-write', [
                ['write_file', { path: siblingPath, content: facts.sibling }],
              ]);
            else if (turn === 2)
              tools(response, 'sibling-memory', [
                [
                  'update_subagent_memory',
                  { expectedRevision: revision, state: semantic(facts.sibling) },
                ],
              ]);
            else if (turn === 3)
              text(response, 'Sibling private module is reported, unmerged and unverified.');
            else assert.fail('unexpected sibling model request');
            return;
          }
          assert.equal(role, 'worker');
          assert(
            !all.includes(facts.sibling),
            'a sibling memory read by Main must not enter this child',
          );
          assert(assignment.includes('SAME_CHILD_OBJECTIVE_KEEP_ORIGINAL_MODULE'));
          if (phase === 'initial') {
            childRequests.push(body);
            const turn = childRequests.length;
            if (turn === 1)
              tools(response, 'child-original-write', [
                ['write_file', { path: targetPath, content: initialContent }],
              ]);
            else if (turn === 2) {
              const worker = local!.collaboration
                .tasks(owner, session.id)
                .find((t) => t.role.id === 'worker')!;
              // Explicit unbilled protocol fixture. No image provider invocation
              // or asset bytes are fabricated as real quality evidence.
              api.store.put('generation', owner, {
                id: observedJobId,
                ownerId: owner,
                projectId: project.id,
                sessionId: worker.id,
                requestId: worker.id + ':seeded-protocol-only',
                status: 'completed',
                kind: 'image',
                model: 'unbilled-seeded-media-receipt',
                name: 'Protocol receipt, not a generated image',
                createdAt: new Date().toISOString(),
                updatedAt: new Date().toISOString(),
                asset: {
                  id: observedAssetId,
                  name: 'Protocol metadata only',
                  mime: 'image/png',
                  size: 0,
                  sha256: digest('fixture'),
                },
              });
              tools(response, 'child-original-read', [
                ['read_file', { path: targetPath, offset: 0, limit: 4000 }],
                ['get_media_job', { jobId: observedJobId }],
              ]);
            } else if (turn === 3) {
              assert(system.includes('Host tool receipts'));
              assert(system.includes(observedJobId));
              assert(system.includes(observedAssetId));
              assert(system.includes('"observedStatus":"completed"'));
              assert(system.includes('"currentStateVerified":false'));
              tools(response, 'child-memory-read', [['read_subagent_memory', { offset: 0 }]]);
            } else if (turn === 4) {
              // Use the revision the model actually read, rather than the newer
              // footer already advanced by turn_end/request_boundary saves.
              const ref = lastArchiveRef(body),
                archived = local!.store.get<{ text: string }>('tool-payload', ref, owner)!;
              const raw = JSON.parse(archived.text),
                read = JSON.parse(raw.result.content[0].text);
              lastReadRevision = read.revision;
              assert(
                read.revision < revision,
                'real Pi automatic checkpoints advanced the counter',
              );
              assert(
                textOf(body.messages.findLast((m) => m.role === 'tool')?.content).includes(
                  '"revision":' + read.revision,
                ),
                'the bounded memory result retains its read handle before the long page',
              );
              tools(response, 'child-memory-update', [
                [
                  'update_subagent_memory',
                  { expectedRevision: read.revision, state: semantic(facts.child, true) },
                ],
              ]);
            } else if (turn === 5) {
              assert(typeof lastReadRevision === 'number');
              tools(response, 'child-invalid-host-update', [
                [
                  'update_subagent_memory',
                  {
                    expectedRevision: revision,
                    state: {
                      ...semantic(facts.attack),
                      notes: facts.attack,
                      hostProgress: { tracker: { stopped: false, unchanged: -999 } },
                    },
                  },
                ],
                [
                  'update_subagent_memory',
                  { expectedRevision: lastReadRevision, state: semantic(facts.attack) },
                ],
              ]);
            } else if (turn === 6) {
              assert(all.includes('SUBAGENT_MEMORY_READ_REQUIRED'));
              assert(system.includes('可以继续当前任务'));
              tools(response, 'child-original-edit', [
                ['read_subagent_memory', { offset: 0 }],
                [
                  'edit_file',
                  {
                    path: targetPath,
                    oldText: 'original-private-one',
                    newText: 'original-private-two',
                  },
                ],
              ]);
            } else if (turn === 7)
              tools(response, 'child-original-latest-source-read', [
                ['read_file', { path: targetPath, offset: 0, limit: 4000 }],
              ]);
            else if (turn === 8) {
              held = true;
              response.once('close', () => {
                heldClosed = true;
              });
              await new Promise<void>((resolve) => {
                if (response.destroyed) resolve();
                else response.once('close', resolve);
              });
            } else assert.fail('unexpected pre-shutdown child model request');
            return;
          }
          resumedRequests.push(body);
          const turn = resumedRequests.length;
          if (turn === 1) {
            assert(all.includes(facts.child));
            assert(all.includes('fixture-original-job-ref'));
            assert(
              all.includes('original-private-one'),
              'original tool history remains present in actual resumed wire',
            );
            assert(
              body.messages.some(
                (m) => m.role === 'tool' && textOf(m.content).includes('original-private-two'),
              ),
              'the latest actual file page remains exact; the prior source SHA stays archival',
            );
            assert(system.includes('<subagent_memory untrusted="true" data_only="true">'));
            assert(
              system.includes(observedJobId),
              'host media handles survive actual SDK process recovery',
            );
            tools(response, 'child-resumed-edit', [
              [
                'edit_file',
                {
                  path: targetPath,
                  oldText: 'original-private-two',
                  newText: 'resumed-private-three',
                },
              ],
            ]);
          } else if (turn === 2)
            tools(response, 'child-resumed-read', [
              ['read_file', { path: targetPath, offset: 0, limit: 4000 }],
            ]);
          else if (turn === 3) {
            assert(all.includes('resumed-private-three'));
            text(
              response,
              'Resumed the original private module and kept the original job reference. Not merged or Main-verified.',
            );
          } else assert.fail('unexpected resumed child model request');
          return;
        }
        mainRequests.push(body);
        assert(names(body).includes('invoke_capability'));
        for (const tool of ['plan_subagents', 'read_subagent_memory', 'resume_subagent'])
          assert(!names(body).includes(tool), 'Main uses the scoped skill invocation for ' + tool);
        if (phase === 'initial') {
          const turn = ++mainInitial;
          if (turn === 1)
            tools(response, 'main-plan', [
              [
                'plan_subagents',
                {
                  objective:
                    'Implement two independent private TypeScript modules with durable child memory.',
                  milestones: ['Private delivery only; Main integrates and accepts later.'],
                  roles: [
                    {
                      id: 'worker',
                      name: 'Implementation',
                      kind: 'implementer',
                      capabilities: ['project', 'image'],
                      writePaths: ['worker/'],
                    },
                    {
                      id: 'sibling',
                      name: 'Other private module',
                      kind: 'implementer',
                      capabilities: ['project'],
                      writePaths: ['sibling/'],
                    },
                  ],
                },
              ],
            ]);
          else if (turn === 2)
            tools(
              response,
              'main-delegates',
              ['worker', 'sibling'].map((roleId) => [
                'delegate_subagent',
                {
                  roleId,
                  objective:
                    roleId === 'worker'
                      ? 'SAME_CHILD_OBJECTIVE_KEEP_ORIGINAL_MODULE'
                      : 'Separate private sibling module.',
                  acceptance: 'No acceptance before Main checks current files.',
                  writePaths: [roleId + '/'],
                  checkpointEveryTurns: 4,
                },
              ]),
            );
          else if (turn === 3) {
            await until(
              () =>
                !!local &&
                local.collaboration
                  .tasks(owner, session.id)
                  .some((task) => task.role.id === 'sibling' && task.status === 'reported'),
              'sibling must save actual private memory',
            );
            const tasks = local!.collaboration.tasks(owner, session.id);
            targetId = tasks.find((task) => task.role.id === 'worker')!.id;
            siblingId = tasks.find((task) => task.role.id === 'sibling')!.id;
            tools(response, 'main-read-sibling', [
              ['read_subagent_memory', { taskId: siblingId, offset: 0 }],
            ]);
          } else if (turn === 4) {
            tools(response, 'main-read-sibling-original-page', [
              ['read_tool_result', { ref: lastArchiveRef(body), query: facts.sibling, limit: 900 }],
            ]);
          } else if (turn === 5) {
            assert(
              JSON.stringify(body.messages).includes(facts.sibling),
              'Main really read the sibling memory; child isolation is meaningful',
            );
            text(
              response,
              'Independent tasks remain private. No merge, playtest or completion claim.',
            );
          } else assert.fail('unexpected initial Main request');
        } else {
          const turn = ++mainResumed;
          if (turn === 1)
            tools(response, 'main-read-original-memory', [
              ['read_subagent_memory', { taskId: targetId, offset: 0 }],
            ]);
          else if (turn === 2) {
            tools(response, 'main-read-child-original-page', [
              ['read_tool_result', { ref: lastArchiveRef(body), query: facts.child, limit: 900 }],
            ]);
          } else if (turn === 3) {
            assert(JSON.stringify(body.messages).includes(facts.child));
            tools(response, 'main-resume-same-task', [['resume_subagent', { taskId: targetId }]]);
          } else if (turn === 4) {
            const reply = body.messages.find((message) => message.tool_call_id === 'main-resume-same-task-0');
            assert.ok(reply);
            assert.match(textOf(reply.content), /执行中|running|queued|恢复/);
            tools(response, 'main-wait-original-task', [
              ['get_subagent_result', { taskId: targetId, waitSeconds: 25 }],
            ]);
          } else if (turn === 5) {
            assert(JSON.stringify(body.messages).includes('reported'));
            text(
              response,
              'The same child resumed and reported private changes. Main merge and acceptance remain pending.',
            );
          } else assert.fail('unexpected resumed Main request');
        }
      } catch (error) {
        if (response.destroyed) return;
        errors.push(error instanceof Error ? error.stack || error.message : String(error));
        if (!response.headersSent) response.writeHead(500, { 'content-type': 'application/json' });
        response.end(
          JSON.stringify({ error: 'Explicit local memory fixture rejected the protocol' }),
        );
      }
    });
    await new Promise<void>((resolve) => upstream.listen(0, '127.0.0.1', resolve));
    const api = await createApi({
      dataDir: dir,
      demo: true,
      arkKey: 'unbilled-child-memory-fixture',
      arkBase: `http://127.0.0.1:${(upstream.address() as { port: number }).port}`,
    });
    api.app.addHook('onRequest', async (req) => {
      if (req.method === 'POST' && req.url === '/api/generations') mediaCreates++;
    });
    await api.app.listen({ host: '127.0.0.1', port: 0 });
    const apiUrl = `http://127.0.0.1:${(api.app.server.address() as { port: number }).port}`;
    try {
      local = await createLocalAgent({ dataDir: dir, apiUrl, tickMs: 50 });
      const login = (
        await api.app.inject({ method: 'POST', url: '/api/auth/demo', payload: {} })
      ).json();
      owner = login.user.id;
      const headers = { authorization: 'Bearer ' + login.token };
      for (const id of ['writer', 'collaboration', 'image-generation']) {
        const configured = await api.app.inject({
          method: 'PATCH',
          url: `/api/plugins/${id}`,
          headers,
          payload: { installed: true, enabled: true },
        });
        assert.equal(configured.statusCode, 200, configured.body);
      }
      await local.app.inject({ method: 'GET', url: '/local/bootstrap', headers });
      project = (
        await local.app.inject({
          method: 'POST',
          url: '/local/projects',
          headers,
          payload: {
            name: 'Private memory actual Pi fixture',
            engine: 'Web',
            expertTeamId: 'game-canvas-2d',
            description: '',
          },
        })
      ).json<Project>();
      session = (
        await local.app.inject({
          method: 'POST',
          url: '/local/sessions',
          headers,
          payload: { projectId: project.id },
        })
      ).json<SessionView>();
      const started = await local.app.inject({
        method: 'POST',
        url: `/local/sessions/${session.id}/runs`,
        headers,
        payload: {
          mode: 'ark',
          prompt: `用 Sub-Agent 协作实现两个独立的 TypeScript 模块，维护各自记忆。主 Agent 保留入口；${facts.main}`,
        },
      });
      assert.equal(started.statusCode, 200, started.body);
      const initialMain = started.json<Run>();
      await until(
        () => held && local!.store.get<Run>('run', initialMain.id, owner)?.status === 'completed',
        'initial Pi children must reach saved request boundary while Main finishes',
      );
      const original = local.collaboration.get(owner, project.id, targetId);
      assert.equal(original.status, 'running', original.summary);
      assert.equal(original.agentId, original.id);
      assert.equal(original.turns, 7);
      assert.equal(
        original.maxTurns,
        4,
        'checkpoint interval does not stop a progressing child at turn four',
      );
      assert(original.runtimeAttempt && original.memory);
      const originalAttempt = original.runtimeAttempt.id,
        root = join(dir, 'collaboration', owner, targetId, 'project');
      assert.equal(await readFile(join(root, targetPath), 'utf8'), continuedContent);
      await assert.rejects(
        readFile(join(project.root, targetPath)),
        'private work is never silently merged',
      );
      const memoryBefore = local.collaboration.memories.restore(
        bindSubagentMemory(owner, original, { actorId: original.agentId }),
      );
      assert.deepEqual(memoryBefore.state.facts, semantic(facts.child, true).facts);
      assert(!JSON.stringify(memoryBefore.state).includes(facts.attack));
      assert.equal(
        memoryBefore.state.hostProgress?.tracker &&
          (memoryBefore.state.hostProgress.tracker as { version: number }).version,
        1,
      );
      const oldDetails = local.store
        .list<ToolDetail>('tool-detail', owner)
        .filter((d) => d.projectId === targetId && d.runId === originalAttempt);
      assert.equal(oldDetails.length, 10);
      assert.equal(
        oldDetails.filter((d) => d.isError).length,
        2,
        'only the forbidden hostProgress write and stale semantic draft fail',
      );
      const forbidden = oldDetails.find((d) =>
        d.toolCallId.startsWith('child-invalid-host-update'),
      )!;
      assert(forbidden.isError);
      const stale = oldDetails.find((d) => d.toolCallId === 'child-invalid-host-update-1')!;
      assert(stale.isError && stale.summary.includes('SUBAGENT_MEMORY_READ_REQUIRED'));
      const oldArchives = oldDetails.map((detail) => ({
        detail,
        payload: local!.store.get('tool-payload', detail.id, owner),
      }));
      const oldHash = digest(oldArchives);
      await local.app.close();
      local = undefined;
      await until(
        () => heldClosed,
        'closing the old local service must abort its held model transport',
      );
      phase = 'resumed';
      local = await createLocalAgent({ dataDir: dir, apiUrl, tickMs: 50 });
      const interrupted = local.collaboration.get(owner, project.id, targetId);
      assert.equal(interrupted.status, 'interrupted');
      assert.equal(interrupted.turns, 7);
      assert.equal(
        local.collaboration.verifiedCancellation(owner, project.id, targetId)?.code,
        'SERVICE_SHUTDOWN',
      );
      assert.equal(
        resumedRequests.length,
        0,
        'restart itself does not replay the child model/tools',
      );
      const resumed = await local.app.inject({
        method: 'POST',
        url: `/local/sessions/${session.id}/runs`,
        headers,
        payload: {
          mode: 'ark',
          prompt: `用 Sub-Agent 协作接续原 taskId=${targetId}；先读取独立记忆，再恢复同一子目标，不要重新委派或重放未知任务。`,
        },
      });
      assert.equal(resumed.statusCode, 200, resumed.body);
      const newMain = resumed.json<Run>();
      await until(
        () =>
          local!.store.get<Run>('run', newMain.id, owner)?.status === 'completed' &&
          local!.collaboration.get(owner, project.id, targetId).status === 'reported',
        'same child must actually edit/read/report after its explicit resume',
      );
      const current = local.collaboration.get(owner, project.id, targetId);
      assert.equal(current.id, original.id);
      assert.equal(current.agentId, original.agentId);
      assert.equal(current.parentRunId, original.parentRunId);
      assert.equal(current.activeParentRunId, newMain.id);
      assert.equal(current.runtimeAttempt!.number, 2);
      assert.notEqual(current.runtimeAttempt!.id, originalAttempt);
      assert.equal(current.runtimeAttempt!.previousAttemptId, originalAttempt);
      assert(current.turns > 7, 'resumed turn debt is cumulative');
      assert.equal(resumedRequests.length, 3);
      assert.equal(siblingRequests.length, 3, 'a sibling is not accidentally resumed');
      assert.equal(await readFile(join(root, targetPath), 'utf8'), finalContent);
      await assert.rejects(readFile(join(project.root, targetPath)));
      const afterArchives = oldDetails.map((detail) => ({
        detail: local!.store.get('tool-detail', detail.id, owner),
        payload: local!.store.get('tool-payload', detail.id, owner),
      }));
      assert.equal(
        digest(afterArchives),
        oldHash,
        'original raw tool receipts survive the new attempt unchanged',
      );
      const newDetails = local.store
        .list<ToolDetail>('tool-detail', owner)
        .filter((d) => d.projectId === targetId && d.runId === current.runtimeAttempt!.id);
      assert.deepEqual(
        newDetails.map((d) => d.name),
        ['edit_file', 'read_file'],
      );
      assert(newDetails.every((d) => d.toolCallId.startsWith('child-resumed-') && !d.isError));
      assert.equal(
        local.collaboration.tasks(owner, session.id).length,
        2,
        'resume never replaces or redelegates the original task',
      );
      const finalMemory = local.collaboration.memories.restore(
        bindSubagentMemory(owner, current, { actorId: current.agentId }),
      );
      assert.deepEqual(finalMemory.state.externalTasks, semantic(facts.child, true).externalTasks);
      assert(finalMemory.workingSet.text.includes(facts.child));
      assert(!finalMemory.workingSet.text.includes(facts.sibling));
      assert(!finalMemory.workingSet.text.includes(facts.attack));
      const firstResumeRevision = memoryRevision(resumedRequests[0]);
      assert(
        firstResumeRevision > original.memory.revision,
        'a fresh footer is generated after host revalidation/request-boundary persistence',
      );
      assert.deepEqual(errors, []);
      assert.equal(
        mediaCreates,
        0,
        'media memory recovery never creates or resubmits a generation',
      );
    } finally {
      await local?.app.close();
      upstream.closeAllConnections();
      await api.app.close();
      await new Promise<void>((resolve) => upstream.close(() => resolve()));
      await rm(dir, { recursive: true, force: true });
    }
  },
);
