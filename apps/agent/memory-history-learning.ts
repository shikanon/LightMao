import { randomUUID } from 'node:crypto';
import type { Store } from '../../packages/shared/store.ts';
import {
  memoryContentSha,
  type MemoryEvidenceSource,
} from './memory-evidence.ts';
import { ProjectMemoryFiles } from './project-memory-files.ts';
import { extractJsonPayload, type DreamComplete } from './project-dream-candidates.ts';
import { bindHistorySources, historySourceMatches, readHistoryEvidence } from './history-memory-evidence.ts';
import { failureCode, unreviewedFailures } from './memory-failure-hints.ts';
import { z } from 'zod';

const scanKind = 'memory-history-session';
const snapshotKind = 'memory-history-snapshot';
const backlogKind = 'memory-history-local-backlog';
const key = (...values: unknown[]) => memoryContentSha(JSON.stringify(values));
const failure = (message: string, statusCode = 409) =>
  Object.assign(new Error(message), { statusCode });
type Sample = { source: MemoryEvidenceSource; signal?: string };
type SessionScan = {
  id: string;
  projectId: string;
  version: 2;
  session: string;
  stamp: string;
  samples: Sample[];
};
type Finding = { hintId?: string; title: string; claim: string; tags: string[]; sources: MemoryEvidenceSource[] };
export type HistorySnapshot = {
  id: string;
  projectId: string;
  at: string;
  origin: 'local' | 'model';
  model?: string;
  findings: Finding[];
  status: 'pending' | 'accepting' | 'accepted' | 'discarded';
  noteIds?: string[];
};

function readSample(
  store: Store,
  owner: string,
  projectId: string,
  locator: Pick<MemoryEvidenceSource, 'sessionId' | 'ref' | 'kind' | 'taskId'>,
  isError = false,
): Sample | undefined {
  const source = { ...locator, quote: '', sha256: '' };
  let raw: string | undefined;
  try {
    raw = readHistoryEvidence(store, owner, projectId, source);
  } catch {
    return;
  }
  if (!raw || raw.trim().length < 8) return;
  // Unscoped legacy records had no arguments to bind to a target. Preserve
  // their two-session review flow, with only the minimal diagnostic excerpt.
  const code = isError ? failureCode(raw) : null;
  if (isError && !code) return;
  const start = code ? Math.min(code.index, raw.length - 8) : raw.indexOf(raw.trimStart());
  const quote = code ? raw.slice(start, start + Math.max(8, code[0].length)) : raw.slice(start, start + 600).trimEnd();
  if (quote.length < 8) return;
  return {
    source: {
      ...source,
      sha256: memoryContentSha(raw),
      quote,
      range: { start, end: start + quote.length },
    },
    ...(code ? { signal: code[0] } : {}),
  };
}

function scanSessions(store: Store, owner: string, projectId: string, limit: number) {
  const rows = store.db
    .prepare(
      `SELECT s.id, coalesce(json_extract(s.data,'$.updatedAt'),'') AS stamp
    FROM records s WHERE s.kind='session' AND s.owner=? AND json_extract(s.data,'$.projectId')=?
    AND json_extract(s.data,'$.status') IN ('completed','failed','interrupted')
    AND json_extract(s.data,'$.activeRunId') IS NULL AND json_extract(s.data,'$.parentId') IS NULL
    AND NOT EXISTS (SELECT 1 FROM records x WHERE x.kind=? AND x.owner=s.owner AND x.id=s.id
      AND json_extract(x.data,'$.version')=2 AND json_extract(x.data,'$.stamp')=coalesce(json_extract(s.data,'$.updatedAt'),''))
    ORDER BY stamp DESC, s.id LIMIT ?`,
    )
    .all(owner, projectId, scanKind, limit) as { id: string; stamp: string }[];
  for (const row of rows) {
    const samples: Sample[] = [];
    const add = (sample?: Sample) => {
      if (sample) samples.push(sample);
    };
    const messages = store.db
      .prepare(
        `SELECT json_extract(m.value,'$.id') AS id
      FROM records r, json_each(r.data,'$.messages') m WHERE r.kind='session' AND r.owner=? AND r.id=?
      AND json_extract(m.value,'$.role') IN ('user','assistant') AND json_extract(m.value,'$.origin') IS NULL
      AND coalesce(json_extract(m.value,'$.sample'),0)=0
      ORDER BY CASE WHEN json_extract(m.value,'$.role')='user'
        AND substr(trim(json_extract(m.value,'$.text')),1,2) IN ('更正','纠正','请记','以后','今后','不对')
        THEN 0 ELSE 1 END, CAST(m.key AS INTEGER) DESC LIMIT 4`,
      )
      .all(owner, row.id) as { id: string }[];
    for (const m of messages)
      add(readSample(store, owner, projectId, { kind: 'message', sessionId: row.id, ref: m.id }));
    const tools = store.db
      .prepare(
        `WITH candidates AS (
        SELECT id,rowid AS seq,
          CASE WHEN json_extract(data,'$.isError') OR json_extract(data,'$.state')='failed' THEN 1 ELSE 0 END AS failed
        FROM records
        WHERE kind='tool-detail' AND owner=? AND json_extract(data,'$.projectId')=? AND json_extract(data,'$.sessionId')=?
        AND json_extract(data,'$.state') IN ('failed','completed') AND json_extract(data,'$.payloadChars')<=128000
        AND coalesce(json_extract(data,'$.name'),'') NOT IN
          ('project_memory','propose_project_memory','search_archive','read_tool_result','search_tool_result',
           'read_session_history','read_subagent_memory','search_subagent_memory')
        -- Named failures with a target are handled by unreviewedFailures only.
        AND ((NOT coalesce(json_extract(data,'$.isError'),0) AND json_extract(data,'$.state')='completed')
          OR json_extract(data,'$.name') IS NULL)
      ) SELECT id,failed FROM candidates
      ORDER BY row_number() OVER (PARTITION BY failed ORDER BY seq DESC),failed DESC LIMIT 6`,
      )
      .all(owner, projectId, row.id) as { id: string; failed: number }[];
    for (const tool of tools)
      add(
        readSample(
          store,
          owner,
          projectId,
          { kind: 'tool', sessionId: row.id, ref: tool.id },
          !!tool.failed,
        ),
      );
    const children = store.db
      .prepare(
        `SELECT id,json_extract(data,'$.memory.checkpointId') AS ref FROM records
      WHERE kind='subagent-task' AND owner=? AND json_extract(data,'$.projectId')=? AND json_extract(data,'$.sessionId')=?
      AND json_extract(data,'$.status') IN ('verified','merged') AND json_extract(data,'$.memory.checkpointId') IS NOT NULL
      ORDER BY rowid DESC LIMIT 2`,
      )
      .all(owner, projectId, row.id) as { id: string; ref: string }[];
    for (const child of children)
      add(
        readSample(store, owner, projectId, {
          kind: 'child',
          sessionId: row.id,
          taskId: child.id,
          ref: child.ref,
        }),
      );
    store.put<SessionScan>(scanKind, owner, {
      id: row.id,
      version: 2,
      session: row.id,
      stamp: row.stamp,
      projectId,
      samples,
    });
  }
  return rows.length;
}

const modelOutput = z.object({
  findings: z
    .array(
      z.object({
        title: z.string().trim().min(1).max(120),
        claim: z.string().trim().min(8).max(1400),
        tags: z.array(z.string().trim().min(1).max(60)).max(5),
        evidence: z
          .array(
            z.object({ sample: z.number().int().nonnegative(), quote: z.string().min(8).max(600) }),
          )
          .min(2)
          .max(5),
      }),
    )
    .max(6),
});

function scopedRecords<T>(
  store: Store,
  kind: string,
  owner: string,
  projectId: string,
  order: string,
  limit: number,
): T[] {
  // order is supplied only by the two static queries below.
  return (
    store.db
      .prepare(
        `SELECT data FROM records WHERE kind=? AND owner=? AND json_extract(data,'$.projectId')=?
    ORDER BY ${order} DESC,rowid DESC LIMIT ?`,
      )
      .all(kind, owner, projectId, limit) as { data: string }[]
  ).map((row) => JSON.parse(row.data));
}

export function historySnapshots(store: Store, owner: string, projectId: string) {
  return scopedRecords<HistorySnapshot>(
    store,
    snapshotKind,
    owner,
    projectId,
    "json_extract(data,'$.at')",
    30,
  );
}

const modelJobKind = 'memory-history-model-job';
type ModelOutput = z.infer<typeof modelOutput>;
type ModelResult = { output: ModelOutput; model?: string };
type ModelJob = {
  id: string;
  projectId: string;
  attempt: string;
  leaseUntil: number;
  result?: ModelResult;
};
const activeModelJobs = new Map<string, Promise<ModelResult>>();

function completedHistoryScans(store: Store, owner: string, projectId: string) {
  const rows = store.db
    .prepare(
      `SELECT x.data FROM records x JOIN records s
    ON s.kind='session' AND s.owner=x.owner AND s.id=x.id
    WHERE x.kind=? AND x.owner=? AND json_extract(x.data,'$.projectId')=?
      AND json_extract(s.data,'$.projectId')=? AND json_extract(s.data,'$.parentId') IS NULL
      AND json_extract(s.data,'$.status') IN ('completed','failed','interrupted')
      AND json_extract(s.data,'$.activeRunId') IS NULL
      AND json_extract(x.data,'$.version')=2 AND json_extract(x.data,'$.stamp')=coalesce(json_extract(s.data,'$.updatedAt'),'')
    ORDER BY json_extract(x.data,'$.stamp') DESC,x.id LIMIT 100`,
    )
    .all(scanKind, owner, projectId, projectId) as { data: string }[];
  return rows.map((row) => JSON.parse(row.data) as SessionScan);
}

async function cachedModelFindings(
  store: Store,
  owner: string,
  projectId: string,
  id: string,
  complete: DreamComplete,
  input: { system: string; prompt: string },
): Promise<ModelResult> {
  const cacheKey = key(store.db.location(), id);
  const running = activeModelJobs.get(cacheKey);
  if (running) return running;
  const existing = store.get<ModelJob>(modelJobKind, id, owner);
  if (existing?.result) return existing.result;
  const now = Date.now();
  const job: ModelJob = { id, projectId, attempt: randomUUID(), leaseUntil: now + 120_000 };
  const claimed = store.db
    .prepare(
      `INSERT INTO records(kind,id,owner,data) VALUES(?,?,?,?)
    ON CONFLICT(kind,id) DO UPDATE SET data=excluded.data WHERE records.owner=excluded.owner
      AND json_extract(records.data,'$.result') IS NULL AND json_extract(records.data,'$.leaseUntil')<=?`,
    )
    .run(modelJobKind, id, owner, JSON.stringify(job), now);
  if (!claimed.changes) {
    const finished = store.get<ModelJob>(modelJobKind, id, owner);
    if (finished?.result) return finished.result;
    throw failure('相同输入已在另一个宿主进程复盘，请稍后查看');
  }

  // The gateway bounds the request to one minute. An unclean exit releases
  // its durable lease after that deadline; successful empty findings are cached too.
  const execute = async () => {
    try {
      const response = await complete({ ...input, signal: AbortSignal.timeout(60_000) });
      const parsed = modelOutput.safeParse(extractJsonPayload(response.text));
      if (!parsed.success) throw failure('历史复盘未返回有效的候选结构', 422);
      const result = { output: parsed.data, model: response.model };
      const saved = store.db
        .prepare(
          `UPDATE records SET data=? WHERE kind=? AND id=? AND owner=?
        AND json_extract(data,'$.attempt')=?`,
        )
        .run(
          JSON.stringify({ ...job, leaseUntil: 0, result }),
          modelJobKind,
          id,
          owner,
          job.attempt,
        );
      if (!saved.changes) throw failure('复盘请求的执行租约已经更换');
      return result;
    } catch (error) {
      store.db
        .prepare(
          `DELETE FROM records WHERE kind=? AND id=? AND owner=?
        AND json_extract(data,'$.attempt')=? AND json_extract(data,'$.result') IS NULL`,
        )
        .run(modelJobKind, id, owner, job.attempt);
      throw error;
    } finally {
      activeModelJobs.delete(cacheKey);
    }
  };
  // Register before invoking a user-supplied callback that may throw synchronously.
  const promise = Promise.resolve().then(execute);
  activeModelJobs.set(cacheKey, promise);
  return promise;
}

export async function mineMemoryHistory(
  store: Store,
  owner: string,
  projectId: string,
  limit = 8,
  model?: {
    complete: DreamComplete;
    cacheKey?: string;
    notes: { id: string; title: string; text: string }[];
  },
) {
  const count = Math.min(100, Math.max(1, limit));
  const scanned = scanSessions(store, owner, projectId, count);
  // A full pass may have left more evidence than fits in six findings.
  // Persist only a continuation bit. On resume recheck the live evidence,
  // including expiry, withdrawal and later successes, without a model call.
  const backlog = key(owner, projectId, backlogKind);
  if (scanned || model) store.put(backlogKind, owner, { id: backlog, projectId });
  else if (!store.get(backlogKind, backlog, owner)) return { scanned, findings: 0 };
  const scans = completedHistoryScans(store, owner, projectId);
  const samples = scans.flatMap((row) => row.samples);
  const findings: Finding[] = [];
  let modelName: string | undefined;
  if (model) {
    // Round-robin prevents a single verbose session from consuming the evidence budget.
    const selected: Sample[] = [];
    for (let i = 0; i < 12 && selected.length < 48; i++) {
      for (const scan of scans.slice(0, count)) {
        if (
          scan.samples[i] &&
          selected.length < 48 &&
          historySourceMatches(store, owner, projectId, scan.samples[i].source)
        )
          selected.push(scan.samples[i]);
      }
    }
    if (new Set(selected.map((s) => s.source.sessionId)).size < 2) return { scanned, findings: 0 };
    const input = {
      system:
        '从同项目独立会话识别可复用的规律、成功路径和陷阱。比较现有笔记，忽略重复解释、当前导出清单等瞬态状态。保留适用范围和核验方法。tags 优先收录用户可能用来提问的症状词或同义说法。每项用来自至少两个独立会话的逐字引文支撑，资料不足返回空。只输出 JSON。',
      prompt: JSON.stringify({
        notes: model.notes
          .slice(0, 40)
          .map((n) => ({ title: n.title, text: n.text.slice(0, 200) })),
        samples: selected.map((s, i) => ({
          sample: i,
          session: s.source.sessionId,
          kind: s.source.kind,
          text: s.source.quote,
        })),
        format: {
          findings: [{ title: '', claim: '', tags: [], evidence: [{ sample: 0, quote: '' }] }],
        },
      }),
    };
    const fingerprint = key(
      'history-model-v1',
      owner,
      projectId,
      model.cacheKey ?? 'project-review',
      input,
      selected.map((sample) => sample.source),
    );
    const result = await cachedModelFindings(
      store,
      owner,
      projectId,
      fingerprint,
      model.complete,
      input,
    );
    modelName = result.model;
    // A source may disappear or its session may resume while inference is running.
    const current = new Map(
      completedHistoryScans(store, owner, projectId).map((scan) => [scan.id, scan.stamp]),
    );
    const prior = new Map(scans.map((scan) => [scan.id, scan.stamp]));
    for (const item of result.output.findings) {
      const sources: MemoryEvidenceSource[] = [];
      for (const e of item.evidence) {
        const source = selected[e.sample]?.source;
        const at = source?.quote.indexOf(e.quote) ?? -1;
        if (
          !source ||
          at < 0 ||
          current.get(source.sessionId) !== prior.get(source.sessionId) ||
          !historySourceMatches(store, owner, projectId, source)
        )
          break;
        const start = source.range!.start + at;
        sources.push({ ...source, quote: e.quote, range: { start, end: start + e.quote.length } });
      }
      if (
        sources.length === item.evidence.length &&
        new Set(sources.map((s) => s.sessionId)).size >= 2
      )
        findings.push({ title: item.title, claim: item.claim, tags: item.tags, sources });
    }
  } else {
    // Scoped checks enrich the existing hint, never a second promotable draft.
    const reviewedSessions = new Set(scans.map(scan => scan.session));
    for (const { hintId, signal, sources } of unreviewedFailures(store, owner, projectId, reviewedSessions)) {
      findings.push({
        hintId, title: '重复报错 · ' + signal, tags: [signal], sources,
        claim: '不同会话的工具结果均出现 ' + signal + '。仅供同一工具和目标的排查参考。',
      });
      if (findings.length >= 6) break;
    }
    // One reminder per recurring error signature. A third occurrence adds no new
    // advice, and must not resurrect an experience the user already withdrew.
    const previous = store.db.prepare(`
      SELECT DISTINCT json_extract(f.value,'$.tags[0]') AS signal
      FROM records r, json_each(r.data,'$.findings') f
      WHERE r.kind=? AND r.owner=? AND json_extract(r.data,'$.projectId')=?
        AND json_extract(r.data,'$.origin')='local' AND json_extract(f.value,'$.hintId') IS NULL
    `).all(snapshotKind, owner, projectId) as { signal: string }[];
    const known = new Set(previous.map(row => row.signal));
    const groups = new Map<string, Map<string, MemoryEvidenceSource>>();
    for (const sample of samples) {
      if (!sample.signal || known.has(sample.signal) ||
          !historySourceMatches(store, owner, projectId, sample.source)) continue;
      const sessions = groups.get(sample.signal) ?? new Map();
      sessions.set(sample.source.sessionId, sample.source);
      groups.set(sample.signal, sessions);
    }
    for (const [signal, group] of groups) {
      if (findings.length >= 6) break;
      if (group.size < 2) continue;
      findings.push({
        title: '重复报错 · ' + signal,
        tags: [signal],
        sources: [...group.values()].slice(0, 4),
        claim:
          '不同会话的工具结果均出现 ' +
          signal +
          '。排查时先对照两次原始回执的触发条件，再确定修复方法。',
      });
    }
  }
  if (!model && findings.length < 6) store.remove(backlogKind, backlog, owner);
  if (!findings.length) return { scanned, findings: 0 };
  const origin = model ? 'model' : 'local';
  const id = key(owner, projectId, origin, findings);
  const existing = store.get<HistorySnapshot>(snapshotKind, id, owner);
  if (!existing)
    store.put<HistorySnapshot>(snapshotKind, owner, {
      id,
      projectId,
      at: new Date().toISOString(),
      origin,
      model: modelName,
      findings,
      status: 'pending',
    });
  return { scanned, findings: findings.length, snapshotId: id };
}

export async function decideHistorySnapshot(
  store: Store,
  owner: string,
  projectId: string,
  root: string,
  id: string,
  decision: 'accept' | 'discard',
) {
  const batch = store.get<HistorySnapshot>(snapshotKind, id, owner);
  if (!batch || batch.projectId !== projectId) throw failure('复盘批次不存在', 404);
  const final = decision === 'accept' ? 'accepted' : 'discarded';
  if (batch.status === final) return batch;
  if (
    batch.status !== 'pending' &&
    batch.status !== 'accepting' &&
    !(batch.status === 'accepted' && decision === 'discard')
  )
    throw failure('该批次已处理');
  if (decision === 'discard') return store.put(snapshotKind, owner, { ...batch, status: final });
  for (const finding of batch.findings) {
    for (const source of finding.sources) {
      if (!historySourceMatches(store, owner, projectId, source))
        throw failure('历史证据已改变或不可读，请重新核对');
    }
  }
  store.put<HistorySnapshot>(snapshotKind, owner, { ...batch, status: 'accepting' });
  const memory = new ProjectMemoryFiles(store, root);
  const noteIds = [];
  for (const finding of batch.findings) {
    if (finding.hintId) continue;
    const filename =
      'history-' +
      key(
        owner,
        projectId,
        finding.title,
        finding.claim,
        finding.tags,
        finding.sources.map((s) => key(s.kind, s.sessionId, s.ref, s.sha256, s.range)).sort(),
      ) +
      '.md';
    bindHistorySources(store, owner, projectId, filename, finding.sources, batch.id);
    noteIds.push(
      await memory.createIntakeDraft(owner, projectId, filename, {
        title: finding.title,
        category: 'pitfalls',
        body: finding.claim,
        tags: finding.tags,
        source: finding.sources[0],
        optimistic: true,
      }),
    );
  }
  const accepted: HistorySnapshot = { ...batch, status: 'accepted', noteIds };
  const changed = store.db
    .prepare(
      `UPDATE records SET data=? WHERE kind=? AND owner=? AND id=?
    AND json_extract(data,'$.status')='accepting'`,
    )
    .run(JSON.stringify(accepted), snapshotKind, owner, id);
  if (!changed.changes) {
    const latest = store.get<HistorySnapshot>(snapshotKind, id, owner);
    if (latest?.status === 'accepted') return latest;
    throw failure('批次已丢弃，暂存稿不会进入待审区');
  }
  return accepted;
}

/** Normal idle and user-facing mining publish grounded findings as reversible
 * reference data. Retrying can finish a staged batch after a host restart. */
export async function learnFromMemoryHistory(
  store: Store,
  owner: string,
  project: string,
  root: string,
  limit = 8,
  model?: Parameters<typeof mineMemoryHistory>[4],
) {
  const result = await mineMemoryHistory(store, owner, project, limit, model);
  const pending = store.db
    .prepare(
      `SELECT id FROM records WHERE kind=? AND owner=?
    AND json_extract(data,'$.projectId')=? AND json_extract(data,'$.status') IN ('pending','accepting')
    ORDER BY rowid DESC LIMIT 8`,
    )
    .all(snapshotKind, owner, project) as { id: string }[];
  for (const batch of pending) {
    try {
      await decideHistorySnapshot(store, owner, project, root, batch.id, 'accept');
    } catch (err) {
      // Retained-away evidence or a concurrent withdrawal makes only this batch ineligible.
      if ((err as { statusCode?: number }).statusCode !== 409) throw err;
      const state = store.get<HistorySnapshot>(snapshotKind, batch.id, owner);
      if (state && (state.status === 'pending' || state.status === 'accepting'))
        await decideHistorySnapshot(store, owner, project, root, batch.id, 'discard');
    }
  }
  return result;
}
