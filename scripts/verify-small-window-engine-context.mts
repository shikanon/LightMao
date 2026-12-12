import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { createServer } from 'node:http';
import { cp, readFile, writeFile } from 'node:fs/promises';
import { join, resolve } from 'node:path';
import { parseArgs } from 'node:util';
import { Transform } from 'node:stream';
import { setTimeout as delay } from 'node:timers/promises';
import { getCurrentSystemMessage } from '@earendil-works/pi-ai';
import { createApi } from '../apps/api/server.ts';
import { createLocalAgent } from '../apps/agent/server.ts';
import { ConversationContext, contextSegments } from '../apps/agent/conversation-context.ts';
import { modelDefaults } from '../packages/shared/model-budget.ts';
import type { EngineGrant, EngineJob, Project, Run, Session } from '../packages/shared/types.ts';
import { newVerificationRun } from './verification-output.mjs';

// A new no-paid local fixture, never a resume of a reference-game run.
const { values } = parseArgs({ options: { expect: { type: 'string', default: 'completed' } } });
assert(['blocked', 'completed'].includes(values.expect!));
const root = await newVerificationRun('small-window-engine');
const hash = (value: string | Uint8Array) => createHash('sha256').update(value).digest('hex');
const bytes = (value: unknown) => Buffer.byteLength(JSON.stringify(value));
const sources = await Promise.all([
  'apps/agent/server.ts', 'apps/agent/capability-loader.ts',
  'apps/agent/conversation-context.ts', 'apps/agent/model-request-budget.ts',
  'apps/agent/tool-context.ts', 'apps/agent/engine-tools.ts', 'packages/shared/model-budget.ts',
  'packages/shared/game-engines.ts',
].map(async path => ({ path, sha256: hash(await readFile(resolve(path))) })));
const observations: unknown[] = [];
const originalPrepare = ConversationContext.prototype.prepare;
ConversationContext.prototype.prepare = async function (...args) {
  const [messages, model, request] = args;
  const system = getCurrentSystemMessage(messages);
  const observed = {
    model, messages, tools: request?.tools,
    totalBytes: contextSegments(messages, request?.tools).reduce((n, s) => n + s.bytes, 0),
    systemBytes: system ? contextSegments([system], request?.tools ? [] : undefined)[0].bytes : 0,
    sections: Object.entries(system?.sections || {}).map(([name, text]) => ({
      name, bytes: bytes(text), text,
    })).sort((a, b) => b.bytes - a.bytes),
    declarations: (request?.tools || []).map(({ name, description, parameters }) => ({
      name, bytes: bytes({ name, description, parameters }), description, parameters,
    })).sort((a, b) => b.bytes - a.bytes),
    messageBytes: messages.map(m => ({ role: m.role, bytes: contextSegments([m], [])[0].bytes })),
    outcome: 'pending', error: '',
  };
  observations.push(observed);
  try {
    const result = await originalPrepare.apply(this, args);
    observed.outcome = 'prepared';
    return result;
  } catch (error) {
    observed.outcome = 'blocked';
    observed.error = error instanceof Error ? error.message : String(error);
    throw error;
  }
};
const requests: { body: string; sha256: string; bytes: number }[] = [];
const gatewayRequests: { body: string; sha256: string; bytes: number }[] = [];
const upstream = createServer((req, res) => {
  void (async () => {
    const chunks: Buffer[] = [];
    for await (const chunk of req) chunks.push(Buffer.from(chunk));
    const raw = Buffer.concat(chunks);
    requests.push({ body: raw.toString(), sha256: hash(raw), bytes: raw.length });
    const body = JSON.parse(raw.toString()) as {
      tools?: { function: { name: string } }[];
      messages: { role: string; content?: string }[];
    };
    const names = (body.tools || []).map(t => t.function.name);
    const results = body.messages.filter(m => m.role === 'tool');
    const logRef = results[0]?.content?.match(/"logRef"\s*:\s*"([a-f0-9-]{36})"/u)?.[1];
    if (results.length === 1) assert(logRef, 'Full exact engine log reference required');
    const delta = !names.includes('run_godot') || results.length >= 2
      ? { role: 'assistant', content: names.includes('run_godot')
        ? 'ENGINE_WINDOW_VERIFIED: 已读取真实引擎结果和原始日志；不授予游戏验收。'
        : 'ENGINE_NOT_AUTHORIZED: 当前没有引擎权限。' }
      : { role: 'assistant', tool_calls: [{
        index: 0, id: `small-window-${results.length}`, type: 'function',
        function: { name: results.length ? 'read_engine_log' : 'run_godot',
          arguments: JSON.stringify(results.length ? { jobId: logRef, offset: 0, limit: 4000 }
            : { action: 'script', script: 'tests/smoke.gd' }) },
      }] };
    const chunk = (delta: unknown, reason: string | null) => 'data: ' + JSON.stringify({
      id: 'small-window-local-fixture', object: 'chat.completion.chunk',
      created: Math.floor(Date.now() / 1000), model: 'engine-window-fixture',
      choices: [{ index: 0, delta, finish_reason: reason }],
    }) + '\n\n';
    // No fabricated token usage: the conservative cold budget remains active.
    res.writeHead(200, { 'Content-Type': 'text/event-stream' });
    res.write(chunk(delta, null));
    res.write(chunk({}, 'tool_calls' in delta ? 'tool_calls' : 'stop'));
    res.end('data: [DONE]\n\n');
  })().catch(error => {
    res.writeHead(500); res.end(JSON.stringify({ error: { message: error.message } }));
  });
});
await new Promise<void>(done => upstream.listen(0, '127.0.0.1', done));
const api = await createApi({
  dataDir: join(root, 'api'), demo: true, arkKey: 'small-window-local-fixture-key',
  arkBase: `http://127.0.0.1:${(upstream.address() as { port: number }).port}`,
  modelId: 'engine-window-fixture',
});
api.app.addHook('preParsing', async (request, _reply, payload) => {
  if (request.url !== '/api/v1/chat/completions') return payload;
  const chunks: Buffer[] = [];
  const tap = Object.assign(new Transform({
    transform(chunk, _encoding, callback) {
      const bytes = Buffer.from(chunk);
      chunks.push(bytes); tap.receivedEncodedLength += bytes.length;
      callback(null, chunk);
    },
    flush(callback) {
      const raw = Buffer.concat(chunks);
      gatewayRequests.push({ body: raw.toString(), bytes: raw.length, sha256: hash(raw) });
      callback();
    },
  }), { receivedEncodedLength: 0 });
  return payload.pipe(tap);
});
await api.app.listen({ host: '127.0.0.1', port: 0 });
const local = await createLocalAgent({
  dataDir: join(root, 'agent'),
  apiUrl: `http://127.0.0.1:${(api.app.server.address() as { port: number }).port}`,
  godotPath: process.env.LIGHTMAO_TEST_GODOT_PATH || resolve('.lightmao/tools/godot/4.7.2/Godot.app'),
});
const login = (await api.app.inject({ method: 'POST', url: '/api/auth/demo', payload: {} }))
  .json<{ token: string; user: { id: string } }>();
async function good<T>(path: string, payload?: unknown, method?: 'POST' | 'PATCH') {
  const response = await (path.startsWith('/api/') ? api.app : local.app).inject({
    method: method || (payload ? 'POST' : 'GET'), url: path,
    headers: { authorization: `Bearer ${login.token}` }, ...(payload ? { payload } : {}),
  });
  assert(response.statusCode < 300, response.body);
  return response.json<T>();
}
async function run(session: Session) {
  const initial = await good<Run>(`/local/sessions/${session.id}/runs`, {
    mode: 'ark', prompt: '请在 Godot 中运行 tests/smoke.gd，读取实际日志，区分项目断言与玩家体验验收。',
  });
  for (let count = 0; count < 1800; count++) {
    const current = local.store.get<Run>('run', initial.id, login.user.id)!;
    if (current.status !== 'running') return current;
    await delay(30);
  }
  throw Error('New local fixture did not settle');
}
let evidence: Record<string, unknown> = {};
try {
  assert.deepEqual(modelDefaults('engine-window-fixture'), {
    label: 'engine-window-fixture', contextWindowTokens: 64000,
    maxOutputTokens: 8192, outputLimit: 1024000,
  });
  const project = await good<Project>('/local/projects', {
    name: '64K engine context fixture', engine: 'Godot',
    description: 'Independent no-paid native request evidence',
  });
  await cp(resolve('examples/godot-startrail'), project.root, { recursive: true });
  await good('/api/plugins/godot', { installed: true, enabled: true }, 'PATCH');
  const grant = await good<EngineGrant>(`/local/projects/${project.id}/engine/prepare`, {});
  await good(`/local/projects/${project.id}/engine`, { grantId: grant.grantId });
  const session = await good<Session>('/local/sessions', { projectId: project.id, title: '64K ordinary engine' });
  const final = await run(session);
  const jobs = local.store.list<EngineJob>('engine-job', login.user.id).filter(j => j.runId === final.id);
  const details = local.store.list<{ name: string; runId: string; state: string }>('tool-detail', login.user.id)
    .filter(d => d.runId === final.id);
  evidence = { project, sessionId: session.id, final, jobs, details };
  assert.equal(final.toolErrorCount, 0);
  if (values.expect === 'blocked') {
    assert.equal(final.status, 'failed');
    assert(final.error?.includes('上下文预算'));
    assert(requests.length <= 1);
    assert.equal(jobs.length, requests.length);
    assert.deepEqual(details.map(d => d.name), requests.length ? ['run_godot'] : []);
    if (jobs.length) assert.equal(jobs[0].verification, 'tests_passed');
  } else {
    assert.equal(jobs.length, 1);
    assert.equal(jobs[0].verification, 'tests_passed');
    assert.equal(final.status, 'completed', JSON.stringify(final));
    assert(final.text.includes('ENGINE_WINDOW_VERIFIED'));
    assert.deepEqual(details.map(d => d.name), ['run_godot', 'read_engine_log']);
    assert.equal(requests.length, 3);
    const last = JSON.parse(requests[2].body) as { messages: { role: string; content?: string }[] };
    assert(last.messages.some(m => m.role === 'tool' && m.content?.includes('LIGHTMAO_TESTS')));
    await good('/api/plugins/godot', { enabled: false }, 'PATCH');
    const fresh = await good<Session>('/local/sessions', { projectId: project.id, title: 'Disabled engine' });
    const disabled = await run(fresh);
    evidence.disabled = disabled;
    assert.equal(disabled.status, 'completed', JSON.stringify(disabled));
    assert(disabled.text.includes('ENGINE_NOT_AUTHORIZED'));
    assert.equal(local.store.list('engine-job', login.user.id).length, 1);
  }
  assert.equal(api.store.list('generation', login.user.id).length, 0);
} finally {
  ConversationContext.prototype.prepare = originalPrepare;
  const manifest = {
    protocol: 'small-window-engine-context-fixture-v1', root, ownerId: login.user.id,
    evaluatedRuntime: { mode: 'working-tree', sources }, paidCalls: 0,
    expected: values.expect, observations, requests, gatewayRequests, ...evidence,
    grantsAcceptance: false, fullGoalComplete: false,
    apiGenerations: api.store.list('generation', login.user.id),
  };
  await writeFile(join(root, 'evidence.json'), JSON.stringify(manifest, null, 2));
  console.log(JSON.stringify({ root, expected: values.expect,
    requests: requests.length, observations: observations.map(v => {
      const r = v as { totalBytes: number; systemBytes: number; outcome: string };
      return { bytes: r.totalBytes, systemBytes: r.systemBytes, outcome: r.outcome };
    }), paidCalls: 0 }));
  await local.app.close();
  api.app.server.closeAllConnections(); await api.app.close();
  upstream.closeAllConnections(); await new Promise<void>(done => upstream.close(() => done()));
}
