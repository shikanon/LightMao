import { z } from 'zod';
import { createHash } from 'node:crypto';
import type { Store } from '../../packages/shared/store.ts';
import type { RequiredRuleSourcePacket } from './game-required-rule-source.ts';
import { requiredRuleHash, requiredRuleDigest } from './game-required-rule-source.ts';
import type { RequiredRuleInventoryOutcome } from './game-required-rule-inventory.ts';
import type { RequiredRuleMappingRecord } from './game-required-rule-mapping.ts';
import type { RequiredRuleRuntimePacket } from './game-required-rule-runtime.ts';
import { assertCompleteFunctionalSliceSource } from './game-functional-slice-source.ts';
import {
  packRequiredRuleReviewContext, requiredRuleReviewContextInstruction,
  legacyRequiredRuleReviewContextInstruction, LEGACY_REQUIRED_RULE_REVIEW_CONTEXT,
  REQUIRED_RULE_REVIEW_CONTEXT, type RequiredRuleReviewContentPart,
} from './game-required-rule-review-context.ts';
import {
  parseRequiredRuleReview, requiredRuleReviewInstruction, REQUIRED_RULE_REVIEW_PARSER,
  LEGACY_REQUIRED_RULE_REVIEW_PARSER, type RequiredRuleReviewParser,
  RequiredRuleReviewProtocolError, type RequiredRuleReviewDecision,
} from './game-required-rule-review-protocol.ts';
import { packRequiredRuleDisplay, requiredRuleDisplaySnapshot } from './game-required-rule-display.ts';
import { sealRequiredRulePage } from './game-required-rule-read.ts';
import {
  requiredRuleReplyDescriptor, requiredRuleCompactReplyInstruction, REQUIRED_RULE_COMPACT_REPLY,
} from './game-required-rule-review-reply.ts';

export const REQUIRED_RULE_REVIEW_PROTOCOL = 'lightmao-required-rule-review-v1';
export const requiredRuleReviewKinds = ['required-rule-review-request-v1',
  'required-rule-review-response-v1', 'required-rule-review-parsed-v1',
  'required-rule-review-result-v1'] as const;
const sha = z.string().regex(/^[a-f0-9]{64}$/u);
export const requiredRuleReviewSelection = z.object({
  mappingRef: sha, playtestIds: z.array(z.uuid()).min(1).max(128)
    .refine(values => new Set(values).size === values.length),
}).strict();
export type RequiredRuleReviewSelection = z.infer<typeof requiredRuleReviewSelection>;
type Runtime = Extract<RequiredRuleRuntimePacket, { status: 'collected' }>;
export interface RequiredRuleReviewSources {
  sources: RequiredRuleSourcePacket;
  inventory: RequiredRuleInventoryOutcome;
  mapping: RequiredRuleMappingRecord;
  runtimes: Runtime[];
}
function must(value: unknown, message: string): asserts value {
  if (!value) throw Error(message);
}
function originalBytes(content: { encoding: string; data: string; sha256: string; bytes: number }) {
  const bytes = Buffer.from(content.data, 'base64');
  must(content.encoding === 'base64' && bytes.toString('base64') === content.data &&
    bytes.length === content.bytes && createHash('sha256').update(bytes).digest('hex') === content.sha256,
  '逐规则原证据的完整字节、长度或SHA变化');
  return bytes;
}
/** Called only with host-authenticated whole origins. It neither reads a model
 * supplied packet nor mints current-source/permission authority from a hash. */
export function snapshotRequiredRuleReview(input: RequiredRuleReviewSources,
  selection: RequiredRuleReviewSelection) {
  const { sources, inventory, mapping, runtimes } = input;
  must(inventory.applicability === 'current' && inventory.inventory &&
    inventory.originals.responseSha256 && inventory.originals.parsedRef &&
    inventory.originals.parsedSha256 && inventory.originals.resultSha256 &&
    inventory.sourcePacketSha256 === requiredRuleHash(sources),
  '独立规则审阅缺少当前完整原来源及清单原链');
  must(mapping.id === selection.mappingRef && mapping.ownerId === sources.ownerId &&
    mapping.projectId === sources.projectId && mapping.sessionId === sources.sessionId &&
    mapping.goalId === sources.goal.id && mapping.goalContractHash === sources.goal.contractHash &&
    mapping.inventory.ref === inventory.ref &&
    mapping.inventory.sourcePacketSha256 === inventory.sourcePacketSha256 &&
    mapping.inventory.requestSha256 === inventory.originals.requestSha256 &&
    mapping.inventory.responseSha256 === inventory.originals.responseSha256 &&
    mapping.inventory.parsedSha256 === inventory.originals.parsedSha256 &&
    mapping.inventory.resultSha256 === inventory.originals.resultSha256 &&
    mapping.rows.length === inventory.inventory.rules.length &&
    mapping.rows.every((row, index) => row.index === index &&
      requiredRuleHash(row.rule) === requiredRuleHash(inventory.inventory!.rules[index])),
  '逐规则审阅的映射不是同一完整清单和规范Goal');
  must(runtimes.length === selection.playtestIds.length &&
    runtimes.every((runtime, index) => runtime.status === 'collected' &&
      runtime.playtestId === selection.playtestIds[index]),
  '逐规则审阅缺少所有选定原试玩；未挑选或省略执行');
  const evidenceRegistry: Array<{ key: string; playtestId: string;
    kind: 'source' | 'input' | 'state' | 'image' | 'audio'; original: unknown }> = [];
  const add = (playtestId: string, kind: typeof evidenceRegistry[number]['kind'], original: unknown) =>
    evidenceRegistry.push({ key: 'e' + (evidenceRegistry.length + 1), playtestId, kind, original });
  for (const runtime of runtimes) {
    const context = runtime.hostContext;
    must(context.execution.ownerId === sources.ownerId &&
      context.lineage.scope.goalId === sources.goal.id &&
      context.lineage.scope.projectId === sources.projectId &&
      context.lineage.scope.sessionId === sources.sessionId &&
      context.lineage.scope.currentHash === sources.goal.contractHash &&
      context.slices.some(slice => slice.record.id === mapping.originalContract.ref &&
        slice.record.sha256 === mapping.originalContract.sha256 &&
        slice.record.contractSha256 === mapping.contractSha256),
    '原运行不属于规则映射的实际Goal、合同或原派工');
    assertCompleteFunctionalSliceSource(runtime.source.snapshot);
    must(runtime.source.snapshot.sha256 === runtime.sourceSha256 &&
      requiredRuleHash(runtime.source.snapshot) === requiredRuleHash(runtime.sourceBoundary.before) &&
      requiredRuleHash(runtime.sourceBoundary.before) === requiredRuleHash(runtime.sourceBoundary.after) &&
      runtime.source.files.length === runtime.source.snapshot.files.length &&
      runtime.source.files.every((file, index) => requiredRuleHash({
        path: file.path, bytes: file.bytes, sha256: file.sha256,
      }) === requiredRuleHash(runtime.source.snapshot.files[index])),
    '逐规则审阅没有完整相同源码字节索引和读取前后边界');
    must(runtime.originalExecution.start && runtime.originalExecution.finish &&
      runtime.originalExecution.status === 'stable' &&
      requiredRuleHash(runtime.originalExecution.start.capture.context) === requiredRuleHash(context) &&
      requiredRuleDigest(runtime.artifacts.trace.text) === runtime.artifacts.trace.sha256 &&
      Buffer.byteLength(runtime.artifacts.trace.text) === runtime.artifacts.trace.bytes &&
      runtime.artifacts.trace.sha256 === runtime.originalExecution.finish.artifacts.traceSha256,
    '逐规则原执行、宿主上下文或完整轨迹变化');
    const savedAudio = (runtime.job.engineJobId
      ? runtime.job.nativeMedia?.audioSamples : runtime.job.audioCapture?.samples) ?? [];
    must(runtime.inputs.transitions.length === runtime.job.inputActions &&
      runtime.captures.length === (runtime.job.captures ?? []).length &&
      runtime.captures.every((capture, index) =>
        requiredRuleHash(capture.metadata) === requiredRuleHash(runtime.job.captures![index])) &&
      runtime.audio.length === savedAudio.length &&
      runtime.audio.every((audio, index) => requiredRuleHash(audio.sample) === requiredRuleHash(savedAudio[index])) &&
      !!runtime.finalPixels === !!runtime.job.screenshotSha256,
    '逐规则原输入发生、画面或声音没有全部保留');
    for (const file of runtime.source.files) {
      const bytes = originalBytes(file);
      must(file.utf8Text === undefined || bytes.equals(Buffer.from(file.utf8Text, 'utf8')),
        '原源码方便文字与完整字节不符');
      add(runtime.playtestId, 'source', { path: file.path, sha256: file.sha256, bytes: file.bytes });
    }
    for (const transition of runtime.inputs.transitions)
      add(runtime.playtestId, 'input', transition);
    for (const state of runtime.states)
      add(runtime.playtestId, 'state', state);
    for (const capture of runtime.captures) {
      originalBytes(capture.content);
      must(capture.content.sha256 === capture.metadata.sha256 &&
        capture.content.bytes === capture.metadata.bytes, '原采集画面字节与保存清单不符');
      add(runtime.playtestId, 'image', capture.metadata);
    }
    if (runtime.finalPixels) {
      originalBytes(runtime.finalPixels.content);
      must(runtime.finalPixels.content.sha256 === runtime.job.screenshotSha256, '原结尾画面SHA不符');
      add(runtime.playtestId, 'image', {
      final: true, content: { bytes: runtime.finalPixels.content.bytes,
        sha256: runtime.finalPixels.content.sha256 },
      seconds: runtime.finalPixels.seconds, observation: runtime.finalPixels.observation,
      });
    }
    for (const audio of runtime.audio) {
      const wav = originalBytes(audio.content), pcm = originalBytes(audio.pcm.content);
      must(audio.content.sha256 === audio.sample.sha256 &&
        wav.subarray(audio.pcm.dataOffset, audio.pcm.dataOffset + pcm.length).equals(pcm),
      '原声音、PCM或保存样本SHA不符');
      add(runtime.playtestId, 'audio', { sample: audio.sample, metadata: audio.metadata,
        pcm: { sampleRate: audio.pcm.sampleRate, channels: audio.pcm.channels,
          frameCount: audio.pcm.frameCount, sha256: audio.pcm.content.sha256 } });
    }
  }
  must(runtimes.every(runtime => runtime.sourceSha256 === runtimes[0].sourceSha256 &&
    requiredRuleHash(runtime.hostContext.environment) === requiredRuleHash(runtimes[0].hostContext.environment)),
  '不同实际源码或环境不能拼成当前整组规则审阅');
  const unknownRegistry: Array<{ key: string; origin: string; original: unknown }> = [];
  const unknown = (origin: string, original: unknown) =>
    unknownRegistry.push({ key: 'q' + (unknownRegistry.length + 1), origin, original });
  for (const gap of sources.gaps) unknown('reference-source-gap', gap);
  for (const unit of sources.units.filter(unit => unit.kind === 'reference-unknown'))
    unknown('reference-original-unknown', unit);
  for (const question of inventory.inventory.openQuestions) unknown('inventory-open-question', question);
  for (const rule of inventory.inventory.rules) {
    if (rule.classification === 'uncertain') unknown('uncertain-original-rule', rule);
    for (const text of rule.uncertainties) unknown('original-rule-uncertainty', { ruleId: rule.id, text });
    if (rule.audio.obligation === 'unknown') unknown('original-rule-audio-unknown', { ruleId: rule.id, audio: rule.audio });
  }
  for (const runtime of runtimes) for (const text of runtime.unknowns)
    unknown('original-runtime-unknown', { playtestId: runtime.playtestId, text });
  return { protocol: REQUIRED_RULE_REVIEW_PROTOCOL, selection, ...input,
    evidenceRegistry, unknownRegistry, scope: 'bounded-original-rule-observations' as const,
    requiredRuleCompleteness: 'not-certified' as const, coreLoop: 'unverified' as const,
    wholeGameVerified: false as const, grantsAcceptance: false as const, grantsPermissions: false as const };
}
export type RequiredRuleReviewSnapshot = ReturnType<typeof snapshotRequiredRuleReview>;
type ContentPart = RequiredRuleReviewContentPart;
export interface RequiredRuleReviewRequest {
  model: 'doubao'; stream: false; tools: []; tool_choice: 'none';
  response_format: { type: 'json_object' }; reasoning_effort: 'none'; max_tokens: 8192;
  messages: [{ role: 'system'; content: string }, { role: 'user'; content: ContentPart[] }];
}
/** Historical flat originals remain verifiable and are never overwritten or
 * resubmitted just because the current wire representation changed. */
function legacyRequiredRuleReviewRequest(snapshot: RequiredRuleReviewSnapshot): RequiredRuleReviewRequest {
  const content: ContentPart[] = [{ type: 'text', text: JSON.stringify(snapshot) }];
  for (const runtime of snapshot.runtimes) {
    for (const capture of runtime.captures) {
      content.push({ type: 'text', text: JSON.stringify({ playtestId: runtime.playtestId,
        image: capture.metadata.id, metadata: capture.metadata }) });
      content.push({ type: 'image_url', image_url: { url: `data:${capture.mime};base64,${capture.content.data}` } });
    }
    if (runtime.finalPixels) {
      content.push({ type: 'text', text: JSON.stringify({ playtestId: runtime.playtestId, image: 'final',
        sha256: runtime.finalPixels.content.sha256, seconds: runtime.finalPixels.seconds }) });
      content.push({ type: 'image_url', image_url: {
        url: `data:${runtime.finalPixels.mime};base64,${runtime.finalPixels.content.data}` } });
    }
    for (const audio of runtime.audio) {
      content.push({ type: 'text', text: JSON.stringify({ playtestId: runtime.playtestId,
        audio: audio.sample, metadata: audio.metadata, pcmSha256: audio.pcm.content.sha256 }) });
      content.push({ type: 'input_audio', input_audio: { data: audio.content.data, format: 'wav' } });
    }
  }
  const request: RequiredRuleReviewRequest = {
    model: 'doubao', stream: false, tools: [], tool_choice: 'none',
    response_format: { type: 'json_object' }, reasoning_effort: 'none', max_tokens: 8192,
    messages: [{ role: 'system', content: requiredRuleReviewInstruction }, { role: 'user', content }],
  };
  must(Buffer.byteLength(JSON.stringify(request)) <= 2 * 1024 * 1024,
    '完整逐规则审阅超过现有网关2MiB边界；未截断、筛选证据或扩大容量');
  return request;
}
export function requiredRuleReviewRequest(snapshot: RequiredRuleReviewSnapshot,
  version: 'flat-v1' | 'context-v1' | 'compact-v2' | 'compact-v3' = 'compact-v3'): RequiredRuleReviewRequest {
  must(['flat-v1', 'context-v1', 'compact-v2', 'compact-v3'].includes(version), '原审阅请求构建版本不符');
  if (version === 'flat-v1') return legacyRequiredRuleReviewRequest(snapshot);
  const indexed = version === 'compact-v3', compact = version === 'compact-v2' || indexed;
  const content = packRequiredRuleReviewContext(snapshot, indexed ? 'context-v2' : 'context-v1');
  if (compact) {
    const first = content[0];
    must(first.type === 'text', '完整上下文包首部件不是文字');
    first.text = JSON.stringify({ ...JSON.parse(first.text), reply: requiredRuleReplyDescriptor(snapshot) });
  }
  const request: RequiredRuleReviewRequest = {
    model: 'doubao', stream: false, tools: [], tool_choice: 'none',
    response_format: { type: 'json_object' }, reasoning_effort: 'none', max_tokens: 8192,
    messages: [{ role: 'system', content: requiredRuleReviewInstruction +
      (indexed ? requiredRuleReviewContextInstruction : legacyRequiredRuleReviewContextInstruction) +
      (compact ? requiredRuleCompactReplyInstruction : '') },
      { role: 'user', content }],
  };
  must(Buffer.byteLength(JSON.stringify(request)) <= 2 * 1024 * 1024,
    '完整逐规则审阅超过现有网关2MiB边界；未截断、筛选证据或扩大容量');
  return request;
}
type RawReply = { httpStatus: number; responseText: string };
type Interpretation = { status: 'reviewed'; decision: RequiredRuleReviewDecision } |
  { status: 'invalid' | 'unknown'; diagnosticCode: string; reason: string };
type Base = { id: string; sha256: string };
type RequestRecord = Base & { protocol: typeof REQUIRED_RULE_REVIEW_PROTOCOL; ownerId: string;
  selection: RequiredRuleReviewSelection; snapshot: RequiredRuleReviewSnapshot; snapshotSha256: string;
  request: RequiredRuleReviewRequest; createdAt: string };
type ResponseRecord = Base & RawReply & { requestSha256: string; responseSha256: string; receivedAt: string };
type ParsedRecord = Base & { parserVersion: RequiredRuleReviewParser;
  requestSha256: string; responseSha256: string; interpretation: Interpretation };
type ResultRecord = Base & { requestSha256: string; responseSha256?: string; parsedRef?: string;
  parsedSha256?: string; interpretation: Interpretation };
export interface RequiredRuleReviewHost {
  store: Store;
  assertAuthority: (signal: AbortSignal) => Promise<void>;
  /** Reauthenticate current canonical sources, inventory/mapping immutable
   * chains and whole original runtime bytes; never accept caller evidence. */
  loadSources: (selection: RequiredRuleReviewSelection, signal: AbortSignal) => Promise<RequiredRuleReviewSources>;
  /** Existing authorized independent model gateway and its capacity guards. */
  invoke: (request: Readonly<RequiredRuleReviewRequest>, signal: AbortSignal) => Promise<RawReply>;
}
export class RequiredRuleReviewService {
  constructor(private host: RequiredRuleReviewHost) {
    host.store.db.exec(`
      CREATE TRIGGER IF NOT EXISTS immutable_required_rule_review_update
      BEFORE UPDATE ON records WHEN OLD.kind IN ('${requiredRuleReviewKinds.join("','")}')
      BEGIN SELECT RAISE(ABORT,'immutable required rule review'); END;
      CREATE TRIGGER IF NOT EXISTS immutable_required_rule_review_delete
      BEFORE DELETE ON records WHEN OLD.kind IN ('${requiredRuleReviewKinds.join("','")}')
      BEGIN SELECT RAISE(ABORT,'immutable required rule review'); END;`);
  }
  private get<T extends Base>(kind: typeof requiredRuleReviewKinds[number], owner: string, id: string) {
    const value = this.host.store.get<T>(kind, id, owner);
    if (value) {
      const { sha256, ...body } = value;
      must(value.id === id && sha256 === requiredRuleHash(body), '逐规则原审阅记录身份或SHA不符');
    }
    return value;
  }
  private claim<T extends { id: string }>(kind: typeof requiredRuleReviewKinds[number], owner: string, body: T) {
    const record = { ...body, sha256: requiredRuleHash(body) };
    this.host.store.db.prepare('INSERT OR IGNORE INTO records(kind,id,owner,data) VALUES(?,?,?,?)')
      .run(kind, body.id, owner, JSON.stringify(record));
    const saved = this.get<typeof record>(kind, owner, body.id);
    must(saved?.sha256 === record.sha256, '逐规则原审阅冲突；未覆盖或重提');
    return saved;
  }
  private async snapshot(selection: RequiredRuleReviewSelection, signal: AbortSignal) {
    signal.throwIfAborted(); await this.host.assertAuthority(signal);
    const sources = await this.host.loadSources(structuredClone(selection), signal);
    signal.throwIfAborted(); await this.host.assertAuthority(signal);
    return snapshotRequiredRuleReview(sources, selection);
  }
  private identity(snapshot: RequiredRuleReviewSnapshot) {
    return requiredRuleHash({ protocol: REQUIRED_RULE_REVIEW_PROTOCOL,
      ownerId: snapshot.sources.ownerId, snapshotSha256: requiredRuleHash(snapshot) });
  }
  private validateRequest(record: RequestRecord) {
    const first = record.request.messages[1].content[0];
    const packet = first?.type === 'text' ? JSON.parse(first.text) : undefined;
    const compact = packet?.reply?.protocol === REQUIRED_RULE_COMPACT_REPLY;
    must(packet?.protocol !== REQUIRED_RULE_REVIEW_CONTEXT || compact,
      '原审阅上下文v2缺少完整compact回复协议');
    const version = packet?.protocol === REQUIRED_RULE_REVIEW_CONTEXT ? 'compact-v3'
      : packet?.protocol === LEGACY_REQUIRED_RULE_REVIEW_CONTEXT ? compact ? 'compact-v2' : 'context-v1'
        : 'flat-v1';
    must(record.protocol === REQUIRED_RULE_REVIEW_PROTOCOL &&
      record.ownerId === record.snapshot.sources.ownerId && record.id === this.identity(record.snapshot) &&
      record.snapshotSha256 === requiredRuleHash(record.snapshot) &&
      requiredRuleHash(snapshotRequiredRuleReview(record.snapshot, record.selection)) === record.snapshotSha256 &&
      requiredRuleHash(record.request) === requiredRuleHash(requiredRuleReviewRequest(record.snapshot, version)),
    '原审阅请求没有绑定完整来源、映射、运行、实际媒体和无工具边界');
  }
  private parser(request: RequestRecord): RequiredRuleReviewParser {
    const first = request.request.messages[1].content[0];
    return first?.type === 'text' && JSON.parse(first.text)?.reply?.protocol === REQUIRED_RULE_COMPACT_REPLY
      ? REQUIRED_RULE_REVIEW_PARSER : LEGACY_REQUIRED_RULE_REVIEW_PARSER;
  }
  private interpret(request: RequestRecord, response: ResponseRecord): Interpretation {
    try { return { status: 'reviewed', decision: parseRequiredRuleReview(response, request.snapshot, this.parser(request)) }; }
    catch (error) {
      return { status: 'invalid', diagnosticCode: error instanceof RequiredRuleReviewProtocolError
        ? error.code : 'PARSER_FAILURE', reason: '完整原审阅未形成有效逐规则决定；保留原回复，不自动重提。' };
    }
  }
  private finish(owner: string, request: RequestRecord, response: ResponseRecord) {
    const interpretation = this.interpret(request, response);
    const parserVersion = this.parser(request);
    const parsed = this.claim(requiredRuleReviewKinds[2], owner, {
      id: requiredRuleHash({ parserVersion,
        requestSha256: request.sha256, responseSha256: response.responseSha256 }),
      parserVersion, requestSha256: request.sha256,
      responseSha256: response.responseSha256, interpretation,
    });
    return this.claim(requiredRuleReviewKinds[3], owner, { id: request.id,
      requestSha256: request.sha256, responseSha256: response.responseSha256,
      parsedRef: parsed.id, parsedSha256: parsed.sha256, interpretation });
  }
  private originals(owner: string, request: RequestRecord) {
    this.validateRequest(request);
    const response = this.get<ResponseRecord>(requiredRuleReviewKinds[1], owner, request.id);
    const result = this.get<ResultRecord>(requiredRuleReviewKinds[3], owner, request.id);
    if (response) must(response.requestSha256 === request.sha256 &&
      response.responseSha256 === requiredRuleDigest(response.responseText), '原规则审阅HTTP回复不属于原请求');
    if (result) {
      must(result.requestSha256 === request.sha256, '原规则审阅决定请求变化');
      if (result.parsedRef) {
        const parsed = this.get<ParsedRecord>(requiredRuleReviewKinds[2], owner, result.parsedRef);
        must(response && parsed && parsed.sha256 === result.parsedSha256 &&
          parsed.parserVersion === this.parser(request) &&
          parsed.requestSha256 === request.sha256 && parsed.responseSha256 === response.responseSha256 &&
          parsed.id === requiredRuleHash({ parserVersion: parsed.parserVersion,
            requestSha256: request.sha256, responseSha256: response.responseSha256 }) &&
          result.responseSha256 === response.responseSha256 &&
          requiredRuleHash(parsed.interpretation) === requiredRuleHash(this.interpret(request, response)) &&
          requiredRuleHash(result.interpretation) === requiredRuleHash(parsed.interpretation),
        '原规则审阅解析和决定不属于完整原回复');
      } else must(!response && !result.parsedSha256 && !result.responseSha256 &&
        result.interpretation.status === 'unknown', '原规则审阅未知链不一致');
    }
    return { response, result };
  }
  async review(raw: RequiredRuleReviewSelection, signal: AbortSignal) {
    const selection = requiredRuleReviewSelection.parse(raw), snapshot = await this.snapshot(selection, signal);
    const owner = snapshot.sources.ownerId, id = this.identity(snapshot);
    let request = this.get<RequestRecord>(requiredRuleReviewKinds[0], owner, id), claimed = false;
    if (!request) {
      const modelRequest = requiredRuleReviewRequest(snapshot);
      this.host.store.db.exec('BEGIN IMMEDIATE');
      try {
        request = this.get<RequestRecord>(requiredRuleReviewKinds[0], owner, id);
        if (!request) {
          request = this.claim<Omit<RequestRecord, 'sha256'>>(requiredRuleReviewKinds[0], owner, { id,
            protocol: REQUIRED_RULE_REVIEW_PROTOCOL, ownerId: owner, selection, snapshot,
            snapshotSha256: requiredRuleHash(snapshot), request: modelRequest, createdAt: new Date().toISOString() });
          claimed = true;
        }
        this.host.store.db.exec('COMMIT');
      } catch (error) { this.host.store.db.exec('ROLLBACK'); throw error; }
    }
    must(request, '逐规则原审阅请求未成功登记');
    this.validateRequest(request);
    if (claimed) {
      let response: ResponseRecord;
      try {
        must(requiredRuleHash(await this.snapshot(selection, signal)) === request.snapshotSha256,
          '原规则审阅提交前完整来源变化');
        const raw = await this.host.invoke(structuredClone(request.request), signal);
        must(Number.isInteger(raw.httpStatus) && typeof raw.responseText === 'string',
          '规则审阅缺少完整原HTTP回复');
        response = this.claim(requiredRuleReviewKinds[1], owner, { id, ...raw,
          requestSha256: request.sha256, responseSha256: requiredRuleDigest(raw.responseText),
          receivedAt: new Date().toISOString() });
      } catch {
        this.claim(requiredRuleReviewKinds[3], owner, { id, requestSha256: request.sha256,
          interpretation: { status: 'unknown', diagnosticCode: 'SUBMISSION_OR_TRANSPORT_UNKNOWN',
            reason: '原审阅提交或回复未知；保留原请求，不自动重提。' } as Interpretation });
        return this.read(owner, id, signal);
      }
      this.finish(owner, request, response);
    } else {
      const original = this.originals(owner, request);
      if (!original.result && original.response) this.finish(owner, request, original.response);
    }
    return this.read(owner, id, signal);
  }
  async read(owner: string, ref: string, signal: AbortSignal) {
    sha.parse(ref);
    const request = this.get<RequestRecord>(requiredRuleReviewKinds[0], owner, ref);
    must(request?.ownerId === owner, '原规则审阅请求不存在或不属于owner');
    const original = this.originals(owner, request);
    let applicability: 'current' | 'unknown' = 'unknown';
    try {
      const snapshot = await this.snapshot(request.selection, signal);
      must(snapshot.sources.ownerId === owner && requiredRuleHash(snapshot) === request.snapshotSha256 &&
        requiredRuleHash(this.originals(owner, request)) === requiredRuleHash(original),
      '规则审阅回读的完整规范、原参考、合同、运行或原链变化');
      applicability = 'current';
    } catch { /* Historical originals remain visible; current approval is absent. */ }
    const interpretation = original.result?.interpretation;
    return { protocol: REQUIRED_RULE_REVIEW_PROTOCOL, ref, applicability,
      status: interpretation?.status ?? 'unknown', snapshotSha256: request.snapshotSha256,
      ...(interpretation && 'decision' in interpretation ? { decision: interpretation.decision } :
        { reason: interpretation?.reason ?? '原审阅请求已登记，回复尚未知；不能自动重提。' }),
      originals: { requestSha256: request.sha256, responseSha256: original.response?.responseSha256,
        resultSha256: original.result?.sha256, parsedRef: original.result?.parsedRef,
        parsedSha256: original.result?.parsedSha256 },
      scope: 'bounded-original-rule-observations' as const,
      requiredRuleCompleteness: 'not-certified' as const, coreLoop: 'unverified' as const,
      wholeGameVerified: false as const, grantsAcceptance: false as const, grantsPermissions: false as const };
  }
  async page(owner: string, ref: string, signal: AbortSignal, offset = 0, snapshot?: string) {
    must(Number.isSafeInteger(offset) && offset >= 0 && (offset === 0 || !!snapshot) &&
      (snapshot === undefined || sha.safeParse(snapshot).success), '规则审阅续页须带原snapshot');
    const outcome = await this.read(owner, ref, signal);
    const text = JSON.stringify(packRequiredRuleDisplay(outcome));
    must(text.length <= 1_000_000, '完整规则审阅展示超过现有游标边界；原档保留且未删行');
    const protocol = 'lightmao-required-rule-review-page-v2' as const;
    const current = requiredRuleDisplaySnapshot(protocol, requiredRuleHash(outcome), text);
    must(offset <= text.length && (snapshot === undefined || snapshot === current),
      '规则审阅页原链、适用性或游标变化');
    const end = Math.min(offset + 3000, text.length);
    const page = { protocol,
      ref, snapshot: current, offset, totalChars: text.length, text: text.slice(offset, end),
      nextOffset: end < text.length ? end : null, complete: end === text.length,
      applicability: outcome.applicability, status: outcome.status, scope: outcome.scope,
      requiredRuleCompleteness: outcome.requiredRuleCompleteness, coreLoop: outcome.coreLoop,
      wholeGameVerified: false as const, grantsAcceptance: false as const, grantsPermissions: false as const };
    const request = this.get<RequestRecord>(requiredRuleReviewKinds[0], owner, ref)!;
    const sources = request.snapshot.sources;
    sealRequiredRulePage(page, { ownerId: owner, projectId: sources.projectId, sessionId: sources.sessionId,
      goalId: sources.goal.id, goalContractHash: sources.goal.contractHash }, text,
    { purpose: 'required-rule-review', ...request.selection });
    return page;
  }
}
