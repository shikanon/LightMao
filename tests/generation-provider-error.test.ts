import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createServer } from 'node:http';
import { mkdtemp, rm } from 'node:fs/promises';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { randomUUID } from 'node:crypto';
import { setTimeout as delay } from 'node:timers/promises';
import { createApi } from '../apps/api/server.ts';
import { createMediaTools } from '../apps/agent/media-tools.ts';
import type { IsolatedExecutor } from '../apps/agent/isolation.ts';
import type { GenerationJob } from '../packages/shared/types.ts';
import { providerFailureSummary } from '../packages/shared/provider-error.ts';

const key = 'fixture-only-ark-credential-never-a-real-key-127389';
const signedSecret = 'fixture-signed-url-secret';
const bearer = 'fixture-other-bearer-secret';
const hidden = 'fixture-nested-debug-secret';
function body() {
  return {
    error: {
      code: 'InvalidParameter.Size',
      type: 'invalid_request_error',
      param: 'size',
      message: `The size 720x1558 is rejected by this HTTP fixture. Expected provider-supported dimensions. Bearer ${bearer}; key=${key}; source=https://private.example.test/object?token=${key}&Signature=${signedSecret}`,
      api_key: key,
      token: hidden,
      signed_url: `https://private.example.test/object?Signature=${signedSecret}`,
    },
    request_id: 'native-provider-request-400-first',
    authorization: 'Bearer ' + key,
    debug: { headers: { Authorization: 'Bearer ' + bearer }, prompt: hidden, raw: hidden },
  };
}
function safe(serialized: string) {
  for (const secret of [
    key,
    bearer,
    hidden,
    signedSecret,
    'private.example.test',
    'Bearer ',
    Buffer.from(key).toString('base64'),
    encodeURIComponent(key),
  ])
    assert(
      !serialized.includes(secret),
      'provider diagnostics must not publish credentials or URLs',
    );
}

test('provider diagnostic allowlist preserves actionable fields and excludes secret fields/URLs, including a credential inside a signed URL', () => {
  const summary = providerFailureSummary(
    400,
    body(),
    new Headers({ 'x-request-id': 'fallback-header-id', 'set-cookie': hidden }),
    [key],
  );
  assert.match(summary, /^HTTP 400 /);
  const detail = JSON.parse(summary.slice('HTTP 400 '.length));
  assert.equal(detail.code, 'InvalidParameter.Size');
  assert.equal(detail.param, 'size');
  assert.equal(detail.requestId, 'native-provider-request-400-first');
  assert.match(detail.message, /The size 720x1558 is rejected/);
  assert(!Object.hasOwn(detail, 'debug'));
  assert(!Object.hasOwn(detail, 'authorization'));
  safe(summary);
  const legacy = providerFailureSummary(
    400,
    {
      ResponseMetadata: {
        RequestId: 'legacy-native-request',
        Error: {
          Code: 'InvalidParameter.Model',
          Message: 'Configured model rejects this fixture parameter',
        },
      },
    },
    new Headers(),
    [key],
  );
  assert.match(legacy, /InvalidParameter.Model/);
  assert.match(legacy, /legacy-native-request/);
  const bounded = providerFailureSummary(
    400,
    {
      error: { code: 'Invalid', param: 'size', message: '"\\'.repeat(9000) },
      request_id: 'bounded-request',
    },
    new Headers(),
    [key],
  );
  assert(bounded.length <= 1450);
  assert.equal(JSON.parse(bounded.slice('HTTP 400 '.length)).requestId, 'bounded-request');
});

test(
  'actual HTTP400 keeps the original safe provider cause on the same failed Job and Agent query, without resubmission through idempotency or restart',
  { timeout: 15000 },
  async () => {
    const dir = await mkdtemp(join(tmpdir(), 'lm-provider-error-'));
    let posts = 0;
    const upstream = createServer(async (request, response) => {
      for await (const _ of request) {
        /* consume exactly the original submit */
      }
      posts++;
      response.writeHead(400, {
        'content-type': 'application/json',
        'x-request-id': 'actual-http-header-id',
      });
      response.end(JSON.stringify(body()));
    });
    await new Promise<void>((resolve) => upstream.listen(0, '127.0.0.1', resolve));
    const options = {
      dataDir: dir,
      demo: true,
      arkKey: key,
      arkBase: `http://127.0.0.1:${(upstream.address() as { port: number }).port}/api/v3`,
      generationPollMs: 10,
    };
    let api = await createApi(options);
    await api.app.listen({ host: '127.0.0.1', port: 0 });
    try {
      const login = (
        await api.app.inject({ method: 'POST', url: '/api/auth/demo', payload: {} })
      ).json();
      const owner = login.user.id,
        headers = { authorization: 'Bearer ' + login.token };
      await api.app.inject({ method: 'GET', url: '/api/bootstrap', headers });
      const runId = randomUUID(),
        input = {
          requestId: runId + ':original-submit',
          projectId: randomUUID(),
          sessionId: randomUUID(),
          kind: 'image',
          name: 'Safe provider rejection',
          prompt: 'Unbilled HTTP400 fixture',
          size: '720x1558',
        };
      const created = await api.app.inject({
        method: 'POST',
        url: '/api/generations',
        headers,
        payload: input,
      });
      assert.equal(created.statusCode, 202, created.body);
      const originalId = created.json<GenerationJob>().id;
      const deadline = Date.now() + 5000;
      while (api.generations.get(owner, originalId).status !== 'failed' && Date.now() < deadline)
        await delay(10);
      const failed = api.generations.get(owner, originalId);
      assert.equal(failed.status, 'failed');
      assert.equal(failed.id, originalId);
      assert.equal(failed.requestId, input.requestId);
      assert.match(failed.error!, /HTTP 400/);
      assert.match(failed.error!, /InvalidParameter.Size/);
      assert.match(failed.error!, /720x1558/);
      assert.match(failed.error!, /"param":"size"/);
      assert.match(failed.error!, /native-provider-request-400-first/);
      safe(JSON.stringify(failed));
      safe(JSON.stringify(api.store.get('generation', originalId, owner)));
      assert(
        !Object.hasOwn(failed, 'firstProviderError'),
        'private first-error receipt is not duplicated in the public Job',
      );
      const reports: GenerationJob[] = [];
      const tools = createMediaTools({
        apiUrl: api.app.listeningOrigin,
        token: login.token,
        projectId: input.projectId,
        sessionId: input.sessionId,
        runId,
        runIds: new Set([runId]),
        root: dir,
        executor: {} as IsolatedExecutor,
        allowed: ['get_media_job', 'wait_media_job'],
        assetIds: new Set(),
        report: (job) => reports.push(job),
      });
      for (const name of ['get_media_job', 'wait_media_job']) {
        const queried = await tools
          .find((tool) => tool.name === name)!
          .execute('read-original-' + name, { jobId: originalId });
        const result = JSON.parse(
          queried.content
            .filter((part) => part.type === 'text')
            .map((part) => part.text)
            .join('\n'),
        );
        assert.equal(result.jobId, originalId);
        assert.equal(result.status, 'failed');
        assert.equal(result.error, failed.error);
        assert.equal((queried.details as { failed?: boolean }).failed, true);
        safe(JSON.stringify(queried));
      }
      const repeated = await api.app.inject({
        method: 'POST',
        url: '/api/generations',
        headers,
        payload: input,
      });
      assert.equal(repeated.json<GenerationJob>().id, originalId);
      await delay(40);
      assert.equal(
        posts,
        1,
        'known rejection, queries and duplicate requestId never retry the provider POST',
      );
      const usage = api.store.get<{ upstreamStatus: number; status: string }>('usage', originalId)!;
      assert.equal(usage.upstreamStatus, 400);
      assert.equal(usage.status, 'failed');
      await api.app.close();
      api = await createApi(options);
      assert.equal(api.generations.get(owner, originalId).error, failed.error);
      assert.equal(api.generations.create(owner, input).id, originalId);
      await delay(40);
      assert.equal(posts, 1);
      assert.equal(api.store.list('generation', owner).length, 1);
      assert(reports.every((job) => job.id === originalId));
    } finally {
      await api.app.close();
      upstream.closeAllConnections();
      await new Promise<void>((resolve) => upstream.close(() => resolve()));
      await rm(dir, { recursive: true, force: true });
    }
  },
);

test(
  'oversized or non-JSON upstream errors never echo their body and keep an actual header request ID',
  { timeout: 10000 },
  async () => {
    const dir = await mkdtemp(join(tmpdir(), 'lm-provider-error-limit-'));
    let posts = 0;
    const upstream = createServer(async (request, response) => {
      let raw = '';
      for await (const chunk of request) raw += chunk;
      const mode = JSON.parse(raw).prompt;
      posts++;
      response.writeHead(400, {
        'content-type': mode === 'html' ? 'text/html' : 'application/json',
        'x-request-id': 'bounded-http-request-' + mode,
      });
      response.end(
        mode === 'html'
          ? `<html>Bearer ${bearer} ${hidden}</html>`
          : JSON.stringify({ error: { message: key.repeat(5000) } }),
      );
    });
    await new Promise<void>((resolve) => upstream.listen(0, '127.0.0.1', resolve));
    const api = await createApi({
      dataDir: dir,
      demo: true,
      arkKey: key,
      arkBase: `http://127.0.0.1:${(upstream.address() as { port: number }).port}/api/v3`,
      generationPollMs: 10,
    });
    try {
      const login = (
        await api.app.inject({ method: 'POST', url: '/api/auth/demo', payload: {} })
      ).json();
      const owner = login.user.id;
      for (const prompt of ['large', 'html']) {
        const job = api.generations.create(owner, {
          requestId: randomUUID(),
          projectId: randomUUID(),
          sessionId: randomUUID(),
          kind: 'image',
          name: 'Bounded rejection',
          prompt,
        });
        const deadline = Date.now() + 4000;
        while (api.generations.get(owner, job.id).status !== 'failed' && Date.now() < deadline)
          await delay(10);
        const failed = api.generations.get(owner, job.id);
        assert.equal(failed.status, 'failed');
        assert.match(failed.error!, /omitted_unreadable_or_over_limit/);
        assert.match(failed.error!, new RegExp('bounded-http-request-' + prompt));
        assert(failed.error!.length < 1600);
        safe(JSON.stringify(failed));
      }
      await delay(40);
      assert.equal(posts, 2, 'one POST per explicit fixture request and no automatic retries');
    } finally {
      await api.app.close();
      upstream.closeAllConnections();
      await new Promise<void>((resolve) => upstream.close(() => resolve()));
      await rm(dir, { recursive: true, force: true });
    }
  },
);
