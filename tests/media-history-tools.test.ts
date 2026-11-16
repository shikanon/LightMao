import test from 'node:test';
import assert from 'node:assert/strict';
import { createServer } from 'node:http';
import { randomUUID } from 'node:crypto';
import { createMediaTools } from '../apps/agent/media-tools.ts';
import type { GenerationJob } from '../packages/shared/types.ts';
import type { IsolatedExecutor } from '../apps/agent/isolation.ts';

async function fixture(
  fn: (f: {
    jobs: GenerationJob[];
    calls: { method: string; url: string }[];
    tools: ReturnType<typeof createMediaTools>;
    project: string;
    session: string;
    run: string;
    make: (history?: boolean) => ReturnType<typeof createMediaTools>;
  }) => Promise<void>,
) {
  const project = randomUUID(),
    session = randomUUID(),
    run = randomUUID(),
    child = randomUUID();
  const at = new Date().toISOString();
  const jobs: GenerationJob[] = Array.from({ length: 80 }, (_, i) => ({
    id: randomUUID(),
    projectId: project,
    sessionId: i === 79 ? child : session,
    requestId: (i === 79 ? child : run) + ':old-' + i,
    kind: i % 2 ? 'video' : 'image',
    name: 'history asset ' + i,
    model: 'no-paid-provider',
    status: 'completed',
    createdAt: at,
    updatedAt: at,
    asset: {
      id: randomUUID(),
      name: 'asset.png',
      mime: 'image/png',
      size: 32,
      sha256: 'a'.repeat(64),
      createdAt: at,
    },
  }));
  const calls: { method: string; url: string }[] = [],
    errors: unknown[] = [];
  const server = createServer(async (req, res) => {
    try {
      assert.equal(req.headers.authorization, 'Bearer test-token');
      const url = new URL(req.url!, 'http://localhost');
      calls.push({ method: req.method!, url: req.url! });
      res.setHeader('content-type', 'application/json');
      if (req.method !== 'GET') {
        res.writeHead(500).end(JSON.stringify({ error: 'unexpected mutation' }));
        return;
      }
      if (url.pathname === '/api/generations/history') {
        assert.equal(url.searchParams.get('projectId'), project);
        const start = Number(url.searchParams.get('cursor') || 0),
          limit = Number(url.searchParams.get('limit') || 40),
          kind = url.searchParams.get('kind');
        const selected = jobs.filter((job) => !kind || job.kind === kind),
          items = selected.slice(start, start + limit);
        const next = start + items.length < selected.length ? String(start + items.length) : null;
        res.end(
          JSON.stringify({
            protocol: 'generation-history-v1',
            items,
            nextCursor: next,
            complete: next === null,
            snapshotRowid: 80,
            observedAt: at,
          }),
        );
        return;
      }
      if (url.pathname === '/api/generations') {
        res.end(JSON.stringify(jobs.slice(0, 50)));
        return;
      }
      const request = url.pathname.startsWith('/api/generations/by-request/')
        ? decodeURIComponent(url.pathname.split('/').at(-1)!)
        : undefined;
      const found = jobs.find((job) =>
        request ? job.requestId === request : job.id === url.pathname.split('/').at(-1),
      );
      res
        .writeHead(found ? 200 : 404)
        .end(JSON.stringify(found || { error: 'original receipt absent' }));
    } catch (e) {
      errors.push(e);
      res.writeHead(500).end(JSON.stringify({ error: 'fixture failure' }));
    }
  });
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  const port = (server.address() as { port: number }).port;
  const make = (history = true) =>
    createMediaTools({
      apiUrl: `http://127.0.0.1:${port}`,
      token: 'test-token',
      projectId: project,
      sessionId: session,
      runId: run,
      allowed: ['get_media_job', 'generate_image'],
      generationHistory: history,
      runIds: new Set([run, child]),
      generationBudget: { image: 1, video: 1 },
      assetIds: new Set(),
      report: () => {},
      root: '/unused',
      executor: {} as IsolatedExecutor,
    });
  try {
    await fn({ jobs, calls, tools: make(), project, session, run, make });
    assert.deepEqual(errors, []);
  } finally {
    server.closeAllConnections();
    await new Promise<void>((resolve) => server.close(() => resolve()));
  }
}
const value = async (tools: ReturnType<typeof createMediaTools>, name: string, args: unknown) => {
  const out = await tools
    .find((tool) => tool.name === name)!
    .execute(randomUUID(), args, new AbortController().signal);
  return JSON.parse(
    out.content
      .filter((p) => p.type === 'text')
      .map((p) => p.text)
      .join('\n'),
  );
};

test('Main follows complete media history past the recent-50 window and sees the original child output', async () => {
  await fixture(async (f) => {
    let cursor: string | undefined,
      seen: string[] = [];
    do {
      const page = await value(f.tools, 'get_media_job', cursor ? { cursor } : {});
      assert.equal(page.coverage, 'goal-filtered-project-history-page');
      assert.equal(page.totalMeaning, 'visible_jobs_on_this_page');
      assert.equal(page.jobs.length, 8);
      assert.equal(page.complete, page.nextCursor === null);
      seen.push(...page.jobs.map((job: { jobId: string }) => job.jobId));
      cursor = page.nextCursor || undefined;
    } while (cursor);
    assert.equal(new Set(seen).size, 80);
    assert(seen.includes(f.jobs[79].id));
    assert(f.calls.every((call) => call.method === 'GET'));
    assert(f.calls.every((call) => !call.url.endsWith('/api/generations')));
  });
});

test('exact original request readback never creates a task and rejects foreign or missing receipts', async () => {
  await fixture(async (f) => {
    const original = f.jobs[79];
    const read = await value(f.tools, 'get_media_job', { requestId: original.requestId });
    assert.equal(read.jobId, original.id);
    assert.equal(read.asset.id, original.asset!.id);
    const foreign = {
      ...original,
      id: randomUUID(),
      requestId: randomUUID() + ':foreign',
      sessionId: randomUUID(),
    };
    f.jobs.push(foreign);
    assert.match(
      (await value(f.tools, 'get_media_job', { requestId: foreign.requestId })).error,
      /范围/,
    );
    assert.match(
      (await value(f.tools, 'get_media_job', { requestId: randomUUID() + ':missing' })).error,
      /absent/,
    );
    assert.match(
      (await value(f.tools, 'get_media_job', { requestId: original.requestId, jobId: original.id }))
        .error,
      /只能/,
    );
    assert.match(
      (await value(f.make(false), 'get_media_job', { requestId: original.requestId })).error,
      /不支持/,
    );
    assert(f.calls.every((call) => call.method === 'GET'));
  });
});

test('an exact media query accepts the expected kind and keeps a mismatch out of reconciliation', async () => {
  await fixture(async (f) => {
    const original = f.jobs[79];
    const read = await value(f.tools, 'get_media_job', { jobId: original.id, kind: 'video' });
    assert.equal(read.jobId, original.id);
    assert.equal(read.kind, 'video');
    const request = await value(f.tools, 'get_media_job', {
      requestId: original.requestId,
      kind: 'video',
    });
    assert.equal(request.asset.id, original.asset!.id);
    original.status = 'unknown';
    const mismatch = await value(f.tools, 'get_media_job', {
      jobId: original.id,
      kind: 'image',
      reconcile: true,
    });
    assert.equal(mismatch.code, 'MEDIA_JOB_KIND_MISMATCH');
    assert.equal(mismatch.outcome, 'not_reconciled');
    assert.match(
      (await value(f.tools, 'get_media_job', { jobId: original.id, limit: 8 })).error,
      /cursor或limit/,
    );
    assert.deepEqual(f.calls, [
      { method: 'GET', url: '/api/generations/' + original.id },
      {
        method: 'GET',
        url: '/api/generations/by-request/' + encodeURIComponent(original.requestId),
      },
      { method: 'GET', url: '/api/generations/' + original.id },
    ]);
  });
});

test('historical source reference remains discoverable and full budget reconciliation blocks a duplicate purchase', async () => {
  await fixture(async (f) => {
    const old = f.jobs[78];
    const result = await value(f.tools, 'generate_image', {
      name: 'new derivative',
      prompt: 'reference derivative',
      referenceAssetId: old.asset!.id,
    });
    assert.equal(result.code, 'MEDIA_BUDGET_EXCEEDED');
    assert.equal(
      f.calls.filter((call) => call.url.includes('/api/generations/history?')).length,
      2,
    );
    assert(f.calls.every((call) => call.url.includes('/api/generations/history?')));
    assert(f.calls.every((call) => call.method === 'GET'));
  });
});

test('legacy recent-only mode explicitly rejects a full-history cursor and still applies kind filtering', async () => {
  await fixture(async (f) => {
    const tools = f.make(false);
    const page = await value(tools, 'get_media_job', { kind: 'video' });
    assert.equal(page.coverage, 'recent-only');
    assert.equal(page.complete, false);
    assert(page.jobs.every((j: { kind: string }) => j.kind === 'video'));
    assert.match((await value(tools, 'get_media_job', { cursor: '40' })).error, /近期列表/);
    assert.equal(f.calls.length, 1);
  });
});
