import type { AgentTool } from '@earendil-works/pi-agent-core';
import { z } from 'zod';
import type { Store } from '../../packages/shared/store.ts';
import type { SubAgentTask } from '../../packages/shared/collaboration.ts';
import {
  subagentLessonSchema,
  type SubagentLesson,
} from '../../packages/shared/subagent-lesson.ts';
import {
  childMemoryEvidenceSegments,
  memoryContentSha,
  readMemoryEvidence,
  type MemoryEvidenceSource,
} from './memory-evidence.ts';
import { bindSubagentMemory, SubagentMemoryService } from './subagent-memory.ts';
import {
  readIntegratedDelivery,
  readVerifiedPrerequisite,
} from './subagent-dependency-delivery.ts';
import { subagentExecutionRuns } from './subagent-recovery.ts';
import { rankProjectMemory } from './project-memory-search.ts';
import type { ProjectMemoryFiles } from './project-memory-files.ts';
import { noteUsage } from './project-memory-usage.ts';
import {
  lessonObservation,
  memoryToolReceipt,
  orderedChildRepair,
} from './project-memory-receipts.ts';

const kind = 'project-memory-trial';
const trialDays = 30;
const trialFilename = /^trial-([a-f0-9]{64})\.md$/u;
type Decision = { sessionId: string; runId: string; ref: string; sha256: string; at: string };
type Trial = {
  id: string;
  projectId: string;
  lesson: SubagentLesson;
  source: MemoryEvidenceSource;
  receiptSha: string;
  delivery: string;
  target: string;
  selectedAt: string;
  expiresAt: string;
  status: 'trial' | 'validated' | 'suspended';
  pausedByUserAt?: string;
  validation?: Decision;
  counterexample?: Decision;
  candidateId?: string;
  publication?: 'effective' | 'needs_review';
};
type Drafts = Pick<ProjectMemoryFiles, 'createIntakeDraft' | 'entry' | 'review'>;
const reject = (message: string, code?: string): never => {
  throw Object.assign(Error(message), { statusCode: 409, code });
};
const normalize = (s: string) => s.normalize('NFKC').trim().toLowerCase().replace(/\s+/gu, ' ');

function records(store: Store, owner: string, project: string): Trial[] {
  return (
    store.db
      .prepare(
        "SELECT data FROM records WHERE kind=? AND owner=? AND json_extract(data,'$.projectId')=? ORDER BY rowid DESC",
      )
      .all(kind, owner, project) as { data: string }[]
  ).map((row) => JSON.parse(row.data));
}
function transition(store: Store, owner: string, previous: Trial, next: Trial) {
  const changed = store.db
    .prepare('UPDATE records SET data=? WHERE owner=? AND kind=? AND id=? AND data=?')
    .run(JSON.stringify(next), owner, kind, previous.id, JSON.stringify(previous)).changes;
  if (!changed) reject('试用记录已被其他操作更新，请重新读取。');
  return next;
}

export function listProjectMemoryTrials(store: Store, owner: string, project: string, offset = 0) {
  const rows = store.db
    .prepare(
      "SELECT data FROM records WHERE kind=? AND owner=? AND json_extract(data,'$.projectId')=? ORDER BY rowid DESC LIMIT 26 OFFSET ?",
    )
    .all(kind, owner, project, offset) as { data: string }[];
  const items = rows.slice(0, 25).map((row) => {
    const trial: Trial = JSON.parse(row.data);
    const candidateStatus =
      trial.candidateId &&
      store.get<{ status: string }>('project-memory-file-v2', trial.candidateId, owner)?.status;
    return {
      ...trial,
      candidateStatus,
      usage: noteUsage(store, owner, project, trial.id),
      expired: Date.parse(trial.expiresAt) <= Date.now(),
    };
  });
  return { items, nextOffset: rows.length > 25 ? offset + 25 : null };
}
export type TrialListPage = ReturnType<typeof listProjectMemoryTrials>;

export function pauseProjectMemoryTrial(store: Store, owner: string, project: string, id: string) {
  const trial = store.get<Trial>(kind, id, owner);
  if (!trial || trial.projectId !== project) return reject('此项目没有该试用经验。');
  if (trial.status === 'suspended') return trial;
  return transition(store, owner, trial, {
    ...trial,
    status: 'suspended',
    pausedByUserAt: new Date().toISOString(),
  });
}

export function resumeProjectMemoryTrial(store: Store, owner: string, project: string, id: string) {
  const trial = store.get<Trial>(kind, id, owner);
  if (
    !trial ||
    trial.projectId !== project ||
    !trial.pausedByUserAt ||
    trial.counterexample ||
    Date.parse(trial.expiresAt) <= Date.now() ||
    !currentSource(store, owner, trial)
  )
    return reject('只有人工暂停、仍在试用期内且原证据可核对的经验能恢复。');
  return transition(store, owner, trial, {
    ...trial,
    status: 'trial',
    validation: undefined,
    pausedByUserAt: undefined,
  });
}

function currentSource(store: Store, owner: string, trial: Trial) {
  try {
    const source = readMemoryEvidence(store, owner, trial.projectId, trial.source);
    if (!source || memoryContentSha(source) !== trial.source.sha256) return false;
    const task = store.get<SubAgentTask>('subagent-task', trial.source.taskId!, owner);
    if (!task || task.userStop || task.cancellation || task.noDeliveryReceiptRef) return false;
    const receipt = memoryToolReceipt(
      store,
      owner,
      task.id,
      task.id,
      subagentExecutionRuns(store, owner, task),
      trial.lesson.evidenceRef,
    );
    return !!receipt && receipt.detail.sha256 === trial.receiptSha;
  } catch {
    return false;
  }
}

export function searchProjectMemoryTrials(
  store: Store,
  owner: string,
  project: string,
  query?: string,
  id?: string,
  visible: { id: string; title: string }[] = [],
) {
  if (!id && !query?.trim()) return [];
  const notes = records(store, owner, project).filter(
    (t) =>
      t.status !== 'suspended' &&
      Date.parse(t.expiresAt) > Date.now() &&
      !(
        t.candidateId &&
        !['candidate', ...(t.status === 'trial' ? ['approved'] : [])].includes(
          store.get<{ status: string }>('project-memory-file-v2', t.candidateId, owner)?.status ??
            '',
        )
      ) &&
      !visible.some(
        (n) => n.id === t.candidateId || normalize(n.title) === normalize(t.lesson.title),
      ),
  );
  const ranked = id
    ? notes.filter((t) => t.id === id)
    : rankProjectMemory(
        notes.map((t) => ({
          id: t.id,
          title: t.lesson.title,
          category: '试用经验',
          body: t.lesson.appliesWhen + '\n' + t.lesson.claim,
          path: '',
          links: [],
          tags: [],
          updatedAt: t.selectedAt,
          trial: t,
        })),
        query!,
      ).map((row) => row.trial);
  const available: Trial[] = [];
  for (const t of ranked) {
    if (currentSource(store, owner, t)) available.push(t);
    if (available.length === 2) break;
  }
  return available.map((t) => ({
    id: t.id,
    title: t.lesson.title,
    claim: t.lesson.claim,
    appliesWhen: t.lesson.appliesWhen,
    status: t.status,
    priority: 'trial',
    verifyWith: t.lesson.verifyWith,
    withdrawWhen: t.lesson.withdrawWhen,
    source: t.source,
    expiresAt: t.expiresAt,
    candidateId: t.candidateId,
  }));
}

export function trialNoteIsEligible(
  store: Store,
  owner: string,
  project: string,
  filename?: string,
) {
  const match = filename?.match(trialFilename);
  if (!match) return true;
  const t = store.get<Trial>(kind, match[1], owner);
  return t?.projectId === project && t.status === 'validated';
}

/** The immutable intake filename identifies the originating trial even if an
 * interruption occurs after the draft write and before candidateId is saved. */
export function assertTrialDraftApprovable(
  store: Store,
  owner: string,
  project: string,
  id: string,
) {
  const note = store.get<{ projectId: string; intakeFilename?: string }>(
    'project-memory-file-v2',
    id,
    owner,
  );
  const match = note?.intakeFilename?.match(trialFilename);
  if (!match || note?.projectId !== project) return;
  const trial = store.get<Trial>(kind, match[1], owner);
  const proof = trial?.validation;
  const evidence =
    proof &&
    memoryToolReceipt(store, owner, project, proof.sessionId, new Set([proof.runId]), proof.ref);
  const observation = evidence && lessonObservation(evidence);
  if (
    !trial ||
    trial.projectId !== project ||
    trial.status !== 'validated' ||
    !currentSource(store, owner, trial) ||
    !proof ||
    !evidence ||
    evidence.detail.sha256 !== proof.sha256 ||
    !observation?.passed ||
    observation.target !== trial.target ||
    !observation.text.includes(trial.lesson.expectedText)
  )
    reject(
      '试用经验缺少当前可核验的独立验证，或已有反例，不能采纳。',
      'MEMORY_TRIAL_EVIDENCE_UNAVAILABLE',
    );
}

function childReport(
  store: Store,
  owner: string,
  project: string,
  session: string,
  taskId: string,
) {
  const task = store.get<SubAgentTask>('subagent-task', taskId, owner);
  if (
    !task?.memory ||
    task.projectId !== project ||
    task.sessionId !== session ||
    task.cancellation ||
    task.userStop ||
    task.noDeliveryReceiptRef
  )
    return reject('当前会话没有可查看的子任务交付。');
  const checkpoint = SubagentMemoryService.authenticateCheckpoint(
    store,
    bindSubagentMemory(owner, task, { actorId: task.agentId }),
    task.memory.checkpointId,
  );
  const lesson = checkpoint.state.learnedLesson;
  const repair = orderedChildRepair(store, owner, task, checkpoint.state);
  return { task, checkpoint, lesson, repair };
}

export class ProjectMemoryTrials {
  constructor(
    private store: Store,
    private drafts: Drafts,
  ) {}
  inspect(owner: string, project: string, session: string, taskId: string) {
    const { lesson, task, checkpoint, repair } = childReport(
      this.store,
      owner,
      project,
      session,
      taskId,
    );
    return {
      taskId,
      checkpointId: checkpoint.id,
      taskStatus: task.status,
      learnedLesson: lesson,
      repair,
    };
  }
  select(
    owner: string,
    project: string,
    session: string,
    taskId: string,
    checkpointId: string,
    repairLesson?: SubagentLesson,
  ) {
    const {
      task,
      checkpoint,
      lesson: reported,
      repair,
    } = childReport(this.store, owner, project, session, taskId);
    if (repairLesson && (reported || !repair || repair.checkedRef !== repairLesson.evidenceRef))
      return reject('整理失败经验需要原检查点中同目标先败后验的两份真实回执。');
    const lesson = reported ?? repairLesson;
    if (checkpoint.id !== checkpointId || !lesson)
      return reject('子任务上报已变化或没有 learnedLesson。');
    const delivery =
      task.status === 'merged'
        ? readIntegratedDelivery(this.store, owner, task)
        : readVerifiedPrerequisite(this.store, owner, task);
    if (
      task.branchSha256 !== checkpoint.source.branchSha256 ||
      (checkpoint.boundary.attemptId && checkpoint.boundary.attemptId !== task.runtimeAttempt?.id)
    )
      return reject('经验检查点与验收的源码或执行尝试不符。');
    const receipt = memoryToolReceipt(
      this.store,
      owner,
      task.id,
      task.id,
      subagentExecutionRuns(this.store, owner, task),
      lesson.evidenceRef,
    );
    const observation = receipt && lessonObservation(receipt);
    if (
      !receipt ||
      !observation?.passed ||
      !observation.text.includes(lesson.expectedText) ||
      (lesson.contraryText && observation.text.includes(lesson.contraryText))
    )
      return reject('经验需引用本任务可重复读取的源文件或实际通过的试玩断言，并提供核验原文。');
    const segment = childMemoryEvidenceSegments(checkpoint.state).find((part) =>
      reported
        ? part.field === 'lesson'
        : part.field === 'attempt' && part.id === repair?.attemptId,
    )!;
    const source: MemoryEvidenceSource = {
      kind: 'child',
      taskId,
      sessionId: session,
      ref: checkpointId,
      quote: segment.text,
      range: { start: segment.start, end: segment.start + segment.text.length },
      sha256: '',
    };
    const text = readMemoryEvidence(this.store, owner, project, source);
    if (!text || text.slice(segment.start, segment.start + segment.text.length) !== source.quote)
      return reject('无法回读子任务原文。');
    source.sha256 = memoryContentSha(text);
    const id = memoryContentSha(
      JSON.stringify([
        owner,
        project,
        normalize(lesson.claim),
        normalize(lesson.appliesWhen),
        observation.target,
      ]),
    );
    const existing = this.store.get<Trial>(kind, id, owner);
    if (existing) return existing;
    const next: Trial = {
      id,
      projectId: project,
      lesson,
      source,
      receiptSha: receipt.detail.sha256,
      target: observation.target,
      delivery: delivery.id,
      selectedAt: new Date().toISOString(),
      expiresAt: new Date(Date.now() + trialDays * 86_400_000).toISOString(),
      status: 'trial',
    };
    this.store.db
      .prepare(
        'INSERT INTO records(kind,id,owner,data) VALUES(?,?,?,?) ON CONFLICT(kind,id) DO NOTHING',
      )
      .run(kind, id, owner, JSON.stringify(next));
    return this.store.get<Trial>(kind, id, owner)!;
  }
  /** Update only SQLite while Main is editing a frozen project. The settled/idle
   * publisher handles Markdown and can retry after a process interruption. */
  private observe(
    owner: string,
    project: string,
    session: string,
    runId: string,
    trial: Trial,
    ref: string,
  ) {
    if (
      trial.source.sessionId === session ||
      trial.status === 'suspended' ||
      (trial.status === 'trial' && Date.parse(trial.expiresAt) <= Date.now())
    )
      return;
    const receipt = memoryToolReceipt(this.store, owner, project, session, new Set([runId]), ref);
    const observation = receipt && lessonObservation(receipt);
    if (
      !receipt ||
      !observation ||
      observation.target !== trial.target ||
      !Number.isFinite(Date.parse(receipt.detail.at)) ||
      Date.parse(receipt.detail.at) < Date.parse(trial.validation?.at ?? trial.selectedAt)
    )
      return;
    const expected = observation.text.includes(trial.lesson.expectedText);
    const supported = observation.passed && expected;
    const counter = trial.lesson.contraryText
      ? observation.text.includes(trial.lesson.contraryText)
      : observation.complete && (!observation.passed || !expected);
    if (supported === counter) return;
    const decision = {
      sessionId: session,
      runId,
      ref,
      sha256: receipt.detail.sha256,
      at: receipt.detail.at,
    };
    if (counter)
      return transition(this.store, owner, trial, {
        ...trial,
        status: 'suspended',
        counterexample: decision,
      });
    if (trial.status === 'validated') return trial;
    if (!currentSource(this.store, owner, trial)) return;
    return transition(this.store, owner, trial, {
      ...trial,
      status: 'validated',
      validation: decision,
      publication: undefined,
    });
  }

  observeRecalled(owner: string, project: string, session: string, runId: string, ref: string) {
    const usage = this.store.get<{ projectId: string; recalled: string[]; shown?: string[] }>(
      'project-memory-usage',
      runId,
      owner,
    );
    if (usage?.projectId !== project) return 0;
    const seen = new Set([...usage.recalled, ...(usage.shown ?? [])]);
    if (!seen.size) return 0;
    const checked = new Set<string>();
    let observations = 0;
    for (const id of seen) {
      let trial = this.store.get<Trial>(kind, id, owner);
      if (!trial) {
        const note = this.store.get<{ projectId: string; intakeFilename?: string }>(
          'project-memory-file-v2',
          id,
          owner,
        );
        const sourceId =
          note?.projectId === project && note.intakeFilename?.match(trialFilename)?.[1];
        if (sourceId) trial = this.store.get<Trial>(kind, sourceId, owner);
      }
      if (trial?.projectId !== project || checked.has(trial.id)) continue;
      checked.add(trial.id);
      if (this.observe(owner, project, session, runId, trial, ref)) observations++;
    }
    return observations;
  }

  async verify(
    owner: string,
    project: string,
    session: string,
    runId: string,
    id: string,
    ref: string,
  ) {
    const prior = this.store.get<Trial>(kind, id, owner);
    const trial =
      prior?.projectId === project && this.observe(owner, project, session, runId, prior, ref);
    if (!trial) return reject('需要另一会话当前运行对同一目标的新回执，且能区分预期和反例。');
    if (trial.status === 'validated' && !trial.publication)
      await this.publish(owner, project, trial);
    return this.store.get<Trial>(kind, id, owner)!;
  }

  async publishPending(owner: string, project: string) {
    for (const t of records(this.store, owner, project)
      .filter((t) => t.status === 'validated' && !t.publication)
      .slice(0, 12))
      await this.publish(owner, project, t);
  }

  private async publish(owner: string, project: string, trial: Trial) {
    let publication: Trial['publication'] = 'needs_review';
    try {
      if (trial.validation && currentSource(this.store, owner, trial)) {
        const candidateId =
          trial.candidateId ??
          (await this.drafts.createIntakeDraft(owner, project, 'trial-' + trial.id + '.md', {
            title: trial.lesson.title,
            category: 'workflows',
            body: [
              trial.lesson.claim,
              '适用条件：' + trial.lesson.appliesWhen,
              '验证方法：' + trial.lesson.verifyWith,
              '撤回条件：' + trial.lesson.withdrawWhen,
              '独立验证回执：' + trial.validation.ref,
            ].join('\n\n'),
            source: trial.source,
          }));
        this.store.db
          .prepare(
            "UPDATE records SET data=json_set(data,'$.candidateId',?) WHERE kind=? AND owner=? AND id=?",
          )
          .run(candidateId, kind, owner, trial.id);
        const note = await this.drafts.entry(owner, project, candidateId);
        if (note.status === 'approved') publication = 'effective';
        else if (note.status === 'candidate' && note.revision === 1 && !note.locked) {
          await this.drafts.review(
            owner,
            project,
            candidateId,
            note.revision,
            'approved',
            '独立会话工具验证通过，自动晋升',
            undefined,
            { verifiedTrial: true },
          );
          publication = 'effective';
        }
      }
    } catch (error) {
      // Unrelated candidates can still publish when this source disappears or
      // its matching scope needs a decision. I/O failures are retried on idle.
      const deferred = [
        'MEMORY_REPLACEMENT_CHOICE',
        'MEMORY_REVISION_CONFLICT',
        'MEMORY_SOURCE_UNAVAILABLE',
        'MEMORY_TRIAL_EVIDENCE_UNAVAILABLE',
      ];
      if (!deferred.includes((error as { code?: string }).code ?? '')) throw error;
    }
    this.store.db
      .prepare(
        "UPDATE records SET data=json_set(data,'$.publication',?) WHERE kind=? AND owner=? AND id=? AND json_extract(data,'$.status')='validated'",
      )
      .run(publication, kind, owner, trial.id);
  }
  tool(owner: string, project: string, session: string, runId: string): AgentTool {
    const key = z.string().min(1).max(256);
    const input = z.discriminatedUnion('action', [
      z.object({ action: z.literal('inspect'), taskId: key }).strict(),
      z
        .object({
          action: z.literal('select'),
          taskId: key,
          checkpointId: key,
          repairLesson: subagentLessonSchema.optional(),
        })
        .strict(),
      z.object({ action: z.literal('verify'), trialId: key, receiptRef: key }).strict(),
    ]);
    return {
      name: 'manage_memory_trial',
      label: '选择或核验子任务试用经验',
      executionMode: 'sequential',
      description:
        'inspect 查看本会话子任务上报。Main 已验收零文件成果或实际合并代码后，select 以 checkpointId 选出可复用经验；若只有宿主配对的 repair，则可用 repairLesson 整理它并引用 checkedRef。供其他会话按相关性试用。verify 在另一会话回读相同目标后提交当前运行的工具回执；普通经验核验通过后自动晋升，反例暂停该经验。',
      parameters: {
        type: 'object',
        properties: {
          action: { type: 'string', enum: ['inspect', 'select', 'verify'] },
          taskId: { type: 'string' },
          checkpointId: { type: 'string' },
          trialId: { type: 'string' },
          receiptRef: { type: 'string' },
          repairLesson: z.toJSONSchema(subagentLessonSchema),
        },
        required: ['action'],
        additionalProperties: false,
      },
      execute: async (_, args) => {
        const a = input.parse(args);
        const value =
          a.action === 'inspect'
            ? this.inspect(owner, project, session, a.taskId)
            : a.action === 'select'
              ? this.select(owner, project, session, a.taskId, a.checkpointId, a.repairLesson)
              : await this.verify(owner, project, session, runId, a.trialId, a.receiptRef);
        return { content: [{ type: 'text', text: JSON.stringify(value) }], details: {} };
      },
    };
  }
}
