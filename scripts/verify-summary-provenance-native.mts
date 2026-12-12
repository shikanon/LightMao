// Original summary is produced by the actual API/Pi path using a localhost
// provider. Readback uses the real host /runs path and native tool validation.
import assert from 'node:assert/strict';
import { createServer } from 'node:http';
import { createHash, randomUUID } from 'node:crypto';
import { readFile, realpath, writeFile } from 'node:fs/promises';
import { newVerificationRun } from './verification-output.mjs';
import { join, resolve } from 'node:path';
import { pathToFileURL } from 'node:url';
import { setTimeout as delay } from 'node:timers/promises';
import { seedConversation } from '../tests/fixtures/conversation.ts';
import { ConversationContext } from '../apps/agent/conversation-context.ts';
import { SessionService } from '../apps/agent/sessions.ts';
import { modelDefaults, DEFAULT_AGENT_MODEL } from '../packages/shared/model-budget.ts';

const [runtime = 'source'] = process.argv.slice(2); assert(['source', 'dist'].includes(runtime));
const workspace = resolve(import.meta.dirname, '..'), root = await realpath(await newVerificationRun('summary-provenance'));
const load = (file: string) => import(pathToFileURL(join(workspace,
  runtime === 'source' ? file.replace(/\.js$/, '.ts') : 'dist/' + file.replace(/^apps\//, ''))).href);
const sha = (v: string | Uint8Array) => createHash('sha256').update(v).digest('hex');
const text = (v: any): string => typeof v === 'string' ? v :
  Array.isArray(v) ? v.filter(p => p.type === 'text').map(p => p.text ?? '').join('\n') : '';
const requests: any[] = [], http: any[] = [], outcomes: any[] = [];
let api: any, local: any, login: any, session: any, memory: any, before: any, after: any, failure: string | undefined;
let expectedRead: { index: number; id: string } | undefined, summaryCalls = 0;
const providerFailures: string[] = [];
const upstream = createServer(async (req, res) => {
  try {
    const chunks = []; for await (const chunk of req) chunks.push(Buffer.from(chunk));
    const raw = Buffer.concat(chunks), body = JSON.parse(raw.toString());
    requests.push({ path: req.url, body, rawSha256: sha(raw) });
    res.writeHead(200, { 'content-type': 'text/event-stream' });
    const frame = (delta: any, finish: string | null = null) =>
      'data: ' + JSON.stringify({ id: 'unbilled-summary', object: 'chat.completion.chunk',
        choices: [{ index: 0, delta, finish_reason: finish }] }) + '\n\n';
    const isSummary = body.messages.some((m: any) => text(m.content).includes('LIGHTMAO_SUMMARY_V1'));
    if (isSummary) {
      summaryCalls++;
      const input = JSON.parse(text(body.messages.filter((m: any) => m.role === 'user').at(-1).content));
      const parts = [...new Map(input.sourceParts.map((p: any) => [p.messageId, p])).values()] as any[];
      assert(parts.length >= 19 || input.previous?.length === 19);
      const items = input.previous?.length
        ? input.previous.map((p: any) => ({ kind: p.kind, text: p.text, sourceRefs: [p.sourceRef] }))
        : Array.from({ length: 19 }, (_, index) => ({ kind: index === 0 ? 'constraint' : 'reported',
            text: `Fixture statement ${index} with its own original source.`,
            sourceRefs: [parts[index].sourceRef] }));
      res.write(frame({ role: 'assistant', content: JSON.stringify({ items }) }));
      res.write(frame({}, 'stop'));
    } else {
      assert(expectedRead, 'An unrequested ordinary model call occurred');
      const userIndex = body.messages.findLastIndex((m: any) => m.role === 'user');
      if (!body.messages.slice(userIndex + 1).some((m: any) => m.role === 'tool')) {
        const declaration = body.tools.find((t: any) => t.function.name === 'read_session_history');
        assert(declaration);
        res.write(frame({ role: 'assistant', tool_calls: [{ index: 0, id: expectedRead.id, type: 'function',
          function: { name: 'read_session_history',
            arguments: JSON.stringify({ summaryRef: memory.id, item: expectedRead.index, limit: 4000 }) } }] }));
        res.write(frame({}, 'tool_calls'));
      } else {
        res.write(frame({ role: 'assistant', content: 'Native readback stopped; no acceptance claimed.' }));
        res.write(frame({}, 'stop'));
      }
    }
    res.end('data: {"choices":[],"usage":{"prompt_tokens":1000,"completion_tokens":80,"total_tokens":1080}}\n\ndata: [DONE]\n\n');
  } catch (e) { providerFailures.push(String(e)); res.destroy(); }
});
const invoke = async (method: string, url: string, payload?: any) => {
  const r = await local.app.inject({ method, url, headers: { authorization: 'Bearer ' + login.token }, payload });
  http.push({ method, url, payload, statusCode: r.statusCode, body: r.body });
  assert.equal(r.statusCode, 200, r.body); return r.json();
};
try {
  await new Promise<void>(done => upstream.listen(0, '127.0.0.1', done));
  api = await (await load('apps/api/server.js')).createApi({ dataDir: join(root, 'api'), demo: true,
    arkKey: 'local-summary-provenance-fixture',
    arkBase: 'http://127.0.0.1:' + (upstream.address() as { port: number }).port });
  await api.app.listen({ host: '127.0.0.1', port: 0 });
  local = await (await load('apps/agent/server.js')).createLocalAgent({
    dataDir: join(root, 'agent'), apiUrl: api.app.listeningOrigin, tickMs: 3600000 });
  login = (await api.app.inject({ method: 'POST', url: '/api/auth/demo', payload: {} })).json();
  const owner = login.user.id, project = (await invoke('GET', '/local/bootstrap')).projects[0];
  session = await invoke('POST', '/local/sessions', { projectId: project.id });
  // Preserve configured budgets/routing. Large ORIGINAL fixtures cause real
  // compaction at the unchanged working cap, rather than lowering a test cap.
  seedConversation(local.store, owner, session.id, 70, 10000, 'NATIVE_ORIGINAL_CONSTRAINT');
  const full = local.store.get<any>('session', session.id, owner);
  const scope = { ownerId: owner, projectId: project.id, sessionId: session.id, runId: randomUUID() };
  const context = new ConversationContext({ store: local.store,
    sessions: new SessionService({ store: local.store, key: Buffer.alloc(32, 1),
      normalize: (messages: any) => messages, checkRef: () => {} }),
    scope, apiUrl: api.app.listeningOrigin, token: login.token, mode: 'ark', continuous: true,
    signal: new AbortController().signal, report: () => {} });
  const model = { ...modelDefaults(DEFAULT_AGENT_MODEL), modelId: DEFAULT_AGENT_MODEL };
  await context.prepare([{ role: 'system', content: 'Original history, reference only.', timestamp: Date.now() },
    ...full.transcript, { role: 'user', content: 'Continue reading original sources.',
      timestamp: Date.now(), lightmaoRunId: scope.runId }] as any, model);
  memory = local.store.list<any>('conversation-memory', owner).at(-1);
  assert.equal(memory.items.length, 19); assert(summaryCalls > 0);
  const view = context.view(memory.id); assert.equal(view.items.length, 19);
  before = { memory: structuredClone(memory), view: structuredClone(view),
    summaries: local.store.list('conversation-summary-response', owner),
    citations: local.store.list('conversation-citation', owner),
    session: structuredClone(local.store.get('session', session.id, owner)) };
  // Actual /runs injects the production tool into its native SDK session.
  for (const index of [16, 18, -1, 19]) {
    expectedRead = { index, id: 'native-source-' + index };
    const start = requests.length, run = await invoke('POST', `/local/sessions/${session.id}/runs`,
      { prompt: 'Read exactly one historical summary source: NATIVE_SOURCE_' + index, mode: 'ark' });
    let final = run;
    for (let i = 0; i < 1000 && final.status === 'running'; i++) {
      await delay(10); final = await invoke('GET', '/local/runs/' + run.id);
    }
    assert.equal(final.status, 'completed', JSON.stringify(final));
    const seen = requests.slice(start).filter(r => !r.body.messages.some((m: any) =>
      text(m.content).includes('LIGHTMAO_SUMMARY_V1')));
    const toolMessage = seen.flatMap(r => r.body.messages).find((m: any) =>
      m.role === 'tool' && m.tool_call_id === expectedRead!.id);
    assert(toolMessage, 'No real native tool result was forwarded');
    const result = text(toolMessage.content);
    outcomes.push({ index, run: final, requests: seen, result,
      expectedSourceIds: index >= 0 && index < 19 ? view.items[index].sourceIds : [] });
    if (index < 0) assert.match(result, /minimum|greater|>=|schema|invalid|validation|至少/u);
    else if (index === 19) assert.match(result, /摘要条目不存在/u);
    else {
      assert.match(result, /historical_summary_sources/u);
      assert(result.includes('"item": ' + index));
      for (const id of view.items[index].sourceIds) assert(result.includes(id));
    }
  }
  after = { memory: local.store.get('conversation-memory', memory.id, owner),
    summaries: local.store.list('conversation-summary-response', owner),
    citations: local.store.list('conversation-citation', owner) };
  assert.deepEqual(after.memory, before.memory);
  assert.deepEqual(after.summaries, before.summaries);
  assert.deepEqual(after.citations, before.citations);
  assert.equal(providerFailures.length, 0);
} catch (e) { failure = e instanceof Error ? e.stack : String(e); }
finally {
  const rows = local?.store.db.prepare('SELECT kind,id,owner,data FROM records ORDER BY kind,id').all();
  const originals = await Promise.all(['scripts/verify-summary-provenance-native.mts',
    'apps/agent/conversation-context.ts', 'tests/fixtures/conversation.ts',
    ...(runtime === 'dist' ? ['dist/agent/server.js', 'dist/api/server.js'] : [])
  ].map(async path => ({ path, sha256: sha(await readFile(join(workspace, path))) })));
  const evidence = { protocol: 'native-summary-provenance-v1', runtime, root, memory, before, after,
    outcomes, http, requests, rows, originals, providerFailures, summaryCalls, passed: !failure, failure,
    realProviderCalls: 0, evaluatedCaseWrites: 0, fullGoalComplete: false, summaryModelFixture: true,
    unchangedConfiguredBudgets: true };
  const path = join(root, 'evidence.private.json'), bytes = JSON.stringify(evidence, null, 2) + '\n';
  await writeFile(path, bytes, { flag: 'wx', mode: 0o600 });
  console.log(JSON.stringify({ evidence: path, sha256: sha(bytes), runtime, passed: !failure,
    failure: failure?.split('\n').slice(0, 5).join('\n') }));
  await local?.app.close(); await api?.app.close();
  upstream.closeAllConnections(); await new Promise<void>(done => upstream.close(() => done()));
}
if (failure) process.exitCode = 1;
