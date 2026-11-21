import type { Store } from '../../packages/shared/store.ts';
import { z } from 'zod';
import { sealRequiredRulePage } from './game-required-rule-read.ts';
import { packRequiredRuleDisplay, requiredRuleDisplaySnapshot } from './game-required-rule-display.ts';
import {
  requiredRuleHash, requiredRuleDigest, snapshotRequiredRuleSources,
  type RequiredRuleSourceInput, type RequiredRuleSourcePacket,
} from './game-required-rule-source.ts';
import {
  parseRequiredRuleReply, requiredRuleExtractionInstruction, requiredRuleUnitRegistry,
  REQUIRED_RULE_PARSER_VERSION, RequiredRuleProtocolError, type RequiredRuleInventory,
} from './game-required-rule-protocol.ts';

export const REQUIRED_RULE_INVENTORY_PROTOCOL = 'lightmao-required-rule-inventory-v1';
export const requiredRuleRecordKinds = [
  'required-rule-inventory-request-v1', 'required-rule-inventory-response-v1',
  'required-rule-inventory-parsed-v1', 'required-rule-inventory-result-v1',
] as const;
export interface RequiredRuleExtractionRequest {
  model: 'doubao';
  messages: { role: 'system' | 'user'; content: string }[];
  stream: false; tools: []; tool_choice: 'none';
  response_format: { type: 'json_object' }; reasoning_effort: 'none'; max_tokens: 8192;
}
type RawReply = { httpStatus: number; responseText: string };
type RecordBase = { id: string; sha256: string };
type RequestRecord = RecordBase & {
  protocol: typeof REQUIRED_RULE_INVENTORY_PROTOCOL; ownerId: string;
  projectId: string; sessionId: string; goalId: string; goalContractHash: string;
  sourcePacketSha256: string; snapshot: RequiredRuleSourcePacket;
  request: RequiredRuleExtractionRequest; createdAt: string;
};
type ResponseRecord = RecordBase & RawReply & {
  requestSha256: string; responseSha256: string; receivedAt: string;
};
type Interpretation = { status: 'extracted' | 'partial'; inventory: RequiredRuleInventory } |
  { status: 'invalid' | 'unknown'; reason: string; diagnosticCode: string };
type ParsedRecord = RecordBase & {
  requestSha256: string; responseSha256: string;
  parserVersion: typeof REQUIRED_RULE_PARSER_VERSION; interpretation: Interpretation;
};
type ResultRecord = RecordBase & {
  requestSha256: string; responseSha256?: string; parsedRef?: string; parsedSha256?: string;
  interpretation: Interpretation;
};
export interface RequiredRuleInventoryOutcome {
  protocol: typeof REQUIRED_RULE_INVENTORY_PROTOCOL;
  ref: string; sourcePacketSha256: string;
  status: 'extracted' | 'partial' | 'invalid' | 'unknown';
  applicability: 'current' | 'unknown';
  reason?: string; inventory?: RequiredRuleInventory;
  originals: { requestSha256: string; responseSha256?: string; parsedRef?: string;
    parsedSha256?: string; resultSha256?: string };
  requiredRuleCompleteness: 'not-certified';
  wholeGameVerified: false; grantsAcceptance: false; grantsPermissions: false;
}
export interface RequiredRuleInventoryHost {
  store: Store;
  /** Re-read canonical requirements AND authenticate original reference bytes,
   * saved windows and backend results. Never return a Main-supplied packet. */
  loadSources: (signal: AbortSignal) => Promise<RequiredRuleSourceInput>;
  /** Ordinary Goal stop, run identity, permissions and budget guards. */
  assertAuthority: (signal: AbortSignal) => Promise<void>;
  /** Host-owned invocation seam only. No provider fallback, new routing, tool
   * permission or media request is introduced by this service. */
  invoke: (request: Readonly<RequiredRuleExtractionRequest>, signal: AbortSignal) => Promise<RawReply>;
}
const shaPattern = /^[a-f0-9]{64}$/u;
function must(value: unknown, message: string): asserts value {
  if (!value) throw Error(message);
}
const recordHash = (record: RecordBase) => {
  const { sha256: _, ...body } = record; return requiredRuleHash(body);
};

/** Immutable independent requirement extraction. It cannot complete a phase,
 * schedule a child or grant runtime rule coverage. Unknown attempts are read
 * by their original identity, including after restart; they are never retried. */
export class RequiredRuleInventoryService {
  constructor(private host: RequiredRuleInventoryHost) {
    host.store.db.exec(`
      CREATE TRIGGER IF NOT EXISTS immutable_required_rule_inventory_update
      BEFORE UPDATE ON records WHEN OLD.kind IN ('${requiredRuleRecordKinds.join("','")}')
      BEGIN SELECT RAISE(ABORT,'immutable required rule inventory'); END;
      CREATE TRIGGER IF NOT EXISTS immutable_required_rule_inventory_delete
      BEFORE DELETE ON records WHEN OLD.kind IN ('${requiredRuleRecordKinds.join("','")}')
      BEGIN SELECT RAISE(ABORT,'immutable required rule inventory'); END;`);
  }
  private get<T extends RecordBase>(kind: typeof requiredRuleRecordKinds[number], owner: string, id: string) {
    const record = this.host.store.get<T>(kind, id, owner);
    if (record) must(record.id === id && record.sha256 === recordHash(record),
      '必需规则原记录身份或SHA不符');
    return record;
  }
  private claim<T extends { id: string }>(kind: typeof requiredRuleRecordKinds[number], owner: string, body: T) {
    const record = { ...body, sha256: requiredRuleHash(body) };
    const inserted = this.host.store.db.prepare('INSERT OR IGNORE INTO records(kind,id,owner,data) VALUES(?,?,?,?)')
      .run(kind, body.id, owner, JSON.stringify(record)).changes === 1;
    const saved = this.get<typeof record>(kind, owner, body.id);
    must(saved && saved.sha256 === record.sha256, '必需规则原记录冲突；未替换或重提');
    return { record: saved, inserted };
  }
  private async snapshot(signal: AbortSignal) {
    signal.throwIfAborted();
    await this.host.assertAuthority(signal);
    const input = await this.host.loadSources(signal);
    signal.throwIfAborted();
    await this.host.assertAuthority(signal);
    return snapshotRequiredRuleSources(input, this.host.store);
  }
  private requestIdentity(packet: RequiredRuleSourcePacket) {
    return requiredRuleHash({ protocol: REQUIRED_RULE_INVENTORY_PROTOCOL, ownerId: packet.ownerId,
      projectId: packet.projectId, sessionId: packet.sessionId, goalId: packet.goal.id,
      goalContractHash: packet.goal.contractHash, sourcePacketSha256: requiredRuleHash(packet) });
  }
  private validateRequest(record: RequestRecord) {
    const packet = record.snapshot;
    must(record.protocol === REQUIRED_RULE_INVENTORY_PROTOCOL && record.id === this.requestIdentity(packet) &&
      record.ownerId === packet.ownerId && record.projectId === packet.projectId &&
      record.sessionId === packet.sessionId && record.goalId === packet.goal.id &&
      record.goalContractHash === packet.goal.contractHash &&
      record.sourcePacketSha256 === requiredRuleHash(packet),
    '必需规则原请求没有绑定完整原始规范和参考');
    const wire = JSON.parse(record.request.messages[1]?.content || '');
    const { unitRegistry, ...body } = wire;
    must(record.request.messages.length === 2 && record.request.messages[0].role === 'system' &&
      record.request.messages[1].role === 'user' &&
      record.request.model === 'doubao' && record.request.stream === false &&
      Array.isArray(record.request.tools) && record.request.tools.length === 0 &&
      record.request.tool_choice === 'none' && record.request.max_tokens === 8192 &&
      record.request.response_format?.type === 'json_object' && record.request.reasoning_effort === 'none' &&
      requiredRuleHash(body) === record.sourcePacketSha256 &&
      requiredRuleHash(unitRegistry) === requiredRuleHash(requiredRuleUnitRegistry(packet)),
    '必需规则原请求的无工具边界或完整线报不符');
  }
  private interpret(response: ResponseRecord, request: RequestRecord): Interpretation {
    try {
      const inventory = parseRequiredRuleReply(response, request.snapshot);
      return { status: inventory.status, inventory };
    } catch (error) {
      return { status: 'invalid', reason: '原提取回复未形成有效清单；保留原文，不自动重提。',
        diagnosticCode: error instanceof RequiredRuleProtocolError ? error.code : 'PARSER_FAILURE' };
    }
  }
  private finish(owner: string, request: RequestRecord, response: ResponseRecord) {
    must(response.requestSha256 === request.sha256 &&
      response.responseSha256 === requiredRuleDigest(response.responseText), '必需规则原回复未绑定原请求');
    const interpretation = this.interpret(response, request);
    const parsed = this.claim(requiredRuleRecordKinds[2], owner, {
      id: requiredRuleHash({ parserVersion: REQUIRED_RULE_PARSER_VERSION,
        requestSha256: request.sha256, responseSha256: response.responseSha256 }),
      requestSha256: request.sha256, responseSha256: response.responseSha256,
      parserVersion: REQUIRED_RULE_PARSER_VERSION, interpretation,
    }).record;
    return this.claim(requiredRuleRecordKinds[3], owner, {
      id: request.id, requestSha256: request.sha256, responseSha256: response.responseSha256,
      parsedRef: parsed.id, parsedSha256: parsed.sha256, interpretation,
    }).record;
  }
  private originals(owner: string, request: RequestRecord) {
    this.validateRequest(request);
    const response = this.get<ResponseRecord>(requiredRuleRecordKinds[1], owner, request.id);
    const result = this.get<ResultRecord>(requiredRuleRecordKinds[3], owner, request.id);
    if (response) must(response.requestSha256 === request.sha256 &&
      response.responseSha256 === requiredRuleDigest(response.responseText), '必需规则原回复SHA或来源变化');
    if (result) {
      must(result.requestSha256 === request.sha256, '必需规则原结果请求变化');
      if (result.parsedRef) {
        const parsed = this.get<ParsedRecord>(requiredRuleRecordKinds[2], owner, result.parsedRef);
        must(response && parsed && parsed.sha256 === result.parsedSha256 &&
          parsed.requestSha256 === request.sha256 && parsed.responseSha256 === response.responseSha256 &&
          parsed.parserVersion === REQUIRED_RULE_PARSER_VERSION &&
          parsed.id === requiredRuleHash({ parserVersion: parsed.parserVersion,
            requestSha256: request.sha256, responseSha256: response.responseSha256 }) &&
          result.responseSha256 === response.responseSha256 &&
          requiredRuleHash(parsed.interpretation) === requiredRuleHash(this.interpret(response, request)) &&
          requiredRuleHash(result.interpretation) === requiredRuleHash(parsed.interpretation),
        '必需规则原解析/结果与完整原回复不符');
      } else must(!response && !result.responseSha256 && !result.parsedSha256 &&
        result.interpretation.status === 'unknown', '必需规则未知结果缺少一致的原链');
    }
    return { response, result };
  }
  private outcome(request: RequestRecord, result?: ResultRecord): RequiredRuleInventoryOutcome {
    const interpretation = result?.interpretation;
    return {
      protocol: REQUIRED_RULE_INVENTORY_PROTOCOL, ref: request.id,
      sourcePacketSha256: request.sourcePacketSha256,
      status: interpretation?.status ?? 'unknown', applicability: 'unknown',
      ...(!interpretation ? { reason: '原请求已登记，回复或结果尚未知；不得自动重提。' } :
        'inventory' in interpretation ? { inventory: interpretation.inventory } : { reason: interpretation.reason }),
      originals: { requestSha256: request.sha256, ...(result ? {
        responseSha256: result.responseSha256, parsedRef: result.parsedRef,
        parsedSha256: result.parsedSha256, resultSha256: result.sha256,
      } : {}) },
      requiredRuleCompleteness: 'not-certified', wholeGameVerified: false,
      grantsAcceptance: false, grantsPermissions: false,
    };
  }
  async extract(signal: AbortSignal): Promise<RequiredRuleInventoryOutcome> {
    const packet = await this.snapshot(signal), id = this.requestIdentity(packet);
    let request = this.get<RequestRecord>(requiredRuleRecordKinds[0], packet.ownerId, id);
    let claimed = false;
    if (!request) {
      const modelRequest: RequiredRuleExtractionRequest = {
        model: 'doubao', stream: false, tools: [], tool_choice: 'none',
        response_format: { type: 'json_object' }, reasoning_effort: 'none', max_tokens: 8192,
        messages: [{ role: 'system', content: requiredRuleExtractionInstruction },
          { role: 'user', content: JSON.stringify({ ...packet, unitRegistry: requiredRuleUnitRegistry(packet) }) }],
      };
      // Transaction avoids cross-instance timestamp disagreements at claim.
      this.host.store.db.exec('BEGIN IMMEDIATE');
      try {
        request = this.get<RequestRecord>(requiredRuleRecordKinds[0], packet.ownerId, id);
        if (!request) {
          request = this.claim<Omit<RequestRecord, 'sha256'>>(requiredRuleRecordKinds[0], packet.ownerId, {
            id, protocol: REQUIRED_RULE_INVENTORY_PROTOCOL, ownerId: packet.ownerId,
            projectId: packet.projectId, sessionId: packet.sessionId, goalId: packet.goal.id,
            goalContractHash: packet.goal.contractHash, sourcePacketSha256: requiredRuleHash(packet),
            snapshot: packet, request: modelRequest, createdAt: new Date().toISOString(),
          }).record;
          claimed = true;
        }
        this.host.store.db.exec('COMMIT');
      } catch (error) { this.host.store.db.exec('ROLLBACK'); throw error; }
    }
    must(request, '必需规则原请求未成功登记');
    this.validateRequest(request);
    if (claimed) {
      let response: ResponseRecord;
      try {
        // The whole source is reauthenticated immediately before the effect,
        // after persistence waits. A stale claim never invokes the provider.
        must(requiredRuleHash(await this.snapshot(signal)) === request.sourcePacketSha256,
          '必需规则提交前原始规范或参考变化');
        const raw = await this.host.invoke(structuredClone(request.request), signal);
        must(Number.isInteger(raw.httpStatus) && typeof raw.responseText === 'string',
          '必需规则调用缺少完整原回复');
        response = this.claim(requiredRuleRecordKinds[1], packet.ownerId, {
          id, ...raw, requestSha256: request.sha256,
          responseSha256: requiredRuleDigest(raw.responseText), receivedAt: new Date().toISOString(),
        }).record;
      } catch {
        this.claim(requiredRuleRecordKinds[3], packet.ownerId, {
          id, requestSha256: request.sha256,
          interpretation: { status: 'unknown', diagnosticCode: 'SUBMISSION_OR_TRANSPORT_UNKNOWN',
            reason: '原请求的提交/回复尚未知，未形成清单；保留原请求，不自动重提。' } as Interpretation,
        });
        return this.read(packet.ownerId, id, signal);
      }
      this.finish(packet.ownerId, request, response);
    } else {
      const originals = this.originals(packet.ownerId, request);
      if (!originals.result && originals.response) this.finish(packet.ownerId, request, originals.response);
    }
    return this.read(packet.ownerId, id, signal);
  }
  /** Later inspection reauthenticates originals and current references. A
   * historical list remains inspectable but cannot apply to changed sources. */
  async read(owner: string, ref: string, signal: AbortSignal): Promise<RequiredRuleInventoryOutcome> {
    must(shaPattern.test(ref), '必需规则原请求引用无效');
    const request = this.get<RequestRecord>(requiredRuleRecordKinds[0], owner, ref);
    must(request && request.ownerId === owner, '必需规则原请求不存在或不属于当前owner');
    const original = this.originals(owner, request), outcome = this.outcome(request, original.result);
    try {
      const packet = await this.snapshot(signal);
      must(packet.ownerId === owner && requiredRuleHash(packet) === request.sourcePacketSha256,
        '当前规范或原片证据不属于这份规则清单');
      const after = this.originals(owner, request);
      must(requiredRuleHash(after) === requiredRuleHash(original), '读取期间必需规则原链变化');
      return { ...outcome, applicability: 'current' };
    } catch {
      return { ...outcome, applicability: 'unknown', reason: '当前规范、参考、原链或授权无法复核；历史提取不授予当前覆盖。' };
    }
  }
  async page(owner: string, ref: string, signal: AbortSignal, offset = 0, snapshot?: string) {
    must(Number.isSafeInteger(offset) && offset >= 0 && (offset === 0 || !!snapshot) &&
      (snapshot === undefined || shaPattern.test(snapshot)), '必需规则续页需要原snapshot和有效游标');
    const outcome = await this.read(owner, ref, signal);
    const protocol = 'lightmao-required-rule-inventory-page-v2';
    const text = JSON.stringify(packRequiredRuleDisplay(outcome));
    const current = requiredRuleDisplaySnapshot(protocol, requiredRuleHash(outcome), text);
    must(offset <= text.length && (snapshot === undefined || snapshot === current),
      '必需规则页的原链、适用性或游标已变化');
    const end = Math.min(offset + 3000, text.length);
    const page = { protocol, ref, snapshot: current,
      offset, totalChars: text.length, text: text.slice(offset, end),
      nextOffset: end < text.length ? end : null, complete: end === text.length,
      applicability: outcome.applicability, grantsAcceptance: false, grantsPermissions: false,
      wholeGameVerified: false };
    const request = this.get<RequestRecord>(requiredRuleRecordKinds[0], owner, ref)!;
    sealRequiredRulePage(page, { ownerId: owner, projectId: request.projectId, sessionId: request.sessionId,
      goalId: request.goalId, goalContractHash: request.goalContractHash }, text);
    return page;
  }
}

/** Context may show less than an archived page. Its cursor advances only by
 * the original text actually displayed; the complete archive stays intact. */
export function requiredRuleInventoryPageContext(name: string, raw: unknown, limit: number) {
  if (!['analyze_reference', 'list_references'].includes(name)) return;
  const parsed = z.object({
    protocol: z.enum(['lightmao-required-rule-inventory-page-v1', 'lightmao-required-rule-inventory-page-v2']),
    ref: z.string().regex(shaPattern), snapshot: z.string().regex(shaPattern),
    offset: z.number().int().nonnegative(), totalChars: z.number().int().nonnegative(),
    text: z.string().max(3000), nextOffset: z.number().int().nonnegative().nullable(), complete: z.boolean(),
    applicability: z.enum(['current', 'unknown']), grantsAcceptance: z.literal(false),
    grantsPermissions: z.literal(false), wholeGameVerified: z.literal(false),
  }).strict().safeParse(raw);
  if (!parsed.success) return;
  const p = parsed.data;
  if (p.offset + p.text.length > p.totalChars ||
    p.nextOffset !== (p.offset + p.text.length < p.totalChars ? p.offset + p.text.length : null) ||
    p.complete !== (p.offset + p.text.length === p.totalChars)) return;
  let text = p.text;
  const render = () => JSON.stringify({ ...p, text,
    nextOffset: p.offset + text.length < p.totalChars ? p.offset + text.length : null,
    complete: p.offset + text.length === p.totalChars,
    contextOmittedChars: p.text.length - text.length });
  while (text.length && render().length > limit)
    text = text.slice(0, Math.max(0, text.length - Math.max(1, render().length - limit)));
  return render().length <= limit ? render() : undefined;
}
