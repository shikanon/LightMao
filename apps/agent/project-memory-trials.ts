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
import { memoryRuleKey } from './project-memory-replacement.ts';
import type { ProjectMemoryFiles } from './project-memory-files.ts';
import { noteUsage } from './project-memory-usage.ts';
import {
  lessonObservation,
  MAIN_REPAIR_KIND,
  memoryToolReceipt,
  orderedChildRepair,
  orderedMainRepair,
  sameRepairEvidence,
  type RepairEvidence,
} from './project-memory-receipts.ts';

const trialKey = z.string().min(1).max(256);
export const trialRequestSchema = z.discriminatedUnion('action', [
  z.object({ action: z.literal('inspect'), taskId: trialKey }).strict(),
  z.object({ action: z.literal('inspect-repair') }).strict(),
  z.object({
    action: z.literal('select-repair'), failedRef: trialKey, hypothesis: z.string().trim().min(2).max(500),
    repairLesson: subagentLessonSchema,
  }).strict(),
  z
    .object({
      action: z.literal('select'),
      taskId: trialKey,
      checkpointId: trialKey,
      repairLesson: subagentLessonSchema.optional(),
    })
    .strict(),
  z.object({ action: z.literal('verify'), trialId: trialKey, receiptRef: trialKey }).strict(),
]);
export type TrialRequest = z.infer<typeof trialRequestSchema>;

const kind = 'project-memory-trial';
const trialDays = 30;
const trialFilename = /^trial-([a-f0-9]{64})(?:-\d+)?\.md$/u;
type Decision = { sessionId: string; runId: string; ref: string; sha256: string; at: string };
type Trial = {
  id: string;
  projectId: string;
  lesson: SubagentLesson;
  source: MemoryEvidenceSource;
  receiptSha: string;
  delivery: string;
  repair?: RepairEvidence & { hypothesis: string };
  requiresReview?: true;
  target: string;
  selectedAt: string;
  expiresAt: string;
  status: 'trial' | 'validated' | 'suspended';
  pausedByUserAt?: string;
  validation?: Decision;
  generation?: number;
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
function updateIfCurrent(store: Store, owner: string, previous: Trial, next: Trial) {
  return store.db
    .prepare('UPDATE records SET data=? WHERE owner=? AND kind=? AND id=? AND data=?')
    .run(JSON.stringify(next), owner, kind, previous.id, JSON.stringify(previous)).changes;
}
function transition(store: Store, owner: string, previous: Trial, next: Trial) {
  if (!updateIfCurrent(store, owner, previous, next)) reject('试用记录已被其他操作更新，请重新读取。');
  return next;
}

// The original (unsuffixed) filename remains valid for existing trials. A
// replacement proof gets its own note even if an earlier write was interrupted.
function draftFilename(trial: Trial) {
  return 'trial-' + trial.id + (trial.generation ? '-' + trial.generation : '') + '.md';
}

function nextGeneration(trial: Trial) {
  return { generation: (trial.generation ?? 0) + 1, candidateId: undefined, publication: undefined };
}

function currentValidation(store: Store, owner: string, trial: Trial) {
  const proof = trial.validation;
  if (!proof || trial.source.sessionId === proof.sessionId) return false;
  try {
    const evidence = memoryToolReceipt(store, owner, trial.projectId, proof.sessionId, new Set([proof.runId]), proof.ref);
    const observation = evidence && lessonObservation(evidence);
    return evidence?.detail.sha256 === proof.sha256 && !!observation?.passed &&
      observation.target === trial.target && observation.text.includes(trial.lesson.expectedText) &&
      !(trial.lesson.contraryText && observation.text.includes(trial.lesson.contraryText));
  } catch {
    return false;
  }
}

function trialView(store: Store, owner: string, trial: Trial): Trial & {
  validationUnavailable?: true; previousValidationRef?: string;
} {
  if (trial.status !== 'validated' || currentValidation(store, owner, trial)) return trial;
  return { ...trial, status: 'trial' as const, validation: undefined, publication: 'needs_review' as const,
    validationUnavailable: true, previousValidationRef: trial.validation?.ref };
}

function candidateStatus(store: Store, owner: string, trial: Trial) {
  return trial.candidateId &&
    store.get<{ status: string }>('project-memory-file-v2', trial.candidateId, owner)?.status;
}

function canRevalidate(store: Store, owner: string, trial: Trial) {
  return !trial.candidateId || ['approved', 'candidate'].includes(candidateStatus(store, owner, trial) ?? '');
}

export function listProjectMemoryTrials(store: Store, owner: string, project: string, offset = 0) {
  const rows = store.db
    .prepare(
      "SELECT data FROM records WHERE kind=? AND owner=? AND json_extract(data,'$.projectId')=? ORDER BY rowid DESC LIMIT 26 OFFSET ?",
    )
    .all(kind, owner, project, offset) as { data: string }[];
  const items = rows.slice(0, 25).map((row) => {
    const trial: Trial = JSON.parse(row.data);
    return {
      ...trialView(store, owner, trial),
      candidateStatus: candidateStatus(store, owner, trial),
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
    !canRevalidate(store, owner, trial) ||
    Date.parse(trial.expiresAt) <= Date.now() ||
    !currentSource(store, owner, trial)
  )
    return reject('只有人工暂停、仍在试用期内且原证据可核对的经验能恢复。');
  return transition(store, owner, trial, {
    ...trial,
    status: 'trial',
    ...(trial.validation || trial.candidateId ? nextGeneration(trial) : {}),
    validation: undefined,
    pausedByUserAt: undefined,
  });
}

function currentSource(store: Store, owner: string, trial: Trial) {
  try {
    const source = readMemoryEvidence(store, owner, trial.projectId, trial.source);
    if (!source || memoryContentSha(source) !== trial.source.sha256) return false;
    if (trial.source.kind === 'tool') {
      return !!trial.repair && sameRepairEvidence(
        store, owner, trial.projectId, trial.source.sessionId, trial.repair.runId, trial.repair,
      );
    }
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
    return !!receipt && receipt.detail.sha256 === trial.receiptSha &&
      (!trial.repair || sameRepairEvidence(store, owner, task.id, task.id, task.id, trial.repair));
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
  limit = 2,
) {
  if (limit <= 0 || (!id && !query?.trim())) return [];
  const notes = records(store, owner, project).filter(
    (t) =>
      t.status !== 'suspended' &&
      !(t.status === 'validated' && t.publication === 'needs_review' && !t.repair) &&
      Date.parse(t.expiresAt) > Date.now() &&
      !(
        t.candidateId &&
        !['candidate', ...(t.status === 'trial' ? ['approved'] : [])].includes(
          store.get<{ status: string }>('project-memory-file-v2', t.candidateId, owner)?.status ??
            '',
        )
      ) &&
      !visible.some(
        (n) => n.id === t.candidateId || memoryRuleKey(n.title) === memoryRuleKey(t.lesson.title),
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
        undefined,
        ({ trial }) => ({
          appliesWhen: trial.lesson.appliesWhen,
          withdrawWhen: trial.lesson.withdrawWhen,
          verified: trial.status === 'validated',
          use: 'verify',
        }),
      ).map((row) => row.trial);
  const available: Trial[] = [];
  for (const t of ranked) {
    if (currentSource(store, owner, t) && (t.status !== 'validated' || currentValidation(store, owner, t)))
      available.push(t);
    if (available.length >= limit) break;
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
    ...(t.requiresReview || t.repair || t.lesson.claim !== t.lesson.expectedText ? { requiresReview: true } : {}),
    ...(t.repair && { repair: { causal: false, hypothesis: t.repair.hypothesis, scope: t.repair.scope,
      changedPaths: t.repair.changes.map(change => change.path) } }),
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
  if (t?.projectId !== project || t.status !== 'validated' || !t.validation || filename !== draftFilename(t)) return false;
  // Re-read the independent proof. Check retention of the original chain
  // without rehydrating every archived playtest and edit.
  const present = store.db.prepare(
    `SELECT 1 FROM records d WHERE d.kind='tool-detail' AND d.owner=? AND d.id=?
       AND json_extract(d.data,'$.sha256')=? AND EXISTS (
       SELECT 1 FROM records p WHERE p.kind='tool-payload' AND p.owner=d.owner AND p.id=d.id)`,
  );
  const proofs = [{ ref: t.lesson.evidenceRef, sha256: t.receiptSha },
    ...(t.repair ? [{ ref: t.repair.failedRef, sha256: t.repair.failedSha256 }, ...t.repair.changes] : [])];
  return proofs.every(p => !!present.get(owner, p.ref, p.sha256)) && currentValidation(store, owner, t);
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
  if (
    !trial ||
    trial.projectId !== project ||
    trial.status !== 'validated' ||
    note.intakeFilename !== draftFilename(trial) ||
    !currentSource(store, owner, trial) ||
    !currentValidation(store, owner, trial)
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
    if (repairLesson && (reported || repair?.strength !== 'retested' || repair.checkedRef !== repairLesson.evidenceRef))
      return reject('整理修复经验需要同条件的失败和复验、其间成功的修改回执，以及不同的源码版本。');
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
    const linked = repair?.checkedRef === lesson.evidenceRef ? repair : undefined;
    if (linked?.strength === 'diagnostic') return reject('短暂通过只保留为诊断记录，无法作为修复经验。');
    const hypothesis = checkpoint.state.attempts.find(item => item.id === linked?.attemptId)?.hypothesis;
    return this.saveTrial(owner, project, lesson, source, receipt.detail.sha256, delivery.id, observation.target,
      receipt.detail.name !== 'read_file' || lesson.claim !== lesson.expectedText, linked && hypothesis ? { ...linked, hypothesis } : undefined);
  }

  private selectMainRepair(owner: string, project: string, session: string, runId: string,
    request: Extract<TrialRequest, {action: 'select-repair'}>) {
    const { repairLesson: lesson, hypothesis } = request;
    const repair = orderedMainRepair(this.store, owner, project, session, runId, lesson.evidenceRef);
    if (!repair || repair.strength !== 'retested' || repair.failedRef !== request.failedRef)
      return reject('未找到本次运行内同条件两次试玩间的实际修改和源码版本变化。');
    const receipt = memoryToolReceipt(this.store, owner, project, session, new Set([runId]), repair.checkedRef);
    const observation = receipt && lessonObservation(receipt);
    if (!receipt || !observation?.passed || !observation.text.includes(lesson.expectedText) ||
        (lesson.contraryText && observation.text.includes(lesson.contraryText)))
      return reject('复验断言无法支持给定的预期结果。');
    // The tool emits compact JSON. Quote the same assertion that previously
    // failed, never a free-floating "passed" flag elsewhere in the report.
    const assertions = receipt.value?.assertions;
    if (!Array.isArray(assertions)) return reject('缺少通过断言的原文。');
    const field = '"assertions":';
    const start = receipt.text.indexOf(field + JSON.stringify(assertions));
    const item = JSON.stringify(assertions[repair.failedChecks[0]]);
    const index = receipt.text.indexOf(item, start + field.length);
    if (start < 0 || index < 0) return reject('缺少通过断言的原文。');
    const quote = item.slice(0, 1200).replace(/[\uD800-\uDBFF]$/u, '');
    const source: MemoryEvidenceSource = {
      kind: 'tool', sessionId: session, ref: repair.checkedRef, sha256: memoryContentSha(receipt.text),
      quote, range: { start: index, end: index + quote.length },
    };
    return this.saveTrial(owner, project, lesson, source, repair.checkedSha256, repair.checkedRef,
      observation.target, true, { ...repair, hypothesis });
  }

  private saveTrial(owner: string, project: string, lesson: SubagentLesson, source: MemoryEvidenceSource,
    receiptSha: string, delivery: string, target: string, requiresReview: boolean, repair?: Trial['repair']) {
    const id = memoryContentSha(
      JSON.stringify([
        owner,
        project,
        normalize(lesson.claim),
        normalize(lesson.appliesWhen),
        target,
        ...(repair ? [repair.failedRef, repair.checkedRef] : []),
      ]),
    );
    const existing = this.store.get<Trial>(kind, id, owner);
    if (existing) return trialView(this.store, owner, existing);
    const next: Trial = {
      id,
      projectId: project,
      lesson,
      source,
      receiptSha, target, delivery, repair,
      ...(requiresReview ? { requiresReview: true } : {}),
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
    if (!currentSource(this.store, owner, trial)) return;
    if (trial.status === 'validated' && currentValidation(this.store, owner, trial)) return trial;
    if (Date.parse(trial.expiresAt) <= Date.now() || !canRevalidate(this.store, owner, trial)) return;
    return transition(this.store, owner, trial, {
      ...trial,
      ...(trial.status === 'validated' || trial.candidateId ? nextGeneration(trial) : {}),
      status: 'validated',
      validation: decision,
      publication: undefined,
    });
  }

  observeRecalled(owner: string, project: string, session: string, runId: string, ref: string) {
    this.store.db.exec('SAVEPOINT memory_trial_observation');
    try {
      const count = this.matchDelivered(owner, project, session, runId, ref);
      this.store.db.exec('RELEASE memory_trial_observation');
      return count;
    } catch (error) {
      this.store.db.exec('ROLLBACK TO memory_trial_observation; RELEASE memory_trial_observation');
      throw error;
    }
  }

  private matchDelivered(owner: string, project: string, session: string, runId: string, ref: string) {
    const usage = this.store.get<{ id: string; projectId: string; recalled: string[]; shown?: string[]; delivered?: string[];
      verified?: string[]; contradicted?: string[]; versions?: Record<string, string | null> }>(
      'project-memory-usage',
      runId,
      owner,
    );
    if (usage?.projectId !== project) return 0;
    const seen = new Set(usage.delivered ?? [...usage.recalled, ...(usage.shown ?? [])]);
    if (!seen.size) return 0;
    const checked = new Set<string>();
    const verified = new Set(usage.verified);
    const contradicted = new Set(usage.contradicted);
    let observations = 0;
    for (const id of seen) {
      let trial = this.store.get<Trial>(kind, id, owner);
      if (!trial) {
        const note = this.store.get<{ projectId: string; intakeFilename?: string; liveSha: string }>(
          'project-memory-file-v2',
          id,
          owner,
        );
        if (usage.versions && id in usage.versions && usage.versions[id] !== note?.liveSha) continue;
        const sourceId =
          note?.projectId === project && note.intakeFilename?.match(trialFilename)?.[1];
        if (sourceId) trial = this.store.get<Trial>(kind, sourceId, owner);
        if (trial && note?.intakeFilename !== draftFilename(trial)) continue;
      }
      if (trial?.projectId !== project || checked.has(trial.id)) continue;
      checked.add(trial.id);
      const result = this.observe(owner, project, session, runId, trial, ref);
      if (!result) continue;
      observations++;
      // Count the ID that reached the model (trial or approved note) once
      // per run. Keep contrary outcomes separate from successful checks.
      (result.counterexample ? contradicted : verified).add(id);
    }
    if (observations) this.store.put('project-memory-usage', owner, {
      ...usage, verified: [...verified], contradicted: [...contradicted],
    });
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
    return trialView(this.store, owner, this.store.get<Trial>(kind, id, owner)!);
  }

  async publishPending(owner: string, project: string) {
    for (const t of records(this.store, owner, project)
      .filter((t) => t.status === 'validated' && !t.publication)
      .slice(0, 12))
      await this.publish(owner, project, t);
  }

  // A second observation confirms only the literal file excerpt. Never promote
  // a worker's explanation, title, verification commands or inferred conditions.
  private fileObservation(owner: string, project: string, trial: Trial) {
    const proof = trial.validation;
    const quote = trial.lesson.expectedText;
    if (!proof || trial.requiresReview || trial.repair || trial.lesson.claim !== quote) return;
    const receipt = memoryToolReceipt(this.store, owner, project, proof.sessionId, new Set([proof.runId]), proof.ref);
    if (!receipt || receipt.detail.name !== 'read_file' || receipt.detail.sha256 !== proof.sha256) return;
    const observation = lessonObservation(receipt);
    const inspection = receipt.resultDetails?.inspection as {fileSha256: string};
    const path = receipt.args.path;
    if (!observation?.passed || observation.target !== trial.target || typeof path !== 'string' ||
        path.length > 100 || !observation.text.includes(quote)) return;
    const start = receipt.text.length - '\n</file_contents>'.length - observation.text.length + observation.text.indexOf(quote);
    if (start < 0 || receipt.text.slice(start, start + quote.length) !== quote) return;
    return {
      title: '文件观察 · ' + path,
      category: 'workflows',
      body: '两次读取 ' + path + ' 均包含以下原文，文件变化后需重新核对。\n\n' + quote,
      source: {kind: 'tool' as const, sessionId: proof.sessionId, ref: proof.ref, quote,
        range: {start, end: start + quote.length}, sha256: memoryContentSha(receipt.text)},
      codeVersions: [{path, sha256: inspection.fileSha256}],
    };
  }

  private async publish(owner: string, project: string, trial: Trial) {
    let publication: Trial['publication'] = 'needs_review';
    try {
      if (trial.validation && currentSource(this.store, owner, trial)) {
        const fact = this.fileObservation(owner, project, trial);
        const candidateId =
          trial.candidateId ??
          (await this.drafts.createIntakeDraft(owner, project, draftFilename(trial), fact ?? {
            title: trial.lesson.title,
            category: 'workflows',
            body: [
              trial.lesson.claim,
              ...(trial.repair ? [
                '待核对假设：' + trial.repair.hypothesis,
                '失败回执：' + trial.repair.failedRef,
                '实际修改：' + trial.repair.changes.map(change => change.path + ' (' + change.ref + ')').join('、'),
                '同条件复验回执：' + trial.repair.checkedRef + '。该顺序不能单独证明因果关系。',
              ] : []),
              '适用条件：' + trial.lesson.appliesWhen,
              '验证方法：' + trial.lesson.verifyWith,
              '撤回条件：' + trial.lesson.withdrawWhen,
              '独立验证回执：' + trial.validation.ref,
            ].join('\n\n'),
            source: trial.source,
          }));
        // A concurrent pause or new validation may have superseded this write.
        const staged = { ...trial, candidateId };
        if (!updateIfCurrent(this.store, owner, trial, staged)) return;
        trial = staged;
        const note = await this.drafts.entry(owner, project, candidateId);
        if (note.status === 'approved') publication = 'effective';
        // Re-check staged contents after restart, including pre-upgrade drafts.
        else if (!trial.generation && fact && note.title === fact.title && note.text === fact.body &&
            note.source?.ref === fact.source.ref && note.source.sha256 === fact.source.sha256 &&
            note.status === 'candidate' && note.revision === 1 && !note.locked) {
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
        'MEMORY_CODE_CHANGED',
        'MEMORY_REVISION_CONFLICT',
        'MEMORY_SOURCE_UNAVAILABLE',
        'MEMORY_TRIAL_EVIDENCE_UNAVAILABLE',
      ];
      if (!deferred.includes((error as { code?: string }).code ?? '')) throw error;
    }
    updateIfCurrent(this.store, owner, trial, { ...trial, publication });
  }
  async manage(owner: string, project: string, session: string, runId: string, request: TrialRequest) {
    switch (request.action) {
      case 'inspect-repair':
        return this.store.db.prepare(
          `SELECT data FROM records WHERE kind=? AND owner=? AND json_extract(data,'$.projectId')=?
           AND json_extract(data,'$.sessionId')=? AND json_extract(data,'$.runId')=? ORDER BY rowid DESC LIMIT 3`,
        ).all(MAIN_REPAIR_KIND, owner, project, session, runId).map(row => JSON.parse(String(row.data)).repair);
      case 'select-repair':
        return this.selectMainRepair(owner, project, session, runId, request);
      case 'inspect':
        return this.inspect(owner, project, session, request.taskId);
      case 'select':
        return this.select(owner, project, session, request.taskId, request.checkpointId, request.repairLesson);
      case 'verify':
        return this.verify(owner, project, session, runId, request.trialId, request.receiptRef);
    }
  }
}
