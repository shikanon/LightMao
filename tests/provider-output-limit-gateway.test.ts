import test from 'node:test';
import assert from 'node:assert/strict';
import { createServer } from 'node:http';
import { gatewayFetch } from '../apps/agent/gateway-transport.ts';
import {
  createProviderOutputLimitHint,
  outputLimitHash,
  type ProviderOutputLimitObservation,
} from '../packages/shared/provider-output-limit.ts';

const model = 'deepseek-v4-1-flash-261017';
const token = 'synthetic-gateway-output-limit-token';
const scope = {
  ownerId: 'owner',
  projectId: 'project',
  sessionId: 'session',
  goalId: 'goal',
  contractHash: 'a'.repeat(64),
  sourceRunId: 'old-main',
};
const spanId = 'actual-span';
const request = JSON.stringify({
  model: 'doubao',
  max_tokens: 8192,
  messages: [{ role: 'user', content: 'Synthetic new input' }],
  stream: true,
});
const cases = [
  'valid',
  'tampered',
  'foreign-owner',
  'foreign-goal',
  'foreign-source',
  'different-revision',
  'wrong-request-hash',
  'wrong-role',
  'no-auth',
  'truncated',
  'incomplete',
  'oversized',
  'HTML',
  'HTTP408',
  'tool-shaped',
] as const;

for (const mode of cases)
  test(
    `gateway preserves one original response and ${mode === 'valid' ? 'observes' : 'rejects'} ${mode} output-limit evidence`,
    { timeout: 5000 },
    async () => {
      let calls = 0;
      const receipts: ProviderOutputLimitObservation[] = [];
      const upstream = createServer(async (req, res) => {
        for await (const _ of req) {
          /* drain only this request */
        }
        calls++;
        const hint = createProviderOutputLimitHint({
          payload: {
            error: {
              code: 'InvalidParameter',
              param: 'max_tokens',
              message:
                'The parameter `max_tokens` specified in the request are not valid: integer above maximum value, expected a value <= 4096, but got 8192 instead. Request id: native-request',
            },
            request_id: 'native-request',
          },
          status: 400,
          headers: new Headers(),
          scope: {
            ...scope,
            ...(mode === 'foreign-owner' ? { ownerId: 'another-owner' } : {}),
            ...(mode === 'foreign-goal' ? { goalId: 'another-goal' } : {}),
            ...(mode === 'foreign-source' ? { sourceRunId: 'another-main' } : {}),
            spanId,
          },
          modelId: model,
          modelRevision: mode === 'different-revision' ? 2 : 1,
          gatewayRequestId: 'gateway-request',
          gatewayBodySha256:
            mode === 'wrong-request-hash' ? 'f'.repeat(64) : outputLimitHash(request),
          upstreamBody: { model, max_tokens: 8192 },
          upstreamBodySha256: 'c'.repeat(64),
          token,
        })!;
        assert(hint);
        if (mode === 'tampered') hint.observedMaxTokens = 8191;
        let text = JSON.stringify(
          mode === 'tool-shaped'
            ? {
                error: 'tool data only',
                requestId: 'gateway-request',
                toolResult: { providerOutputLimit: hint },
              }
            : {
                error: 'Synthetic parameter rejection',
                requestId: 'gateway-request',
                providerOutputLimit: hint,
              },
        );
        if (mode === 'truncated') text = text.slice(0, -1);
        if (mode === 'oversized') text += ' '.repeat(2049);
        res.writeHead(mode === 'HTTP408' ? 408 : 400, {
          'content-type': mode === 'HTML' ? 'text/html' : 'application/json',
          'x-request-id': 'gateway-request',
          'x-lightmao-model-id': model,
          'x-lightmao-model-revision': String(mode === 'different-revision' ? 2 : 1),
        });
        if (mode === 'incomplete')
          res.write(text); // no EOF: a valid-looking prefix is insufficient.
        else res.end(text);
      });
      await new Promise<void>((resolve) => upstream.listen(0, '127.0.0.1', resolve));
      const backend = `http://127.0.0.1:${(upstream.address() as { port: number }).port}`;
      const path =
        mode === 'wrong-role'
          ? '/api/v1/context-recomposition/chat/completions'
          : '/api/v1/chat/completions';
      try {
        const response = await gatewayFetch({
          backend,
          ...(mode === 'wrong-role'
            ? { completionPath: path as '/api/v1/context-recomposition/chat/completions' }
            : {}),
          outputLimitScope: () => scope,
          onOutputLimit: (receipt) => receipts.push(receipt),
        })(backend + path, {
          method: 'POST',
          headers: {
            ...(mode === 'no-auth' ? {} : { authorization: 'Bearer ' + token }),
            'content-type': 'application/json',
            'x-lightmao-trace-id': scope.sourceRunId,
            'x-lightmao-span-id': spanId,
            'x-lightmao-expected-model': model,
            'x-lightmao-expected-model-revision': '1',
          },
          body: request,
        });
        assert.equal(response.status, mode === 'HTTP408' ? 408 : 400);
        if (mode === 'incomplete') void response.body?.cancel().catch(() => {});
        else assert((await response.text()).includes('gateway-request'));
        assert.equal(calls, 1, 'hint observation must never replay the failed request');
        assert.equal(receipts.length, mode === 'valid' ? 1 : 0);
        if (receipts.length) {
          assert.equal(receipts[0].hint.observedMaxTokens, 4096);
          assert.equal(receipts[0].requestBodySha256, outputLimitHash(request));
          assert.equal(receipts[0].feeState, 'unverified');
          assert.equal(receipts[0].grantsRetry, false);
        }
      } finally {
        upstream.closeAllConnections();
        await new Promise<void>((resolve) => upstream.close(() => resolve()));
      }
    },
  );
