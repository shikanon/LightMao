import { browserNames } from '../../packages/shared/builtin-browser.ts';
import { computerNames } from '../../packages/shared/computer-use.ts';
import { createHash, randomUUID } from 'node:crypto';
import type { StreamFunction } from '@earendil-works/pi-ai';
import {
  TRACE_RECOVERY_INDEX,
  TRACE_RECOVERY_JSON,
  type Store,
} from '../../packages/shared/store.ts';
import type { TraceHead, TraceEvent, TracePage } from '../../packages/shared/trace.ts';
import type { PromptCacheUsage } from '../../packages/shared/chat-usage.ts';
import { observeModelHttp } from './model-http-observation.ts';
import { finalModelRequestBudget, finalModelRequestPayload } from './model-request-budget.ts';
import type { ModelTraceHooks } from './conversation-measurement.ts';
import { WireCalibrationTracker } from './model-wire-calibration.ts';
import { hostToolAvailabilityPayload } from './host-tool-availability.ts';
import { modelImageToolPayload } from './model-image-tools.ts';
const hash = (v: unknown) =>
  createHash('sha256')
    .update(typeof v === 'string' ? v : JSON.stringify(v))
    .digest('hex');
const now = () => new Date().toISOString();
/** Read-only integrity check shared by the inspector and the offline reviewer. */
export function verifiedTraceEvents(store: Store, owner: string, head: TraceHead) {
  const id = head.id;
  const rows = store.db
    .prepare(
      `SELECT data FROM records INDEXED BY ${TRACE_RECOVERY_INDEX}
       WHERE kind='trace-event' AND owner=? AND ${TRACE_RECOVERY_JSON.traceId}=?
       ORDER BY ${TRACE_RECOVERY_JSON.sequence}`,
    )
    .all(owner, id) as { data: string }[];
  const all = rows.map(({ data }) => JSON.parse(data) as TraceEvent);
  let previous = '';
  const integrity =
    all.every((e, index) => {
      const { hash: expected, ...body } = e;
      const valid =
        e.sequence === index + 1 && e.previousHash === previous && hash(body) === expected;
      previous = e.hash;
      return valid;
    }) &&
    all.length === head.sequence &&
    previous === head.lastHash;
  if (!integrity)
    throw Object.assign(Error('轨迹哈希或序号不一致，未展示不完整证据'), { statusCode: 409 });
  return { head, events: all, integrity };
}
type Scope = { owner: string; project: string; session: string; run: string };
export class TraceService {
  private steps = new Map<string, string>();
  private tools = new Map<string, string>();
  private closed = false;
  constructor(
    private store: Store,
    private onModelUsage?: (owner: string, run: string, span: string, data: PromptCacheUsage) => void,
  ) {
    // Read-only query consumers cannot rewrite history. Derived heads remain mutable.
    store.db
      .exec(`CREATE TRIGGER IF NOT EXISTS immutable_trace_event_update BEFORE UPDATE ON records WHEN OLD.kind='trace-event' BEGIN SELECT RAISE(ABORT,'immutable trace event'); END;
    CREATE TRIGGER IF NOT EXISTS immutable_trace_event_delete BEFORE DELETE ON records WHEN OLD.kind='trace-event' BEGIN SELECT RAISE(ABORT,'immutable trace event'); END;`);
    for (const head of store.list<TraceHead>('trace-head'))
      if (head.status === 'running')
        this.append(head.ownerId, head.id, {
          kind: 'run.interrupted',
          name: '服务重启，未重放原请求',
          status: 'interrupted',
          spanId: head.id,
        });
  }
  start(
    scope: Scope,
    options: {
      parentTraceId?: string;
      parentSpanId?: string;
      goalId?: string;
      kind?: TraceHead['kind'];
    } = {},
  ) {
    const existing = this.store.get<TraceHead>('trace-head', scope.run, scope.owner);
    if (existing) return existing;
    const head: TraceHead = {
      id: scope.run,
      ownerId: scope.owner,
      projectId: scope.project,
      sessionId: scope.session,
      runId: scope.run,
      parentTraceId: options.parentTraceId,
      parentSpanId: options.parentSpanId,
      goalId: options.goalId,
      kind: options.kind || 'run',
      createdAt: now(),
      updatedAt: now(),
      sequence: 0,
      lastHash: '',
      status: 'running',
    };
    this.store.put('trace-head', scope.owner, head);
    this.append(scope.owner, scope.run, {
      kind: 'run.started',
      name: options.kind === 'subagent' ? '独立子 Agent' : '主 Agent',
      spanId: scope.run,
      parentSpanId: options.parentSpanId,
      status: 'running',
    });
    return head;
  }
  head(owner: string, id: string) {
    const head = this.store.get<TraceHead>('trace-head', id, owner);
    if (!head) throw Object.assign(Error('运行轨迹不存在或不属于当前账号'), { statusCode: 404 });
    return head;
  }
  private pack(owner: string, value: unknown): unknown {
    if (Array.isArray(value)) return value.map((v) => this.pack(owner, v));
    if (!value || typeof value !== 'object') {
      if (typeof value === 'string' && /^data:[\w/+.-]+;base64,/.test(value)) {
        const p = value.indexOf(','),
          mime = value.slice(5, value.indexOf(';'));
        return this.blob(owner, value.slice(p + 1), mime, 'data-url');
      }
      return value;
    }
    const obj = value as Record<string, unknown>,
      result: Record<string, unknown> = {};
    for (const [key, v] of Object.entries(obj)) {
      if ((key === 'arguments' || key === 'argumentsError') && typeof obj.name === 'string' && privateToolNames.includes(obj.name)) {
        result[key] = '[private computer arguments]';
        continue;
      }
      if (
        /^(authorization|cookie|set-cookie|api[_-]?key|password|token|secret|access[_-]?token|refresh[_-]?token|reasoning_content|thinking|thought_signature)$/i.test(
          key,
        )
      ) {
        result[key] = '[redacted]';
        continue;
      }
      if (
        key === 'data' &&
        typeof v === 'string' &&
        (typeof obj.mimeType === 'string' ||
          typeof obj.mime === 'string' ||
          typeof obj.format === 'string') &&
        /^[A-Za-z0-9+/]+={0,2}$/.test(v)
      ) {
        result[key] = this.blob(
          owner,
          v,
          String(obj.mimeType || obj.mime || 'audio/' + obj.format),
          'base64',
        );
        continue;
      }
      result[key] = this.pack(owner, v);
    }
    return result;
  }
  private blob(owner: string, data: string, mime: string, encoding: string) {
    const bytes = Buffer.from(data, 'base64');
    if (bytes.length > 6 * 1024 * 1024) throw Error('轨迹媒体超过记录预算');
    const sha256 = createHash('sha256').update(bytes).digest('hex'),
      id = hash(owner + '\0' + sha256);
    if (!this.store.get('trace-blob', id, owner))
      this.store.put('trace-blob', owner, { id, data, mime, sha256, bytes: bytes.length });
    return { $media: id, mime, bytes: bytes.length, sha256, encoding };
  }
  payload(owner: string, value: unknown): { id: string; sha256: string } {
    const text = JSON.stringify(value);
    if (text.length > 8 * 1024 * 1024)
      return this.payload(owner, {
        omitted: true,
        reason: 'trace_payload_budget',
        originalChars: text.length,
        sha256: hash(text),
      });
    const packed = this.pack(owner, value),
      id = randomUUID(),
      storedText = JSON.stringify(packed, null, 2),
      sha256 = hash(storedText);
    this.store.put('trace-payload', owner, { id, text: storedText, sha256 });
    return { id, sha256 };
  }
  append(
    owner: string,
    id: string,
    input: Omit<TraceEvent, 'id' | 'traceId' | 'sequence' | 'at' | 'previousHash' | 'hash'> & {
      payload?: unknown;
    },
  ) {
    const head = this.head(owner, id),
      { payload, ...fields } = input;
    const stored = payload === undefined ? undefined : this.payload(owner, payload);
    const unsigned = {
      ...fields,
      id: randomUUID(),
      traceId: id,
      sequence: head.sequence + 1,
      at: now(),
      previousHash: head.lastHash,
      ...(stored ? { payloadRef: stored.id, payloadSha256: stored.sha256 } : {}),
    };
    const event: TraceEvent = { ...unsigned, hash: hash(unsigned) };
    this.store.db.exec('BEGIN IMMEDIATE');
    try {
      this.store.put('trace-event', owner, event);
      this.store.put('trace-head', owner, {
        ...head,
        sequence: event.sequence,
        lastHash: event.hash,
        updatedAt: event.at,
        ...(event.kind.startsWith('run.') && event.kind !== 'run.started'
          ? { status: event.status || 'interrupted' }
          : {}),
      });
      this.store.db.exec('COMMIT');
    } catch (e) {
      this.store.db.exec('ROLLBACK');
      throw e;
    }
    return event;
  }
  list(owner: string, session: string) {
    const all = this.store.list<TraceHead>('trace-head', owner),
      ids = new Set(all.filter((h) => h.sessionId === session).map((h) => h.id));
    for (let depth = 0; depth < 8; depth++) {
      let changed = false;
      for (const head of all)
        if (head.parentTraceId && ids.has(head.parentTraceId) && !ids.has(head.id)) {
          ids.add(head.id);
          changed = true;
        }
      if (!changed) break;
    }
    return all
      .filter((h) => ids.has(h.id))
      .slice(-256)
      .reverse()
      .map(({ ownerId: _, ...h }) => h);
  }
  events(owner: string, id: string) {
    const head = this.head(owner, id);
    return verifiedTraceEvents(this.store, owner, head);
  }
  page(owner: string, id: string, after = 0, limit = 80): TracePage {
    const { head, events: all, integrity } = this.events(owner, id);
    const events = all
        .filter((e) => e.sequence > after)
        .slice(0, Math.min(100, Math.max(1, limit))),
      last = events.at(-1)?.sequence || after;
    const { ownerId: _, ...view } = head;
    return { head: view, events, nextAfter: last, hasMore: last < head.sequence, integrity };
  }
  payloadValue(owner: string, id: string, ref: string): unknown {
    this.head(owner, id);
    const row = this.store.db
      .prepare(
        `SELECT data FROM records INDEXED BY ${TRACE_RECOVERY_INDEX}
         WHERE kind='trace-event' AND owner=? AND ${TRACE_RECOVERY_JSON.traceId}=?
         AND json_extract(data,'$.payloadRef')=? LIMIT 1`,
      )
      .get(owner, id, ref) as { data: string } | undefined;
    if (!row) throw Object.assign(Error('载荷不属于该轨迹'), { statusCode: 404 });
    const event = JSON.parse(row.data) as TraceEvent;
    return this.verifiedValue(owner, event);
  }
  private verifiedValue(owner: string, event: TraceEvent): unknown {
    const payload = event.payloadRef &&
      this.store.get<{ text: string; sha256: string }>('trace-payload', event.payloadRef, owner);
    if (!payload || hash(payload.text) !== payload.sha256 || payload.sha256 !== event.payloadSha256)
      throw Object.assign(Error('轨迹载荷哈希不符'), { statusCode: 409 });
    return JSON.parse(payload.text);
  }
  read(owner: string, id: string, ref: string, offset = 0) {
    const { events, integrity } = this.events(owner, id);
    const event = events.find((e) => e.payloadRef === ref);
    if (!event)
      throw Object.assign(Error('载荷不属于该轨迹'), { statusCode: 404 });
    const payload = this.store.get<{ text: string; sha256: string }>('trace-payload', ref, owner);
    if (!payload || hash(payload.text) !== payload.sha256 || payload.sha256 !== event.payloadSha256)
      throw Object.assign(Error('轨迹载荷哈希不符'), { statusCode: 409 });
    const end = Math.min(payload.text.length, offset + 6000);
    return {
      text: payload.text.slice(offset, end),
      totalChars: payload.text.length,
      nextOffset: end < payload.text.length ? end : null,
      sha256: payload.sha256,
      integrity,
    };
  }
  media(owner: string, id: string, blobId: string) {
    const { events } = this.events(owner, id);
    const referenced = events.some((e) =>
      e.payloadRef &&
        this.store
          .get<{ text: string }>('trace-payload', e.payloadRef, owner)
          ?.text.includes('"$media": "' + blobId + '"'),
    );
    if (!referenced) throw Object.assign(Error('媒体不属于该轨迹'), { statusCode: 404 });
    const blob = this.store.get<{ data: string; mime: string; sha256: string }>(
      'trace-blob',
      blobId,
      owner,
    )!;
    const bytes = Buffer.from(blob.data, 'base64');
    if (createHash('sha256').update(bytes).digest('hex') !== blob.sha256)
      throw Error('轨迹媒体校验失败');
    return { bytes, mime: blob.mime };
  }
  toolSpan(id: string, callId: string) {
    return this.tools.get(id + '\0' + callId) || hash(id + '\0tool\0' + callId);
  }
  event(owner: string, id: string, type: string, data: Record<string, unknown>) {
    if (
      !this.store.get('trace-head', id, owner) ||
      ['text.delta', 'text.started', 'run.started', 'model.usage'].includes(type)
    )
      return;
    const tool = String(data.toolCallId || ''),
      isTool = type.startsWith('tool.'),
      spanId = isTool ? this.toolSpan(id, tool) : id;
    if (type === 'tool.started') this.tools.set(id + '\0' + tool, spanId);
    const detail = data.detail as { id?: string; summary?: string } | undefined;
    this.append(owner, id, {
      kind: type,
      name: isTool ? String(data.name) : type === 'model.image_input' ? '图片附件发送情况' : type,
      spanId,
      parentSpanId: isTool ? this.steps.get(id) : undefined,
      status:
        type === 'model.image_input' ? (Number(data.status) >= 200 && Number(data.status) < 300 ? 'received' : 'failed') :
        type === 'tool.finished'
          ? data.isError
            ? 'failed'
            : 'completed'
          : type === 'run.finished'
            ? String(data.status)
            : 'running',
      toolDetailRef: detail?.id,
      summary: detail?.summary?.slice(0, 500),
      payload:
        type === 'context.loaded' || type.startsWith('context.') || !isTool
          ? data
          : { toolCallId: tool, toolDetailRef: detail?.id, args: data.args, isError: data.isError },
    });
  }
  wrap(
    owner: string,
    id: string,
    fn: StreamFunction,
    phase = 'conversation',
    hooks?: ModelTraceHooks,
    hostToolAvailability?: () => string | undefined,
    guidedTools?: () => string[],
  ): StreamFunction {
    const calibration = new WireCalibrationTracker();
    return (model, context, options) => {
      const measuredRequest = calibration.begin(model);
      const spanId = randomUUID(),
        started = Date.now();
      this.steps.set(id, spanId);
      this.append(owner, id, {
        kind: 'model.attempt.started',
        name: phase,
        spanId,
        parentSpanId: id,
        status: 'running',
        payload: { model: model.id, provider: model.provider, phase },
      });
      let transported = false;
      let modelUsage: PromptCacheUsage | undefined;
      const stream = fn(model, context, {
        ...options,
        fetch: observeModelHttp({
          fetch: options?.fetch,
          ...(model.provider.startsWith('lightmao:') &&
            model.baseUrl && {
              chatUsage: {
                url: new URL(model.baseUrl.replace(/\/$/, '') + '/chat/completions').href,
                observe: (usage) => {
                  modelUsage = usage;
                },
              },
            }),
          observe: (value) => {
            if (this.closed) return;
            if (value.phase === 'http_request') {
              measuredRequest.httpRequest(value.requestBody?.sha256);
              hooks?.onHttpRequest?.({ spanId, bodySha256: value.requestBody?.sha256 });
            }
            this.append(owner, id, {
              kind:
                value.phase === 'http_request'
                  ? 'model.http_request'
                  : value.phase === 'http_response'
                    ? 'model.http_response'
                    : 'model.http_transport_error',
              name: '模型 HTTP 边界观测',
              spanId,
              parentSpanId: id,
              status: value.phase === 'http_request' ? 'prepared' : 'failed',
              payload: value,
            });
          },
        }),
        headers: { ...options?.headers, 'X-Lightmao-Trace-ID': id, 'X-Lightmao-Span-ID': spanId },
        onPayload: async (payload, m) => {
          const replacement = await options?.onPayload?.(payload, m);
          const available = hostToolAvailabilityPayload(
            replacement === undefined ? payload : replacement, id, hostToolAvailability?.(),
          );
          const selected = modelImageToolPayload(available, m);
          const guarded = m.provider.startsWith('lightmao:');
          const wire = guarded
            ? finalModelRequestPayload(selected, m, context, {
                baselinePayload: payload,
                calibration: calibration.read(m),
              })
            : selected;
          const head = this.head(owner, id);
          const goal = head.goalId
            ? this.store.get<{
                contractHash?: string;
                objective: string;
                userConstraints?: unknown[];
              }>('agent-goal', head.goalId, owner)
            : undefined;
          if (phase === 'conversation' && head.kind === 'run' && goal?.contractHash) {
            const messages =
              (wire as { messages?: { role: string; content: unknown }[] }).messages || [];
            const system = messages
              .filter((v) => ['system', 'developer'].includes(v.role))
              .map((v) => (typeof v.content === 'string' ? v.content : JSON.stringify(v.content)))
              .join('\n');
            const anchorPresent = [
              ...system.matchAll(
                /<lightmao-goal-contract>\s*(\{[\s\S]*?\})\s*<\/lightmao-goal-contract>/g,
              ),
            ].some((match) => {
              try {
                const p = JSON.parse(match[1]);
                return (
                  p.goalId === head.goalId &&
                  p.contractHash === goal.contractHash &&
                  p.objective === goal.objective &&
                  JSON.stringify(p.userConstraints || []) ===
                    JSON.stringify(goal.userConstraints || [])
                );
              } catch {
                return false;
              }
            });
            this.append(owner, id, {
              kind: 'context.guard',
              name: '当前目标进入实际请求',
              spanId,
              parentSpanId: id,
              status: anchorPresent ? 'verified' : 'blocked',
              payload: {
                contractHash: goal.contractHash,
                anchorPresent,
                blocked: !anchorPresent,
                phase,
              },
            });
            if (!anchorPresent)
              throw Error('当前目标契约未进入模型请求，已阻止上下文漂移；本次未发送上游。');
          }
          transported = true;
          measuredRequest.request(wire);
          hooks?.onRequest?.({
            scope: {
              ownerId: owner,
              projectId: head.projectId,
              sessionId: head.sessionId,
              runId: id,
            },
            spanId,
            phase,
            model: m,
            context,
            wire,
            baselinePayload: payload,
          });
          if (guarded)
            this.append(owner, id, {
              kind: 'context.budget',
              name: '最终工作上下文预算',
              spanId,
              parentSpanId: id,
              status: 'estimated',
              payload: finalModelRequestBudget(wire, m, context, {
                baselinePayload: payload,
                calibration: calibration.read(m),
              }),
            });
          const declared = (wire as { tools?: { function?: { name?: string } }[] }).tools || [];
          this.append(owner, id, {
            kind: 'context.tools.declared',
            name: '当前请求实际宣告的工具',
            spanId,
            parentSpanId: id,
            status: 'prepared',
            payload: {
              phase, tools: declared.map((tool) => tool.function?.name).filter(Boolean),
              ...(guidedTools && declared.some(t => t.function?.name === 'invoke_capability') &&
                { guidedTools: guidedTools() }),
            },
          });
          this.append(owner, id, {
            kind: 'model.request',
            name: '实际发送的模型输入',
            spanId,
            parentSpanId: id,
            status: 'running',
            payload: context.messages.some(m => m.role === 'toolResult' && privateToolNames.includes(m.toolName))
              ? { privateComputerView: true, model: model.id } : wire,
          });
          return wire;
        },
        onResponse: async (response, m) => {
          measuredRequest.response(response);
          hooks?.onResponse?.({ spanId, response, model: m });
          this.append(owner, id, {
            kind: 'model.response',
            name: '网关响应',
            spanId,
            parentSpanId: id,
            status: response.status < 400 ? 'received' : 'failed',
            payload: {
              status: response.status,
              requestId: response.headers['x-request-id'],
              ...(response.headers['x-lightmao-model-id'] !== undefined ||
              response.headers['x-lightmao-model-revision'] !== undefined
                ? {
                    modelConfiguration: {
                      encodedModelId: response.headers['x-lightmao-model-id']?.slice(0, 2048),
                      revision: response.headers['x-lightmao-model-revision']?.slice(0, 32),
                      role: response.headers['x-lightmao-model-role']?.slice(0, 64),
                      selectionRevision: response.headers['x-lightmao-selection-revision']?.slice(0, 32),
                    },
                  }
                : {}),
            },
          });
          await options?.onResponse?.(response, m);
        },
      });
      void stream
        .result()
        .then((message) => {
          if (this.closed) return;
          measuredRequest.result(message);
          hooks?.onResult?.({ spanId, message });
          if (!transported)
            this.append(owner, id, {
              kind: 'model.context',
              name: '本地Provider上下文（无HTTP请求）',
              spanId,
              parentSpanId: id,
              payload: context.messages.some(m => m.role === 'toolResult' && privateToolNames.includes(m.toolName))
                ? { privateComputerView: true, model: model.id } : { model: model.id, messages: context.messages },
            });
          this.append(owner, id, {
            kind: 'model.attempt.finished',
            name: phase,
            spanId,
            parentSpanId: id,
            status:
              message.stopReason === 'length'
                ? 'truncated'
                : ['error', 'aborted'].includes(message.stopReason)
                  ? message.stopReason
                  : 'completed',
            durationMs: Date.now() - started,
            ...(modelUsage && { modelUsage }),
            payload: {
              content: message.content.filter((c) => c.type !== 'thinking'),
              stopReason: message.stopReason,
              usage: message.usage,
              error: message.errorMessage,
            },
          });
          if (modelUsage && this.head(owner, id).kind === 'run')
            this.onModelUsage?.(owner, id, spanId, modelUsage);
        })
        .catch(() => {
          if (this.closed) return;
          this.append(owner, id, {
            kind: 'model.attempt.finished',
            name: phase,
            spanId,
            parentSpanId: id,
            status: 'unknown',
            durationMs: Date.now() - started,
          });
        });
      return stream;
    };
  }
  observation(owner: string, run: string, name: string, value: unknown, parentSpanId?: string) {
    if (!this.store.get('trace-head', run, owner)) return;
    this.append(owner, run, {
      kind: 'observation',
      name,
      spanId: randomUUID(),
      parentSpanId: parentSpanId || this.steps.get(run) || run,
      status: 'observed',
      payload: value,
    });
  }
  close() {
    this.closed = true;
  }
}

const privateToolNames = [...computerNames, ...browserNames];
