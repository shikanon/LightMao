import { normalizeContext } from '@earendil-works/pi-ai';
import { arkStream, gatewayAgentModel } from './provider.ts';
import type { CloudBootstrap } from '../../packages/shared/types.ts';
import { safeDiagnosticText } from '../../packages/shared/provider-error.ts';

// Only for choices that have to precede the next agent turn. No application
// authority, tools, local paths, images or history are given to this request.
export async function interpretMessage(
  apiUrl: string,
  token: string,
  bootstrap: CloudBootstrap,
  systemPrompt: string,
  input: Record<string, unknown>,
  signal?: AbortSignal,
): Promise<unknown> {
  const model = gatewayAgentModel(apiUrl, bootstrap, 'main');
  model.maxTokens = Math.min(model.maxTokens, 2048);
  const limit = AbortSignal.timeout(45000);
  const stop = signal ? AbortSignal.any([signal, limit]) : limit;
  const stream = arkStream(token)(
    model,
    normalizeContext({
      systemPrompt,
      messages: [
        {
          role: 'user',
          timestamp: Date.now(),
          content: [{ type: 'text', text: JSON.stringify(input) }],
        },
      ],
    }),
    {
      signal: stop,
      onPayload: (raw) => ({ ...(raw as object), response_format: { type: 'json_object' } }),
    },
  );
  for await (const event of stream) {
    stop.throwIfAborted();
    if (event.type === 'error')
      throw Error(
        '意图识别未完成。' + safeDiagnosticText(event.error.errorMessage || '', 300, [token]),
      );
    if (event.type === 'done' && event.reason === 'stop') {
      const raw = event.message.content
        .flatMap((c) => (c.type === 'text' ? [c.text] : []))
        .join('');
      try {
        return JSON.parse(raw);
      } catch {
        break;
      }
    }
  }
  throw Error('未收到完整的结构化意图，未改变原有设置。');
}
