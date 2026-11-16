import { createHash, randomUUID } from 'node:crypto';
import {
  getCurrentTools,
  type Api,
  type AssistantMessage,
  type Model,
  type ProviderResponse,
  type TranscriptContext,
} from '@earendil-works/pi-ai';
import {
  MEASUREMENT_CONTEXT_INDEX,
  RECORD_CONTEXT_JSON,
  type Store,
} from '../../packages/shared/store.ts';

export const CONVERSATION_MEASUREMENT_KIND = 'conversation-measurement-v3';
export type MeasurementScope = {
  ownerId: string;
  projectId: string;
  sessionId: string;
  runId: string;
};
type Segment = { hash: string; bytes: number };
type Tool = { name: string; description: string; parameters: unknown };
type PhysicalModel = Pick<Model<Api>, 'id' | 'api' | 'provider'>;
export interface MeasurementRequestWitness {
  scope: MeasurementScope;
  spanId: string;
  phase: string;
  model: PhysicalModel;
  context: TranscriptContext;
  wire: unknown;
  baselinePayload: unknown;
}
/** These callbacks are installed by the host, never parsed from model input. */
export interface ModelTraceHooks {
  onRequest?: (value: MeasurementRequestWitness) => void;
  onHttpRequest?: (value: { spanId: string; bodySha256?: string }) => void;
  onResponse?: (value: {
    spanId: string;
    response: ProviderResponse;
    model: PhysicalModel;
  }) => void;
  onResult?: (value: { spanId: string; message: AssistantMessage }) => void;
}
export interface ConversationMeasurementSample extends MeasurementScope {
  id: string;
  protocol: 'conversation-measurement-v3';
  purpose: 'ordinary';
  modelKey: string;
  modelRevision: number;
  actualTokens: number;
  segments: Segment[];
  preparedProjectionSha256: string;
  preparedToolsSha256: string;
  spanId: string;
  requestBodySha256: string;
  observedBodySha256: string;
  responseRequestId: string;
  responseStatus: 200;
  provider: string;
  api: string;
  modelAlias: string;
  messageSha256: string;
  sha256: string;
}
const object = (v: unknown): v is Record<string, any> =>
  !!v && typeof v === 'object' && !Array.isArray(v);
const hash = (v: unknown) => createHash('sha256').update(JSON.stringify(v)).digest('hex');
const digest = (v: unknown): v is string => typeof v === 'string' && /^[a-f0-9]{64}$/.test(v);
const nonnegative = (v: unknown): v is number => Number.isSafeInteger(v) && (v as number) >= 0;
const sameScope = (a: MeasurementScope, b: MeasurementScope) =>
  ['ownerId', 'projectId', 'sessionId', 'runId'].every(
    (k) => a[k as keyof MeasurementScope] === b[k as keyof MeasurementScope],
  );
const toolHash = (tools: readonly Tool[]) =>
  hash(tools.map(({ name, description, parameters }) => ({ name, description, parameters })));
/** SDK transcript deltas retain declaration order. Compare complete unique
 * definitions independently of that order, without rewriting either input.
 * The receipt still records the exact prepared array hash above. */
function toolSetHash(tools: readonly Tool[]) {
  const names = new Set<string>();
  for (const tool of tools) {
    if (
      !object(tool) ||
      typeof tool.name !== 'string' ||
      !tool.name.length ||
      names.has(tool.name) ||
      typeof tool.description !== 'string' ||
      !object(tool.parameters)
    )
      return undefined;
    names.add(tool.name);
  }
  return toolHash(tools.slice().sort((a, b) => (a.name < b.name ? -1 : a.name > b.name ? 1 : 0)));
}
/** Match the prepared provider-facing messages; SDK cost/usage metadata is not
 * input, while thinking/tool arguments remain part of this private hash. */
export function measurementProjectionHash(messages: readonly unknown[]) {
  return hash(
    messages
      .filter((m) => object(m) && ['system', 'user', 'assistant', 'toolResult'].includes(m.role))
      .map((m) => {
        const v = m as Record<string, any>;
        return v.role === 'system'
          ? { role: v.role, content: v.content, sections: v.sections }
          : v.role === 'toolResult'
            ? { role: v.role, toolCallId: v.toolCallId, content: v.content }
            : { role: v.role, content: v.content };
      }),
  );
}
function wireTools(value: unknown): Tool[] | undefined {
  if (value === undefined) return [];
  if (!Array.isArray(value)) return;
  const tools: Tool[] = [];
  for (const item of value) {
    if (
      !object(item) ||
      item.type !== 'function' ||
      !object(item.function) ||
      typeof item.function.name !== 'string' ||
      typeof item.function.description !== 'string' ||
      !object(item.function.parameters)
    )
      return;
    tools.push(item.function as Tool);
  }
  return tools;
}
function signed(
  value: Omit<ConversationMeasurementSample, 'sha256'>,
): ConversationMeasurementSample {
  return { ...value, sha256: hash(value) };
}
function valid(
  value: unknown,
  scope: MeasurementScope,
  modelKey: string,
  revision: number,
): value is ConversationMeasurementSample {
  if (!object(value)) return false;
  const { sha256, ...body } = value;
  return (
    value.id === `${value.runId}:${value.spanId}:${value.requestBodySha256}` &&
    value.protocol === CONVERSATION_MEASUREMENT_KIND &&
    value.purpose === 'ordinary' &&
    value.ownerId === scope.ownerId &&
    value.projectId === scope.projectId &&
    value.sessionId === scope.sessionId &&
    typeof value.runId === 'string' &&
    value.modelKey === modelKey &&
    value.modelRevision === revision &&
    value.provider === 'lightmao:' + modelKey &&
    value.api === 'openai-completions' &&
    value.modelAlias === 'doubao' &&
    nonnegative(value.actualTokens) &&
    value.actualTokens > 0 &&
    value.responseStatus === 200 &&
    typeof value.responseRequestId === 'string' &&
    value.responseRequestId.length > 0 &&
    typeof value.spanId === 'string' &&
    value.spanId.length > 0 &&
    [
      'preparedProjectionSha256',
      'preparedToolsSha256',
      'requestBodySha256',
      'observedBodySha256',
      'messageSha256',
      'sha256',
    ].every((k) => digest(value[k])) &&
    value.requestBodySha256 === value.observedBodySha256 &&
    Array.isArray(value.segments) &&
    value.segments.length > 0 &&
    value.segments.every(
      (s) => object(s) && digest(s.hash) && nonnegative(s.bytes) && s.bytes > 0,
    ) &&
    sha256 === hash(body)
  );
}
type Pending = {
  nonce: string;
  modelKey: string;
  modelRevision: number;
  segments: Segment[];
  projectionHash: string;
  toolsHash: string;
  toolSetHash: string;
  request?: MeasurementRequestWitness & { bodyHash: string };
  dispatched?: string;
  response?: { requestId: string };
  result?: AssistantMessage;
};

/** A calibration is a single-use observation of an actual ordinary request, not
 * a model claim. Missing evidence only disables this optimization. */
export class ConversationMeasurement {
  private pending?: Pending;
  private observed = new WeakSet<AssistantMessage>();
  constructor(
    private options: {
      store: Pick<Store, 'get' | 'put' | 'list' | 'db'>;
      scope: MeasurementScope;
      isCurrent: () => boolean;
    },
  ) {
    options.store.db
      .exec(`CREATE TRIGGER IF NOT EXISTS immutable_conversation_measurement_v3_update BEFORE UPDATE ON records WHEN OLD.kind='conversation-measurement-v3' BEGIN SELECT RAISE(ABORT,'immutable conversation measurement sample'); END;
      CREATE TRIGGER IF NOT EXISTS immutable_conversation_measurement_v3_delete BEFORE DELETE ON records WHEN OLD.kind='conversation-measurement-v3' BEGIN SELECT RAISE(ABORT,'immutable conversation measurement sample'); END;`);
  }
  clear() {
    this.pending = undefined;
  }
  private isCurrent() {
    try {
      return this.options.isCurrent();
    } catch {
      return false;
    }
  }
  read(modelKey: string, revision = 0) {
    try {
      if (!modelKey || !nonnegative(revision)) return;
      const { store, scope } = this.options;
      // A malformed receipt is unknown, never an empty history. The validity
      // term is indexed, so this check does not decode other sessions' bodies.
      if (
        store.db
          .prepare(
            `SELECT 1 FROM records INDEXED BY ${MEASUREMENT_CONTEXT_INDEX} WHERE kind='conversation-measurement-v3' AND owner=? AND json_valid(data)=0 LIMIT 1`,
          )
          .get(scope.ownerId)
      )
        return;
      let position: string | undefined;
      while (true) {
        const rows = store.db
          .prepare(
            `SELECT CAST(rowid AS TEXT) AS position,data FROM records INDEXED BY ${MEASUREMENT_CONTEXT_INDEX} WHERE kind='conversation-measurement-v3' AND owner=? AND json_valid(data)=1 AND ${RECORD_CONTEXT_JSON.projectId}=? AND ${RECORD_CONTEXT_JSON.sessionId}=? AND ${RECORD_CONTEXT_JSON.modelKey}=? AND ${RECORD_CONTEXT_JSON.modelRevision}=?${position === undefined ? '' : ' AND rowid<CAST(? AS INTEGER)'} ORDER BY rowid DESC LIMIT 32`,
          )
          .all(
            scope.ownerId,
            scope.projectId,
            scope.sessionId,
            modelKey,
            revision,
            ...(position === undefined ? [] : [position]),
          ) as { position: string; data: string }[];
        if (!rows.length) return;
        for (const row of rows) {
          const value: unknown = JSON.parse(row.data);
          if (valid(value, scope, modelKey, revision)) return value;
        }
        position = rows.at(-1)!.position;
      }
    } catch {
      return undefined;
    }
  }
  prepare(
    messages: readonly unknown[],
    tools: readonly Tool[],
    segments: readonly Segment[],
    modelKey: string,
    modelRevision = 0,
  ) {
    this.clear();
    if (!this.isCurrent() || !modelKey || !nonnegative(modelRevision) || !segments.length) return;
    const toolsIdentity = toolSetHash(tools);
    if (!toolsIdentity) return;
    this.pending = {
      nonce: randomUUID(),
      modelKey,
      modelRevision,
      segments: segments.map((segment) => ({ ...segment })),
      projectionHash: measurementProjectionHash(messages),
      toolsHash: toolHash(tools),
      toolSetHash: toolsIdentity,
    };
  }
  hooks(isOrdinary: () => boolean): ModelTraceHooks {
    return {
      onRequest: (value) => {
        const p = this.pending;
        if (
          !isOrdinary() ||
          !p ||
          !!p.request ||
          !this.isCurrent() ||
          !sameScope(value.scope, this.options.scope) ||
          value.phase !== 'conversation' ||
          value.model.provider !== 'lightmao:' + p.modelKey ||
          value.model.api !== 'openai-completions' ||
          value.model.id !== 'doubao' ||
          measurementProjectionHash(value.context.messages) !== p.projectionHash ||
          toolSetHash(getCurrentTools(value.context.messages)) !== p.toolSetHash ||
          !object(value.wire) ||
          !object(value.baselinePayload) ||
          hash(value.wire.messages) !== hash(value.baselinePayload.messages)
        ) {
          this.clear();
          return;
        }
        const tools = wireTools(value.wire.tools);
        if (!tools || toolSetHash(tools) !== p.toolSetHash) {
          this.clear();
          return;
        }
        p.request = { ...value, bodyHash: hash(value.wire) };
      },
      onHttpRequest: (value) => {
        const p = this.pending;
        if (!p?.request || p.request.spanId !== value.spanId) return;
        if (!digest(value.bodySha256) || value.bodySha256 !== p.request.bodyHash) {
          this.clear();
          return;
        }
        p.dispatched = value.bodySha256;
      },
      onResponse: (value) => {
        const p = this.pending;
        if (!p?.request || p.request.spanId !== value.spanId) return;
        const headers = value.response.headers;
        let modelId: string;
        try {
          modelId = decodeURIComponent(headers['x-lightmao-model-id'] || '');
        } catch {
          this.clear();
          return;
        }
        const revision = headers['x-lightmao-model-revision'];
        const requestId = headers['x-request-id'];
        if (
          !p.dispatched ||
          value.response.status !== 200 ||
          modelId !== p.modelKey ||
          !/^(0|[1-9]\d*)$/.test(revision || '') ||
          !nonnegative(Number(revision)) ||
          Number(revision) !== p.modelRevision ||
          !requestId ||
          !/^[\w-]{1,128}$/.test(requestId) ||
          value.model.provider !== 'lightmao:' + p.modelKey ||
          value.model.api !== p.request.model.api ||
          value.model.id !== p.request.model.id
        ) {
          this.clear();
          return;
        }
        p.response = { requestId };
      },
      onResult: (value) => {
        const p = this.pending;
        if (!p?.request || p.request.spanId !== value.spanId) return;
        p.result = value.message;
        if (this.observed.has(value.message)) this.commit(value.message);
      },
    };
  }
  observe(message: AssistantMessage) {
    this.observed.add(message);
    if (this.pending?.result === message) this.commit(message);
  }
  private commit(message: AssistantMessage) {
    const p = this.pending;
    this.clear();
    if (
      !p?.request ||
      !p.dispatched ||
      !p.response ||
      p.result !== message ||
      !this.isCurrent() ||
      !['stop', 'toolUse'].includes(message.stopReason) ||
      message.provider !== 'lightmao:' + p.modelKey ||
      message.api !== p.request.model.api ||
      message.model !== p.request.model.id
    )
      return;
    const usage = message.usage;
    if (![usage.input, usage.cacheRead, usage.cacheWrite].every(nonnegative)) return;
    const actualTokens = usage.input + usage.cacheRead + usage.cacheWrite;
    if (!Number.isSafeInteger(actualTokens) || actualTokens <= 0) return;
    const value = signed({
      id: `${this.options.scope.runId}:${p.request.spanId}:${p.request.bodyHash}`,
      protocol: 'conversation-measurement-v3',
      purpose: 'ordinary',
      ...this.options.scope,
      modelKey: p.modelKey,
      modelRevision: p.modelRevision,
      actualTokens,
      segments: p.segments,
      preparedProjectionSha256: p.projectionHash,
      preparedToolsSha256: p.toolsHash,
      spanId: p.request.spanId,
      requestBodySha256: p.request.bodyHash,
      observedBodySha256: p.dispatched,
      responseRequestId: p.response.requestId,
      responseStatus: 200,
      provider: message.provider,
      api: message.api,
      modelAlias: message.model,
      messageSha256: hash({
        provider: message.provider,
        api: message.api,
        model: message.model,
        content: message.content,
        stopReason: message.stopReason,
        actualTokens,
      }),
    });
    // An optional estimate must not turn a successfully received model result
    // into an unknown model receipt when its local cache cannot be persisted.
    try {
      // Same identity is never updated, including a duplicate completion or a
      // cross-Store race. The immutable trigger protects the losing writer too.
      if (
        !this.options.store.get(CONVERSATION_MEASUREMENT_KIND, value.id, this.options.scope.ownerId)
      )
        this.options.store.put(CONVERSATION_MEASUREMENT_KIND, this.options.scope.ownerId, value);
    } catch {
      /* No calibration adopted. */
    }
  }
}
