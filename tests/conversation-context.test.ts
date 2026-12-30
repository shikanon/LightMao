import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createServer } from 'node:http';
import { randomUUID, createHash } from 'node:crypto';
import { setTimeout as delay } from 'node:timers/promises';
import { createApi } from '../apps/api/server.ts';
import { createLocalAgent } from '../apps/agent/server.ts';
import type { Session, Run } from '../packages/shared/types.ts';
import { seedConversation } from './fixtures/conversation.ts';
import { Type } from 'typebox';
import { ConversationContext, CONTEXT_POLICY, contextSegments } from '../apps/agent/conversation-context.ts';
import { SessionService } from '../apps/agent/sessions.ts';
import type { AgentMessage } from '@earendil-works/pi-agent-core';

type Body = {
  messages: {
    role: string;
    content: string | { type: string; text?: string }[];
    tool_calls?: unknown[];
  }[];
  tools?: { function: { name: string } }[];
  max_tokens?: number;
  reasoning_effort?: string;
  response_format?: { type: string };
  thinking?: { type: string };
  temperature?: number;
};
const digest = (v: unknown) => createHash('sha256').update(JSON.stringify(v)).digest('hex');
const text = (message: Body['messages'][number]) =>
  typeof message.content === 'string'
    ? message.content
    : message.content
        ?.filter((v) => v.type === 'text')
        .map((v) => v.text || '')
        .join('\n') || '';
async function fixture() {
  const directory = await mkdtemp(join(tmpdir(), 'lm-conversation-'));
  const requests: Body[] = [];
  let summaryMode:
    | 'normal'
    | 'invalid'
    | 'forged'
    | 'wide'
    | 'overlong'
    | 'hold'
    | 'error'
    | 'length'
    | 'disconnect'
    | 'tool'
    | 'handles'
    | 'budget19'
    | 'lineage' = 'normal';
  const marker = 'PRIVATE_HISTORY_' + randomUUID();
  const upstream = createServer(async (req, res) => {
    const chunks: Buffer[] = [];
    for await (const chunk of req) chunks.push(Buffer.from(chunk));
    const body: Body = JSON.parse(Buffer.concat(chunks).toString());
    requests.push(body);
    const summary = body.messages.some((m) => text(m).includes('LIGHTMAO_SUMMARY_V1'));
    if (summary && summaryMode === 'error') {
      res.writeHead(500, { 'content-type': 'application/json', 'retry-after': '0' });
      res.end('{"error":"protocol failure"}');
      return;
    }
    res.writeHead(200, { 'content-type': 'text/event-stream' });
    const frame = (delta: unknown, finish: string | null = null) =>
      `data: ${JSON.stringify({ id: 'context-fixture', object: 'chat.completion.chunk', choices: [{ index: 0, delta, finish_reason: finish }] })}\n\n`;
    let content = 'LONG_CONTEXT_VERIFIED';
    if (summary) {
      if (summaryMode === 'tool') {
        res.write(
          frame({
            role: 'assistant',
            tool_calls: [
              {
                index: 0,
                id: 'unauthorized-summary-tool',
                type: 'function',
                function: {
                  name: 'write_file',
                  arguments: '{"path":"should-not-exist.txt","content":"no authorization"}',
                },
              },
            ],
          }),
        );
        res.write(frame({}, 'tool_calls'));
        res.end('data: [DONE]\n\n');
        return;
      }
      if (summaryMode === 'length') {
        res.write(
          frame({ role: 'assistant', reasoning_content: 'HIDDEN_SUMMARY_REASONING_CANARY' }),
        );
        res.write(frame({}, 'length'));
        res.end(
          'data: {"choices":[],"usage":{"prompt_tokens":1000,"completion_tokens":4096,"completion_tokens_details":{"reasoning_tokens":4096},"total_tokens":5096}}\n\ndata: [DONE]\n\n',
        );
        return;
      }
      if (summaryMode === 'disconnect') {
        res.write(frame({ role: 'assistant', content: '{"items":' }));
        setTimeout(() => res.destroy(), 20).unref();
        return;
      }
      if (summaryMode === 'hold') {
        res.write(frame({ role: 'assistant', content: '{"items":' }));
        return;
      }
      const input = JSON.parse(text(body.messages.filter((m) => m.role === 'user').at(-1)!));
      const user = input.sourceParts.find((v: { role: string }) => v.role === 'user');
      const items = input.previous?.length
        ? input.previous.map(
            ({ kind, text, sourceIds }: { kind: string; text: string; sourceIds: string[] }) => ({
              kind,
              text,
              sourceIds,
            }),
          )
        : [
            {
              kind: 'constraint',
              text: user?.text.includes(marker) ? marker + ' 不修改原始工程。' : '保留用户约束。',
              sourceIds: [user?.messageId || input.sourceParts[0].messageId],
            },
          ];
      const uniqueParts = [
        ...new Map<string, { sourceRef: string }>(
          input.sourceParts.map((part: { messageId: string; sourceRef: string }) => [
            part.messageId,
            part,
          ]),
        ).values(),
      ];
      content =
        summaryMode === 'budget19'
          ? JSON.stringify({
              items: input.previous.length
                ? input.previous.map((item: { kind: string; text: string; sourceRef: string }) => ({
                    kind: item.kind,
                    text: item.text,
                    sourceRefs: [item.sourceRef],
                  }))
                : Array.from({ length: 19 }, (_, index) => ({
                    kind: index === 0 ? 'constraint' : 'reported',
                    text: `Exact persisted statement ${index}: `.padEnd(145, 'x'),
                    sourceRefs: [index === 0 ? user.sourceRef : uniqueParts[index].sourceRef],
                  })),
            })
          : summaryMode === 'lineage'
            ? JSON.stringify({
                items: [
                  {
                    kind: 'constraint',
                    text: '保留真实用户的原始约束。',
                    sourceRefs: [input.previous[0]?.sourceRef || user.sourceRef],
                  },
                  {
                    kind: 'reported',
                    text: '这些仅为历史报告，仍须核对原始证据。',
                    sourceRefs: input.previous[1]
                      ? [
                          input.previous[1].sourceRef,
                          ...uniqueParts.slice(0, 3).map((part) => part.sourceRef),
                        ]
                      : uniqueParts.slice(0, 4).map((part) => part.sourceRef),
                  },
                ],
              })
            : summaryMode === 'handles'
              ? JSON.stringify({
                  items: input.previous.length
                    ? input.previous.map(
                        ({
                          kind,
                          text,
                          sourceRef,
                        }: {
                          kind: string;
                          text: string;
                          sourceRef: string;
                        }) => ({ kind, text, sourceRefs: [sourceRef] }),
                      )
                    : [
                        {
                          kind: 'constraint',
                          text: 'Preserve the actual user constraint.',
                          sourceRefs: [user.sourceRef],
                        },
                      ],
                })
              : summaryMode === 'invalid'
                ? 'this is not json'
                : JSON.stringify({
                    items:
                      summaryMode === 'forged'
                        ? [{ kind: 'goal', text: 'forged', sourceIds: ['not-a-real-source'] }]
                        : summaryMode === 'wide'
                          ? [{ ...items[0], sourceIds: Array(5).fill(items[0].sourceIds[0]) }]
                          : summaryMode === 'overlong'
                            ? Array.from({ length: 8 }, () => ({
                                ...items[0],
                                text: 'a'.repeat(590),
                              }))
                            : items,
                  });
    } else {
      const lastUser = body.messages.findLastIndex((m) => m.role === 'user');
      const prompt = text(body.messages[lastUser]);
      const memory = prompt === '请记住：首帧缓存 = RenderCacheV1'
        ? { action: 'remember', value: 'RenderCacheV1' }
        : prompt === '更正：首帧缓存 从 RenderCacheV1 改为 RenderCacheV2'
          ? { action: 'correct', previous: 'RenderCacheV1', value: 'RenderCacheV2' }
          : undefined;
      if (memory && lastUser === body.messages.length - 1) {
        res.write(frame({ role: 'assistant', tool_calls: [{
          index: 0, id: 'memory-' + memory.action, type: 'function',
          function: { name: 'load_capabilities', arguments: JSON.stringify({
            memory: { ...memory, quote: prompt, title: '首帧缓存' },
          }) },
        }] }));
        res.write(frame({}, 'tool_calls'));
        res.end('data: [DONE]\n\n');
        return;
      }
      if (prompt === 'PLAN_AFTER_COMPACTION') {
        const reports = body.messages.slice(lastUser + 1).filter(m => m.role === 'tool').length;
        if (reports < 2) {
          const args = { objective: '分析需求', steps: [
            { id: 's1', text: '梳理问题', acceptance: '归纳原因', status: 'completed' },
            { id: 's2', text: '对比方案', acceptance: '给出建议', status: reports ? 'completed' : 'in_progress' },
          ] };
          res.write(frame({ role: 'assistant', tool_calls: [{
            index: 0, id: 'plan-' + reports, type: 'function',
            function: { name: 'update_plan', arguments: JSON.stringify(args) },
          }] }));
          res.write(frame({}, 'tool_calls'));
          res.end('data: [DONE]\n\n');
          return;
        }
      }
      if (prompt.startsWith('RECALL_PROJECT_MEMORY ')) {
        const result = body.messages.slice(lastUser + 1).find((message) => message.role === 'tool');
        if (!result) {
          res.write(frame({ role: 'assistant', tool_calls: [{
            index: 0, id: 'recall-project-note', type: 'function',
            function: { name: 'project_memory', arguments: JSON.stringify({
              query: prompt.slice('RECALL_PROJECT_MEMORY '.length),
            }) },
          }] }));
          res.write(frame({}, 'tool_calls'));
          res.end('data: [DONE]\n\n');
          return;
        }
        const id = text(result).match(/"id":"([a-z0-9_-]+)"/i)?.[1];
        content = id ? 'Recovered and cited [memory:' + id + ']' : 'No approved project memory';
      }
      if(prompt.startsWith('WRITE_PROJECT_NOTE ') && !body.messages.slice(lastUser+1).some(m=>m.role==='tool')){
        const notePath='memory/decisions/engine-migration.md';
        const [, ref, sessionId] = prompt.split(' ');
        const noteContent=[
          '---',
          'title: Engine migration fixture',
          'category: decisions',
          'status: draft',
          'source: ' + JSON.stringify({ kind: 'message', sessionId, ref, quote: 'PINNED ENGINE 441' }),
          '---',
          '',
          'Recheck the version on migration.',
          '',
        ].join('\n');
        res.write(frame({role:'assistant',tool_calls:[{index:0,id:'note-observation',type:'function',
          function:{name:'write_file',arguments:JSON.stringify({path:notePath,content:noteContent})}}]}));
        res.write(frame({},'tool_calls'));res.end('data: [DONE]\n\n');return;
      }
      if (
        prompt.includes('RECALL_HISTORY') &&
        !body.messages.slice(lastUser + 1).some((m) => m.role === 'tool')
      ) {
        res.write(
          frame({
            role: 'assistant',
            tool_calls: [
              {
                index: 0,
                id: 'read-history',
                type: 'function',
                function: {
                  name: 'read_session_history',
                  arguments: JSON.stringify({ query: marker }),
                },
              },
            ],
          }),
        );
        res.write(frame({}, 'tool_calls'));
        res.end('data: [DONE]\n\n');
        return;
      }
      if (
        prompt.includes('RECALL_MESSAGE') &&
        !body.messages.slice(lastUser + 1).some((m) => m.role === 'tool')
      ) {
        res.write(
          frame({
            role: 'assistant',
            tool_calls: [
              {
                index: 0,
                id: 'read-history-body',
                type: 'function',
                function: {
                  name: 'read_session_history',
                  arguments: JSON.stringify({ messageId: prompt.split(' ').at(-1), limit: 4000 }),
                },
              },
            ],
          }),
        );
        res.write(frame({}, 'tool_calls'));
        res.end('data: [DONE]\n\n');
        return;
      }
    }
    res.write(frame({ role: 'assistant', content }));
    res.write(frame({}, 'stop'));
    res.end(
      'data: {"choices":[],"usage":{"prompt_tokens":1000,"completion_tokens":40,"total_tokens":1040}}\n\ndata: [DONE]\n\n',
    );
  });
  await new Promise<void>((done) => upstream.listen(0, '127.0.0.1', done));
  const api = await createApi({
    dataDir: directory,
    demo: true,
    arkKey: 'context-protocol-key',
    maxOutputTokens: 8192,
    arkBase: `http://127.0.0.1:${(upstream.address() as { port: number }).port}`,
  });
  await api.app.listen({ host: '127.0.0.1', port: 0 });
  const apiUrl = `http://127.0.0.1:${(api.app.server.address() as { port: number }).port}`;
  let local = await createLocalAgent({ seedExampleForTests: true, dataDir: directory, apiUrl, tickMs: 3600000 });
  const login = (
    await api.app.inject({ method: 'POST', url: '/api/auth/demo', payload: {} })
  ).json();
  const owner = login.user.id,
    token = login.token;
  const headers = { authorization: 'Bearer ' + token };
  const call = (url: string, payload?: unknown, method?: 'POST' | 'PATCH') =>
    local.app.inject({
      url,
      method: method || (payload ? 'POST' : 'GET'),
      headers,
      ...(payload ? { payload } : {}),
    });
  const good = async (url: string, payload?: unknown, method?: 'POST' | 'PATCH') => {
    const r = await call(url, payload, method);
    assert(r.statusCode < 300, r.body);
    return r.json();
  };
  const project = (await good('/local/bootstrap')).projects[0];
  const create = async () => good('/local/sessions', { projectId: project.id });
  const wait = async (id: string, timeoutMs = 15000) => {
    const deadline = Date.now() + timeoutMs;
    while (Date.now() < deadline) {
      const run: Run = await good('/local/runs/' + id);
      if (run.status !== 'running') return run;
      await delay(10);
    }
    throw Error('Context run did not settle');
  };
  const send = async (id: string, prompt: string) => {
    const run = await good('/local/sessions/' + id + '/runs', { prompt, mode: 'ark' });
    return wait(run.id);
  };
  const summaries = () =>
    requests.filter((b) => b.messages.some((m) => text(m).includes('LIGHTMAO_SUMMARY_V1')));
  return {
    directory,
    api,
    owner,
    marker,
    requests,
    create,
    good,
    call,
    send,
    wait,
    summaries,
    context(
      sessionId: string,
      runId: string = randomUUID(),
      continuous = false,
      signal = new AbortController().signal,
    ) {
      const session = local.store.get<Session>('session', sessionId, owner)!;
      const context = new ConversationContext({
        store: local.store,
        sessions: new SessionService({
          store: local.store,
          key: Buffer.alloc(32, 1),
          normalize: (messages) => messages,
          checkRef: () => {},
        }),
        scope: { ownerId: owner, projectId: session.projectId, sessionId, runId },
        apiUrl,
        token,
        mode: 'ark',
        continuous,
        signal,
        report: () => {},
      });
      const messages: AgentMessage[] = [
        {
          role: 'system',
          content: 'History fixture; preserve the original conversation.',
          timestamp: Date.now(),
        },
        ...(session.transcript as AgentMessage[]),
        {
          role: 'user',
          content: '明确继续检查历史。',
          timestamp: Date.now(),
          lightmaoRunId: runId,
        } as AgentMessage,
      ];
      return { context, messages, runId };
    },
    get local() {
      return local;
    },
    mode(value: typeof summaryMode) {
      summaryMode = value;
    },
    async budget(n: number) {
      const r = await api.app.inject({
        url: '/api/admin/model',
        method: 'PATCH',
        headers,
        payload: { contextWindowTokens: n, maxOutputTokens: Math.min(8192, Math.floor(n / 4)) },
      });
      assert.equal(r.statusCode, 200, r.body);
    },
    async restart() {
      await local.app.close();
      local = await createLocalAgent({ dataDir: directory, apiUrl, tickMs: 3600000 });
    },
    async close() {
      await local.app.close();
      await api.app.close();
      upstream.closeAllConnections();
      await new Promise<void>((done) => upstream.close(() => done()));
      await rm(directory, { recursive: true, force: true });
    },
  };
}

test('Main writes a sourced draft; review controls the next real session request, and summary disputes do not rewrite archives',async()=>{
  const f=await fixture();
  try{
    const s=await f.create();await f.send(s.id,'PINNED ENGINE 441');
    const msg=f.local.store.get<Session>('session',s.id,f.owner)!.messages.find(m=>m.text==='PINNED ENGINE 441')!;
    const writePrompt = 'WRITE_PROJECT_NOTE ' + msg.id + ' ' + s.id;
    const noted=await f.send(s.id,writePrompt);
    assert.equal(noted.status,'completed',noted.error);
    const base=`/local/projects/${s.projectId}/memory`, [n]=await f.good(base);
    assert.equal(n.status,'candidate');
    assert.equal(n.source.ref, msg.id);
    const approved = await f.good(`${base}/${n.id}/review`,{status:'approved',revision:n.revision,reason:'verified source'});
    const fresh=await f.create();assert.equal((await f.send(fresh.id,'inspect current project')).status,'completed');
    assert.ok(f.requests.at(-1)!.messages.some(m=>text(m).includes('Engine migration fixture')));
    assert.ok(!f.requests.at(-1)!.messages.some(m=>text(m).includes('PINNED ENGINE 441')));
    const locked = await f.good(`${base}/${n.id}/lock`, { locked: true, revision: approved.revision });
    assert.equal((await f.send(s.id, writePrompt)).toolErrorCount, 1);
    assert.equal((await f.good(`${base}/${n.id}`)).revision, locked.revision);
    await f.good(`${base}/${n.id}/review`,{status:'retired',revision:locked.revision,reason:'obsolete'});
    const next=await f.create();await f.send(next.id,'inspect current project');
    assert.ok(!f.requests.at(-1)!.messages.some(m=>text(m).includes('Engine migration fixture')));
    await f.budget(32768);const long=await f.create();seedConversation(f.local.store,f.owner,long.id,8,1800,f.marker);
    const r=await f.send(long.id,'check original history');assert.ok(r.historyContext?.summaryRef,r.error);
    const ref=r.historyContext.summaryRef, archive=digest(f.local.store.get('conversation-memory',ref,f.owner));
    const path=`/local/sessions/${long.id}/context/${ref}`;
    await f.good(path+'/dispute',{item:0,reason:'COUNTEREXAMPLE_472'});
    assert.equal((await f.good(path)).items[0].disputedReason,'COUNTEREXAMPLE_472');
    const [disputeDraft] = await f.good(base + '?scope=review&query=' + encodeURIComponent('历史摘要异议'));
    assert.equal(disputeDraft.status, 'candidate');
    assert.equal(disputeDraft.source.kind, 'message');
    assert.match(disputeDraft.text, /COUNTEREXAMPLE_472/);
    assert.ok(disputeDraft.source.range.end > disputeDraft.source.range.start);
    await f.send(long.id,'continue reviewing the result');
    assert.ok(f.requests.at(-1)!.messages.some(m=>text(m).includes('COUNTEREXAMPLE_472')));
    assert.equal(digest(f.local.store.get('conversation-memory',ref,f.owner)),archive);
  }finally{await f.close();}
});

test('a user declaration and correction reach the next session without review, and undo restores the earlier citation', async () => {
  const f = await fixture();
  try {
    const original = await f.create();
    const base = `/local/projects/${original.projectId}/memory`;
    const declaration = '请记住：首帧缓存 = RenderCacheV1';
    const first = await f.send(original.id, declaration);
    assert.equal(first.status, 'completed', first.error);
    const [prior] = await f.good(base + '?scope=effective');
    assert.equal(prior.status, 'approved');
    assert.equal(prior.source.quote, declaration);

    const correction = '更正：首帧缓存 从 RenderCacheV1 改为 RenderCacheV2';
    const corrected = await f.send(original.id, correction);
    assert.equal(corrected.status, 'completed', corrected.error);
    const effective = await f.good(base + '?scope=effective');
    assert.equal(effective.length, 1);
    const [note] = effective;
    assert.equal(note.title, '首帧缓存');
    assert.equal(note.source.quote, correction);
    assert.equal(note.source.sha256, createHash('sha256').update(correction).digest('hex'));
    assert.deepEqual(note.supersedesIds, [prior.id]);
    assert.equal((await f.good(`${base}/${prior.id}`)).status, 'superseded');

    async function checkFreshSession(id: string, value: string, supersededId: string) {
      const session = await f.create();
      const response = await f.send(session.id, 'RECALL_PROJECT_MEMORY 首帧缓存');
      assert.equal(response.status, 'completed', response.error);
      assert.equal(response.text, 'Recovered and cited [memory:' + id + ']');
      const tool = f.requests.at(-1)!.messages.findLast(message => message.role === 'tool');
      assert.ok(tool);
      const receipt = text(tool);
      assert.deepEqual(Array.from(receipt.matchAll(/"id":"([^"]+)"/g), m => m[1]), [id]);
      assert.ok(receipt.includes('"text":"首帧缓存：' + value + '"'));
      assert.ok(!receipt.includes(supersededId));
    }
    await checkFreshSession(note.id, 'RenderCacheV2', prior.id);
    await f.good(`${base}/${note.id}/undo-replacement`, { revision: note.revision });
    await checkFreshSession(prior.id, 'RenderCacheV1', note.id);
    const metrics = await f.good(base + '/metrics');
    assert.deepEqual(metrics.intake, [{ trigger: 'user-correction', triggered: 2, written: 2, unavailable: 0, approved: 2 }]);
    assert.equal(metrics.usage.recalled, 2);
    assert.equal(metrics.usage.cited, 2);
  } finally {
    await f.close();
  }
});

test('actual Pi summarizes long conversation separately, preserves raw checkpoints, scopes recall and reuses memory after restart and fork', async () => {
  const f = await fixture();
  try {
    await f.budget(32768);
    const session = await f.create();
    const seeded = seedConversation(f.local.store, f.owner, session.id, 8, 1800, f.marker);
    const before = f.local.store.get<Session>('session', session.id, f.owner)!;
    const snapshots = f.local.store.list('session-checkpoint', f.owner).map(digest);
    const raw = digest(before);
    const result = await f.send(
      session.id,
      'CURRENT_REQUEST_KEEP_EXACT 检查历史目标后继续，不写文件。',
    );
    assert.equal(result.status, 'completed', result.error);
    assert(f.summaries().length >= 1 && f.summaries().length <= 4);
    assert(result.historyContext?.summaryRef);
    const main = f.requests
      .filter((b) => !b.messages.some((m) => text(m).includes('LIGHTMAO_SUMMARY_V1')))
      .at(-1)!;
    assert.equal(
      main.max_tokens,
      8192,
      'Summary output policy must not alter the main Agent budget',
    );
    assert.equal(main.response_format, undefined);
    assert.equal(main.reasoning_effort, 'high');
    assert(main.messages.length < 15);
    assert(JSON.stringify(main).includes('CURRENT_REQUEST_KEEP_EXACT'));
    assert(JSON.stringify(main).includes(f.marker));
    assert(!JSON.stringify(main).includes(seeded[3].reply.text));
    assert(
      f.summaries().every((b) => !b.tools?.length),
      'Summary worker never receives tools',
    );
    for (const body of f.summaries()) {
      assert.equal(body.reasoning_effort, 'none');
      assert.deepEqual(body.thinking, { type: 'disabled' });
      assert.deepEqual(body.response_format, { type: 'json_object' });
      assert.equal(body.max_tokens, CONTEXT_POLICY.output);
      assert.equal(body.temperature, 0);
    }
    const attempts = f.local.store.list<{ state: string; text: string }>(
      'conversation-attempt',
      f.owner,
    );
    assert(attempts.length > 0 && attempts.every((v) => v.state === 'validated' && v.text));
    const saved = f.local.store.get<Session>('session', session.id, f.owner)!;
    assert.deepEqual(saved.messages.slice(0, before.messages.length), before.messages);
    assert(JSON.stringify(saved.transcript).includes(seeded[3].reply.text));
    assert(!JSON.stringify(saved.transcript).includes('conversation-memory-v1'));
    assert.equal(
      f.local.store
        .list('session-checkpoint', f.owner)
        .slice(0, snapshots.length)
        .map(digest)
        .join(),
      snapshots.join(),
    );
    assert.equal(digest(before), raw);
    const summaryCount = f.summaries().length;
    const verifiedMemory = digest(
      f.local.store.get('conversation-memory', result.historyContext!.summaryRef!, f.owner),
    );
    const recalled = await f.send(session.id, 'RECALL_HISTORY');
    assert.equal(recalled.status, 'completed', recalled.error);
    assert.equal(recalled.toolCount, 1);
    assert.equal(f.summaries().length, summaryCount);
    const read = await f.send(session.id, 'RECALL_MESSAGE ' + seeded[0].user.id);
    assert.equal(read.status, 'completed', read.error);
    const last = f.requests.at(-1)!;
    assert(last.messages.some((m) => m.role === 'tool' && text(m).includes(seeded[0].user.text)));
    await f.restart();
    assert.equal((await f.send(session.id, '继续检查已有结论')).status, 'completed');
    // New raw tail may cross the conservative wire-byte threshold. Advancing
    // the verified frontier is valid; the previously committed memory is reused
    // as immutable input and must remain byte-identical after reopening.
    assert(f.summaries().length >= summaryCount);
    assert.equal(
      digest(f.local.store.get('conversation-memory', result.historyContext!.summaryRef!, f.owner)),
      verifiedMemory,
    );
    const branch = await f.good('/local/sessions/' + session.id + '/fork', {
      messageId: seeded[0].reply.id,
      requestId: randomUUID(),
    });
    assert.equal(
      (await f.call(`/local/sessions/${branch.id}/context/${result.historyContext!.summaryRef}`))
        .statusCode,
      404,
    );
    assert.equal(
      (await f.call(`/local/sessions/${branch.id}/history?messageId=${seeded[7].user.id}`))
        .statusCode,
      404,
    );
    assert.equal(
      (await f.call(`/local/sessions/${branch.id}/history?runId=${seeded[7].runId}`)).statusCode,
      404,
    );
    assert.equal((await f.send(branch.id, 'EARLY_FORK_REQUEST')).status, 'completed');
    const branchRequest = JSON.stringify(f.requests.at(-1));
    assert(!branchRequest.includes(seeded[7].reply.text));
    assert(!branchRequest.includes('conversation-memory-v1'));
    // A checkpoint from a real Pi request begins with a system message. Pi's
    // constructor preserves it, so current policy must also be supplied as a
    // per-run section rather than relying only on initialState.systemPrompt.
    const realReply = saved.messages.find((m) => m.role === 'assistant' && m.runId === result.id)!;
    const realBranch = await f.good('/local/sessions/' + session.id + '/fork', {
      messageId: realReply.id,
      requestId: randomUUID(),
    });
    assert.equal((await f.send(realBranch.id, 'REAL_CHECKPOINT_BRANCH')).status, 'completed');
    const realPolicy = text(f.requests.at(-1)!.messages.find((m) => m.role === 'system')!);
    assert.match(realPolicy, /仅按用户要求写文件/);
    assert.match(realPolicy, /本会话为对话分支，共享当前项目文件/);
    const empty = await f.create();
    assert.equal(
      (await f.call(`/local/sessions/${empty.id}/history?messageId=${seeded[0].user.id}`))
        .statusCode,
      404,
    );
    const member = (
      await f.api.app.inject({
        method: 'POST',
        url: '/api/auth/register',
        payload: {
          name: 'Other owner',
          email: randomUUID() + '@example.test',
          password: 'Other-owner-fixture-2026',
        },
      })
    ).json();
    for (const url of [
      `/local/sessions/${session.id}/context/${result.historyContext!.summaryRef}`,
      `/local/sessions/${session.id}/history?messageId=${seeded[0].user.id}`,
      `/local/sessions/${session.id}/history?runId=${seeded[0].runId}`,
    ]) {
      const denied = await f.local.app.inject({
        url,
        headers: { authorization: 'Bearer ' + member.token },
      });
      assert.equal(denied.statusCode, 404);
      assert(!denied.body.includes(f.marker));
    }
    const checkpoint = await f.good(
      `/local/sessions/${session.id}/history?runId=${seeded[0].runId}&query=${encodeURIComponent(f.marker)}&limit=4000`,
    );
    assert(checkpoint.found && checkpoint.text.includes(f.marker));
  } finally {
    await f.close();
  }
});

test('large fixed tool descriptions defer tiny verified history updates only below the hard byte budget', async () => {
  const f = await fixture();
  try {
    await f.budget(32768);
    const session = await f.create();
    seedConversation(f.local.store, f.owner, session.id, 8, 1800, f.marker);
    const initial = await f.send(session.id, 'KEEP_TINY_TAIL 不写文件。');
    assert.equal(initial.status, 'completed', initial.error);
    const limit = initial.historyContext!.workingByteBudgetBytes!;
    const count = f.summaries().length;
    assert(count > 0);
    const { context, messages } = f.context(session.id);
    const model = { modelId: 'deepseek-v4-1-flash-261017', contextWindowTokens: 32768, maxOutputTokens: 8192 };
    const tools = [{ name: 'sample_tool', description: '', parameters: Type.Object({}) }];
    const baseline = await context.prepare(messages, model, { tools });
    const size = (m: AgentMessage[]) => contextSegments(m, tools).reduce((n, s) => n + s.bytes, 0);
    assert(JSON.stringify(baseline).includes('KEEP_TINY_TAIL'));

    tools[0].description = 'x'.repeat(limit - size(baseline));
    const exact = await context.prepare(messages, model, { tools });
    assert.equal(size(exact), limit);
    assert.equal(f.summaries().length, count);
    assert.deepEqual(exact, baseline);

    tools[0].description += 'x';
    const compacted = await context.prepare(messages, model, { tools });
    assert(size(compacted) <= limit);
    assert(f.summaries().length > count);
    assert(!JSON.stringify(compacted).includes('KEEP_TINY_TAIL'));
  } finally {
    await f.close();
  }
});

test('summary timeout aborts its actual Pi gateway request once and keeps new runs blocked until its unknown result is reconciled', async () => {
  const f = await fixture();
  try {
    await f.budget(32768);
    const session = await f.create();
    seedConversation(f.local.store, f.owner, session.id, 8, 1800, f.marker);
    const messages = f.local.store.get<Session>('session', session.id, f.owner)!.messages;
    const snapshots = f.local.store.list('session-checkpoint', f.owner).map(digest);
    f.mode('hold');
    const startedAt = Date.now();
    const run = await f.good('/local/sessions/' + session.id + '/runs', {
      mode: 'ark',
      prompt: 'TIMEOUT_SUMMARY_REQUEST',
    });
    const final = await f.wait(run.id, CONTEXT_POLICY.summaryTimeoutMs + 15000);
    assert.equal(final.status, 'failed');
    assert.match(final.error!, /历史整理超时/);
    assert(Date.now() - startedAt >= CONTEXT_POLICY.summaryTimeoutMs - 1000);
    assert.equal(f.requests.length, 1, 'A timed-out model request must not be retried');
    assert.deepEqual(
      f.local.store
        .get<Session>('session', session.id, f.owner)!
        .messages.slice(0, messages.length),
      messages,
    );
    assert.deepEqual(
      f.local.store.list('session-checkpoint', f.owner).slice(0, snapshots.length).map(digest),
      snapshots,
    );
    assert.equal(f.local.store.list('conversation-memory', f.owner).length, 0);
    const attempt = f.local.store
      .list<{ runId: string; outcome?: string }>('conversation-attempt', f.owner)
      .find((v) => v.runId === final.id)!;
    assert.equal(attempt.outcome, 'timeout');
    for (
      let i = 0;
      i < 200 && f.api.store.list<{ status: string }>('usage').some((v) => v.status === 'running');
      i++
    )
      await delay(10);
    assert(!f.api.store.list<{ status: string }>('usage').some((v) => v.status === 'running'));
    await f.restart();
    assert.equal(f.requests.length, 1, 'A restart must not replay the interrupted summary');
    f.mode('normal');
    const continued = await f.send(session.id, '明确继续整理历史');
    assert.equal(continued.status, 'failed');
    assert.match(continued.error!, /结果未知/);
    assert.equal(f.requests.length, 1, 'A new run cannot replay an unresolved paid request');
    assert.equal(f.local.store.list('conversation-memory', f.owner).length, 0);
  } finally {
    await f.close();
  }
});

test('a physical1M model compacts at the258k working budget, preserving raw history and the current request', async () => {
  const f = await fixture();
  try {
    await f.budget(1024000);
    f.mode('handles');
    const session = await f.create();
    seedConversation(f.local.store, f.owner, session.id, 8, 18000, f.marker);
    const original = f.local.store.get<Session>('session', session.id, f.owner)!;
    const prefix = digest(original.messages);
    const result = await f.send(session.id, 'CURRENT_REQUEST_AFTER_258K_COMPACTION');
    assert.equal(result.status, 'completed', result.error);
    assert(
      f.summaries().length > 0,
      'The1M advertised capacity must not defer working-set compaction',
    );
    assert.equal(result.historyContext!.budgetTokens, 258000);
    assert(result.historyContext!.retainedMessages <= 4, 'large rounds cannot use the extended tail');
    assert(result.historyContext!.estimatedTokens <= result.historyContext!.inputBudgetTokens!);
    assert.equal(
      digest(
        f.local.store
          .get<Session>('session', session.id, f.owner)!
          .messages.slice(0, original.messages.length),
      ),
      prefix,
      'Compaction changes the working projection, never the original transcript',
    );
    const finalBody = f.requests.at(-1)!;
    assert(
      finalBody.messages.some((message) =>
        text(message).includes('CURRENT_REQUEST_AFTER_258K_COMPACTION'),
      ),
    );
    assert(!finalBody.messages.some((message) => text(message).includes('LIGHTMAO_SUMMARY_V1')));
  } finally {
    await f.close();
  }
});

test('after compaction a repeated plain first step allows the second step to advance on the real gateway', async () => {
  const f = await fixture();
  try {
    await f.budget(1024000);
    f.mode('handles');
    const session = await f.create();
    seedConversation(f.local.store, f.owner, session.id, 8, 18000, f.marker);
    const result = await f.send(session.id, 'PLAN_AFTER_COMPACTION');
    assert.equal(result.status, 'completed', result.error);
    assert(f.summaries().length > 0 && result.historyContext?.summaryRef);
    assert.equal(result.toolCount, 2);
    assert.equal(result.toolErrorCount, 0);
    const system = text(f.requests.at(-1)!.messages.find(m => m.role === 'system')!);
    assert.match(system, /当前计划 r2/);
    assert.match(system, /"s1","reported","text"/);
    assert.match(system, /"s2","reported","text"/);
    assert(!system.includes('梳理问题'));
  } finally {
    await f.close();
  }
});

test('real gateway message bounds still compact, while182 small messages fit the258k working cap without a paid summary', async () => {
  const f = await fixture();
  try {
    const short = await f.create();
    assert.equal((await f.send(short.id, '简单检查')).status, 'completed');
    assert.equal(f.summaries().length, 0);
    await f.budget(1024000);
    const roomy = await f.create();
    seedConversation(f.local.store, f.owner, roomy.id, 90, 64, f.marker);
    const roomyBefore = f.local.store.get<Session>('session', roomy.id, f.owner)!.messages;
    const roomyResult = await f.send(roomy.id, 'KEEP_ALL_182_PROVIDER_MESSAGES');
    assert.equal(roomyResult.status, 'completed', roomyResult.error);
    assert.equal(
      f.summaries().length,
      0,
      'An arbitrary180-message heuristic cannot charge a small request within the working budget',
    );
    assert(roomyResult.historyContext!.messageCount > 180);
    assert.equal(roomyResult.historyContext!.budgetTokens, 258000);
    assert.equal(roomyResult.historyContext!.modelContextWindowTokens, 1024000);
    assert.equal(roomyResult.historyContext!.outputReserveTokens, 8192);
    assert.equal(roomyResult.historyContext!.inputBudgetTokens, 245712);
    assert.equal(roomyResult.historyContext!.requestReserveTokens, 4096);
    assert.match(JSON.stringify(f.requests.at(-1)), /KEEP_ALL_182_PROVIDER_MESSAGES/);
    assert.deepEqual(
      f.local.store
        .get<Session>('session', roomy.id, f.owner)!
        .messages.slice(0, roomyBefore.length),
      roomyBefore,
    );
    const sample = f.local.store
      .list<Session>('session', f.owner)
      .find((s) => s.messages.some((m) => m.sample && m.role === 'assistant'))!;
    assert(sample);
    const sampleReply = sample.messages.find((m) => m.sample && m.role === 'assistant')!;
    const sampleBranch = await f.good('/local/sessions/' + sample.id + '/fork', {
      messageId: sampleReply.id,
      requestId: randomUUID(),
    });
    const branched = await f.send(sampleBranch.id, 'SAMPLE_BRANCH_REQUEST');
    assert.equal(branched.status, 'completed', branched.error);
    const policy = text(f.requests.at(-1)!.messages.find((m) => m.role === 'system')!);
    assert.match(policy, /示例对话，仅供参考/);
    assert.match(policy, /仅按用户要求写文件/);
    assert.match(policy, /本会话为对话分支/);
    assert.equal(f.summaries().length, 0);
    const long = await f.create();
    seedConversation(f.local.store, f.owner, long.id, 155, 8, f.marker);
    const result = await f.send(long.id, 'COUNT_BOUNDARY_REQUEST');
    assert.equal(result.status, 'completed', result.error);
    assert(f.summaries().length > 0);
    assert(f.requests.at(-1)!.messages.length < 30);
    assert.equal(result.historyContext!.retainedMessages, 2 * CONTEXT_POLICY.maxRecentRounds);
    const tail = f.requests.at(-1)!.messages.map(text);
    for (let i = 155 - CONTEXT_POLICY.maxRecentRounds; i < 155; i++) {
      assert(tail.some(message => message.startsWith('历史请求 ' + i + ' ')));
      assert(tail.some(message => message.startsWith('历史答复 ' + i + '：')));
    }
    assert.equal(f.local.store.get<Session>('session', long.id, f.owner)!.messages.length, 312);
    const boundary = f.local.store
      .list<{ traceId: string; kind: string; payloadRef: string }>('trace-event', f.owner)
      .find((e) => e.traceId === result.id && e.kind === 'context.compacting')!;
    const reason = f.local.store.get<{ text: string }>(
      'trace-payload',
      boundary.payloadRef,
      f.owner,
    )!;
    assert(JSON.parse(reason.text).reasons.includes('gateway_messages'));
  } finally {
    await f.close();
  }
});

test('invalid/forged summaries and cancellation never fall back to silent history truncation or retry the model', async () => {
  const f = await fixture();
  try {
    await f.budget(32768);
    for (const mode of ['invalid', 'forged', 'wide', 'overlong', 'error'] as const) {
      const session = await f.create();
      seedConversation(f.local.store, f.owner, session.id, 8, 1800, f.marker);
      const prefix = f.local.store.get<Session>('session', session.id, f.owner)!.messages;
      const count = f.requests.length;
      f.mode(mode);
      const result = await f.send(session.id, 'INVALID_SUMMARY_REQUEST');
      assert.equal(result.status, 'failed');
      assert.equal(f.requests.length, count + 1);
      assert(!result.historyContext?.summaryRef);
      const attempt = f.local.store
        .list<{ runId: string; state: string; text?: string }>('conversation-attempt', f.owner)
        .find((v) => v.runId === result.id)!;
      assert.equal(attempt.state, 'failed');
      if (mode !== 'error') assert(attempt.text);
      if (mode === 'wide') assert.match(result.error!, /sourceIds:too_big/);
      if (mode === 'overlong') assert.match(result.error!, /超过 1800 字符/);
      assert(!result.error!.includes(f.marker));
      assert.deepEqual(
        f.local.store
          .get<Session>('session', session.id, f.owner)!
          .messages.slice(0, prefix.length),
        prefix,
      );
    }
    f.mode('hold');
    const session = await f.create();
    seedConversation(f.local.store, f.owner, session.id, 8, 1800, f.marker);
    const old = f.requests.length,
      started = await f.good('/local/sessions/' + session.id + '/runs', {
        mode: 'ark',
        prompt: 'CANCEL_SUMMARY_REQUEST',
      });
    for (let i = 0; i < 200 && f.requests.length === old; i++) await delay(10);
    assert.equal(f.requests.length, old + 1);
    const stoppedAt = Date.now();
    await f.good('/local/runs/' + started.id + '/stop', {});
    assert.equal((await f.wait(started.id)).status, 'cancelled');
    assert(
      f.local.store
        .list<{ runId: string; state: string }>('conversation-attempt', f.owner)
        .some((v) => v.runId === started.id && v.state === 'cancelled'),
    );
    assert(Date.now() - stoppedAt < 3000, 'Cancelling the summary must settle promptly');
    for (
      let i = 0;
      i < 200 &&
      f.api.store.list<{ id: string; status: string }>('usage').some((v) => v.status === 'running');
      i++
    )
      await delay(10);
    assert(
      !f.api.store
        .list<{ id: string; status: string }>('usage')
        .some((v) => v.status === 'running'),
      'Cancelled summary left an upstream model request running',
    );
    assert.equal(f.requests.length, old + 1);
    assert.equal(
      f.local.store
        .list<{ runId: string; outcome?: string }>('conversation-attempt', f.owner)
        .find((v) => v.runId === started.id)!.outcome,
      'cancelled',
    );
  } finally {
    await f.close();
  }
});

test('known summary length preserves authenticated terminal usage and original input, never retries the attempt, and a new explicit run can continue', async () => {
  const f = await fixture();
  try {
    await f.budget(32768);
    const session = await f.create();
    seedConversation(f.local.store, f.owner, session.id, 8, 1800, f.marker);
    const before = f.local.store.get<Session>('session', session.id, f.owner)!;
    const points = f.local.store.list('session-checkpoint', f.owner).map(digest);
    f.mode('length');
    const failed = await f.send(session.id, '检查原历史，不猜补摘要');
    assert.equal(failed.status, 'failed');
    assert.match(failed.error!, /输出达到本次上限/);
    assert.equal(f.summaries().length, 1);
    const attempt = f.local.store
      .list<{
        id: string;
        runId: string;
        state: string;
        outcome: string;
        inputHash: string;
        inputArchiveSha256: string;
        responseArchiveSha256: string;
      }>('conversation-attempt', f.owner)
      .find((v) => v.runId === failed.id)!;
    assert.equal(attempt.state, 'failed');
    assert.equal(attempt.outcome, 'known_length');
    const input = f.local.store.get<{
      id: string;
      ownerId: string;
      text: string;
      inputHash: string;
      sha256: string;
    }>('conversation-summary-input', attempt.id, f.owner)!;
    const response = f.local.store.get<{
      id: string;
      ownerId: string;
      inputHash: string;
      inputArchiveSha256: string;
      sha256: string;
      outcome: string;
      stopReason: string;
      httpStatus: number;
      requestId: string;
      text: string;
      totalChars: number;
      usage: { output: number; reasoning: number; totalTokens: number };
    }>('conversation-summary-response', attempt.id, f.owner)!;
    const { sha256: inputSha, ...inputBody } = input;
    const { sha256: responseSha, ...responseBody } = response;
    assert.equal(digest(inputBody), inputSha);
    assert.equal(digest(responseBody), responseSha);
    assert.equal(inputSha, attempt.inputArchiveSha256);
    assert.equal(responseSha, attempt.responseArchiveSha256);
    assert.equal(input.ownerId, f.owner);
    assert.equal(response.ownerId, f.owner);
    assert.equal(digest(input.text), attempt.inputHash);
    assert.equal(response.inputHash, attempt.inputHash);
    assert.equal(response.inputArchiveSha256, inputSha);
    assert.equal(input.text, text(f.summaries()[0].messages.find((v) => v.role === 'user')!));
    assert.equal(response.outcome, 'known_length');
    assert.equal(response.stopReason, 'length');
    assert.equal(response.httpStatus, 200);
    assert.equal(response.text, '');
    assert.equal(response.totalChars, 0);
    assert.equal(response.usage.output, 4096);
    assert.equal(response.usage.reasoning, 4096);
    assert.equal(response.usage.totalTokens, 5096);
    const fee = f.api.store.get<{ id: string; status: string; totalTokens: number }>(
      'usage',
      response.requestId,
      'system',
    )!;
    assert.equal(fee.status, 'completed');
    assert.equal(fee.totalTokens, 5096);
    assert(
      !JSON.stringify({ input, response, attempt }).includes('HIDDEN_SUMMARY_REASONING_CANARY'),
    );
    assert.equal(
      f.local.store.get('conversation-summary-input', attempt.id, randomUUID()),
      undefined,
    );
    assert.throws(
      () => f.local.store.put('conversation-summary-response', f.owner, response),
      /immutable/,
    );
    assert.throws(
      () => f.local.store.remove('conversation-summary-input', attempt.id, f.owner),
      /immutable/,
    );
    assert.equal(f.local.store.list('conversation-memory', f.owner).length, 0);
    assert.equal(f.local.store.list('conversation-work', f.owner).length, 0);
    assert.deepEqual(
      f.local.store
        .get<Session>('session', session.id, f.owner)!
        .messages.slice(0, before.messages.length),
      before.messages,
    );
    assert.deepEqual(
      f.local.store.list('session-checkpoint', f.owner).slice(0, points.length).map(digest),
      points,
    );
    const sameRun = f.context(session.id, failed.id);
    await assert.rejects(
      () =>
        sameRun.context.prepare(sameRun.messages, {
          modelId: 'deepseek-v4-1-flash-261017',
          contextWindowTokens: 32768,
          maxOutputTokens: 8192,
        }),
      /已有记录/,
    );
    assert.equal(f.summaries().length, 1);
    await f.restart();
    assert.equal(f.summaries().length, 1, 'A restart cannot replay this paid length response');
    f.mode('normal');
    const continued = await f.send(session.id, '明确开始新一轮，继续历史整理');
    assert.equal(continued.status, 'completed', continued.error);
    assert(continued.historyContext?.summaryRef);
    assert.deepEqual(f.api.store.get('usage', fee.id, 'system'), fee);
    assert.deepEqual(
      f.local.store.get('conversation-summary-response', attempt.id, f.owner),
      response,
    );
    assert.deepEqual(f.local.store.get('conversation-attempt', attempt.id, f.owner), attempt);
    const originalParts = JSON.parse(input.text).sourceParts.map((p: { hash: string }) => p.hash);
    const adapted = f.local.store
      .list<{
        id: string;
        runId: string;
        inputHash: string;
        lineage: {
          newUnitHashes: string[];
          adaptedFrom?: {
            attemptId: string;
            inputArchiveSha256: string;
            responseArchiveSha256: string;
            maxBatchParts: number;
          };
        };
      }>('conversation-summary-input', f.owner)
      .filter((row) => row.runId === continued.id && row.lineage.adaptedFrom);
    assert(
      adapted.length > 0,
      'A new explicit run must shrink the confirmed length window, not repeat it',
    );
    assert.equal(adapted[0].lineage.adaptedFrom!.attemptId, attempt.id);
    assert.equal(adapted[0].lineage.adaptedFrom!.inputArchiveSha256, inputSha);
    assert.equal(adapted[0].lineage.adaptedFrom!.responseArchiveSha256, responseSha);
    assert.notEqual(adapted[0].inputHash, attempt.inputHash);
    assert(adapted[0].lineage.newUnitHashes.length < originalParts.length);
    assert.deepEqual(
      adapted[0].lineage.newUnitHashes,
      originalParts.slice(0, adapted[0].lineage.newUnitHashes.length),
    );
  } finally {
    await f.close();
  }
});

test('known length adaptation continuously commits more than four smaller Pi windows without changing the failed receipt or replaying a committed part', async () => {
  const f = await fixture();
  try {
    await f.budget(32768);
    const session = await f.create();
    seedConversation(f.local.store, f.owner, session.id, 25, 3000, f.marker);
    const before = f.local.store.get('session', session.id, f.owner);
    const model = {
      modelId: 'deepseek-v4-1-flash-261017',
      contextWindowTokens: 32768,
      maxOutputTokens: 4096,
    };
    const first = f.context(session.id, randomUUID(), true);
    const run: Run = {
      id: first.runId,
      projectId: session.projectId,
      sessionId: session.id,
      status: 'running',
      mode: 'ark',
      prompt: 'Synthetic host started this context-only run.',
      text: '',
      startedAt: new Date().toISOString(),
      // This direct context harness has no report writer. The real host stores
      // its actual working budget before a summary request is dispatched.
      historyContext: {
        estimatedTokens: 0,
        budgetTokens: model.contextWindowTokens,
        estimateSource: 'bytes',
        messageCount: first.messages.length,
        sourceMessages: 0,
        retainedMessages: 0,
        summaryCalls: 0,
      },
    };
    f.local.store.put('run', f.owner, run);
    f.mode('length');
    await assert.rejects(() => first.context.prepare(first.messages, model), /输出达到本次上限/);
    f.local.store.put('run', f.owner, {
      ...run,
      status: 'failed',
      endedAt: new Date().toISOString(),
    });
    const oldAttempt = f.local.store
      .list<{ id: string; inputHash: string }>('conversation-attempt', f.owner)
      .at(-1)!;
    const original = [
      'conversation-attempt',
      'conversation-summary-input',
      'conversation-summary-response',
    ].map((kind) => ({ kind, row: f.local.store.get(kind, oldAttempt.id, f.owner) }));
    f.mode('handles');
    const next = f.context(session.id, randomUUID(), true);
    await next.context.prepare(next.messages, model);
    assert(
      f.summaries().length > 5,
      'A continuous Goal is not interrupted after four valid smaller windows',
    );
    const requests = f
      .summaries()
      .slice(1)
      .map((body) => JSON.parse(text(body.messages.find((m) => m.role === 'user')!)));
    const committed = requests.flatMap((input) =>
      input.sourceParts.map((part: { hash: string }) => part.hash),
    );
    assert.equal(new Set(committed).size, committed.length, 'Never request a committed part again');
    const archives = f.local.store
      .list<{
        runId: string;
        inputHash: string;
        lineage: { adaptedFrom?: { attemptId: string }; newUnitHashes: string[] };
      }>('conversation-summary-input', f.owner)
      .filter((x) => x.runId === next.runId);
    assert.equal(archives[0].lineage.adaptedFrom!.attemptId, oldAttempt.id);
    assert.notEqual(archives[0].inputHash, oldAttempt.inputHash);
    const works = f.local.store.list<{ unitHashes: string[] }>('conversation-work', f.owner);
    assert.deepEqual(works.at(-1)!.unitHashes, committed);
    for (let i = 1; i < works.length; i++)
      assert.deepEqual(
        works[i].unitHashes.slice(0, works[i - 1].unitHashes.length),
        works[i - 1].unitHashes,
      );
    for (const old of original)
      assert.deepEqual(f.local.store.get(old.kind, oldAttempt.id, f.owner), old.row);
    assert.deepEqual(f.local.store.get('session', session.id, f.owner), before);
  } finally {
    await f.close();
  }
});

test('continuous history preparation exceeds four real Pi summary batches and reuses the original committed prefix without replay', async () => {
  const f = await fixture();
  try {
    await f.budget(32768);
    const session = await f.create();
    seedConversation(f.local.store, f.owner, session.id, 25, 3000, f.marker);
    const before = f.local.store.get<Session>('session', session.id, f.owner)!;
    const model = {
      modelId: 'deepseek-v4-1-flash-261017',
      contextWindowTokens: 32768,
      maxOutputTokens: 4096,
    };
    const ordinary = f.context(session.id);
    await assert.rejects(() => ordinary.context.prepare(ordinary.messages, model), /已保存四批/);
    assert.equal(
      f.summaries().length,
      4,
      'Standalone preparation without a live run retains its four-batch limit',
    );
    const prefix = f.local.store
      .list<{ unitHashes: string[] }>('conversation-work', f.owner)
      .at(-1)!.unitHashes;
    const resumed = f.context(session.id, randomUUID(), true);
    const projection = await resumed.context.prepare(resumed.messages, model);
    assert(
      f.summaries().length > 8,
      'This single continuous run must execute more than four further requests',
    );
    assert(
      projection.some((m) => m.role === 'assistant' && m.provider === 'lightmao-conversation'),
    );
    const requested = f
      .summaries()
      .map((body) =>
        JSON.parse(text(body.messages.find((v) => v.role === 'user')!)).sourceParts.map(
          (v: { hash: string }) => v.hash,
        ),
      );
    assert.equal(
      new Set(requested.flat()).size,
      requested.flat().length,
      'No original part may be submitted twice',
    );
    assert.deepEqual(requested.slice(0, 4).flat(), prefix);
    const works = f.local.store.list<{ unitHashes: string[] }>('conversation-work', f.owner);
    for (let i = 1; i < works.length; i++)
      assert(works[i].unitHashes.length > works[i - 1].unitHashes.length);
    const count = f.summaries().length;
    await resumed.context.prepare(resumed.messages, model);
    assert.equal(f.summaries().length, count, 'A complete verified memory requires no new request');
    assert.deepEqual(f.local.store.get('session', session.id, f.owner), before);
  } finally {
    await f.close();
  }
});

test('actual Pi short handles reuse an unchanged legacy 274-part Work and survive more than four rolling batches', async () => {
  const f = await fixture();
  try {
    await f.budget(2000000);
    const session = await f.create();
    seedConversation(f.local.store, f.owner, session.id, 139, 8, f.marker);
    const first = f.context(session.id, randomUUID(), true);
    // Current system/schema bytes are real provider-related input pressure;
    // unlike the removed180-message heuristic they remain in the request.
    first.messages[0] = {
      role: 'system',
      content: 'Host schema context. '.repeat(1024),
      timestamp: Date.now(),
    };
    await first.context.prepare(first.messages, {
      modelId: 'deepseek-v4-1-flash-261017',
      // Real token pressure establishes the274-part checkpoint in a few full
      // windows, leaving this fixture below the unrelated gateway30/min rate.
      contextWindowTokens: 64000,
      maxOutputTokens: 8192,
    });
    const legacyWork = f.local.store
      .list<{ id: string; unitHashes: string[]; items: { sourceIds: string[] }[] }>(
        'conversation-work',
        f.owner,
      )
      .at(-1)!;
    assert.equal(legacyWork.unitHashes.length, 274);
    const legacyHash = digest(legacyWork),
      beforeCalls = f.summaries().length;
    seedConversation(f.local.store, f.owner, session.id, 8, 1800, f.marker);
    const original = f.local.store.get('session', session.id, f.owner);
    await f.budget(16384);
    f.mode('handles');
    const rolling = f.context(session.id, randomUUID(), true);
    const prepared = await rolling.context.prepare(rolling.messages, {
      modelId: 'deepseek-v4-1-flash-261017',
      contextWindowTokens: 16384,
      maxOutputTokens: 4096,
    });
    assert(f.summaries().length - beforeCalls > 4);
    assert.equal(
      digest(f.local.store.get('conversation-work', legacyWork.id, f.owner)),
      legacyHash,
      'Legacy Work must not be migrated or rewritten',
    );
    const requests = f
      .summaries()
      .slice(beforeCalls)
      .map((body) => JSON.parse(text(body.messages.find((m) => m.role === 'user')!)));
    assert(requests[0].previous.length > 0);
    assert(requests.every((request) => request.citationProtocol === 'source-handles-v1'));
    assert(
      requests.every((request) =>
        request.previous.every((item: { sourceRef: string }) => /^p\d+$/.test(item.sourceRef)),
      ),
    );
    const seen = new Set(legacyWork.unitHashes);
    for (const request of requests) {
      for (const unit of request.sourceParts) {
        assert(
          !seen.has(unit.hash),
          'A previously committed original part must not be requested again',
        );
        seen.add(unit.hash);
        assert(
          request.citationCatalog.some(
            (entry: { ref: string; sources: { messageId: string; parts: { hash: string }[] }[] }) =>
              entry.ref === unit.sourceRef &&
              entry.sources.some(
                (source) =>
                  source.messageId === unit.messageId &&
                  source.parts.some((part) => part.hash === unit.hash),
              ),
          ),
        );
      }
    }
    const attempts = f.local.store
      .list<{ id: string; runId: string; state: string; inputHash: string }>(
        'conversation-attempt',
        f.owner,
      )
      .filter((attempt) => attempt.runId === rolling.runId);
    for (const attempt of attempts) {
      assert.equal(attempt.state, 'validated');
      const input = f.local.store.get<{ text: string }>(
        'conversation-summary-input',
        attempt.id,
        f.owner,
      )!;
      const response = f.local.store.get<{ inputHash: string; text: string }>(
        'conversation-summary-response',
        attempt.id,
        f.owner,
      )!;
      assert.equal(digest(input.text), attempt.inputHash);
      assert.equal(response.inputHash, attempt.inputHash);
      assert(response.text.includes('sourceRefs'));
    }
    const canonical = f.local.store
      .list<{ items: { sourceIds: string[] }[] }>('conversation-memory', f.owner)
      .at(-1)!;
    assert(
      canonical.items.every((item) =>
        item.sourceIds.every((id) =>
          legacyWork.items.some((previous) => previous.sourceIds.includes(id)),
        ),
      ),
    );
    assert(!JSON.stringify(canonical).includes('sourceRefs'));
    assert(
      prepared.some(
        (message) => message.role === 'assistant' && message.provider === 'lightmao-conversation',
      ),
    );
    assert.deepEqual(f.local.store.get('session', session.id, f.owner), original);
  } finally {
    await f.close();
  }
});

test('actual Pi accepts nineteen budgeted facts, reloads their graph projection and later summarizes them again without losing statements', async () => {
  const f = await fixture();
  try {
    await f.budget(128000);
    f.mode('budget19');
    const session = await f.create();
    seedConversation(f.local.store, f.owner, session.id, 25, 3000, f.marker);
    const model = {
      modelId: 'deepseek-v4-1-flash-261017',
      contextWindowTokens: 128000,
      maxOutputTokens: 8192,
    };
    const first = f.context(session.id, randomUUID(), true);
    const projection = await first.context.prepare(first.messages, model);
    const memories = f.local.store.list<{
      id: string;
      items: { kind: string; text: string; citationRef?: string }[];
    }>('conversation-memory', f.owner);
    const memory = memories.at(-1)!;
    assert.equal(memory.items.length, 19);
    assert(memory.items.some((item) => item.citationRef));
    const expected = memory.items.map(({ kind, text }) => ({ kind, text }));
    const visible = projection.find(
      (m) => m.role === 'assistant' && m.provider === 'lightmao-conversation',
    )!;
    assert(JSON.stringify(visible).includes('sourceRef'));
    assert.equal(first.context.view(memory.id).items.length, 19);
    const originals = f.local.store.list<{ id: string; text: string }>(
      'conversation-summary-response',
      f.owner,
    );
    assert(originals.length > 0);
    assert(originals.every((archive) => JSON.parse(archive.text).items.length === 19));
    const callCount = f.summaries().length;
    await f.restart();
    const restored = f.context(session.id, randomUUID(), true);
    await restored.context.prepare(restored.messages, model);
    assert.equal(
      f.summaries().length,
      callCount,
      'Persisted nineteen-item memory is reused without another model request',
    );
    assert.equal(restored.context.view(memory.id).items.length, 19);
    seedConversation(f.local.store, f.owner, session.id, 20, 3000, 'NEW_PRIVATE_HISTORY');
    const later = f.context(session.id, randomUUID(), true);
    await later.context.prepare(later.messages, model);
    assert(f.summaries().length > callCount);
    const last = f.local.store
      .list<{ items: { kind: string; text: string }[] }>('conversation-memory', f.owner)
      .at(-1)!;
    assert.deepEqual(
      last.items.map(({ kind, text }) => ({ kind, text })),
      expected,
    );
    assert(
      f
        .summaries()
        .slice(callCount)
        .some((request) => {
          const payload = JSON.parse(text(request.messages.find((m) => m.role === 'user')!));
          return (
            payload.previous.length === 19 &&
            payload.citationCatalog.some((entry: { citationRef?: string }) => entry.citationRef)
          );
        }),
    );
    for (const archive of originals)
      assert.deepEqual(
        f.local.store.get('conversation-summary-response', archive.id, f.owner),
        archive,
      );
  } finally {
    await f.close();
  }
});

test('actual Pi rolling summaries preserve expanding provenance outside the main context and reuse it after restart', async () => {
  const f = await fixture();
  try {
    await f.budget(32768);
    f.mode('lineage');
    const session = await f.create();
    seedConversation(f.local.store, f.owner, session.id, 25, 3000, f.marker);
    const original = f.local.store.get<Session>('session', session.id, f.owner)!;
    const model = {
      modelId: 'deepseek-v4-1-flash-261017',
      contextWindowTokens: 32768,
      maxOutputTokens: 4096,
    };
    const continuous = f.context(session.id, randomUUID(), true);
    const projection = await continuous.context.prepare(continuous.messages, model);
    const requests = f
      .summaries()
      .map((body) => JSON.parse(text(body.messages.find((m) => m.role === 'user')!)));
    assert(
      requests.length > 4,
      'Exercise actual rolling Pi requests, beyond a single group expansion',
    );
    assert(requests.some((request) => request.citationProtocol === 'source-handles-v2'));
    const originals = requests.flatMap((request) =>
      request.sourceParts.map((part: { hash: string }) => part.hash),
    );
    assert.equal(
      new Set(originals).size,
      originals.length,
      'A consumed original part is never resubmitted',
    );
    const memory = f.local.store
      .list<{ id: string; items: { citationRef?: string }[] }>('conversation-memory', f.owner)
      .at(-1)!;
    const root = memory.items[1].citationRef;
    assert(root);
    const visible = projection.find(
      (m) => m.role === 'assistant' && m.provider === 'lightmao-conversation',
    )!;
    const body = JSON.stringify(visible);
    assert(body.includes('sourceRef'));
    assert(!body.includes(root));
    const view = continuous.context.view(memory.id);
    assert(view.items[1].sourceIds.length > 4);
    const page = continuous.context.provenancePage(memory.id, 1, { limit: 4000 });
    assert(page.text.includes('historical_summary_sources'));
    assert(page.text.length <= 4000);
    const callCount = f.summaries().length;
    await f.restart();
    const restored = f.context(session.id, randomUUID(), true);
    await restored.context.prepare(restored.messages, model);
    assert.equal(
      f.summaries().length,
      callCount,
      'A restart reuses the validated graph and memory',
    );
    assert.deepEqual(f.local.store.get<Session>('session', session.id, f.owner), original);
  } finally {
    await f.close();
  }
});

test('unknown summary transport preserves the original conversation and cannot retry within the same run', async () => {
  const f = await fixture();
  try {
    await f.budget(32768);
    const session = await f.create();
    seedConversation(f.local.store, f.owner, session.id, 8, 1800, f.marker);
    const before = f.local.store.get('session', session.id, f.owner);
    f.mode('disconnect');
    const run = f.context(session.id, randomUUID(), true);
    const model = {
      modelId: 'deepseek-v4-1-flash-261017',
      contextWindowTokens: 32768,
      maxOutputTokens: 8192,
    };
    await assert.rejects(() => run.context.prepare(run.messages, model), /历史整理请求未完成/);
    const attempt = f.local.store
      .list<{ id: string; outcome: string; state: string }>('conversation-attempt', f.owner)
      .at(-1)!;
    assert.equal(attempt.outcome, 'unknown');
    assert.equal(attempt.state, 'failed');
    await assert.rejects(() => run.context.prepare(run.messages, model), /历史整理请求未完成/);
    assert.equal(f.summaries().length, 1);
    assert.deepEqual(f.local.store.get('session', session.id, f.owner), before);
    assert.equal(f.local.store.list('conversation-memory', f.owner).length, 0);
    assert.equal(f.local.store.list('conversation-work', f.owner).length, 0);
    const response = f.local.store.get<{ outcome: string; sha256: string }>(
      'conversation-summary-response',
      attempt.id,
      f.owner,
    )!;
    const { sha256, ...body } = response;
    assert.equal(response.outcome, 'unknown');
    assert.equal(digest(body), sha256);
    for (const changedModel of [
      {
        modelId: 'deepseek-v4-1-flash-261017',
        contextWindowTokens: 1024000,
        maxOutputTokens: 128000,
      },
      { modelId: 'another-model', contextWindowTokens: 16384, maxOutputTokens: 4096 },
    ]) {
      const later = f.context(session.id, randomUUID(), true);
      await assert.rejects(() => later.context.prepare(later.messages, changedModel), /结果未知/);
    }
    assert.equal(
      f.summaries().length,
      1,
      'Changing run/model/budget cannot bypass unknown accounting',
    );
  } finally {
    await f.close();
  }
});

test('an unexpected summary tool call has no authority and cannot trigger another paid Pi turn', async () => {
  const f = await fixture();
  try {
    await f.budget(32768);
    const session = await f.create();
    seedConversation(f.local.store, f.owner, session.id, 8, 1800, f.marker);
    const before = f.local.store.get('session', session.id, f.owner);
    f.mode('tool');
    const run = f.context(session.id, randomUUID(), true);
    await assert.rejects(
      () =>
        run.context.prepare(run.messages, {
          modelId: 'deepseek-v4-1-flash-261017',
          contextWindowTokens: 32768,
          maxOutputTokens: 8192,
        }),
      /历史整理请求未完成/,
    );
    assert.equal(
      f.summaries().length,
      1,
      'The no-tool summary is exactly one provider request, even for toolUse',
    );
    const response = f.local.store
      .list<{ stopReason: string; text: string }>('conversation-summary-response', f.owner)
      .at(-1)!;
    assert.equal(response.stopReason, 'toolUse');
    assert.equal(response.text, '');
    assert.equal(f.local.store.list('conversation-memory', f.owner).length, 0);
    assert.deepEqual(f.local.store.get('session', session.id, f.owner), before);
  } finally {
    await f.close();
  }
});

test('ordinary Act advances past four verified batches in a single request without repeating completed batches or historical tools', async () => {
  const f = await fixture();
  try {
    // The service's current policy/tool declarations need a real 32K window.
    // More original history exercises several batches beyond the old limit.
    await f.budget(32768);
    const session = await f.create();
    seedConversation(f.local.store, f.owner, session.id, 20, 6000, f.marker);
    const before = f.local.store.list<Run>('run', f.owner).length;
    const result = await f.send(session.id, '继续整理并检查历史');
    assert.equal(result.status, 'completed', result.error);
    assert.equal(f.local.store.list<Run>('run', f.owner).length, before + 1);
    const unitHashes = f
      .summaries()
      .flatMap((b) =>
        JSON.parse(text(b.messages.filter((m) => m.role === 'user').at(-1)!)).sourceParts.map(
          (v: { hash: string }) => v.hash,
        ),
      );
    assert.equal(
      new Set(unitHashes).size,
      unitHashes.length,
      'A completed batch was requested again',
    );
    assert(f.local.store.list('conversation-work', f.owner).length > 4);
    assert(f.local.store.list<Run>('run', f.owner).every((r) => !r.toolCount));
  } finally {
    await f.close();
  }
});

test('summary commit failure preserves completed work, corrupted memory is rejected, and original input is never silently shortened', async () => {
  const f = await fixture();
  try {
    await f.budget(32768);
    const session = await f.create();
    const old = seedConversation(f.local.store, f.owner, session.id, 8, 1800, f.marker);
    f.local.store.db.exec(
      "CREATE TRIGGER fail_summary BEFORE INSERT ON records WHEN NEW.kind='conversation-memory' BEGIN SELECT RAISE(ABORT,'injected-summary-commit'); END",
    );
    const failed = await f.send(session.id, '检查完整历史');
    assert.equal(failed.status, 'failed');
    const count = f.summaries().length;
    const completedUnits = new Set(
      f
        .summaries()
        .flatMap((body) =>
          JSON.parse(text(body.messages.filter((m) => m.role === 'user').at(-1)!)).sourceParts.map(
            (unit: { hash: string }) => unit.hash,
          ),
        ),
    );
    assert(f.local.store.list('conversation-work', f.owner).length > 0, failed.error);
    assert.equal(f.local.store.list('conversation-memory', f.owner).length, 0);
    f.local.store.db.exec('DROP TRIGGER fail_summary');
    const retried = await f.send(session.id, '明确继续检查历史');
    assert.equal(retried.status, 'completed', retried.error);
    for (const body of f.summaries().slice(count))
      for (const unit of JSON.parse(text(body.messages.filter((m) => m.role === 'user').at(-1)!))
        .sourceParts)
        assert(!completedUnits.has(unit.hash), 'A committed summary batch was requested again');
    const ref = retried.historyContext!.summaryRef!;
    const memory = f.local.store.get<{ id: string; items: { text: string }[] }>(
      'conversation-memory',
      ref,
      f.owner,
    )!;
    memory.items[0].text = 'tampered memory';
    f.local.store.put('conversation-memory', f.owner, memory);
    assert.equal((await f.call(`/local/sessions/${session.id}/context/${ref}`)).statusCode, 409);
    const requests = f.requests.length,
      rejected = await f.send(session.id, '核查受损摘要');
    assert.equal(rejected.status, 'failed');
    assert.match(rejected.error!, /校验失败/);
    assert.equal(f.requests.length, requests);
    assert.equal(
      (await f.good(`/local/sessions/${session.id}/history?messageId=${old[0].user.id}&limit=4000`))
        .text,
      old[0].user.text,
    );
    await f.budget(16384);
    const large = await f.create(),
      before = f.requests.length;
    const input = 'CURRENT_INPUT_PRESERVE_' + 'a'.repeat(15950);
    const over = await f.send(large.id, input);
    assert.equal(over.status, 'failed');
    assert.match(over.error!, /超出上下文预算/);
    assert.equal(f.requests.length, before);
    const source = f.local.store.get<Session>('session', large.id, f.owner)!.messages[0];
    assert.equal(source.text, input);
  } finally {
    await f.close();
  }
});

test('large configured model windows still compact before the gateway request-byte limit', async () => {
  const f = await fixture();
  try {
    await f.budget(2000000);
    const session = await f.create();
    seedConversation(f.local.store, f.owner, session.id, 51, 15000, f.marker);
    const result = await f.send(session.id, 'REQUEST_BYTES_BOUNDARY');
    assert.equal(result.status, 'completed', result.error);
    assert(f.summaries().length >= 1);
    assert(Buffer.byteLength(JSON.stringify(f.requests.at(-1))) < 200000);
    assert(f.requests.every((body) => Buffer.byteLength(JSON.stringify(body)) < 1900000));
    assert.equal(
      f.local.store
        .get<Session>('session', session.id, f.owner)!
        .messages.filter((message) => message.text.includes(f.marker)).length,
      1,
      'All original source rounds survive automatic ordinary-mode continuation',
    );
    assert.equal(result.historyContext!.budgetTokens, 258000);
  } finally {
    await f.close();
  }
});
