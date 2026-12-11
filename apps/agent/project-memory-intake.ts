import type { AgentTool } from '@earendil-works/pi-agent-core';
import { z } from 'zod';
import type { Store } from '../../packages/shared/store.ts';
import type { ChatMessage, ToolDetail } from '../../packages/shared/types.ts';
import type { SubAgentTask } from '../../packages/shared/collaboration.ts';
import type { SubagentMemoryRef } from '../../packages/shared/subagent-memory.ts';
import {
  childMemoryEvidenceSegments,
  memoryContentSha,
  readMemoryEvidence,
  type MemoryEvidenceSource,
} from './memory-evidence.ts';
import { ProjectMemoryFiles } from './project-memory-files.ts';
import { parseProjectMemoryCorrection } from './project-memory-correction.ts';
import { bindSubagentMemory, SubagentMemoryService } from './subagent-memory.ts';
import { subagentExecutionRuns } from './subagent-recovery.ts';

const INTAKE_KIND = 'project-memory-intake';
const USAGE_KIND = 'project-memory-usage';
const CHILD_CHECK_KIND = 'project-memory-child-check';
const BATCH = 12;

const locatorSchema = z
  .object({
    kind: z.enum(['message', 'tool', 'child']),
    sessionId: z.string().min(1).max(256),
    ref: z.string().min(1).max(256),
    taskId: z.string().min(1).max(256).optional(),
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
    source: locatorSchema,
  })
  .strict();
type Proposal = z.infer<typeof proposalSchema>;
type IntakeTrigger =
  'user-correction' | 'summary-dispute' | 'child-verification' | 'agent-proposal';
type IntakeEvent = Proposal & {
  id: string;
  projectId: string;
  trigger: IntakeTrigger;
  state: 'pending' | 'written' | 'unavailable';
  at: string;
  attempts: number;
  retryAt: string;
  noteId?: string;
};
type Usage = { id: string; projectId: string; recalled: string[]; cited: string[] };

const key = (fields: unknown[]) => memoryContentSha(JSON.stringify(fields));
const isUser = (message: ChatMessage) =>
  message.role === 'user' && !message.sample && !message.origin;

function bindSource(store: Store, owner: string, projectId: string, locator: Proposal['source']) {
  try {
    const unbound = { ...locator, quote: '', sha256: '' };
    const original = readMemoryEvidence(store, owner, projectId, unbound);
    if (!original || locator.range.end > original.length) return undefined;
    const quote = original.slice(locator.range.start, locator.range.end);
    if (quote.trim().length < 8 || /^[\uDC00-\uDFFF]|[\uD800-\uDBFF]$/u.test(quote))
      return undefined;
    return { ...unbound, quote, sha256: memoryContentSha(original) } satisfies MemoryEvidenceSource;
  } catch {
    // Invalid or retained-away checkpoints cannot substantiate a new note.
    return undefined;
  }
}

export class ProjectMemoryIntake {
  private readonly draining = new Map<string, Promise<void>>();

  constructor(
    private readonly store: Store,
    private readonly writableRoot: (owner: string, projectId: string) => Promise<string>,
    private readonly reportError?: (error: unknown) => void,
  ) {}

  private record(owner: string, projectId: string, trigger: IntakeTrigger, proposal: Proposal) {
    const checked = proposalSchema.parse(proposal);
    const source = checked.source;
    const id = key([
      owner,
      projectId,
      source.kind,
      source.sessionId,
      source.taskId,
      source.ref,
      checked.claim,
    ]);
    const existing = this.store.get<IntakeEvent>(INTAKE_KIND, id, owner);
    const now = new Date().toISOString();
    if (existing)
      return existing.state === 'unavailable'
        ? this.store.put(INTAKE_KIND, owner, {
            ...existing,
            state: 'pending' as const,
            retryAt: now,
          })
        : existing;
    return this.store.put<IntakeEvent>(INTAKE_KIND, owner, {
      ...checked,
      id,
      projectId,
      trigger,
      state: 'pending',
      at: now,
      retryAt: now,
      attempts: 0,
    });
  }

  /** Call from the transaction persisting the original user message. */
  captureUserMessage(owner: string, projectId: string, sessionId: string, message: ChatMessage) {
    if (!isUser(message)) return;
    const correction = parseProjectMemoryCorrection(message.text);
    if (!correction) return;
    return this.record(owner, projectId, 'user-correction', {
      title: correction.subject,
      category: correction.previous ? 'decisions' : 'general',
      claim: correction.subject + '：' + correction.current,
      source: {
        kind: 'message',
        sessionId,
        ref: message.id,
        range: { start: correction.start, end: correction.end },
      },
    });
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
    this.store.put(CHILD_CHECK_KIND, owner, { id, projectId: task.projectId, taskId: task.id });
    return result;
  }

  private captureChildCheck(owner: string, task: SubAgentTask, checkpointId: string) {
    const checkpoint = SubagentMemoryService.authenticateCheckpoint(
      this.store,
      bindSubagentMemory(owner, task, { actorId: task.agentId }),
      checkpointId,
    );
    const { attempts, facts } = checkpoint.state;
    const runIds = subagentExecutionRuns(this.store, owner, task);
    // A worker's summary alone cannot trigger a project-wide draft. Require a
    // bound raw failure and a separate completed verification tool receipt.
    const receipts = (refs: SubagentMemoryRef[] | undefined) =>
      (refs ?? []).flatMap((ref) => {
        if (ref.kind !== 'tool') return [];
        const detail = this.store.get<ToolDetail>('tool-detail', ref.id, owner);
        if (
          !detail ||
          detail.ownerId !== owner ||
          detail.sessionId !== task.id ||
          detail.projectId !== task.id ||
          !runIds.has(detail.runId) ||
          (ref.sha256 && ref.sha256 !== detail.sha256)
        )
          return [];
        const payload = this.store.get<{ text: string }>('tool-payload', detail.id, owner);
        return payload && memoryContentSha(payload.text) === detail.sha256 ? [detail] : [];
      });
    const failed = attempts.flatMap((attempt) =>
      attempt.outcome === 'reported_failure'
        ? receipts(attempt.refs)
            .filter((receipt) => receipt.state === 'failed' && receipt.isError)
            .map((receipt) => ({ attempt, receipt }))
        : [],
    )[0];
    const check = [
      ...facts,
      ...attempts.filter((attempt) => attempt.outcome === 'reported_success'),
    ]
      .flatMap((item) => receipts(item.refs))
      .find(
        (receipt) =>
          !receipt.isError &&
          receipt.state === 'completed' &&
          /^(?:inspect_|verify_|run_(?:browser|godot)_playtest$)/.test(receipt.name),
      );
    if (!failed || !check) return;
    const source = {
      kind: 'child' as const,
      sessionId: task.sessionId,
      taskId: task.id,
      ref: checkpoint.id,
    };
    const segment = childMemoryEvidenceSegments(checkpoint.state).find(
      (part) => part.field === 'attempt' && part.id === failed.attempt.id,
    );
    if (!segment) return;
    let length = Math.min(segment.text.length, 1200);
    if (/[\uD800-\uDBFF]/u.test(segment.text[length - 1] ?? '')) length--;
    return this.record(owner, task.projectId, 'child-verification', {
      title: ('子任务复盘 · ' + task.objective).slice(0, 120),
      category: 'pitfalls',
      claim: [
        '子 Agent 报告的失败假设：' + failed.attempt.hypothesis.slice(0, 1000),
        '宿主保留的失败回执：' + failed.receipt.name + ' · ' + failed.receipt.id,
        '宿主保留的核验工具回执：' + check.name + ' · ' + check.id,
        '两份回执说明工具执行情况。具体失败原因与修复适用范围待人工复核。',
      ].join('\n'),
      source: { ...source, range: { start: segment.start, end: segment.start + length } },
    });
  }

  tool(
    owner: string,
    projectId: string,
    sessionId: string,
    visibleRunIds: ReadonlySet<string>,
  ): AgentTool {
    return {
      name: 'propose_project_memory',
      label: '提交项目记忆候选',
      description:
        '提交一条可复用的项目主张到人工待审区。提供当前会话的原始消息 ID，或用 read_tool_result 的 result 视图核对工具归档 ref。填写原文片段的 UTF-16 起止位置，宿主回读并生成引文与原文 SHA。待审候选不进入默认召回。',
      parameters: {
        type: 'object',
        properties: {
          title: { type: 'string', maxLength: 120 },
          category: {
            type: 'string',
            enum: ['decisions', 'architecture', 'pitfalls', 'workflows', 'preferences', 'general'],
          },
          claim: { type: 'string', maxLength: 2400 },
          source: {
            type: 'object',
            properties: {
              kind: { type: 'string', enum: ['message', 'tool'] },
              ref: { type: 'string', maxLength: 256 },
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
            required: ['kind', 'ref', 'range'],
            additionalProperties: false,
          },
        },
        required: ['title', 'category', 'claim', 'source'],
        additionalProperties: false,
      },
      execute: async (_, raw, signal) => {
        signal?.throwIfAborted();
        await this.writableRoot(owner, projectId);
        const { title, category, claim, source } = proposalSchema
          .extend({
            source: z
              .object({
                kind: z.enum(['message', 'tool']),
                ref: z.string().min(1).max(256),
                range: locatorSchema.shape.range,
              })
              .strict(),
          })
          .parse(raw);
        if (source.kind === 'tool') {
          const tool = this.store.get<ToolDetail>('tool-detail', source.ref, owner);
          if (!tool || !visibleRunIds.has(tool.runId))
            throw new Error('该工具归档不在当前请求的可见运行范围。');
        }
        const locator = { ...source, sessionId };
        if (!bindSource(this.store, owner, projectId, locator))
          throw new Error('原始证据在该会话中不可用，或所选原文位置不匹配。');
        const event = this.record(owner, projectId, 'agent-proposal', {
          title,
          category,
          claim,
          source: locator,
        });
        await this.drain(owner, projectId);
        const result = this.store.get<IntakeEvent>(INTAKE_KIND, event.id, owner)!;
        return {
          content: [
            {
              type: 'text',
              text: JSON.stringify({
                receipt: result.id,
                state: result.state,
                noteId: result.noteId,
                requiresHumanApproval: true,
              }),
            },
          ],
          details: {},
        };
      },
    };
  }

  drain(owner: string, projectId: string): Promise<void> {
    const drainKey = key([owner, projectId]);
    const active = this.draining.get(drainKey);
    if (active) return active;
    const drain = this.drainBatch(owner, projectId).finally(() => this.draining.delete(drainKey));
    this.draining.set(drainKey, drain);
    return drain;
  }

  private async drainBatch(owner: string, projectId: string) {
    const due = this.store.db
      .prepare(
        `SELECT data FROM records WHERE kind=? AND owner=?
      AND json_extract(data,'$.projectId')=? AND json_extract(data,'$.state')='pending'
      AND json_extract(data,'$.retryAt')<=? ORDER BY rowid LIMIT ?`,
      )
      .all(INTAKE_KIND, owner, projectId, new Date().toISOString(), BATCH) as { data: string }[];
    if (!due.length) return;
    let memory: ProjectMemoryFiles | undefined;
    for (const { data } of due) {
      const event = JSON.parse(data) as IntakeEvent;
      try {
        const source = bindSource(this.store, owner, projectId, event.source);
        if (!source) {
          this.store.put(INTAKE_KIND, owner, { ...event, state: 'unavailable' });
          continue;
        }
        memory ??= new ProjectMemoryFiles(this.store, await this.writableRoot(owner, projectId));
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
            source,
          },
        );
        this.store.put(INTAKE_KIND, owner, { ...event, state: 'written', noteId });
      } catch (error) {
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
        `SELECT t.owner,t.data FROM records t
      WHERE t.kind='subagent-task'
        AND json_extract(t.data,'$.status') IN ('reported','verified','merged')
        AND json_extract(t.data,'$.memory.checkpointId') IS NOT NULL
        AND NOT EXISTS(SELECT 1 FROM records c WHERE c.kind=? AND c.owner=t.owner
          AND c.id=t.id || ':' || json_extract(t.data,'$.memory.checkpointId'))
      ORDER BY t.rowid LIMIT ?`,
      )
      .all(CHILD_CHECK_KIND, BATCH) as { owner: string; data: string }[];
    for (const { owner, data } of children) {
      const task = JSON.parse(data) as SubAgentTask;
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
    const projects = this.store.db
      .prepare(
        `SELECT DISTINCT owner,json_extract(data,'$.projectId') AS projectId
      FROM records WHERE kind=? AND json_extract(data,'$.state')='pending'
      AND json_extract(data,'$.retryAt')<=? LIMIT ?`,
      )
      .all(INTAKE_KIND, new Date().toISOString(), BATCH) as { owner: string; projectId: string }[];
    for (const { owner, projectId } of projects) await this.drain(owner, projectId);
  }

  async close() {
    await Promise.allSettled(this.draining.values());
  }

  recordRecall(owner: string, projectId: string, runId: string, noteIds: string[]) {
    if (!noteIds.length) return;
    const usage = this.store.get<Usage>(USAGE_KIND, runId, owner) ?? {
      id: runId,
      projectId,
      recalled: [],
      cited: [],
    };
    if (usage.projectId !== projectId) return;
    usage.recalled = [...new Set([...usage.recalled, ...noteIds])];
    this.store.put(USAGE_KIND, owner, usage);
  }

  recordCitations(owner: string, projectId: string, runId: string, answer: string) {
    const usage = this.store.get<Usage>(USAGE_KIND, runId, owner);
    if (!usage || usage.projectId !== projectId) return;
    const mentioned = new Set(
      [...answer.matchAll(/\[memory:([a-zA-Z0-9_-]{1,128})\]/g)].map((match) => match[1]),
    );
    usage.cited = usage.recalled.filter((id) => mentioned.has(id));
    this.store.put(USAGE_KIND, owner, usage);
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
      coalesce(sum(json_array_length(data,'$.cited')),0) AS cited
      FROM records WHERE kind=? AND owner=? AND json_extract(data,'$.projectId')=?`,
      )
      .get(USAGE_KIND, owner, projectId);
    return { intake: stages, usage };
  }
}
