import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createServer, type IncomingMessage } from 'node:http';
import { randomUUID } from 'node:crypto';
import { mkdtemp, rm } from 'node:fs/promises';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { createMediaTools } from '../apps/agent/media-tools.ts';
import { GenerationBudget } from '../apps/agent/generation-budget.ts';
import { Store } from '../packages/shared/store.ts';
import type { GenerationJob } from '../packages/shared/types.ts';
import type { IsolatedExecutor } from '../apps/agent/isolation.ts';

type Options = Parameters<typeof createMediaTools>[0];
type Body = Record<string, unknown>;
type Reply = { status?: number; value?: unknown; raw?: string } | null;
type Row = {
  id: string;
  submitted: boolean;
  acknowledged?: boolean;
  needsReconciliation?: boolean;
  lastNotStarted?: unknown;
};
const prompt = { name: 'Fixture character', prompt: 'Reproduce the selected reference character.' };
const owner = 'private-media-submission-owner';

function gate() {
  let release!: () => void;
  return { promise: new Promise<void>((resolve) => (release = resolve)), release: () => release() };
}

async function fixture(
  fn: (context: {
    options: Options;
    store: Store;
    ledger: GenerationBudget;
    rows: GenerationJob[];
    requests: { method: string; path: string; body?: Body }[];
    make: (overrides?: Partial<Options>) => ReturnType<typeof createMediaTools>;
    accept: (body: Body, status?: GenerationJob['status']) => GenerationJob;
    setCreate: (handler: (body: Body, req: IncomingMessage) => Reply | Promise<Reply>) => void;
    setList: (handler: () => Reply) => void;
  }) => Promise<void>,
) {
  const dir = await mkdtemp(join(tmpdir(), 'lightmao-submission-'));
  const store = new Store(join(dir, 'private.sqlite'));
  const ledger = new GenerationBudget('fixture-goal', store, owner);
  const rows: GenerationJob[] = [],
    requests: { method: string; path: string; body?: Body }[] = [];
  const errors: unknown[] = [];
  const accept = (body: Body, status: GenerationJob['status'] = 'created') => {
    const at = new Date().toISOString();
    const row: GenerationJob = {
      id: randomUUID(),
      projectId: body.projectId as string,
      sessionId: body.sessionId as string,
      requestId: body.requestId as string,
      kind: body.kind as 'image' | 'video',
      name: body.name as string,
      model: 'fixture-no-paid-provider',
      status,
      createdAt: at,
      updatedAt: at,
    };
    rows.push(row);
    return row;
  };
  let create: (body: Body, req: IncomingMessage) => Reply | Promise<Reply> = (body) => ({
    value: accept(body),
  });
  let list: () => Reply = () => ({ value: rows });
  const server = createServer(async (req, res) => {
    try {
      assert.equal(req.headers.authorization, 'Bearer fixture-token');
      let text = '';
      for await (const chunk of req) text += chunk;
      const body: Body | undefined = text ? JSON.parse(text) : undefined;
      requests.push({ method: req.method!, path: req.url!, ...(body ? { body } : {}) });
      let reply: Reply;
      if (req.method === 'POST') {
        assert(body);
        reply = await create(body, req);
      } else if (req.url === '/api/generations') reply = list();
      else {
        const id = req.url?.split('/').at(-1);
        const job = rows.find((row) => row.id === id);
        reply = { status: job ? 200 : 404, value: job || { error: 'fixture job absent' } };
      }
      if (reply && !res.destroyed)
        res
          .writeHead(reply.status ?? 200, { 'content-type': 'application/json' })
          .end(reply.raw ?? JSON.stringify(reply.value));
    } catch (error) {
      errors.push(error);
      if (!res.headersSent) res.writeHead(500);
      res.end(JSON.stringify({ error: 'fixture failed' }));
    }
  });
  await new Promise<void>((done) => server.listen(0, '127.0.0.1', done));
  const runId = randomUUID();
  const options: Options = {
    apiUrl: `http://127.0.0.1:${(server.address() as { port: number }).port}`,
    token: 'fixture-token',
    projectId: randomUUID(),
    sessionId: randomUUID(),
    runId,
    runIds: new Set([runId]),
    budgetRunIds: new Set([runId]),
    budgetLedger: ledger,
    assetIds: new Set(),
    allowed: ['generate_image', 'generate_video', 'get_media_job', 'wait_media_job'],
    report: () => {},
    root: dir,
    executor: {} as IsolatedExecutor,
  };
  try {
    await fn({
      options,
      store,
      ledger,
      rows,
      requests,
      accept,
      make: (overrides = {}) => createMediaTools({ ...options, ...overrides }),
      setCreate: (handler) => {
        create = handler;
      },
      setList: (handler) => {
        list = handler;
      },
    });
    assert.deepEqual(errors, []);
  } finally {
    server.closeAllConnections();
    await new Promise<void>((done) => server.close(() => done()));
    store.close();
    await rm(dir, { recursive: true, force: true });
  }
}

async function execute(
  tools: ReturnType<typeof createMediaTools>,
  id: string,
  args: Body = prompt,
  signal?: AbortSignal,
  onUpdate?: (body: any) => void,
  name = 'generate_image',
) {
  const tool = tools.find((tool) => tool.name === name)!;
  const value = await tool.execute(
    id,
    args,
    signal,
    onUpdate
      ? (update) => onUpdate(JSON.parse((update.content[0] as { text: string }).text))
      : undefined,
  );
  return {
    failed: (value.details as { failed?: boolean }).failed === true,
    body: JSON.parse((value.content[0] as { text: string }).text),
  };
}
const posts = (requests: { method: string; body?: Body }[]) =>
  requests.filter((r) => r.method === 'POST');
const notStarted = (body: Body, code = 'MEDIA_CAPACITY_WAIT', retryAfterMs = 1) => ({
  status: 429,
  value: {
    error: 'No task was started',
    code,
    submission: 'not_started',
    requestId: body.requestId,
    retryAfterMs,
  },
});

test('four concurrent media intents wait only for attested capacity and keep each original request/body', async () =>
  fixture(async ({ make, requests, rows, setCreate, accept, ledger }) => {
    let largest = 0,
      waits = 0;
    setCreate((body) => {
      const active = rows.filter((row) => row.status === 'running').length;
      if (active >= 2) return notStarted(body);
      largest = Math.max(largest, active + 1);
      return { value: accept(body, 'running') };
    });
    const tools = make();
    const result = await Promise.all(
      [0, 1, 2, 3].map((n) =>
        execute(tools, 'parallel-' + n, { ...prompt, name: 'Character ' + n }, undefined, () => {
          waits++;
          for (const row of rows) row.status = 'completed';
        }),
      ),
    );
    assert(result.every((r) => !r.failed));
    assert(waits >= 1);
    assert.equal(largest, 2, 'normal two-request in-flight concurrency remains enabled');
    assert.equal(rows.length, 4);
    for (const row of rows) {
      const retries = posts(requests).filter((r) => r.body!.requestId === row.requestId);
      assert(retries.length >= 1);
      assert(retries.every((r) => JSON.stringify(r.body) === JSON.stringify(retries[0].body)));
    }
    assert.deepEqual(ledger.pending(new Set()), []);
  }));

test('known-not-started capacity/rate waits have no arbitrary attempt ceiling and never create a second intent', async () =>
  fixture(async ({ make, requests, setCreate, accept }) => {
    let attempts = 0,
      updates = 0;
    setCreate((body) =>
      ++attempts <= 70
        ? notStarted(body, attempts % 2 ? 'MEDIA_RATE_WAIT' : 'MEDIA_CAPACITY_WAIT')
        : { value: accept(body) },
    );
    const result = await execute(make(), 'seventy-checkpoints', prompt, undefined, (update) => {
      updates++;
      assert.equal(update.submission, 'not_started');
    });
    assert(!result.failed);
    assert.equal(updates, 70);
    assert.equal(posts(requests).length, 71);
    assert.equal(new Set(posts(requests).map((r) => JSON.stringify(r.body))).size, 1);
  }));

test('cancelling a confirmed not-started wait is not_submitted and frees its budget across restart', async () =>
  fixture(async ({ make, store, ledger, setCreate, accept, requests }) => {
    const controller = new AbortController();
    setCreate((body) => notStarted(body, 'MEDIA_CAPACITY_WAIT', 10000));
    const first = await execute(
      make({ generationBudget: { image: 1, video: 1 } }),
      'waiting',
      prompt,
      controller.signal,
      () => controller.abort(),
    );
    assert(first.failed);
    assert.equal(first.body.outcome, 'not_submitted');
    assert.equal(posts(requests).length, 1);
    assert.deepEqual(ledger.pending(new Set()), []);
    assert.deepEqual(store.list('generation-budget-reservation', owner), []);
    setCreate((body) => ({ value: accept(body) }));
    const restarted = new GenerationBudget('fixture-goal', store, owner);
    const next = await execute(
      make({ generationBudget: { image: 1, video: 1 }, budgetLedger: restarted }),
      'new-after-known-cancel',
    );
    assert(!next.failed);
    assert.equal(posts(requests).length, 2);
  }));

test('ambiguous cancellation remains durable unknown; neither the same ID nor a fresh unlimited-budget ID can resubmit it', async () =>
  fixture(async ({ options, make, store, ledger, requests, setCreate, setList, accept }) => {
    const arrived = gate(),
      unblock = gate();
    const controller = new AbortController();
    setCreate(async (body) => {
      arrived.release();
      await unblock.promise;
      return { value: accept(body) };
    });
    const first = execute(make(), 'unknown-submit', prompt, controller.signal);
    await arrived.promise;
    controller.abort();
    const unknown = await first;
    assert.equal(unknown.body.outcome, 'unknown');
    assert.equal(posts(requests).length, 1);
    const originalId = options.runId + ':unknown-submit';
    assert.equal(ledger.pending(new Set()).length, 1);
    assert(store.get<Row>('generation-budget-reservation', originalId, owner)?.submitted);
    unblock.release();
    const restarted = new GenerationBudget('fixture-goal', store, owner);
    const tools = make({ budgetLedger: restarted });
    assert.equal(
      (await execute(tools, 'unknown-submit')).body.code,
      'MEDIA_INTENT_ALREADY_RECORDED',
    );
    setList(() => ({ value: [] }));
    const newId = await execute(tools, 'new-id-same-intent');
    assert.equal(newId.body.outcome, 'unknown');
    assert.deepEqual(newId.body.unresolvedRequestIds, [originalId]);
    assert(requests.some((r) => r.method === 'GET' && r.path === '/api/generations'));
    assert.equal(posts(requests).length, 1);
    assert.equal(restarted.pending(new Set()).length, 1);
  }));

test('a new unlimited-budget ID must reconcile the original unknown to a terminal backend receipt before submission', async () =>
  fixture(async ({ make, ledger, requests, setCreate, setList, accept, rows, options }) => {
    setCreate((_body, req) => {
      req.socket.destroy();
      return null;
    });
    const result = await execute(make(), 'unreceived');
    assert.equal(result.body.outcome, 'unknown');
    const requestId = options.runId + ':unreceived';
    const original = accept(
      {
        ...prompt,
        projectId: options.projectId,
        sessionId: options.sessionId,
        requestId,
        kind: 'image',
      },
      'unknown',
    );
    // Scheduler presence acknowledgement must not authorize a new charge while the outcome is unknown.
    ledger.pending(new Set([requestId]));
    assert.equal((await execute(make(), 'changed-name')).body.outcome, 'unknown');
    setList(() => ({ status: 503, value: { error: 'receipt lookup unavailable' } }));
    assert.equal((await execute(make(), 'lookup-failed')).body.outcome, 'unknown');
    assert.equal(posts(requests).length, 1);
    setList(() => ({ value: rows }));
    original.status = 'completed';
    setCreate((body) => ({ value: accept(body) }));
    const exhausted = await execute(
      make({ generationBudget: { image: 1, video: 1 } }),
      'after-terminal-still-charged',
    );
    assert(exhausted.failed);
    assert.equal(exhausted.body.code, 'MEDIA_BUDGET_EXCEEDED');
    assert.equal(
      posts(requests).length,
      1,
      'a known terminal receipt does not refund a spent intent',
    );
    const allowed = await execute(make(), 'after-terminal-reconciliation');
    assert(!allowed.failed);
    assert.equal(posts(requests).length, 2);
    assert.equal(ledger.pending(new Set()).length, 0);
    assert.equal(rows.length, 2, 'the original charged task is retained, never reset or deleted');
  }));

test('two true in-flight calls remain parallel while a duplicate claimed ID cannot post', async () =>
  fixture(async ({ make, requests, setCreate, accept }) => {
    const two = gate(),
      release = gate();
    let n = 0;
    setCreate(async (body) => {
      if (++n === 2) two.release();
      await release.promise;
      return { value: accept(body) };
    });
    const tools = make();
    const a = execute(tools, 'first-active'),
      b = execute(tools, 'second-active');
    await two.promise;
    const duplicate = await execute(tools, 'first-active');
    assert(duplicate.failed);
    assert.equal(duplicate.body.code, 'MEDIA_INTENT_ALREADY_RECORDED');
    assert.equal(posts(requests).length, 2);
    release.release();
    assert((await Promise.all([a, b])).every((r) => !r.failed));
  }));

for (const [label, transform] of [
  ['upstream 429', (_receipt: Body) => ({ error: 'provider rate limit', upstreamStatus: 429 })],
  [
    'provider rejection disguised as local wait',
    (receipt: Body) => ({ ...receipt, upstreamStatus: 429 }),
  ],
  ['wrong request ID', (receipt: Body) => ({ ...receipt, requestId: 'different-intent' })],
  ['untrusted code', (receipt: Body) => ({ ...receipt, code: 'UPSTREAM_RATE_LIMIT' })],
  ['already submitted', (receipt: Body) => ({ ...receipt, submission: 'submitted' })],
  ['zero wait', (receipt: Body) => ({ ...receipt, retryAfterMs: 0 })],
  ['unbounded wait', (receipt: Body) => ({ ...receipt, retryAfterMs: 60001 })],
] as const)
  test('untrusted refusal remains unknown without an automatic retry: ' + label, async () =>
    fixture(async ({ make, setCreate, requests, ledger }) => {
      setCreate((body) => ({ status: 429, value: transform(notStarted(body).value as Body) }));
      const result = await execute(make(), 'untrusted');
      assert(result.failed);
      assert.equal(result.body.outcome, 'unknown');
      assert.equal(posts(requests).length, 1);
      assert.equal(ledger.pending(new Set()).length, 1);
    }),
  );

test('an in-flight call becoming unknown blocks another known-not-started waiter before its next POST', async () =>
  fixture(async ({ make, requests, ledger, setCreate, accept }) => {
    const arrived = gate(),
      release = gate(),
      primaryController = new AbortController();
    setCreate(async (body) => {
      if ((body.requestId as string).endsWith(':primary')) {
        arrived.release();
        await release.promise;
        return { value: accept(body) };
      }
      return notStarted(body, 'MEDIA_CAPACITY_WAIT', 5);
    });
    const tools = make();
    const primary = execute(tools, 'primary', prompt, primaryController.signal);
    await arrived.promise;
    const waiter = execute(tools, 'waiter', prompt, undefined, () => primaryController.abort());
    assert.equal((await primary).body.outcome, 'unknown');
    const stopped = await waiter;
    assert.equal(stopped.body.outcome, 'unknown');
    assert.equal(stopped.body.code, 'MEDIA_INTENT_ALREADY_RECORDED');
    assert.equal(
      posts(requests).length,
      2,
      'only the original POST and one attested refusal cross the boundary',
    );
    assert.equal(ledger.pending(new Set()).length, 1);
    release.release();
  }));

test('malformed JSON and an otherwise valid refusal on a different POST route are never retried', async () =>
  fixture(async ({ options, make, setCreate, requests }) => {
    setCreate(() => ({ status: 429, raw: '{broken-json' }));
    assert.equal((await execute(make(), 'broken-json')).body.outcome, 'unknown');
    setCreate((body) => notStarted(body));
    const secondLedger = new GenerationBudget();
    assert.equal(
      (
        await execute(
          make({ apiUrl: options.apiUrl + '/proxy', budgetLedger: secondLedger }),
          'wrong-route',
        )
      ).body.outcome,
      'unknown',
    );
    assert.equal(posts(requests).length, 2);
  }));

test('crash after a trusted not-started receipt does not count as an uncertain charge on restart, old unknowns remain', async () =>
  fixture(async ({ store }) => {
    const ledger = new GenerationBudget('restart-scope', store, owner);
    const known = await ledger.reserve('image', 'known-not-started', 1, async () => []);
    known.submitting();
    known.notStarted({
      code: 'MEDIA_RATE_WAIT',
      submission: 'not_started',
      requestId: 'known-not-started',
      retryAfterMs: 1,
    });
    const unknown = await ledger.reserve('video', 'old-v3-unknown', undefined, async () => []);
    unknown.submitting();
    unknown.release();
    const restarted = new GenerationBudget('restart-scope', store, owner);
    const fresh = await restarted.reserve('image', 'new-image', 1, async () => []);
    fresh.release();
    assert.deepEqual(
      restarted.pending(new Set()).map((r) => r.id),
      ['old-v3-unknown'],
    );
    assert(
      store.get('generation-budget-reservation', 'known-not-started', owner),
      'audit receipt is retained',
    );
    assert(
      store.get('generation-budget-reservation', 'old-v3-unknown', owner),
      'legacy uncertainty is never silently cleared',
    );
  }));

test('reference-required remake tools reject image/video with no selected reference before any HTTP request', async () =>
  fixture(async ({ make, requests }) => {
    const reference = randomUUID();
    const tools = make({ requireReferenceAsset: true, assetIds: new Set([reference]) });
    for (const name of ['generate_image', 'generate_video']) {
      const denied = await execute(tools, 'missing-' + name, prompt, undefined, undefined, name);
      assert(denied.failed);
      assert.equal(denied.body.outcome, 'not_submitted');
      assert.equal(denied.body.code, 'MEDIA_REFERENCE_REQUIRED');
      assert.match(denied.body.error, /export_reference_frame.*resolution:native/u);
    }
    assert.equal(requests.length, 0);
    const submitted = await execute(tools, 'with-reference', {
      ...prompt,
      referenceAssetId: reference,
    });
    assert(!submitted.failed);
    assert.equal(posts(requests).length, 1);
    assert.equal(posts(requests)[0].body?.referenceAssetId, reference);
  }));
