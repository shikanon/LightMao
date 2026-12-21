import { AsyncLocalStorage } from 'node:async_hooks';
import { reviewedDreamModel } from './dream-evidence.ts';
import type { CloudBootstrap } from '../../packages/shared/types.ts';
import {
  agentModelRoleHeaders,
  modelForAgentRole,
} from '../../packages/shared/agent-model-routing.ts';
import { gatewayFetch } from './gateway-transport.ts';
import { gatewayAgentModel } from './provider.ts';
import { finalModelRequestPayload } from './model-request-budget.ts';
import type { DreamComplete, DreamCompleteInput } from './project-dream-candidates.ts';

/**
 * Host-side review call for history review and independent consultation. It reuses the same
 * gateway routing, expected-model headers and request budget as the rest of the
 * host. Callers must verify the relevant permission before dispatch,
 * its output is always treated as untrusted candidate data.
 */
export function createGatewayReviewComplete(deps: {
  apiUrl: string;
  token: string;
  bootstrap: CloudBootstrap;
  defaultSignal?: AbortSignal;
}): DreamComplete {
  const review = modelForAgentRole(deps.bootstrap, 'review');
  // Bind both generation and verification to the caller's personal routing context.
  return reviewedDreamModel(
    AsyncLocalStorage.bind(async (input: DreamCompleteInput) => {
      const model = gatewayAgentModel(deps.apiUrl, deps.bootstrap, 'review');
      const payload = finalModelRequestPayload(
        {
          // The gateway accepts its chat alias; role headers bind the physical model.
          model: 'doubao',
          response_format: { type: 'json_object' },
          reasoning_effort: 'none',
          messages: [
            { role: 'system', content: input.system },
            { role: 'user', content: input.prompt },
          ],
          temperature: 0,
          max_tokens: 2400,
        },
        model,
      );
      const signal = AbortSignal.any([
        AbortSignal.timeout(60_000),
        ...(input.signal ? [input.signal] : []),
        ...(deps.defaultSignal ? [deps.defaultSignal] : []),
      ]);
      const response = await gatewayFetch({ backend: deps.apiUrl, signal })(
        deps.apiUrl + '/api/v1/chat/completions',
        {
          method: 'POST',
          redirect: 'error',
          signal,
          body: JSON.stringify(payload),
          headers: {
            authorization: 'Bearer ' + deps.token,
            'content-type': 'application/json',
            'x-lightmao-expected-model': encodeURIComponent(review.modelId),
            'x-lightmao-expected-model-revision': String(review.revision || 0),
            ...agentModelRoleHeaders(deps.bootstrap, 'review'),
          },
        },
      );
      const text = await response.text();
      if (!response.ok) {
        let message = '审阅模型调用失败';
        try {
          const body = JSON.parse(text) as { error?: { message?: string } | string };
          message = typeof body.error === 'string' ? body.error : body.error?.message || message;
        } catch {
          /* keep default */
        }
        throw Object.assign(new Error(message), { statusCode: response.status });
      }
      const json = JSON.parse(text) as {
        usage?: { total_tokens?: number };
        choices?: { message?: { content?: unknown } }[];
        model?: string;
      };
      const content = json.choices?.[0]?.message?.content;
      const out =
        typeof content === 'string'
          ? content
          : Array.isArray(content)
            ? content
                .map((part) =>
                  typeof part === 'string' ? part : ((part as { text?: string })?.text ?? ''),
                )
                .join('')
            : '';
      if (!out.trim()) throw new Error('审阅模型返回为空');
      return { text: out, model: json.model || review.modelId, tokens: json.usage?.total_tokens };
    }),
    JSON.stringify([
      'review-v2',
      review.modelId,
      review.revision ?? 0,
      deps.bootstrap.agentModelRouting?.revision,
    ]),
  );
}

export const createGatewayDreamComplete = createGatewayReviewComplete;
