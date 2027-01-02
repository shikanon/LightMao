import type { AgentTool } from '@earendil-works/pi-agent-core';
import { z } from 'zod';
import { bindMethod, methodSchema, methodText, type ExperienceContext, type MethodExperience } from './capability-experience.ts';
import { bindMemoryDirective, localDirective, readMemoryDirective, type MemoryDirective } from './memory-directive.ts';
import { readHistoryEvidence } from './history-memory-evidence.ts';
import { activeIntents } from './memory-intent.ts';
import { memoryRuleKey } from './project-memory-replacement.ts';
import type { Store } from '../../packages/shared/store.ts';
import type { ChatMessage, ToolDetail } from '../../packages/shared/types.ts';
import type { SubAgentTask } from '../../packages/shared/collaboration.ts';
import {
  memoryContentSha,
  type MemoryEvidenceSource,
} from './memory-evidence.ts';
import { ProjectMemoryFiles } from './project-memory-files.ts';
import { projectCorrection,projectObservation } from './project-memory-correction.ts';
import { bindSubagentMemory, SubagentMemoryService } from './subagent-memory.ts';
import { memoryCodePaths } from './project-memory-review.ts';
import { MAIN_REPAIR_KIND, lessonObservation, memoryToolReceipt, orderedChildRepair, orderedMainRepair } from './project-memory-receipts.ts';
import { trialRequestSchema, type TrialRequest } from './project-memory-trials.ts';

import { observeCitedCorrection } from './project-memory-feedback.ts';
import { NOTE_USAGE_KIND, adjustNoteCitations, noteUsage, recordNoteRead, type MemoryAccess } from './project-memory-usage.ts';

const INTAKE_KIND = 'project-memory-intake';
const USAGE_KIND = 'project-memory-usage';
const CHILD_CHECK_KIND = 'project-memory-child-check';
const BATCH = 12;
const PAUSED_PROJECT_ERRORS = new Set([
  'PROJECT_NOT_FOUND', 'PROJECT_ARCHIVED', 'PROJECT_AUTH_REQUIRED', 'PROJECT_READ_ONLY',
  'PROJECT_DIRECTORY_UNAVAILABLE', 'PROJECT_DIRECTORY_CHANGED', 'PROJECT_AUTH_CHANGED',
]);

const trialParameters = { type: 'object', ...z.toJSONSchema(trialRequestSchema, { target: 'openapi-3.0' }) };

const locatorSchema = z
  .object({
    kind: z.enum(['message', 'tool', 'child']),
    sessionId: z.string().min(1).max(256),
    ref: z.string().min(1).max(256),
    taskId: z.string().min(1).max(256).optional(),
    expectedSha256: z.string().regex(/^[0-9a-f]{64}$/u).optional(),
    range: z
      .object({
        start: z.number().int().nonnegative().safe(),
        end: z.number().int().positive().safe(),
      })
      .strict()
      .refine(({ start, end }) => end - start >= 8 && end - start <= 1200),
  })
  .strict();
const proposalSchema = z
  .object({
    temporary: z.boolean().optional(),
    title: z.string().trim().min(1).max(120),
    category: z.enum([
      'decisions',
      'architecture',
      'pitfalls',
      'workflows',
      'preferences',
      'general',
    ]),
    claim: z.string().trim().min(1).max(2400),
    tags: z.array(z.string().trim().min(1).max(60)).max(8).optional(),
    aliases: z.array(z.string().trim().min(1).max(60)).max(5).optional(),
    codePaths: z.array(z.string().min(1).max(240)).min(1).max(8)
      .refine(paths => memoryCodePaths(paths).length === paths.length, '代码路径无效或重复').optional(),
    replacesNoteId: z.string().min(1).max(128).optional(),
    source: locatorSchema,
  })
  .strict();
type Proposal = z.infer<typeof proposalSchema>;
type IntakeTrigger =
  'user-correction' | 'user-observation' | 'summary-dispute' | 'child-verification' | 'agent-proposal';
type IntakeEvent = Proposal & {
  method?: MethodExperience;
  id: string;
  projectId: string;
  trigger: IntakeTrigger;
  state: 'pending' | 'written' | 'unavailable';
  at: string;
  attempts: number;
  retryAt: string;
  noteId?: string;
  codeVersions?: { path: string; sha256: string }[];
};
type Usage = { id: string; projectId: string; recalled: string[]; cited: string[]; delivered?: string[]; read?: string[]; shown?: string[]; citationDay?: number; versions?: Record<string,string | null>; revisions?: Record<string,number | null> };

const key = (fields: unknown[]) => memoryContentSha(JSON.stringify(fields));
const isUser = (message: ChatMessage) =>
  message.role === 'user' && !message.sample && !message.origin;

type SourceRequest = Omit<Proposal['source'], 'range'> & {
  range?: Proposal['source']['range']; quote?: string;
};

function bindSource(store: Store, owner: string, projectId: string, request: SourceRequest, event?: IntakeEvent) {
  const { quote: requestedQuote, range: requestedRange, expectedSha256, ...identity } = request;
  let original: string | undefined;
  try {
    original = readHistoryEvidence(store, owner, projectId, { ...identity, quote: '', sha256: '' });
  } catch {
    // Invalid or retained-away checkpoints cannot substantiate a new note.
  }
  if (!original) return;
  let range = requestedRange;
  if (requestedQuote !== undefined) {
    const start = original.indexOf(requestedQuote);
    if (start < 0) return;
    if (original.indexOf(requestedQuote, start + 1) >= 0)
      throw new Error('这段引文在来源中出现多次，请指定 UTF-16 range。');
    range = { start, end: start + requestedQuote.length };
  }
  if (!range || range.end > original.length) return;
  const quote = original.slice(range.start, range.end);
  if (quote.trim().length < 8 || /^[\uDC00-\uDFFF]|[\uD800-\uDBFF]$/u.test(quote)) return;
  const sha256 = memoryContentSha(original);
  if (expectedSha256 && expectedSha256 !== sha256) return;
  // Queued user events from older hosts may bind only a first-line range.
  // Recheck the full message before allowing even a provisional publication.
  if (event?.trigger === 'user-correction' || event?.trigger === 'user-observation') {
    const row=store.db.prepare(`SELECT json_extract(m.value,'$.memoryDirective') AS directive
      FROM records r,json_each(r.data,'$.messages') m WHERE r.kind='session'
      AND r.owner=? AND r.id=? AND json_extract(r.data,'$.projectId')=?
      AND json_extract(m.value,'$.id')=? AND json_extract(m.value,'$.role')='user'
      AND json_extract(m.value,'$.origin') IS NULL AND coalesce(json_extract(m.value,'$.sample'),0)=0`)
      .get(owner,identity.sessionId,projectId,identity.ref);
    const directive=readMemoryDirective(original,row?.directive,identity.ref,identity.sessionId);
    const parsed = event.trigger === 'user-correction'
      ? projectCorrection(original,directive) : projectObservation(original,directive);
    if (!parsed || parsed.start !== range.start || parsed.end !== range.end) return;
    const claim = 'subject' in parsed ? parsed.subject + '：' + parsed.current : parsed.claim;
    if (event.claim !== claim) return;
  }
  return { ...identity, range, quote, sha256 } satisfies MemoryEvidenceSource;
}

export class ProjectMemoryIntake {
  private readonly draining = new Map<string, Promise<void>>();
  private idleProjectCursor = 0;
  private idleChildCursor = 0;

  constructor(
    private readonly store: Store,
    private readonly writableRoot: (owner: string, projectId: string) => Promise<string>,
    private readonly reportError?: (error: unknown) => void,
  ) {}

  private record(owner: string, projectId: string, trigger: IntakeTrigger, proposal: Proposal, codeVersions?: IntakeEvent['codeVersions'], method?: MethodExperience) {
    const checked = proposalSchema.parse(proposal);
    const source = checked.source;
    const id = key([
      owner,
      projectId,
      source.kind,
      source.sessionId,
      source.taskId,
      source.ref,
      ...(method ? [method.useRef, method.outcome, checked.title] : [checked.claim]),
      ...(codeVersions?.length ? [codeVersions] : []),
    ]);
    const existing = this.store.get<IntakeEvent>(INTAKE_KIND, id, owner);
    const now = new Date().toISOString();
    if (existing?.source.expectedSha256 && checked.source.expectedSha256 &&
        existing.source.expectedSha256 !== checked.source.expectedSha256)
      throw new Error('原始证据版本已变化，请核对新的来源记录。');
    if (existing)
      return existing.state === 'unavailable'
        ? this.store.put(INTAKE_KIND, owner, {
            ...existing,
            state: 'pending' as const,
            retryAt: now,
          })
        : existing;
    return this.store.put<IntakeEvent>(INTAKE_KIND, owner, {
      ...checked, codeVersions, method,
      id,
      projectId,
      trigger,
      state: 'pending',
      at: now,
      retryAt: now,
      attempts: 0,
    });
  }

  async applyDirective(owner: string, projectId: string, sessionId: string, message: ChatMessage,
    raw:MemoryDirective, writable:boolean, persist:()=>void) {
    const directive=bindMemoryDirective(message,sessionId,raw);
    const local=localDirective(directive);
    if(!local && !writable) throw Error('当前会话仅可调整临时约定，不能更新项目记忆。');
    const previous=message.memoryDirective;
    if(previous && JSON.stringify(previous)!==JSON.stringify(directive))
      throw Error('同一用户消息已有其他记忆回执，不能覆盖。');
    let event: IntakeEvent|undefined;
    this.store.db.exec('SAVEPOINT user_memory_directive');
    try {
      message.memoryDirective=directive;
      persist();
      if(!local) event=this.captureUserMessage(owner,projectId,sessionId,message);
      this.store.db.exec('RELEASE user_memory_directive');
    } catch(error) {
      message.memoryDirective=previous;
      this.store.db.exec('ROLLBACK TO user_memory_directive; RELEASE user_memory_directive');
      throw error;
    }
    if(local) return local.reset?'局部覆盖已撤销。恢复默认是操作，不可作为业务值。':'已记录局部约定，仅在指定范围内使用。';
    if(!event) return '已核对反馈。只有与上次实际引用的唯一版本匹配时才调整排序。';
    await this.drainThrough(owner,projectId,event.id);
    return await this.declarationNotice(owner,projectId,event.id) || '尚未收到有效记忆回执。';
  }

  /** Call from the transaction persisting the original user message. */
  captureUserMessage(owner: string, projectId: string, sessionId: string, message: ChatMessage) {
    if (!isUser(message)) return;
    const directive=readMemoryDirective(message.text,message.memoryDirective,message.id,sessionId);
    if(!directive || localDirective(directive)) return;
    observeCitedCorrection(this.store, owner, projectId, sessionId, message);
    const correction = projectCorrection(message.text,directive);
    if (!correction) {
      const observation = projectObservation(message.text,directive);
      if (!observation) return;
      return this.record(owner, projectId, 'user-observation', {
        title: observation.title, temporary: directive.temporary, category: 'pitfalls', claim: observation.claim,
        source: { kind: 'message', sessionId, ref: message.id, expectedSha256: memoryContentSha(message.text),
          range: { start: observation.start, end: observation.end } },
      });
    }
    return this.record(owner, projectId, 'user-correction', {
      title: correction.subject, temporary: directive.temporary,
      category: correction.previous ? 'decisions' : 'general',
      claim: correction.subject + '：' + correction.current,
      source: {
        kind: 'message',
        sessionId,
        ref: message.id,
        expectedSha256: memoryContentSha(message.text),
        range: { start: correction.start, end: correction.end },
      },
    });
  }

  async declarationNotice(owner: string, projectId: string, eventId?: string, onApplied?: (ref: string) => void) {
    if (!eventId) return '';
    const event = this.store.get<IntakeEvent>(INTAKE_KIND, eventId, owner);
    if (event?.projectId !== projectId || !['user-correction', 'user-observation'].includes(event.trigger)) return '';
    if (!event.noteId) return '\n项目记忆更新尚未完成，请勿声称已经生效。';
    const files = new ProjectMemoryFiles(this.store, await this.writableRoot(owner, projectId));
    const note = await files.entry(owner, projectId, event.noteId);
    if (activeIntents(this.store, owner, projectId).has(memoryRuleKey(note.title)))
      return '\n同名项目约定由用户独立设置，仍然有效。请提示用户在项目约定中修改，不能声称本轮声明已覆盖该设置。';
    if (note.status === 'approved') {
      if (event.trigger === 'user-correction' && event.source.kind === 'message' &&
          note.approvalOrigin === 'user-declaration' && note.source?.ref === event.source.ref) {
        onApplied?.(event.source.ref);
        return '\n本轮用户声明已生效。记忆 ID ' + note.id + '，消息 ref=' + event.source.ref +
          '。宿主已保存，无需再提交提议或写入工作稿。';
      }
      return '\n本轮用户声明已生效。记忆 ID ' + note.id;
    }
    if (note.status !== 'candidate') return '';
    const choices = (note.replacementOptions ?? []).filter(n => n.suggested).slice(0, 5)
      .map(n => ({ id: n.id, title: n.title, locked: n.locked }));
    if (note.provisionalState === 'active')
      return '\n本轮经验已作为跨会话参考生效，不必再次确认。冲突时优先使用已确认规则。相关规则 ' +
        JSON.stringify(choices);
    return '\n本轮记录保存在项目记忆，尚未进入跨会话检索。';
  }

  captureDispute(
    owner: string,
    projectId: string,
    sessionId: string,
    input: {
      summaryRef: string;
      item: number;
      reason: string;
      author: 'user' | 'agent';
      evidence: ChatMessage;
    },
  ) {
    const original = input.evidence.text;
    const start = original.length - original.trimStart().length;
    let end = Math.min(original.trimEnd().length, start + 1200);
    if (/[\uD800-\uDBFF]/u.test(original[end - 1] ?? '')) end--;
    if (end - start < 8) return;
    const range = { start, end };
    const source = { kind: 'message' as const, sessionId, ref: input.evidence.id, range };
    if (!bindSource(this.store, owner, projectId, source)) return;
    return this.record(owner, projectId, 'summary-dispute', {
      title: '历史摘要异议 · ' + input.summaryRef.slice(0, 12) + '/' + input.item,
      category: 'general',
      claim:
        (input.author === 'user' ? '用户' : 'Agent') +
        '对原摘要提出异议，待复核。\n' +
        input.reason,
      source,
    });
  }

  captureChild(owner: string, task: SubAgentTask) {
    if (!task.memory || !['reported', 'verified', 'merged'].includes(task.status)) return;
    const id = task.id + ':' + task.memory.checkpointId;
    if (this.store.get(CHILD_CHECK_KIND, id, owner)) return;
    const result = this.captureChildCheck(owner, task, task.memory.checkpointId);
    this.store.put(CHILD_CHECK_KIND, owner, { id, projectId: task.projectId, taskId: task.id, repair: result });
    return result;
  }

  /** Keep the diagnostic local to this run until Main supplies its hypothesis
   * and explicitly selects a repeatable observation for a project trial. */
  captureMainRepair(owner: string, projectId: string, sessionId: string, runId: string, checkedRef: string) {
    const repair = orderedMainRepair(this.store, owner, projectId, sessionId, runId, checkedRef);
    if (!repair) return;
    this.store.put(MAIN_REPAIR_KIND, owner, { id: checkedRef, projectId, sessionId, runId, repair });
    return repair;
  }

  private captureChildCheck(owner: string, task: SubAgentTask, checkpointId: string) {
    const checkpoint = SubagentMemoryService.authenticateCheckpoint(
      this.store,
      bindSubagentMemory(owner, task, { actorId: task.agentId }),
      checkpointId,
    );
    // Keep worker observations private until Main explicitly chooses a lesson.
    // The completion callback and idle recovery never publish into the inbox.
    return orderedChildRepair(this.store, owner, task, checkpoint.state);
  }

  tool(
    owner: string,
    projectId: string,
    sessionId: string,
    visibleRunIds: ReadonlySet<string>,
    manageTrial?: (request: TrialRequest) => Promise<unknown>,
    experience?: ExperienceContext,
  ): AgentTool {
    return {
      name: 'propose_project_memory',
      label: '提交项目记忆与可复用经验',
      executionMode: 'sequential',
      description:
        '普通提议需要 title、category、claim 和 source。仅本轮、会话或分支的要求不能写成项目规则。提交跨会话可复用的规则或经验，附适用条件、例外和核验方法。依赖源文件时附 codePaths。可实时读取的文件导出、临时分支、日志数值通常无需成笔记。提供当前会话消息 ID 或可见工具归档 ref。已知原句时直接填写唯一精确引文 quote；重复引文可指定 UTF-16 range。两者任选其一，宿主定位原文并绑定版本。主机核对来源后即可跨会话参考，自动提议不能授予权限。' +
        (experience ? ' 方法经验可附 method。title 写具体适用场景，claim 写效果、取舍、复验与失效条件，useRef 引实际工具调用或已采用技能的正文回执，source 另引同轮验收、同一执行故障复试或后续用户反馈。高效且经核验选 prefer，效果差或反复失败选 avoid。排除权限、参数、限流等偶发原因。' : '') +
        (manageTrial ? ' 需要显式管理试用时只传 trial。inspect 用 taskId 查看已上报经验，select 用 taskId 和 checkpointId 选择已验收的经验，verify 用 trialId 和当前运行的 receiptRef 核验。' +
          'inspect-repair 查看本次运行内失败后在同等条件下重新通过的检查。仅 retested 可用 select-repair 提交 failedRef、hypothesis、repairLesson（evidenceRef 为 checkedRef）。复验不证明因果关系。' : ''),
      parameters: {
        type: 'object',
        properties: {
          ...(manageTrial ? { trial: trialParameters } : {}),
          ...(experience && { method: z.toJSONSchema(methodSchema, { target: 'openapi-3.0' }) }),
          temporary: { type:'boolean',description:'本轮暂态事实或临时约定，不能跨会话引用' },
          title: { type: 'string', minLength: 1, maxLength: 120, pattern: '\\S' },
          category: {
            type: 'string',
            enum: ['decisions', 'architecture', 'pitfalls', 'workflows', 'preferences', 'general'],
          },
          claim: { type: 'string', minLength: 1, maxLength: 2400, pattern: '\\S' },
          tags: { type: 'array', maxItems: 8, items: { type: 'string', minLength: 1, maxLength: 60, pattern: '\\S' } },
          aliases: { type: 'array', description: '优先给出 3～5 个用户可能用来提问的症状词、同义说法或中英文术语。明确相关才添加。', maxItems: 5,
            items: { type: 'string', minLength: 1, maxLength: 60, pattern: '\\S' } },
          codePaths: { type: 'array', maxItems: 8, minItems: 1, items: { type: 'string', minLength: 1, maxLength: 240 },
            description: '影响结论的项目相对路径，仅限本会话已用 read_file 核对的文件。变更后自动复查。' },
          replacesNoteId: { type: 'string', description: '建议审阅人核对并替换的旧项目规则 ID', minLength: 1, maxLength: 128 },
          source: {
            type: 'object',
            properties: {
              kind: { type: 'string', enum: ['message', 'tool'] },
              ref: { type: 'string', minLength: 1, maxLength: 256 },
              quote: { type: 'string', minLength: 8, maxLength: 1200 },
              range: {
                type: 'object',
                properties: {
                  start: { type: 'integer', minimum: 0 },
                  end: { type: 'integer', minimum: 1 },
                },
                required: ['start', 'end'],
                additionalProperties: false,
              },
            },
            required: ['kind', 'ref'],
            oneOf: [{ required: ['quote'] }, { required: ['range'] }],
            additionalProperties: false,
          },
        },
        ...(manageTrial ? {
          if: { required: ['trial'] },
          then: { maxProperties: 1 },
          else: { required: ['title', 'category', 'claim', 'source'] },
        } : { required: ['title', 'category', 'claim', 'source'] }),
        additionalProperties: false,
      },
      execute: async (_, raw, signal) => {
        signal?.throwIfAborted();
        const root = await this.writableRoot(owner, projectId);
        if (manageTrial && raw && typeof raw === 'object' && 'trial' in raw) {
          const { trial } = z.object({ trial: trialRequestSchema }).strict().parse(raw);
          const result = await manageTrial(trial);
          return { content: [{ type: 'text', text: JSON.stringify(result) }], details: {} };
        }
        const { title, category, claim, source, tags, aliases, replacesNoteId, codePaths, temporary, method } = proposalSchema
          .extend({
            method: methodSchema.optional(),
            source: z
              .object({
                kind: z.enum(['message', 'tool']),
                ref: z.string().min(1).max(256),
                range: locatorSchema.shape.range.optional(),
                quote: z.string().min(8).max(1200).optional(),
              })
              .strict()
              .refine(s => (s.range === undefined) !== (s.quote === undefined), '必须提供 range 或 quote 中的一项'),
          })
          .parse(raw);
        if(temporary) throw Error('临时信息不保存为跨会话经验。');
        if (method && !experience) throw Error('本轮不能保存方法经验。');
        if (source.kind === 'tool') {
          // Ordinary lessons use the same scoped short receipts as method
          // proposals. Full IDs still follow the original validation path.
          if (experience && (method || /^(?:r_)?[a-f0-9]{12}$/.test(source.ref)))
            source.ref = experience.resolve(source.ref);
          const tool = this.store.get<ToolDetail>('tool-detail', source.ref, owner);
          if (!tool || !visibleRunIds.has(tool.runId) ||
              ['project_memory', 'propose_project_memory', 'search_archive', 'read_tool_result', 'search_tool_result', 'read_session_history'].includes(tool.name))
            throw new Error('该工具归档不在当前请求的可见运行范围。');
          if (tool.name === 'read_file' || tool.name === 'search_project') {
            const read = memoryToolReceipt(this.store, owner, projectId, sessionId, visibleRunIds, source.ref);
            if (read?.resultDetails?.projectContextFile ||
                (typeof read?.args.path === 'string' && /(?:^|[\\/])\.lightmao(?:[\\/]|$)/i.test(read.args.path)))
              throw new Error('项目副本不能作为新记忆的独立证据，请引用原始消息或工程文件。');
          }
        }
        if (replacesNoteId) {
          const old = await new ProjectMemoryFiles(this.store, root).recall(owner, projectId, undefined, replacesNoteId);
          if (Array.isArray(old) || old.id !== replacesNoteId)
            throw new Error('建议替换的规则必须是当前项目中可检索的有效笔记。');
        }
        const bound = bindSource(this.store, owner, projectId, { ...source, sessionId });
        if (!bound)
          throw new Error('原始证据在当前会话中不可用，或给出的范围、引文与原文不匹配。');
        const locator = { kind: source.kind, ref: source.ref, sessionId, range: bound.range, expectedSha256: bound.sha256 };
        const codeVersions = codePaths && this.bindCodePaths(owner, projectId, sessionId, visibleRunIds, codePaths);
        const lesson = method && experience
          ? bindMethod(this.store, owner, projectId, sessionId, visibleRunIds, experience, method, bound)
          : undefined;
        const event = this.record(owner, projectId, 'agent-proposal', {
          title,
          category: lesson ? (lesson.outcome === 'prefer' ? 'workflows' : 'pitfalls') : category,
          claim: lesson ? methodText(lesson, claim) : claim,
          source: locator, tags, aliases, replacesNoteId, codePaths,
        }, codeVersions, lesson);
        await this.drainThrough(owner, projectId, event.id);
        const result = this.store.get<IntakeEvent>(INTAKE_KIND, event.id, owner)!;
        const state = result.noteId
          ? this.store.get<{ status: string; projectId: string; provisional?: {state:string} }>('project-memory-file-v2', result.noteId, owner)
          : undefined;
        return {
          content: [
            {
              type: 'text',
              text: JSON.stringify({
                receipt: result.id,
                state: result.state,
                noteId: result.noteId,
                requiresHumanApproval: state?.projectId !== projectId || (state.status === 'candidate' && state.provisional?.state !== 'active'),
                ...(state?.projectId === projectId ? { noteStatus: state.status } : {}),
              }),
            },
          ],
          details: {},
        };
      },
    };
  }

  private bindCodePaths(owner: string, projectId: string, sessionId: string, runs: ReadonlySet<string>, paths: string[]) {
    const rows = this.store.db.prepare(`SELECT id FROM records WHERE kind='tool-detail' AND owner=?
      AND json_extract(data,'$.projectId')=? AND json_extract(data,'$.sessionId')=?
      AND json_extract(data,'$.name')='read_file' AND json_extract(data,'$.state')='completed'
      ORDER BY rowid DESC LIMIT 64`).all(owner, projectId, sessionId) as {id: string}[];
    const verified = new Map<string, string>();
    for (const { id } of rows) {
      const receipt = memoryToolReceipt(this.store, owner, projectId, sessionId, runs, id);
      const path = receipt?.args.path;
      if (!receipt || typeof path !== 'string' || !paths.includes(path) || verified.has(path) || !lessonObservation(receipt)) continue;
      const inspection = receipt.resultDetails?.inspection as { fileSha256: string };
      verified.set(path, inspection.fileSha256);
      if (verified.size === paths.length) break;
    }
    if (verified.size !== paths.length) throw new Error('依赖路径必须来自当前会话可见的 read_file 读取回执，请重新读取。');
    return memoryCodePaths(paths).map(path => ({ path, sha256: verified.get(path)! }));
  }

  drain(owner: string, projectId: string): Promise<void> {
    const drainKey = key([owner, projectId]);
    const active = this.draining.get(drainKey);
    if (active) return active;
    const drain = this.drainBatch(owner, projectId).finally(() => this.draining.delete(drainKey));
    this.draining.set(drainKey, drain);
    return drain;
  }

  /** Drain FIFO until this turn's declaration/proposal has been attempted.
   * A backed-off receipt remains pending for idle maintenance. */
  async drainThrough(owner: string, projectId: string, eventId?: string) {
    if (!eventId) return this.drain(owner, projectId);
    // A batch started before this declaration may not include it. Wait for
    // that batch before comparing queue heads to detect a stalled drain.
    await this.draining.get(key([owner, projectId]));
    let previousHead: string | undefined;
    for (;;) {
      const event = this.store.get<IntakeEvent>(INTAKE_KIND, eventId, owner);
      if (event?.projectId !== projectId || event.state !== 'pending' || event.retryAt > new Date().toISOString()) return;
      const head = this.due(owner, projectId, 1)[0]?.id;
      if (!head || previousHead === head) return;
      previousHead = head;
      await this.drain(owner, projectId);
    }
  }

  private due(owner: string, projectId: string, limit: number) {
    return this.store.db
      .prepare(
        `SELECT id,data FROM records WHERE kind=? AND owner=?
      AND json_extract(data,'$.projectId')=? AND json_extract(data,'$.state')='pending'
      AND json_extract(data,'$.retryAt')<=? ORDER BY rowid LIMIT ?`,
      )
      .all(INTAKE_KIND, owner, projectId, new Date().toISOString(), limit) as { id: string; data: string }[];
  }

  private async drainBatch(owner: string, projectId: string) {
    for (const { data } of this.due(owner, projectId, BATCH)) {
      const event = JSON.parse(data) as IntakeEvent;
      try {
        const memory = new ProjectMemoryFiles(this.store, await this.writableRoot(owner, projectId));
        const source = bindSource(this.store, owner, projectId, event.source, event);
        if (!source) {
          this.store.put(INTAKE_KIND, owner, { ...event, state: 'unavailable' });
          continue;
        }
        if (event.trigger === 'user-correction')
          await memory.observeUserCorrection(owner, projectId, source.sessionId, source.ref);
        const noteId = await memory.createIntakeDraft(
          owner,
          projectId,
          'intake-' + event.id + '.md',
          {
            title: event.title,
            category: event.category,
            body: event.claim,
            method: event.method,
            tags: [...new Set([...(event.tags ?? []), ...(event.aliases ?? [])])],
            proposedReplacementId: event.replacesNoteId, codeVersions: event.codeVersions,
            optimistic: !event.temporary,
            source,
          },
        );
        if (event.trigger === 'user-correction') await memory.applyUserDeclaration(owner, projectId, noteId);
        this.store.put(INTAKE_KIND, owner, { ...event, state: 'written', noteId });
      } catch (error) {
        const code = (error as { code?: string }).code;
        if (code && PAUSED_PROJECT_ERRORS.has(code)) return;
        if (code === 'MEMORY_CODE_CHANGED') {
          this.store.put(INTAKE_KIND, owner, { ...event, state: 'unavailable' });
          continue;
        }
        this.reportError?.(error);
        const attempts = event.attempts + 1;
        const retryAt = new Date(
          Date.now() + Math.min(3600_000, 1000 * 2 ** Math.min(12, attempts)),
        ).toISOString();
        this.store.put(INTAKE_KIND, owner, { ...event, attempts, retryAt });
      }
    }
  }

  async drainIdle() {
    // Recover the small window after a final checkpoint commits and before its
    // completion callback could enqueue the candidate.
    const children = this.store.db
      .prepare(
        `SELECT t.rowid,t.owner,t.data FROM records t
      WHERE t.kind='subagent-task'
        AND json_extract(t.data,'$.status') IN ('reported','verified','merged')
        AND json_extract(t.data,'$.memory.checkpointId') IS NOT NULL
        AND NOT EXISTS(SELECT 1 FROM records c WHERE c.kind=? AND c.owner=t.owner
          AND c.id=t.id || ':' || json_extract(t.data,'$.memory.checkpointId'))
      ORDER BY (t.rowid<=?),t.rowid LIMIT ?`,
      )
      .all(CHILD_CHECK_KIND, this.idleChildCursor, BATCH) as { rowid: number; owner: string; data: string }[];
    for (const { rowid, owner, data } of children) {
      this.idleChildCursor = rowid;
      const task = JSON.parse(data) as SubAgentTask;
      if (!await this.writableRoot(owner, task.projectId).catch(() => undefined)) continue;
      try {
        this.captureChild(owner, task);
      } catch (error) {
        // A damaged immutable checkpoint cannot become evidence for a draft.
        // Its read failure must not wedge later completed children.
        if (task.memory)
          this.store.put(CHILD_CHECK_KIND, owner, {
            id: task.id + ':' + task.memory.checkpointId,
            projectId: task.projectId,
            taskId: task.id,
            unavailable: true,
          });
        this.reportError?.(error);
      }
    }
    // Rotate the bounded idle window. Unavailable projects keep their pending
    // receipts for reauthorization without displacing later writable projects.
    const projects = this.store.db
      .prepare(
        `SELECT MIN(rowid) AS firstId,owner,json_extract(data,'$.projectId') AS projectId
      FROM records WHERE kind=? AND json_extract(data,'$.state')='pending'
      AND json_extract(data,'$.retryAt')<=? GROUP BY owner,projectId
      ORDER BY (MIN(rowid)<=?),MIN(rowid) LIMIT ?`,
      )
      .all(INTAKE_KIND, new Date().toISOString(), this.idleProjectCursor, BATCH) as {
        firstId: number; owner: string; projectId: string;
      }[];
    for (const { firstId, owner, projectId } of projects) {
      this.idleProjectCursor = firstId;
      await this.drain(owner, projectId);
    }
  }

  async close() {
    await Promise.allSettled(this.draining.values());
  }

  recordRecall(owner: string, projectId: string, runId: string, noteIds: string[], access: MemoryAccess = 'search', phase?: 'prepared' | 'delivered') {
    if (!noteIds.length) return;
    this.store.db.exec('SAVEPOINT memory_usage');
    try {
      const usage = this.store.get<Usage>(USAGE_KIND, runId, owner) ?? {
        id: runId, projectId, recalled: [], read: [], shown: [], cited: [],
      };
      if (usage.projectId === projectId) {
        const recalled = new Set(usage.recalled);
        const read = new Set(usage.read ?? []);
        const delivered = new Set(usage.delivered ?? []);
        const shown = new Set(usage.shown ?? []);
        const versions = { ...usage.versions };
        const revisions = { ...usage.revisions };
        const now = Date.now();
        for (const id of new Set(noteIds)) {
          const version = this.store.get<{ projectId: string; liveSha: string; revision: number; baselineRevision?: number; status: string }>('project-memory-file-v2', id, owner);
          if (version?.projectId === projectId) {
            const revision = version.status === 'approved' ? version.baselineRevision ?? version.revision : version.revision;
            if (!(id in revisions)) revisions[id] = revision;
            else if (revision !== revisions[id]) revisions[id] = null;
            if (!(id in versions)) versions[id] = version.liveSha;
            else if (version.liveSha !== versions[id]) versions[id] = null;
          }
          const firstDelivery = phase === 'delivered' && !delivered.has(id);
          if (firstDelivery) delivered.add(id);
          if (access === 'shown') shown.add(id);
          const firstRecall = access !== 'shown' && !recalled.has(id);
          const firstRead = phase !== 'prepared' && access === 'read' && !read.has(id);
          if (!firstRecall && !firstRead && !firstDelivery) continue;
          const counts = noteUsage(this.store, owner, projectId, id);
          if (firstDelivery) counts.deliveryCount = (counts.deliveryCount ?? 0) + 1;
          if (firstRecall) { counts.recallCount++; counts.lastRecalledAt = now; recalled.add(id); }
          if (firstRead) { recordNoteRead(counts, now); read.add(id); }
          this.store.put(NOTE_USAGE_KIND, owner, counts);
        }
        this.store.put(USAGE_KIND, owner, { ...usage, recalled: [...recalled], read: [...read], shown: [...shown], versions, revisions,
          ...(phase ? { delivered: [...delivered] } : {}) });
      }
      this.store.db.exec('RELEASE memory_usage');
    } catch (error) {
      this.store.db.exec('ROLLBACK TO memory_usage; RELEASE memory_usage');
      throw error;
    }
  }

  recordCitations(owner: string, projectId: string, runId: string, answer: string) {
    this.store.db.exec('SAVEPOINT memory_citations');
    try {
      const usage = this.store.get<Usage>(USAGE_KIND, runId, owner);
      if (usage?.projectId === projectId) {
        const mentioned = new Set([...answer.matchAll(/\[memory:([a-zA-Z0-9_-]{1,128})\]/g)].map(match => match[1]));
        const cited = [...new Set(usage.delivered ?? [...usage.recalled, ...(usage.shown ?? [])])].filter(id => mentioned.has(id));
        const now = Date.now();
        const day = usage.citationDay ?? Math.floor(now / 86_400_000);
        for (const id of new Set([...usage.cited, ...cited])) {
          const delta = Number(cited.includes(id)) - Number(usage.cited.includes(id));
          if (!delta) continue;
          const stats = noteUsage(this.store, owner, projectId, id);
          adjustNoteCitations(stats, day, delta, now);
          this.store.put(NOTE_USAGE_KIND, owner, stats);
        }
        this.store.put(USAGE_KIND, owner, { ...usage, cited, citationDay: day });
      }
      this.store.db.exec('RELEASE memory_citations');
    } catch (error) {
      this.store.db.exec('ROLLBACK TO memory_citations; RELEASE memory_citations');
      throw error;
    }
  }

  metrics(owner: string, projectId: string) {
    const stages = this.store.db
      .prepare(
        `SELECT json_extract(e.data,'$.trigger') AS trigger,
      count(*) AS triggered, sum(json_extract(e.data,'$.state')='written') AS written,
      sum(json_extract(e.data,'$.state')='unavailable') AS unavailable,
      sum(EXISTS(SELECT 1 FROM records h WHERE h.kind='project-memory-file-history' AND h.owner=e.owner
        AND json_extract(h.data,'$.projectId')=? AND json_extract(h.data,'$.noteId')=json_extract(e.data,'$.noteId')
        AND json_extract(h.data,'$.status')='approved' AND json_extract(h.data,'$.auditStatus')='confirmed')) AS approved
      FROM records e WHERE e.kind=? AND e.owner=? AND json_extract(e.data,'$.projectId')=? GROUP BY trigger`,
      )
      .all(projectId, INTAKE_KIND, owner, projectId);
    const usage = this.store.db
      .prepare(
        `SELECT coalesce(sum(json_array_length(data,'$.recalled')),0) AS recalled,
      coalesce(sum(json_array_length(data,'$.verified')),0) AS verified,
      coalesce(sum(json_array_length(data,'$.contradicted')),0) AS contradicted,
      coalesce(sum(json_array_length(data,'$.delivered')),0) AS delivered,
      coalesce(sum(json_array_length(data,'$.cited')),0) AS cited,
      coalesce(sum(json_array_length(data,'$.read')),0) AS read,
      coalesce(sum(json_array_length(data,'$.shown')),0) AS shown
      FROM records WHERE kind=? AND owner=? AND json_extract(data,'$.projectId')=?`,
      )
      .get(USAGE_KIND, owner, projectId);
    return { intake: stages, usage };
  }
}
