import test from 'node:test';
import assert from 'node:assert/strict';
import { createServer, type IncomingMessage, type ServerResponse } from 'node:http';
import { randomUUID } from 'node:crypto';
import { createMediaTools } from '../apps/agent/media-tools.ts';
import type { IsolatedExecutor } from '../apps/agent/isolation.ts';
import type { GenerationJob } from '../packages/shared/types.ts';

type Fixture = {
  job: GenerationJob;
  calls: { method: string; path: string }[];
  read: (name: string, args: unknown, signal?: AbortSignal) => Promise<any>;
  reports: GenerationJob[];
};
async function fixture(
  respond: (req: IncomingMessage, res: ServerResponse, f: Fixture) => void,
  run: (f: Fixture) => Promise<void>,
  options: { history?: boolean; allowed?: string[] } = {},
) {
  const at = new Date().toISOString(), runId = randomUUID();
  const job: GenerationJob = { id: randomUUID(), projectId: randomUUID(), sessionId: randomUUID(),
    requestId: runId + ':original', kind: 'audio', name: 'Original receipt', status: 'completed',
    model: 'explicit-unpaid-boundary', createdAt: at, updatedAt: at };
  const calls: Fixture['calls'] = [], reports: GenerationJob[] = [], errors: string[] = [];
  let f: Fixture;
  const server = createServer((req, res) => {
    try {
      assert.equal(req.headers.authorization, 'Bearer unpaid-boundary');
      calls.push({ method: req.method!, path: req.url! });
      respond(req, res, f);
    } catch (e) {
      errors.push(String(e)); res.writeHead(500).end('{}');
    }
  });
  await new Promise<void>(done => server.listen(0, '127.0.0.1', done));
  const tools = createMediaTools({
    apiUrl: 'http://127.0.0.1:' + (server.address() as { port: number }).port,
    token: 'unpaid-boundary', projectId: job.projectId, sessionId: job.sessionId, runId,
    allowed: options.allowed ?? ['get_media_job', 'wait_media_job'],
    generationHistory: options.history ?? true, runIds: new Set([runId]), assetIds: new Set(),
    root: '/unused-unpaid-boundary', executor: {} as IsolatedExecutor, report: j => reports.push(j),
  });
  f = { job, calls, reports, read: async (name, args, signal) => {
    const result = await tools.find(t => t.name === name)!.execute('unpaid-read', args, signal);
    return { ...JSON.parse(result.content.filter(p => p.type === 'text').map(p => p.text).join('\n')),
      failed: (result.details as any).failed ?? false };
  } };
  try { await run(f); assert.deepEqual(errors, []); }
  finally {
    server.closeAllConnections();
    await new Promise<void>(done => server.close(() => done()));
  }
}
const reply = (res: ServerResponse, status: number, body: unknown) =>
  res.writeHead(status, { 'content-type': 'application/json' }).end(JSON.stringify(body));
function noRecovery(v: any) {
  assert.equal(v.outcome, 'unknown'); assert.equal(v.failed, true);
  assert.equal(v.code, undefined); assert.equal(v.lookup, undefined); assert.equal(v.recovery, undefined);
}

test('exact authenticated job and request 404 give bounded existing-tool guidance, with no automatic GET or create',
  async () => fixture((_req, res) => reply(res, 404, { error: 'Original exact lookup returned 404' }),
    async f => {
      for (const [name, args] of [
        ['get_media_job', { jobId: f.job.id }],
        ['wait_media_job', { jobId: f.job.id, seconds: 1 }],
        ['get_media_job', { requestId: f.job.requestId }],
        ['get_media_job', { jobId: f.job.id, reconcile: true }],
      ] as const) {
        const n = f.calls.length, v = await f.read(name, args);
        assert.equal(v.outcome, 'unknown'); assert.equal(v.failed, true);
        assert.equal(v.code, 'MEDIA_JOB_LOOKUP_NOT_FOUND'); assert.equal(v.lookup.httpStatus, 404);
        assert.deepEqual(v.lookup, { ...('jobId' in args ? { jobId: args.jobId } : { requestId: args.requestId }),
          httpStatus: 404 });
        assert.equal(v.recovery.originalReceipt.parametersFrom, 'original_jobId_or_requestId');
        assert.deepEqual(v.recovery.history, { tool: 'get_media_job', parameters: {} });
        assert.equal(v.recovery.resubmit, false);
        assert.equal(v.recovery.historyCoverage, 'goal-filtered-project-history-page');
        assert.match(v.recovery.note, /原生成结果仍未知/);
        assert.equal(f.calls.length, n + 1); assert.equal(f.calls.at(-1)!.method, 'GET');
        assert(JSON.stringify(v).length < 1200);
      }
      assert.equal(f.reports.length, 0);
    }));

test('access, conflict, capacity and server failures keep unknown semantics without not-found advice',
  async () => {
    for (const status of [401, 403, 409, 429, 500, 503])
      await fixture((_req, res) => reply(res, status, { error: '生成任务不存在', statusCode: 404 }),
        async f => {
          noRecovery(await f.read('get_media_job', { jobId: f.job.id }));
          noRecovery(await f.read('get_media_job', { requestId: f.job.requestId }));
          noRecovery(await f.read('wait_media_job', { jobId: f.job.id, seconds: 1 }));
          assert.equal(f.calls.length, 3); assert(f.calls.every(c => c.method === 'GET'));
        });
  });

test('malformed body, connection loss and redirected 404 cannot authenticate an exact lookup failure',
  async () => {
    for (const mode of ['malformed', 'null', 'connection', 'redirect'] as const)
      await fixture((_req, res) => {
        if (mode === 'malformed') res.writeHead(404).end('not JSON');
        else if (mode === 'null') res.writeHead(404).end('null');
        else if (mode === 'connection') res.destroy();
        else res.writeHead(302, { location: '/other-exact-lookup' }).end();
      }, async f => {
        const v = await f.read('get_media_job', { jobId: f.job.id });
        // A null JSON body is a generic HTTP failure, not the backend receipt.
        noRecovery(v); assert.equal(f.calls.length, 1);
      });
  });

test('validation and unsupported request lookup fail locally, without a backend read or recovery authority',
  async () => fixture((_req, res) => reply(res, 404, { error: 'must not be reached' }), async f => {
    for (const args of [
      { jobId: 'invalid' }, { requestId: 'invalid/request' },
      { jobId: f.job.id, requestId: f.job.requestId }, { jobId: f.job.id, limit: 8 },
      { requestId: f.job.requestId }, { jobId: f.job.id, cursor: 'x' },
    ]) noRecovery(await f.read('get_media_job', args));
    noRecovery(await f.read('wait_media_job', { requestId: f.job.requestId }));
    assert.equal(f.calls.length, 0);
  }, { history: false }));

test('legacy exact job failure offers only original job ID and truthfully marks recent-only history',
  async () => fixture((_req, res) => reply(res, 404, { error: 'exact job absent' }), async f => {
    const v = await f.read('get_media_job', { jobId: f.job.id });
    assert.equal(v.code, 'MEDIA_JOB_LOOKUP_NOT_FOUND');
    assert.equal(v.recovery.originalReceipt.parametersFrom, 'original_jobId');
    assert.equal(v.recovery.historyCoverage, 'recent-only');
    assert.equal(v.recovery.resubmit, false);
    assert.equal(f.calls.length, 1);
  }, { history: false }));

test('a wait-only permission does not suggest the unavailable get_media_job tool',
  async () => fixture((_req, res) => reply(res, 404, { error: 'exact job absent' }), async f => {
    noRecovery(await f.read('wait_media_job', { jobId: f.job.id, seconds: 1 }));
    assert.equal(f.calls.length, 1);
  }, { allowed: ['wait_media_job'] }));

test('pre-cancelled and in-flight cancelled GET retain unknown outcome without recovery guidance', async () => {
  const cancelled = new AbortController();
  await fixture((_req, res) => { cancelled.abort(); reply(res, 404, { error: 'exact job absent' }); },
    async f => {
      noRecovery(await f.read('get_media_job', { jobId: f.job.id }, AbortSignal.abort()));
      assert.equal(f.calls.length, 0);
      noRecovery(await f.read('get_media_job', { jobId: f.job.id }, cancelled.signal));
      assert.equal(f.calls.length, 1);
    });
});

test('foreign successful receipt is rejected as a scope failure, not a missing original task',
  async () => fixture((_req, res, f) => reply(res, 200, { ...f.job, projectId: randomUUID() }), async f => {
    const byJob = await f.read('get_media_job', { jobId: f.job.id });
    noRecovery(byJob); assert.match(byJob.error, /范围/);
    const byRequest = await f.read('get_media_job', { requestId: f.job.requestId });
    noRecovery(byRequest); assert.match(byRequest.error, /范围/);
    assert.equal(f.reports.length, 0); assert.equal(f.calls.length, 2);
  }));

test('404 from history or a later wait poll is not the initial exact lookup failing', async () => {
  await fixture((req, res, f) => {
    if (req.url!.includes('/history') || req.url!.includes('?wait='))
      reply(res, 404, { error: 'later read absent' });
    else reply(res, 200, { ...f.job, status: 'running' });
  }, async f => {
    noRecovery(await f.read('get_media_job', {}));
    noRecovery(await f.read('wait_media_job', { jobId: f.job.id, seconds: 1 }));
    assert.equal(f.calls.length, 3); assert.equal(f.reports.length, 1);
    assert(f.calls.every(c => c.method === 'GET'));
  });
});

test('404 from reconciliation keeps unknown outcome after the original exact GET succeeded', async () =>
  fixture((req, res, f) => {
    if (req.method === 'POST') reply(res, 404, { error: 'reconciliation unavailable' });
    else reply(res, 200, { ...f.job, status: 'unknown' });
  }, async f => {
    noRecovery(await f.read('get_media_job', { jobId: f.job.id, reconcile: true }));
    assert.deepEqual(f.calls, [
      { method: 'GET', path: '/api/generations/' + f.job.id },
      { method: 'POST', path: '/api/generations/' + f.job.id + '/reconcile' },
    ]);
    assert.equal(f.reports.length, 0);
  }));
