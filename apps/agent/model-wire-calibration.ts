import { createHash } from 'node:crypto';
import type { Api, AssistantMessage, Model, ProviderResponse } from '@earendil-works/pi-ai';
import { modelProtocolPayload } from '../../packages/shared/model-protocol.ts';

type Identity = Pick<Model<Api>, 'id' | 'api' | 'provider'> &
  Partial<Pick<Model<Api>, 'baseUrl' | 'headers'>>;
type Segment = { key: string; bytes: number };
export interface WireCalibration {
  identity: string;
  actualInputTokens: number;
  segments: Segment[];
  requestBodySha256: string;
  responseRequestId: string;
}
const object = (v: unknown): v is Record<string, unknown> =>
  !!v && typeof v === 'object' && !Array.isArray(v);
const hash = (v: unknown) => createHash('sha256').update(JSON.stringify(v)).digest('hex');
const nonnegative = (v: unknown): v is number => Number.isSafeInteger(v) && Number(v) >= 0;
export const wireModelIdentity = (m: Identity) =>
  hash([m.id, m.api, m.provider, m.baseUrl, m.headers?.['X-Lightmao-Expected-Model-Revision'],
    m.headers?.['X-Lightmao-Agent-Role'], m.headers?.['X-Lightmao-Expected-Selection-Revision']]);

/** Exact paragraphs retain stable policy/source sections despite refreshed host
 * timestamps. Every new fragment pays its full UTF8 bytes plus framing. Removed
 * input is never subtracted from the observed cost; duplicate fragments can only
 * reuse their original multiplicity. This is an upper estimate, not a tokenizer. */
function segments(payload: unknown): Segment[] | undefined {
  if (!object(payload) || !Array.isArray(payload.messages)) return;
  if (payload.tools !== undefined && !Array.isArray(payload.tools)) return;
  const result: Segment[] = [];
  const add = (kind: string, value: unknown) => {
    const v = { kind, value };
    result.push({ key: hash(v), bytes: Buffer.byteLength(JSON.stringify(v)) + 128 });
  };
  for (const message of payload.messages) {
    if (!object(message)) return;
    const { content, ...frame } = message;
    add('message-frame', frame);
    // A tool result is one provider message. Many blank lines (e.g. Markdown
    // or CLI output) are not additional frames. A changed tool body pays for
    // every serialized byte, with no partial credit from similar old output.
    if (message.role === 'tool' || typeof content !== 'string') add('message-content', content);
    else {
      const parts = content.split(/(\n{2,})/);
      // Unusual input cannot make a calibration retain an unbounded index.
      if (parts.length > 4096) add('message-content', content);
      else for (const part of parts) if (part) add('paragraph', part);
    }
  }
  for (const tool of (payload.tools ?? []) as unknown[]) add('tool', tool);
  return result.length <= 16384 ? result : undefined;
}

export function calibratedWireInput(
  payload: unknown,
  model: Identity,
  observation?: WireCalibration,
): number | undefined {
  if (!observation || observation.identity !== wireModelIdentity(model)) return;
  const current = segments(payload);
  if (!current) return;
  const known = new Map<string, number>();
  for (const v of observation.segments) known.set(v.key, (known.get(v.key) || 0) + 1);
  let added = 0;
  for (const v of current) {
    const n = known.get(v.key) || 0;
    if (n) known.set(v.key, n - 1);
    else added += v.bytes;
  }
  return observation.actualInputTokens + added + 1024;
}

/** One tracker per host Trace stream (owner/run/phase). A request can calibrate
 * later input only after its exact outgoing bytes, gateway model identity and
 * successful SDK usage have all been observed. No model-authored receipt is used. */
export class WireCalibrationTracker {
  private latest?: WireCalibration;
  read(model: Identity) {
    return this.latest?.identity === wireModelIdentity(model) ? this.latest : undefined;
  }
  begin(model: Identity) {
    const identity = wireModelIdentity(model);
    let prepared: { bodyHash: string; segments: Segment[] } | undefined;
    let dispatched = false;
    let verifiedResponse = false;
    let responseRequestId = '';
    return {
      request: (body: unknown) => {
        prepared = undefined;
        if (!object(body) || !model.provider.startsWith('lightmao:')) return;
        const parts = segments(body);
        if (!parts) return;
        // arkStream performs the protocol normalization after Trace's hook.
        const protocol = modelProtocolPayload(model.provider.slice('lightmao:'.length), body, {
          combinedOutputTokens: Number(body.max_completion_tokens ?? body.max_tokens),
        });
        prepared = { bodyHash: hash(protocol), segments: parts };
      },
      httpRequest: (bodyHash?: string) => {
        dispatched = !!prepared && bodyHash === prepared.bodyHash;
        verifiedResponse = false;
      },
      response: (response: ProviderResponse) => {
        let physical = '';
        try {
          physical = decodeURIComponent(response.headers['x-lightmao-model-id'] || '');
        } catch {}
        const revision = response.headers['x-lightmao-model-revision'];
        verifiedResponse =
          dispatched &&
          response.status === 200 &&
          physical === model.provider.slice('lightmao:'.length) &&
          /^(0|[1-9]\d*)$/.test(revision || '') &&
          revision === model.headers?.['X-Lightmao-Expected-Model-Revision'] &&
          /^[\w-]{1,128}$/.test(response.headers['x-request-id'] || '');
        responseRequestId = verifiedResponse ? response.headers['x-request-id']! : '';
      },
      result: (message: AssistantMessage) => {
        if (
          !prepared ||
          !dispatched ||
          !verifiedResponse ||
          !['stop', 'toolUse', 'length'].includes(message.stopReason) ||
          message.provider !== model.provider ||
          message.api !== model.api ||
          message.model !== model.id
        )
          return;
        const u = message.usage;
        if (![u.input, u.cacheRead, u.cacheWrite, u.output, u.totalTokens].every(nonnegative))
          return;
        const actualInputTokens = u.input + u.cacheRead + u.cacheWrite;
        if (
          !Number.isSafeInteger(actualInputTokens) ||
          actualInputTokens <= 0 ||
          u.totalTokens < actualInputTokens + u.output
        )
          return;
        this.latest = {
          identity,
          actualInputTokens,
          segments: prepared.segments,
          requestBodySha256: prepared.bodyHash,
          responseRequestId,
        };
      },
    };
  }
}
