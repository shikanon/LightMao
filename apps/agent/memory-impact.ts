import { RECORD_CONTEXT_JSON, type Store } from '../../packages/shared/store.ts';
import type { AgentGoal, Run, Session } from '../../packages/shared/types.ts';
import type {
  ExperienceExposure,
  ImpactReport,
  ImpactRow,
} from '../../packages/shared/memory-impact.ts';
import { memoryContentSha } from './memory-evidence.ts';
import { FileRepairLearning } from './memory-file-repairs.ts';
import { failureReceiptId } from './memory-failure-hints.ts';
import { memoryToolReceipt } from './project-memory-receipts.ts';
import type { MemoryAccess } from './project-memory-usage.ts';

const kind = 'memory-impact-run-v1';
const digest = (parts: unknown[]) => memoryContentSha(JSON.stringify(parts));
type Usage = {
  projectId: string;
  delivered?: string[];
  cited: string[];
  verified?: string[];
  contradicted?: string[];
  versions?: Record<string, string | null>;
  revisions?: Record<string, number | null>;
};
type Snapshot = Pick<ExperienceExposure, 'kind' | 'version' | 'revision'>;
type ImpactRun = Pick<
  ImpactRow,
  'sessionId' | 'startedAt' | 'branch' | 'status' | 'model' | 'tools' | 'toolErrors' | 'tokens'
> & {
  id: string;
  projectId: string;
  endedAt: string;
  goalId?: string;
  contractHash?: string;
  matchKey?: string;
  failures: string[];
  items: ExperienceExposure[];
};

function hintVersion(id: string, text: string) {
  // Only the host's projection is inspected, never user text or a model's answer.
  for (const line of text.split('\n')) {
    if (!line.startsWith('{') || !line.includes(id)) continue;
    try {
      const value = JSON.parse(line);
      const hints = Array.isArray(value.hints) ? value.hints : [value];
      const hint = hints.find(
        (h: { id?: string; memoryKind?: string }) => h?.id === id && h.memoryKind === 'history',
      );
      if (hint?.signal && hint.tool && hint.text)
        return digest([id, hint.tool, hint.signal, hint.text, hint.alternative]);
    } catch {
      /* No structured hint on this line. */
    }
  }
}

function sameContext(items: ExperienceExposure[]) {
  return JSON.stringify(
    items.map((i) => [i.lesson, i.version]).sort(([a], [b]) => a.localeCompare(b)),
  );
}

/** Passive telemetry. Neither a completion nor a citation is a vote for the lesson. */
export class MemoryImpact {
  private prepared = new Map<string, Snapshot | null>();
  private delivered = new Set<string>();
  private early = new Set<string>();
  private repairs?: FileRepairLearning;
  private failures = new Set<string>();
  private repeats = new Set<string>();
  private requests = 0;
  private attempts = 0;
  private responses = 0;
  private tokens: number | null = 0;
  private model?: string;
  private modelRevision?: number;
  private mixed = false;
  private incomplete = false;
  private hiddenErrors = 0;
  private independent: boolean;
  private branch: boolean;
  private projectRevision?: number;
  private promptHash: string;
  private contractHash?: string;
  constructor(
    private store: Store,
    private owner: string,
    private run: Run,
    session: Session,
    goal?: AgentGoal,
  ) {
    this.branch = !!(session.parentId || session.worktree || session.forkPoint);
    this.independent =
      !this.branch &&
      !session.transcript.length &&
      session.messages.length === 1 &&
      session.messages[0].role === 'user' &&
      session.messages[0].runId === run.id &&
      !run.goalId &&
      !run.taskId &&
      !run.assetIds?.length &&
      !run.referenceIds?.length &&
      !!run.prompt.trim();
    this.projectRevision = session.projectRevision;
    if (!this.branch && this.projectRevision !== undefined)
      this.repairs = new FileRepairLearning(store, owner, run, this.projectRevision);
    this.promptHash = digest([owner, run.projectId, run.prompt]);
    this.contractHash = goal?.contractHash;
  }
  attempt() {
    this.attempts++;
  }
  request(model: string, revision = 0) {
    if (this.requests++ && (model !== this.model || revision !== this.modelRevision))
      this.mixed = true;
    this.model = model;
    this.modelRevision = revision;
  }
  response(tokens?: number) {
    this.responses++;
    this.tokens =
      this.tokens !== null && tokens && tokens > 0 && Number.isSafeInteger(tokens)
        ? this.tokens + tokens
        : null;
  }
  private usage() {
    const u = this.store.get<Usage>('project-memory-usage', this.run.id, this.owner);
    return u?.projectId === this.run.projectId ? u : undefined;
  }
  record(ids: string[], access: MemoryAccess, phase: 'prepared' | 'delivered', text: string) {
    const usage = this.usage();
    if (!usage) {
      this.invalidate();
      return;
    }
    for (const id of ids) {
      let snap: Snapshot | undefined;
      const sha = usage.versions?.[id],
        revision = usage.revisions?.[id];
      if (sha && typeof revision === 'number')
        snap = { kind: 'note', revision, version: digest(['note', id, sha, revision]) };
      else if (!(id in (usage.versions ?? {}))) {
        const trial = this.store.get<{
          projectId: string;
          receiptSha: string;
          generation?: number;
          lesson: unknown;
        }>('project-memory-trial', id, this.owner);
        if (trial?.projectId === this.run.projectId) {
          snap = {
            kind: 'trial',
            version: digest(['trial', id, trial.generation ?? 0, trial.receiptSha, trial.lesson]),
          };
        } else {
          const version = hintVersion(id, text);
          if (version) snap = { kind: 'hint', version };
        }
      }
      if (!snap || (this.prepared.has(id) && snap.version !== this.prepared.get(id)?.version)) {
        this.prepared.set(id, null);
      } else this.prepared.set(id, snap);
      if (phase === 'delivered') {
        this.delivered.add(id);
        if (access === 'shown' && this.requests === 1 && !this.failures.has(id)) this.early.add(id);
      }
    }
  }
  private markFailure(id?: string) {
    if (!id) return;
    this.failures.add(id);
    if (this.delivered.has(id)) this.repeats.add(id);
  }
  visualCheck(artifact: import('./visual-artifacts.ts').VisualArtifact) {
    for (const id of this.repairs?.capture(artifact) ?? []) this.markFailure(id);
  }
  fileCheck(ref: string, issue?: Parameters<FileRepairLearning['observe']>[1]) {
    this.markFailure(this.repairs?.observe(ref, issue));
  }
  failure(ref: string, counted = true) {
    if (!counted) this.hiddenErrors++;
    const r = this.run;
    const receipt = memoryToolReceipt(
      this.store,
      this.owner,
      r.projectId,
      r.sessionId,
      new Set([r.id]),
      ref,
    );
    if (!receipt) {
      this.invalidate();
      return;
    }
    this.markFailure(failureReceiptId(this.owner, r.projectId, receipt));
  }
  invalidate() {
    this.incomplete = true;
  }

  finish() {
    const r = this.run;
    if (
      !this.attempts ||
      !this.requests ||
      r.status === 'running' ||
      this.store.get(kind, r.id, this.owner)
    )
      return;
    this.repairs?.finish();
    const usage = this.usage();
    const items: ExperienceExposure[] = [];
    for (const lesson of usage?.delivered ?? []) {
      const snapshot = this.prepared.get(lesson);
      if (!snapshot || !this.delivered.has(lesson)) {
        this.invalidate();
        continue;
      }
      items.push({
        ...snapshot,
        lesson,
        cited: !!usage?.cited.includes(lesson),
        verified: !!usage?.verified?.includes(lesson),
        contradicted: !!usage?.contradicted?.includes(lesson),
        corrected: false,
        repeated: snapshot.kind === 'hint' && this.repeats.has(lesson),
        cost: null,
        feedback: [],
        feedbackRevision: 0,
      });
    }
    const complete = this.attempts === this.requests && this.responses === this.requests;
    const matchKey =
      this.independent &&
      complete &&
      !this.mixed &&
      !this.incomplete &&
      r.status === 'completed' &&
      this.model &&
      this.promptHash === digest([this.owner, r.projectId, r.prompt])
        ? digest([
            this.promptHash,
            this.projectRevision,
            r.mode,
            r.workMode,
            r.expertTeamId,
            this.model,
            this.modelRevision,
          ])
        : undefined;
    if (!items.length && !matchKey) return;
    const row: ImpactRun = {
      id: r.id,
      projectId: r.projectId,
      sessionId: r.sessionId,
      branch: this.branch,
      status: r.status,
      startedAt: r.startedAt,
      endedAt: r.endedAt ?? new Date().toISOString(),
      goalId: r.goalId,
      contractHash: this.contractHash,
      model: this.mixed ? null : (this.model ?? null),
      tools: r.toolCount ?? 0,
      toolErrors: (r.toolErrorCount ?? 0) + this.hiddenErrors,
      tokens: complete && Number.isSafeInteger(this.tokens) ? this.tokens : null,
      failures: [...this.failures],
      matchKey,
      items,
    };
    if (matchKey && items.length) this.compare(row, matchKey);
    this.store.put(kind, this.owner, row);
  }

  private compare(row: ImpactRun, key: string) {
    // Freeze the nearest prior independent comparison. Do not sum effects across co-delivered lessons.
    const candidates = this.store.db
      .prepare(
        `SELECT data FROM records WHERE kind='memory-impact-run-v1'
      AND owner=? AND ${RECORD_CONTEXT_JSON.projectId}=? AND json_extract(data,'$.matchKey')=?
      ORDER BY rowid DESC LIMIT 32`,
      )
      .all(this.owner, row.projectId, key) as { data: string }[];
    const controls = candidates
      .map((c) => JSON.parse(c.data) as ImpactRun)
      .filter((c) => {
        const age = Date.parse(row.startedAt) - Date.parse(c.endedAt);
        return (
          age >= 0 &&
          age <= 30 * 86400000 &&
          c.sessionId !== row.sessionId &&
          c.items.length === row.items.length - 1
        );
      })
      .map((c) => ({ c, context: sameContext(c.items) }));
    if (!controls.length) return;
    for (const item of row.items) {
      const context = sameContext(row.items.filter((i) => i !== item));
      const prior = controls.find((control) => control.context === context)?.c;
      if (!prior) continue;
      item.cost = {
        controlRun: prior.id,
        toolsSaved: prior.tools - row.tools,
        tokensSaved:
          prior.tokens === null || row.tokens === null ? null : prior.tokens - row.tokens,
        possibleAvoidance:
          item.kind === 'hint' &&
          this.early.has(item.lesson) &&
          prior.failures.includes(item.lesson) &&
          !this.failures.has(item.lesson) &&
          !row.toolErrors &&
          row.tools > 0,
      };
    }
  }
}

export function markImpactCorrection(
  store: Store,
  owner: string,
  projectId: string,
  sessionId: string,
  runId: string,
  lesson: string,
) {
  const row = store.get<ImpactRun>(kind, runId, owner);
  if (row?.projectId !== projectId || row.sessionId !== sessionId) return;
  const item = row.items.find((i) => i.lesson === lesson && i.cited);
  if (!item || item.corrected) return;
  item.corrected = true;
  store.put(kind, owner, row);
}

export function setImpactFeedback(
  store: Store,
  owner: string,
  projectId: string,
  runId: string,
  input: Pick<ExperienceExposure, 'lesson' | 'version' | 'feedbackRevision' | 'feedback'>,
) {
  const row = store.get<ImpactRun>(kind, runId, owner);
  const item = row?.items.find((i) => i.lesson === input.lesson && i.version === input.version);
  if (row?.projectId !== projectId || !item)
    throw Object.assign(Error('找不到该运行中的经验版本'), { statusCode: 404 });
  const previous = JSON.stringify(row);
  if (item.feedbackRevision !== input.feedbackRevision) throw conflict();
  item.feedback = [...new Set(input.feedback)];
  item.feedbackRevision++;
  const result = store.db
    .prepare('UPDATE records SET data=? WHERE kind=? AND owner=? AND id=? AND data=?')
    .run(JSON.stringify(row), kind, owner, runId, previous);
  if (!result.changes) throw conflict();
  return { feedback: item.feedback, feedbackRevision: item.feedbackRevision };
}
function conflict() {
  return Object.assign(Error('反馈已更新，请刷新后重试'), { statusCode: 409 });
}

function goalAccepted(store: Store, owner: string, row: ImpactRun) {
  if (!row.goalId || !row.contractHash) return null;
  const goal = store.get<AgentGoal>('agent-goal', row.goalId, owner);
  if (
    goal?.projectId !== row.projectId ||
    goal.sessionId !== row.sessionId ||
    goal.contractHash !== row.contractHash
  )
    return null;
  return (
    goal.status === 'completed' &&
    goal.completion?.contractHash === row.contractHash &&
    Date.parse(goal.completion.at) >= Date.parse(row.startedAt)
  );
}

function impactRow(
  store: Store,
  owner: string,
  row: ImpactRun,
  item: ExperienceExposure,
): ImpactRow {
  const { sessionId, startedAt, branch, status, model, tools, toolErrors, tokens } = row;
  return {
    ...item,
    runId: row.id,
    sessionId,
    startedAt,
    branch,
    status,
    model,
    tools,
    toolErrors,
    tokens,
    goalAccepted: goalAccepted(store, owner, row),
  };
}

// Reach older exposures even after a hint expires, a trial is withdrawn or a note is retired.
// Only the page the user opens is loaded. Never re-inject retired content.
export function recentImpact(
  store: Store,
  owner: string,
  projectId: string,
  offset = 0,
): ImpactReport {
  const page = store.db
    .prepare(
      `SELECT records.data, i.key AS idx FROM records CROSS JOIN json_each(records.data,'$.items') i
     WHERE records.kind='memory-impact-run-v1' AND records.owner=? AND ${RECORD_CONTEXT_JSON.projectId}=?
     ORDER BY records.rowid DESC, i.key ASC LIMIT 13 OFFSET ?`,
    )
    .all(owner, projectId, offset);
  const rows = page.slice(0, 12).map(({ data, idx }) => {
    const row = JSON.parse(String(data)) as ImpactRun;
    return impactRow(store, owner, row, row.items[Number(idx)]);
  });
  return { rows, versions: [], next: page.length > 12 ? offset + 12 : null };
}

export function readImpact(
  store: Store,
  owner: string,
  projectId: string,
  lesson: string,
  offset = 0,
): ImpactReport {
  const groups = new Map<string, ImpactReport['versions'][number]>();
  const rows: ImpactRow[] = [];
  let count = 0;
  const query = store.db.prepare(`SELECT data FROM records WHERE kind='memory-impact-run-v1'
    AND owner=? AND ${RECORD_CONTEXT_JSON.projectId}=? AND EXISTS (
    SELECT 1 FROM json_each(records.data,'$.items') i WHERE json_extract(i.value,'$.lesson')=?)
    ORDER BY rowid DESC`);
  for (const { data } of query.iterate(owner, projectId, lesson)) {
    const row = JSON.parse(String(data)) as ImpactRun;
    const item = row.items.find((i) => i.lesson === lesson)!;
    const { version, revision, cost } = item;
    const group: ImpactReport['versions'][number] = groups.get(version) ?? {
      version,
      revision,
      runs: 0,
      cited: 0,
      verified: 0,
      contradicted: 0,
      helped: 0,
      avoided: 0,
      wrong: 0,
      rework: 0,
      neutral: 0,
      unrated: 0,
      corrected: 0,
      repeated: 0,
      possibleAvoidance: 0,
      toolPairs: 0,
      toolsSaved: 0,
      tokenPairs: 0,
      tokensSaved: 0,
      review: false,
    };
    group.runs++;
    if (!item.feedback.length) group.unrated++;
    for (const key of ['cited', 'verified', 'contradicted', 'corrected', 'repeated'] as const)
      if (item[key]) group[key]++;
    for (const key of item.feedback) group[key]++;
    group.review = !!(
      group.wrong ||
      group.rework ||
      group.contradicted ||
      group.corrected ||
      group.repeated
    );
    if (cost) {
      group.toolPairs++;
      group.toolsSaved += cost.toolsSaved;
      if (cost.tokensSaved !== null) {
        group.tokenPairs++;
        group.tokensSaved += cost.tokensSaved;
      }
      if (cost.possibleAvoidance) group.possibleAvoidance++;
    }
    groups.set(version, group);
    if (count++ < offset || rows.length >= 12) continue;
    rows.push(impactRow(store, owner, row, item));
  }
  return {
    rows,
    versions: [...groups.values()],
    next: offset + rows.length < count ? offset + rows.length : null,
  };
}
