import { test } from 'node:test';
import assert from 'node:assert/strict';
import { randomUUID, createHash } from 'node:crypto';
import { createServer } from 'node:http';
import { mkdtemp, rm } from 'node:fs/promises';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { Store } from '../packages/shared/store.ts';
import type { PerceptionJob } from '../packages/shared/perception.ts';
import { visualCriteria } from '../packages/shared/perception.ts';
import { PerceptionService } from '../apps/api/perception.ts';
import { ReferenceMediaService } from '../apps/agent/reference-media.ts';
import { createPerceptionTools } from '../apps/agent/perception-tools.ts';
import { TraceService } from '../apps/agent/trace.ts';

const owner = 'owner',
  project = 'project';
const sha = (s: string) => createHash('sha256').update(s).digest('hex');
async function fixture(fn: (f: any) => Promise<void>) {
  const root = await mkdtemp(join(tmpdir(), 'lm-perception-local-validation-'));
  const store = new Store(join(root, 'db'));
  let modelAuthorizations = 0;
  const service = new PerceptionService(store, {
    authorize: () => {
      modelAuthorizations++;
      throw Error('No model submission is authorized by this fixture');
    },
  });
  const wire: { method: string; path: string }[] = [];
  const server = createServer(async (req, res) => {
    wire.push({ method: req.method!, path: req.url! });
    res.setHeader('content-type', 'application/json');
    try {
      const caller = req.headers.authorization === 'Bearer owner-token' ? owner : 'foreign';
      const match = /^\/api\/perception\/([\w-]+)(\/revalidate)?$/.exec(req.url!);
      if (!match) throw Object.assign(Error('No model route'), { statusCode: 404 });
      const result =
        match[2] && req.method === 'POST'
          ? service.revalidate(caller, match[1])
          : req.method === 'GET'
            ? service.get(caller, match[1])
            : undefined;
      if (!result) throw Object.assign(Error('Unsupported method'), { statusCode: 405 });
      res.end(JSON.stringify(result));
    } catch (e: any) {
      res.writeHead(e.statusCode || 422);
      res.end(JSON.stringify({ error: e.message }));
    }
  });
  await new Promise<void>((done) => server.listen(0, '127.0.0.1', done));
  const references = new ReferenceMediaService(
    store,
    root,
    {} as any,
    {} as any,
    `http://127.0.0.1:${(server.address() as { port: number }).port}`,
    new TraceService(store),
  );
  const seed = (
    options: {
      status?: PerceptionJob['status'];
      usageStatus?: string;
      projectId?: string;
      noUsage?: boolean;
      incomplete?: boolean;
    } = {},
  ) => {
    const id = randomUUID(),
      usageId = randomUUID();
    const text = JSON.stringify({
      summary: '实际画面存在待改进项',
      observations: [],
      unknowns: ['音频未采样'],
      scores: visualCriteria.slice(0, options.incomplete ? 1 : 4).map((c) => ({
        criterion: c.id,
        score: 44,
        evidenceIds: ['actual-frame'],
        reason: '实际截图显示主体与参考仍有差距',
      })),
    });
    const job: PerceptionJob = {
      id,
      projectId: options.projectId || project,
      sessionId: 'chat',
      runId: 'run',
      requestId: 'original-' + id,
      purpose: 'score',
      model: 'fixture-original-model',
      status: options.status || 'failed',
      createdAt: '2026-11-04T00:00:00.000Z',
      updatedAt: '2026-11-04T00:00:00.000Z',
      inputSha256: sha('original input'),
      sourceVersion: sha('original source'),
      referenceVersion: sha('original reference'),
      rubricVersion: 'game-visual-v2',
      error: '原结构校验失败',
      inputManifest: [
        {
          id: 'actual-frame',
          kind: 'image',
          sha256: sha('original encoded image'),
          bytes: 42,
          seconds: 2,
        },
      ],
      ...(options.noUsage ? {} : { usageId }),
    };
    store.put('perception-job', owner, { ...job, ownerId: owner, key: sha(id) });
    store.put('perception-output', owner, { id, text });
    store.put('usage', 'system', {
      id: usageId,
      userId: owner,
      status: options.usageStatus || 'completed',
      totalTokens: 135,
    });
    return { job, text, usage: structuredClone(store.get('usage', usageId, 'system')) };
  };
  const tools = (token = 'owner-token', allowed = ['get_perception_result']) =>
    createPerceptionTools({
      references,
      playtests: {} as any,
      owner,
      project,
      session: 'chat',
      run: 'run',
      token,
      allowed,
      runs: new Set(['run']),
    });
  const invoke = async (args: unknown, signal?: AbortSignal, token?: string) => {
    const result = await tools(token)[0].execute('call', args, signal!);
    return {
      value: JSON.parse((result.content[0] as { text: string }).text),
      details: result.details,
    };
  };
  try {
    await fn({ store, seed, tools, invoke, wire, modelAuthorizations: () => modelAuthorizations });
  } finally {
    await references.close();
    await service.close();
    await new Promise<void>((done) => server.close(() => done()));
    store.close();
    await rm(root, { recursive: true, force: true });
  }
}

test('the Agent explicitly revalidates an original completed response without another model request, score change or lost failure receipt', async () => {
  await fixture(async (f) => {
    const original = f.seed();
    const first = await f.invoke({ jobId: original.job.id });
    assert.equal(first.value.status, 'failed');
    assert.deepEqual(first.value.originalResponseValidation.parameters, {
      jobId: original.job.id,
      revalidate: true,
    });
    assert.equal(
      f.wire.filter((w: any) => w.method === 'POST').length,
      0,
      'ordinary polling cannot mutate a failed result',
    );
    const recovered = await f.invoke({ jobId: original.job.id, revalidate: true });
    assert.equal(recovered.details.failed, undefined);
    assert.equal(recovered.value.status, 'completed');
    assert.equal(recovered.value.visualScore, 44);
    assert.equal(recovered.value.outputSha256, sha(original.text));
    assert.equal(recovered.value.sourceVersion, original.job.sourceVersion);
    assert.equal(recovered.value.referenceVersion, original.job.referenceVersion);
    assert.equal(recovered.value.rubricVersion, original.job.rubricVersion);
    assert.deepEqual(f.store.get('perception-output', original.job.id, owner), {
      id: original.job.id,
      text: original.text,
    });
    assert.deepEqual(f.store.get('usage', original.job.usageId, 'system'), original.usage);
    const receipts = f.store.list('perception-validation', owner);
    assert.equal(receipts.length, 1);
    assert.equal(receipts[0].previousStatus, 'failed');
    assert.equal(receipts[0].previousError, original.job.error);
    assert.equal(receipts[0].networkRequests, 0);
    await f.invoke({ jobId: original.job.id, revalidate: true });
    assert.equal(
      f.wire.filter((w: any) => w.method === 'POST').length,
      1,
      'an already validated response is read without another validation mutation',
    );
    assert.equal(f.modelAuthorizations(), 0);
  });
});

test('unknown, unfinished, foreign and disabled perception operations cannot turn validation into resubmission', async () => {
  await fixture(async (f) => {
    for (const status of ['unknown', 'interrupted', 'running', 'queued']) {
      const original = f.seed({ status });
      const result = await f.invoke({ jobId: original.job.id, revalidate: true });
      assert.equal(result.details.failed, true);
      assert.equal(f.store.get('perception-job', original.job.id, owner).status, status);
    }
    for (const options of [{ projectId: 'foreign-project' }, { noUsage: true }]) {
      const original = f.seed(options);
      assert.equal(
        (await f.invoke({ jobId: original.job.id, revalidate: true })).details.failed,
        true,
      );
    }
    const original = f.seed();
    assert.equal(
      (await f.invoke({ jobId: original.job.id, revalidate: true }, undefined, 'foreign-token'))
        .details.failed,
      true,
    );
    assert.deepEqual(f.tools('owner-token', []), []);
    assert.equal(f.wire.filter((w: any) => w.method === 'POST').length, 0);
    assert.equal(f.modelAuthorizations(), 0);
  });
});

test('local revalidation still rejects incomplete grading, unconfirmed billing and an aborted caller while preserving original evidence', async () => {
  await fixture(async (f) => {
    for (const options of [{ incomplete: true }, { usageStatus: 'interrupted' }]) {
      const original = f.seed(options);
      const result = await f.invoke({ jobId: original.job.id, revalidate: true });
      assert.equal(result.details.failed, true);
      assert.equal(f.store.get('perception-job', original.job.id, owner).status, 'failed');
      assert.deepEqual(f.store.get('perception-output', original.job.id, owner), {
        id: original.job.id,
        text: original.text,
      });
      assert.deepEqual(f.store.get('usage', original.job.usageId, 'system'), original.usage);
    }
    const original = f.seed(),
      before = f.wire.length;
    const controller = new AbortController();
    controller.abort();
    assert.equal(
      (await f.invoke({ jobId: original.job.id, revalidate: true }, controller.signal)).details
        .failed,
      true,
    );
    assert.equal(f.wire.length, before, 'aborted work cannot send a validation mutation');
    assert.equal(f.store.list('perception-validation', owner).length, 0);
    assert.equal(f.modelAuthorizations(), 0);
  });
});
