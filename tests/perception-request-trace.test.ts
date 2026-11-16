import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { createServer } from 'node:http';
import { mkdtemp, rm } from 'node:fs/promises';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { Store } from '../packages/shared/store.ts';
import { PerceptionService } from '../apps/api/perception.ts';
import { summarizeToolOutput } from '../apps/agent/tool-context.ts';
import { perceptionProtocolVersion, visualCriteria } from '../packages/shared/perception.ts';

const sha = (text: string) => createHash('sha256').update(text).digest('hex');
const owner = 'trace-owner';
const key = 'ARK_KEY_FIXTURE_SHOULD_NOT_APPEAR';
const png =
  'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVQIHWP4z8DwHwAFgAI/ScLbtAAAAABJRU5ErkJggg==';
const valid = JSON.stringify({
  summary: 'Observed only the supplied image',
  observations: [],
  unknowns: ['Motion/audio not established'],
});
const input = (requestId = 'trace-request') => ({
  requestId,
  projectId: 'trace-project',
  sessionId: 'trace-session',
  runId: 'trace-run',
  purpose: 'vision',
  question: 'Describe only the actual image',
  sourceVersion: sha('original source'),
  frames: [{ id: 'actual-frame', seconds: 3.5, mime: 'image/png', data: png }],
});
type Reply = {
  status?: number;
  text?: string;
  finish?: unknown;
  providerModel?: unknown;
  requestId?: string;
  drop?: boolean;
};
async function fixture(
  reply: Reply,
  run: (f: {
    store: Store;
    service: PerceptionService;
    calls: { text: string; body: any; requestAtArrival: any }[];
    apiUrl: string;
  }) => Promise<void>,
) {
  const root = await mkdtemp(join(tmpdir(), 'lm-perception-trace-'));
  const store = new Store(join(root, 'records.sqlite'));
  const calls: { text: string; body: any; requestAtArrival: any }[] = [];
  const upstream = createServer(async (req, res) => {
    let text = '';
    for await (const chunk of req) text += chunk;
    const latest = store.list<any>('perception-job', owner).at(-1)!;
    calls.push({
      text,
      body: JSON.parse(text),
      requestAtArrival: store.get('perception-request', latest.id, owner),
    });
    if (reply.drop) {
      res.destroy();
      return;
    }
    res.writeHead(reply.status || 200, {
      'content-type': 'application/json',
      'x-request-id': reply.requestId || 'provider-request-safe-123',
      'set-cookie': 'not-for-archive=COOKIE_CANARY',
    });
    res.end(
      JSON.stringify(
        reply.status && reply.status !== 200
          ? {
              error: {
                message: 'PRIVATE_HTTP_ERROR_BODY ' + key,
                request_id: 'https://provider.invalid/?signature=SIGNED_CANARY',
              },
            }
          : {
              id: 'chatcmpl-original-123',
              model: reply.providerModel ?? 'provider.actual-v1',
              choices: [
                {
                  finish_reason: reply.finish ?? 'stop',
                  message: { content: reply.text ?? valid },
                },
              ],
              usage: {
                prompt_tokens: 17,
                completion_tokens: 23,
                total_tokens: 40,
                completion_tokens_details: { reasoning_tokens: 0 },
                privateField: key,
              },
            },
      ),
    );
  });
  await new Promise<void>((resolve) => upstream.listen(0, '127.0.0.1', resolve));
  const apiUrl = `http://127.0.0.1:${(upstream.address() as { port: number }).port}`;
  const service = new PerceptionService(store, {
    arkKey: key,
    arkBase: apiUrl,
    authorize: (caller) => assert.equal(caller, owner),
  });
  try {
    await run({ store, service, calls, apiUrl });
  } finally {
    await service.close();
    upstream.closeAllConnections();
    await new Promise<void>((resolve) => upstream.close(() => resolve()));
    store.close();
    await rm(root, { recursive: true, force: true });
  }
}
function integrity(value: any) {
  const { sha256, ...body } = value;
  assert.equal(sha(JSON.stringify(body)), sha256);
}

test('attachment vision sends short frame labels and accepts only evidence bound to that request', async () => {
  const reference = 'reference-attachment-11111111-1111-4111-8111-111111111111';
  const actual = 'actual-attachment-22222222-2222-4222-8222-222222222222-frame-0';
  const labels = { [reference]: 'reference-attachment-1', [actual]: 'actual-attachment-2' };
  const request = {
    ...input('attachment:' + sha('fixture attachment')),
    frames: [
      { ...input().frames[0], id: reference, seconds: 0 },
      { ...input().frames[0], id: actual, seconds: 3.5 },
    ],
  };
  for (const id of [labels[actual], 'actual-attachment-3']) {
    const raw = JSON.stringify({
      summary: 'Frame observations',
      observations: [
        { evidenceId: labels[reference], text: 'Reference frame visible', confidence: 0.9 },
        { evidenceId: id, text: 'Actual frame visible', confidence: 0.9, startSeconds: 3.5 },
      ],
      unknowns: [],
    });
    await fixture({ text: raw }, async ({ store, service, calls }) => {
      const created = await service.submit(owner, request);
      const done = await service.wait(owner, created.id, 5);
      const wire = calls[0];
      const parts = wire.body.messages[1].content;
      assert.deepEqual(JSON.parse(parts[0].text).evidence, [
        { id: labels[reference], kind: 'image', seconds: 0 },
        { id: labels[actual], kind: 'image', seconds: 3.5 },
      ]);
      assert(parts[1].text.includes(labels[reference]));
      assert(parts[3].text.includes(labels[actual]));
      assert(!wire.text.includes(reference) && !wire.text.includes(actual));
      const recorded = wire.requestAtArrival;
      integrity(recorded);
      assert.deepEqual(recorded.evidenceLabels, labels);
      assert.deepEqual(recorded.evidenceManifest, done.inputManifest);
      assert.deepEqual(done.inputManifest.map((frame) => frame.id), [reference, actual]);
      assert.equal(store.get<any>('perception-output', done.id, owner).text, raw);
      if (id === labels[actual]) {
        assert.equal(done.status, 'completed');
        assert.deepEqual(done.result?.observations.map((row) => row.evidenceId), [reference, actual]);
        assert.equal(done.result?.observations[1].startSeconds, 3.5);
        assert.equal(done.outputSha256, sha(raw));
      } else {
        assert.equal(done.status, 'failed');
        assert.throws(() => service.revalidate(owner, done.id), /不存在的观测证据/);
      }
      assert.equal(calls.length, 1);
    });
  }
});

test('one actual HTTP request is archived before POST with its exact system/body hash and safe text/manifest, without media, credentials, headers or URLs', async () => {
  await fixture({}, async ({ store, service, calls, apiUrl }) => {
    const request = {
      ...input(),
      question: `Inspect actual pixels. Authorization: Bearer BEARER_CANARY; api_key=${key}; https://storage.invalid/image?X-Amz-Signature=SIGNED_CANARY; data:image/png;base64,${png}; raw=${png}`,
    };
    const created = await service.submit(owner, request),
      done = await service.wait(owner, created.id, 5);
    assert.equal(done.status, 'completed');
    assert.equal(calls.length, 1);
    const recorded = store.get<any>('perception-request', done.id, owner)!;
    const response = store.get<any>('perception-response', done.id, owner)!;
    const wire = calls[0];
    assert.deepEqual(
      wire.requestAtArrival,
      recorded,
      'commit must precede the real network request',
    );
    integrity(recorded);
    integrity(response);
    assert.equal(recorded.protocolVersion, perceptionProtocolVersion);
    assert.equal(recorded.systemPrompt, wire.body.messages[0].content);
    assert.equal(recorded.systemPromptSha256, sha(wire.body.messages[0].content));
    assert.equal(recorded.requestBodySha256, sha(wire.text));
    assert.equal(recorded.requestBodyBytes, Buffer.byteLength(wire.text));
    assert.equal(recorded.parameters.model, wire.body.model);
    for (const name of ['stream', 'temperature', 'max_tokens', 'thinking', 'response_format'])
      assert.deepEqual(recorded.parameters[name], wire.body[name]);
    assert.deepEqual(recorded.evidenceManifest, done.inputManifest);
    assert.equal(
      recorded.evidenceManifest[0].sha256,
      createHash('sha256').update(Buffer.from(png, 'base64')).digest('hex'),
    );
    assert.equal(recorded.userTextSanitized, true);
    assert(recorded.sanitizedUserText.includes('Inspect actual pixels'));
    assert.equal(recorded.sanitizedUserTextSha256, sha(recorded.sanitizedUserText));
    const all = JSON.stringify([recorded, response]);
    for (const secret of [
      key,
      png,
      'BEARER_CANARY',
      'SIGNED_CANARY',
      'COOKIE_CANARY',
      apiUrl,
      'data:image/png',
      'https://storage.invalid',
    ])
      assert(!all.includes(secret), secret);
    assert(!Object.hasOwn(recorded, 'headers'));
    assert(!Object.hasOwn(recorded, 'body'));
    assert(!all.includes('image_url'));
    assert.equal(response.requestArchiveSha256, recorded.sha256);
    assert.equal(response.requestBodySha256, recorded.requestBodySha256);
    assert.equal(response.providerRequestId, 'provider-request-safe-123');
    assert.equal(response.providerResponseId, 'chatcmpl-original-123');
    assert.equal(response.providerModel, 'provider.actual-v1');
    assert.equal(response.finishReason, 'stop');
    assert.equal(response.httpStatus, 200);
    assert.equal(response.transportOutcome, 'received');
    assert.deepEqual(response.usage, {
      prompt_tokens: 17,
      completion_tokens: 23,
      total_tokens: 40,
      reasoning_tokens: 0,
    });
    assert.deepEqual(response.rawOutput, {
      kind: 'perception-output',
      id: done.id,
      sha256: sha(valid),
      bytes: Buffer.byteLength(valid),
      chars: valid.length,
    });
    assert.deepEqual(store.get('perception-output', done.id, owner), { id: done.id, text: valid });
    assert.equal(store.get('perception-request', done.id, 'other-owner'), undefined);
    assert.equal(store.get('perception-response', done.id, 'other-owner'), undefined);
    assert.throws(() => service.get('other-owner', done.id), /不存在/);
    assert.equal((await service.submit(owner, request)).id, done.id);
    assert.equal(calls.length, 1, 'same intent must never emit another request');
  });
});

test('length finishReason and original failed/raw/usage remain independently archived and cannot be overwritten by revalidation or another owner', async () => {
  const raw = '{"summary":"unfinished';
  await fixture({ text: raw, finish: 'length' }, async ({ store, service, calls }) => {
    const original = input('length-original');
    const created = await service.submit(owner, original),
      done = await service.wait(owner, created.id, 5);
    assert.equal(done.status, 'failed');
    const request = store.get<any>('perception-request', done.id, owner),
      response = store.get<any>('perception-response', done.id, owner);
    const before = JSON.stringify([
      request,
      response,
      store.get('perception-output', done.id, owner),
      store.get('usage', done.usageId!, 'system'),
    ]);
    assert.equal(response.finishReason, 'length');
    assert.equal(response.rawOutput.sha256, sha(raw));
    assert.equal(response.rawOutput.bytes, Buffer.byteLength(raw));
    assert.equal(store.get<any>('usage', done.usageId!, 'system').status, 'completed');
    assert.equal(response.usage.completion_tokens, 23);
    assert.throws(() => service.revalidate(owner, done.id));
    const append = (service as any).appendPerceptionArchive.bind(service);
    assert.throws(
      () => append(owner, 'perception-request', { ...request, requestBodySha256: sha('changed') }),
      /档案/,
    );
    assert.throws(
      () => append(owner, 'perception-response', { ...response, finishReason: 'stop' }),
      /档案/,
    );
    assert.throws(() => append('other-owner', 'perception-response', response), /档案/);
    assert.throws(() => append(owner, 'perception-request', request, true), /档案/);
    assert.equal(
      JSON.stringify([
        store.get('perception-request', done.id, owner),
        store.get('perception-response', done.id, owner),
        store.get('perception-output', done.id, owner),
        store.get('usage', done.usageId!, 'system'),
      ]),
      before,
    );
    assert.equal((await service.submit(owner, original)).id, done.id);
    assert.equal(calls.length, 1);
  });
});

test('a successful explicit local revalidation leaves original request/response/raw and completed billing byte-identical', async () => {
  await fixture({}, async ({ store, service, calls }) => {
    const created = await service.submit(owner, input('local-derivation')),
      done = await service.wait(owner, created.id, 5);
    const kinds = ['perception-request', 'perception-response', 'perception-output'];
    const archives = kinds.map((kind) => store.get(kind, done.id, owner));
    const usage = store.get('usage', done.usageId!, 'system');
    const row = store.get<any>('perception-job', done.id, owner);
    store.put('perception-job', owner, {
      ...row,
      status: 'failed',
      error: 'Old validator failure fixture',
    });
    assert.equal(service.revalidate(owner, done.id).status, 'completed');
    assert.deepEqual(
      kinds.map((kind) => store.get(kind, done.id, owner)),
      archives,
    );
    assert.deepEqual(store.get('usage', done.usageId!, 'system'), usage);
    assert.equal(store.list('perception-validation', owner).length, 1);
    assert.equal(calls.length, 1);
  });
});

test('HTTP rejection records safe status metadata and unsafe provider IDs are omitted, with no raw-error or automatic retry', async () => {
  await fixture(
    { status: 400, requestId: 'https://provider.invalid/?signature=SIGNED_CANARY' },
    async ({ store, service, calls }) => {
      const original = input('upstream-rejected');
      const created = await service.submit(owner, original),
        done = await service.wait(owner, created.id, 5);
      assert.equal(done.status, 'failed');
      const request = store.get<any>('perception-request', done.id, owner),
        response = store.get<any>('perception-response', done.id, owner);
      integrity(request);
      integrity(response);
      assert.equal(response.httpStatus, 400);
      assert.equal(response.transportOutcome, 'http_rejected');
      assert.equal(response.providerRequestId, null);
      assert.equal(response.finishReason, null);
      assert.equal(response.rawOutput, null);
      assert.equal(store.get('perception-output', done.id, owner), undefined);
      assert.equal(store.get<any>('usage', done.usageId!, 'system').status, 'upstream_400');
      assert(!JSON.stringify(response).includes('PRIVATE_HTTP_ERROR_BODY'));
      assert(!JSON.stringify(response).includes('SIGNED_CANARY'));
      assert.equal((await service.submit(owner, original)).id, done.id);
      assert.equal(calls.length, 1);
    },
  );
});

test('unknown transport keeps the committed request and unknown response metadata across restart without resubmitting', async () => {
  await fixture({ drop: true }, async ({ store, service, calls, apiUrl }) => {
    const original = input('transport-unknown');
    const created = await service.submit(owner, original),
      done = await service.wait(owner, created.id, 5);
    assert.equal(done.status, 'unknown');
    const request = store.get<any>('perception-request', done.id, owner),
      response = store.get<any>('perception-response', done.id, owner);
    assert(request);
    assert(response);
    assert.equal(response.httpStatus, null);
    assert.equal(response.transportOutcome, 'unknown');
    assert.equal(response.rawOutput, null);
    assert.equal(response.requestArchiveSha256, request.sha256);
    const reopened = new PerceptionService(store, {
      arkKey: key,
      arkBase: apiUrl,
      authorize: () => {},
    });
    try {
      assert.equal((await reopened.submit(owner, original)).id, done.id);
      assert.deepEqual(store.get('perception-request', done.id, owner), request);
      assert.deepEqual(store.get('perception-response', done.id, owner), response);
      assert.equal(calls.length, 1);
    } finally {
      await reopened.close();
    }
  });
});

test('raw output and response metadata commit atomically; a failed archive write leaves no partial output or retry', async () => {
  await fixture({}, async ({ store, service, calls }) => {
    store.db.exec(
      "CREATE TEMP TRIGGER fail_fixture_response BEFORE INSERT ON records WHEN NEW.kind='perception-response' BEGIN SELECT RAISE(ABORT,'fixture response archive failure'); END",
    );
    const original = input('atomic-response');
    const created = await service.submit(owner, original),
      done = await service.wait(owner, created.id, 5);
    assert.equal(done.status, 'failed');
    assert.match(done.error!, /原子化/);
    assert(store.get('perception-request', done.id, owner));
    assert.equal(store.get('perception-response', done.id, owner), undefined);
    assert.equal(store.get('perception-output', done.id, owner), undefined);
    assert.equal(
      store.get<any>('usage', done.usageId!, 'system').status,
      'completed',
      'a storage failure cannot erase an already completed model fee',
    );
    assert.equal((await service.submit(owner, original)).id, done.id);
    assert.equal(calls.length, 1);
  });
});

test('known calibration failures remain semantic failures with the exact raw response and completed fee, independent of the received HTTP trace', async () => {
  for (const band of [undefined, 'faithful']) {
    const raw = JSON.stringify({
      summary: 'Only fixture pixels',
      observations: [],
      unknowns: ['Not actual game acceptance'],
      scores: visualCriteria.map(({ id }) => ({
        criterion: id,
        evidenceIds: ['actual-frame'],
        reason: 'Some visual elements exist with clear gaps',
        ...(band ? { band } : {}),
        score: 40,
      })),
    });
    await fixture({ text: raw }, async ({ store, service, calls }) => {
      const original = {
        ...input('calibration-' + (band || 'missing')),
        purpose: 'score',
        referenceVersion: sha('original reference'),
        frames: [...input().frames, { ...input().frames[0], id: 'reference-frame' }],
      };
      const created = await service.submit(owner, original),
        done = await service.wait(owner, created.id, 5);
      assert.equal(done.status, 'failed');
      assert.equal(
        done.error,
        '模型分数与其质量档位矛盾或缺失，未形成有效评分；原始输出与收费回执已保留。',
      );
      assert.equal(done.visualScore, undefined);
      assert.equal(done.result, undefined);
      assert.equal(done.scoreDiagnostic?.status, 'invalid_score');
      assert.equal(done.scoreDiagnostic?.outputSha256, sha(raw));
      assert.deepEqual(done.scoreDiagnostic?.findings[0], {
        criterion: visualCriteria[0].id,
        evidenceIds: ['actual-frame'],
        reason: 'Some visual elements exist with clear gaps',
      });
      const summary = summarizeToolOutput('get_perception_result', JSON.stringify(done), false, 1200);
      assert.match(summary, /评分无效/);
      assert.match(summary, /clear gaps.*actual-frame/);
      assert.doesNotMatch(summary, /40\/100/);
      assert.equal(service.list(owner)[0].scoreDiagnostic, undefined);
      const request = store.get<any>('perception-request', done.id, owner),
        response = store.get<any>('perception-response', done.id, owner);
      assert.equal(request.rubricVersion, 'game-visual-v3');
      assert.equal(response.rubricVersion, 'game-visual-v3');
      assert.equal(response.transportOutcome, 'received');
      assert.equal(response.finishReason, 'stop');
      assert.equal(response.rawOutput.sha256, sha(raw));
      assert.equal(store.get<any>('perception-output', done.id, owner).text, raw);
      assert.equal(store.get<any>('usage', done.usageId!, 'system').status, 'completed');
      assert.equal((await service.submit(owner, original)).id, done.id);
      assert.throws(() => service.revalidate(owner, done.id), /质量档位/);
      assert.throws(() => service.get('another-owner', done.id), /不存在/);
      assert.equal(store.get<any>('perception-job', done.id, owner).status, 'failed');
      assert.equal(calls.length, 1);
    });
  }
});
