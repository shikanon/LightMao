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
 * Real host-side model call for the offline dream step. It reuses the same
 * gateway routing, expected-model headers and request budget as the rest of the
 * host. It is only invoked from an explicit, write-authorized human action;
 * its output is always treated as untrusted candidate data.
 */
export function createGatewayDreamComplete(deps: {
  apiUrl: string;
  token: string;
  bootstrap: CloudBootstrap;
  defaultSignal?: AbortSignal;
}): DreamComplete {
  return async (input: DreamCompleteInput) => {
    const review = modelForAgentRole(deps.bootstrap, 'review');
    const model = gatewayAgentModel(deps.apiUrl, deps.bootstrap, 'review');
    const payload = finalModelRequestPayload(
      {
        model: review.modelId,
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
      let message = '离线整合模型调用失败';
      try {
        const body = JSON.parse(text) as { error?: { message?: string } | string };
        message = typeof body.error === 'string' ? body.error : body.error?.message || message;
      } catch {
        /* keep default */
      }
      throw Object.assign(new Error(message), { statusCode: response.status });
    }
    const json = JSON.parse(text) as {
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
    if (!out.trim()) throw new Error('离线整合模型返回为空');
    return { text: out, model: json.model || review.modelId };
  };
}
