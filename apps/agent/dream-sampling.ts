import type { Store } from '../../packages/shared/store.ts';
import type { Completion } from './dream-completions.ts';
import { readHistoryEvidence } from './history-memory-evidence.ts';
import { historyStep } from './history-traces.ts';
import { memoryContentSha, type MemoryEvidenceSource } from './memory-evidence.ts';
import { failureCode } from './memory-failure-hints.ts';
import { memoryToolReceipt } from './project-memory-receipts.ts';

export type HistorySample = {
  source: MemoryEvidenceSource;
  signal?: string;
  scopedFailure?: boolean;
  failedAt?: string;
  step?: ReturnType<typeof historyStep> & { run: number; seq: number };
  run?: string;
  sequence?: number;
  at?: string;
  completion?: string;
  truncated?: boolean;
  // A short result or unclassified error can inform the review but cannot
  // independently support a lesson or be copied into a Markdown citation.
  contextOnly?: boolean;
  runStatus?: string;
  gap?: 'missing-check' | 'unknown-result' | 'outcome-conflict';
};

const revision =
  /更正|纠正|撤[销回]|作废|例外|不再|改[用为成]|除非|仅限|以.{1,24}为准|\b(?:except|unless|instead|retract|revoke|correction|supersed\w+|no longer)\b/giu;
function offsets(text: string) {
  const found: number[] = [];
  for (const match of text.matchAll(revision)) {
    found.push(match.index);
    if (found.length > 64) found.shift();
  }
  return found;
}

// Quoted ranges are contiguous, independent UTF-16 slices. Always keep the
// beginning and the end, with room for an intervening exception or update.
function ranges(text: string, user: boolean) {
  const a = text.length - text.trimStart().length;
  const b = text.trimEnd().length;
  if (b <= a) return [];
  if (b - a <= 600) return [[a, b]];
  if (!user) return [[a, a + 600]];
  const mid = offsets(text)
    .filter((i) => i > a + 190 && i < b - 190)
    .at(-1);
  if (mid === undefined)
    return [
      [a, a + 300],
      [b - 300, b],
    ];
  const start = Math.max(a + 190, Math.min(mid - 70, b - 410));
  return [
    [a, a + 190],
    [start, start + 220],
    [b - 190, b],
  ];
}

type Row = { id: string; stamp: string };
type Tool = {
  id: string;
  seq: number;
  run?: string;
  name?: string;
  at?: string;
  failed: number;
  target?: string;
};

// Choose by metadata before authenticating at most six payloads. Same name
// and target are only a hint for selection. Equality of checks is verified
// separately on the archived arguments in historyStep.
function toolWindow(tools: Tool[]) {
  const picked = new Set<Tool>();
  const failures = tools.filter((t) => t.failed);
  const successes = tools.filter((t) => !t.failed);
  const failure = failures.at(-1);
  if (failure) {
    picked.add(failure);
    const after = successes.filter((t) => t.run === failure.run && t.seq > failure.seq);
    const recheck =
      after.findLast((t) => t.name === failure.name && t.target === failure.target) ??
      after.findLast((t) => t.name === failure.name);
    if (recheck) picked.add(recheck);
    const change = after.find((t) => t.name !== failure.name && (!recheck || t.seq < recheck.seq));
    if (change) picked.add(change);
  }
  while (picked.size < 6 && (successes.length || failures.length)) {
    if (successes.length) picked.add(successes.pop()!);
    if (picked.size < 6 && failures.length) picked.add(failures.pop()!);
  }
  return [...picked];
}

type Message = {
  id: string;
  role: 'user' | 'assistant';
  sequence: number;
  run?: string;
  at?: string;
};
export function sessionSamples(
  store: Store,
  owner: string,
  project: string,
  row: Row,
  job?: Completion,
): HistorySample[] {
  const sessionId = row.id;
  const samples: HistorySample[] = [];
  const runRows = store.db
    .prepare(
      `
    SELECT id, json_extract(data,'$.status') status FROM records
    WHERE owner=? AND kind='run' AND json_extract(data,'$.sessionId')=?
      AND json_extract(data,'$.projectId')=? AND (? IS NULL OR json_extract(data,'$.goalId')=?)
  `,
    )
    .all(owner, sessionId, project, job?.goal ?? null, job?.goal ?? null) as {
    id: string;
    status: string;
  }[];
  const status = new Map(runRows.map((r) => [r.id, r.status]));
  const bound = job?.run ? [job.run] : job?.goal ? [...status.keys()] : undefined;
  const runs = bound ? JSON.stringify(bound) : null;
  const messages = store.db
    .prepare(
      `
    SELECT json_extract(m.value,'$.id') AS id,json_extract(m.value,'$.role') AS role,
      CAST(m.key AS INTEGER) AS sequence,json_extract(m.value,'$.at') AS at,
      coalesce(json_extract(m.value,'$.steering.resumedBy'),json_extract(m.value,'$.runId')) AS run
    FROM records r, json_each(r.data,'$.messages') m WHERE r.kind='session' AND r.owner=? AND r.id=?
      AND json_extract(r.data,'$.projectId')=?
      AND json_extract(m.value,'$.role') IN ('user','assistant') AND json_extract(m.value,'$.origin') IS NULL
      AND coalesce(json_extract(m.value,'$.sample'),0)=0
      AND coalesce(json_extract(m.value,'$.steering.applied'),1)=1
      AND (? IS NULL OR run IN (SELECT value FROM json_each(?)))
    ORDER BY CASE WHEN json_extract(m.value,'$.role')='user' THEN 0 ELSE 1 END, sequence DESC LIMIT 64
  `,
    )
    .all(owner, sessionId, project, runs, runs) as Message[];
  const users = messages.filter((m) => m.role === 'user');
  const selected = new Set<Message>();
  const select = (m?: Message) => {
    if (m && selected.size < 4) selected.add(m);
  };
  // Keep the actual request and the final reply of a scheduled run together.
  select(users[0]);
  select(messages.find((m) => m.role === 'assistant'));
  select(users.at(-1));
  for (const m of users) {
    if (selected.has(m)) continue;
    const raw = readHistoryEvidence(store, owner, project, {
      kind: 'message',
      sessionId,
      role: 'user',
      ref: m.id,
      quote: '',
      sha256: '',
    });
    if (raw && offsets(raw).length) {
      select(m);
      break;
    }
  }
  for (const m of messages) select(m);
  for (const m of selected) {
    const source: MemoryEvidenceSource = {
      kind: 'message',
      sessionId,
      role: m.role,
      ref: m.id,
      quote: '',
      sha256: '',
    };
    const text = readHistoryEvidence(store, owner, project, source);
    if (!text) continue;
    const sha256 = memoryContentSha(text);
    const spans = ranges(text, m.role === 'user');
    for (const [start, end] of spans) {
      const quote = text.slice(start, end);
      samples.push({
        source: { ...source, quote, sha256, range: { start, end } },
        run: m.run,
        at: m.at ?? job?.stamp ?? row.stamp,
        sequence: m.sequence,
        truncated: spans.length > 1,
        contextOnly: quote.length < 8,
        completion: job?.id,
        runStatus: m.run ? status.get(m.run) : undefined,
      });
    }
  }
  const tools = store.db
    .prepare(
      `
    WITH candidates AS (
      SELECT id,rowid AS seq, json_extract(data,'$.name') AS name, json_extract(data,'$.at') AS at,
        json_extract(data,'$.runId') AS run, json_extract(data,'$.argsSummary') AS target,
        CASE WHEN json_extract(data,'$.isError') OR json_extract(data,'$.state')='failed' THEN 1 ELSE 0 END AS failed
      FROM records WHERE kind='tool-detail' AND owner=? AND json_extract(data,'$.projectId')=? AND json_extract(data,'$.sessionId')=?
        AND json_extract(data,'$.state') IN ('failed','completed') AND json_extract(data,'$.payloadChars')<=128000
        AND coalesce(json_extract(data,'$.name'),'') NOT IN
          ('project_memory','propose_project_memory','search_archive','read_tool_result','search_tool_result',
           'read_session_history','read_subagent_memory','search_subagent_memory')
        AND (? IS NULL OR json_extract(data,'$.runId') IN (SELECT value FROM json_each(?)))
    ), ranked AS (
      SELECT *, row_number() OVER (PARTITION BY failed ORDER BY seq DESC) AS n,
        max(CASE WHEN failed THEN seq END) OVER () AS pivot FROM candidates
    ) SELECT * FROM ranked WHERE n<=16 OR seq IN (
       SELECT seq FROM ranked WHERE seq>pivot AND NOT failed ORDER BY seq LIMIT 6
    ) OR seq IN (
       SELECT seq FROM ranked WHERE seq>pivot AND NOT failed AND name=(SELECT name FROM ranked WHERE seq=pivot)
       ORDER BY seq DESC LIMIT 2
    ) ORDER BY seq
  `,
    )
    .all(owner, project, sessionId, runs, runs) as Tool[];
  const indices = new Map<string, number>();
  const checked = toolWindow(tools);
  for (const t of checked) {
    const r = t.run
      ? memoryToolReceipt(store, owner, project, sessionId, new Set([t.run]), t.id)
      : undefined;
    if (t.run && !r) continue;
    const source: MemoryEvidenceSource = {
      kind: 'tool',
      sessionId,
      ref: t.id,
      quote: '',
      sha256: '',
    };
    let raw;
    try {
      raw = r?.text ?? readHistoryEvidence(store, owner, project, source);
    } catch {
      continue;
    }
    if (raw === undefined) continue;
    const failed = r?.failed ?? !!t.failed;
    const code = failed ? failureCode(raw) : null;
    const start = code
      ? Math.max(0, Math.min(code.index, raw.length - 8))
      : raw.length - raw.trimStart().length;
    // Unknown diagnostic text may contain a credential. Its raw text is
    // never sent, cached as a quote, or accepted as independent evidence.
    const quote =
      failed && !code
        ? ''
        : code
          ? raw.slice(start, start + Math.max(8, code[0].length))
          : raw.slice(start, start + 600).trimEnd();
    const step = r && historyStep(r);
    const index = t.run ? (indices.get(t.run) ?? indices.size) : 0;
    if (t.run) indices.set(t.run, index);
    const runStatus = t.run ? status.get(t.run) : undefined;
    samples.push({
      source: {
        ...source,
        quote,
        sha256: memoryContentSha(raw),
        range: { start, end: start + quote.length },
      },
      run: t.run,
      at: t.at,
      completion: job?.id,
      runStatus,
      contextOnly: quote.length < 8,
      ...(step && { step: { ...step, run: index, seq: t.seq } }),
      ...(code && { signal: code[0] }),
      ...(failed && { failedAt: t.at ?? row.stamp, scopedFailure: !!t.name }),
      ...((failed && !code) || quote.length < 8
        ? { gap: 'unknown-result' }
        : runStatus === 'failed' && !failed
          ? { gap: 'outcome-conflict' }
          : {}),
    });
  }
  for (const s of samples) {
    const step = s.step;
    if (
      s.failedAt &&
      step &&
      !s.gap &&
      !samples.some(
        (t) => t.step && t.run === s.run && t.step.seq > step.seq && t.step.check === step.check,
      ) &&
      tools.some((t) => t.run === s.run && t.seq > step.seq && !checked.includes(t))
    )
      s.gap = 'missing-check';
  }
  if (!job?.run && !job?.goal) {
    const children = store.db
      .prepare(
        `
      SELECT id,json_extract(data,'$.memory.checkpointId') AS ref FROM records
      WHERE kind='subagent-task' AND owner=? AND json_extract(data,'$.projectId')=? AND json_extract(data,'$.sessionId')=?
      AND json_extract(data,'$.status') IN ('verified','merged') AND json_extract(data,'$.memory.checkpointId') IS NOT NULL
      ORDER BY rowid DESC LIMIT 2
    `,
      )
      .all(owner, project, sessionId) as { id: string; ref: string }[];
    for (const child of children) {
      const source: MemoryEvidenceSource = {
        kind: 'child',
        sessionId,
        ref: child.ref,
        taskId: child.id,
        quote: '',
        sha256: '',
      };
      try {
        const raw = readHistoryEvidence(store, owner, project, source);
        if (!raw || raw.trim().length < 8) continue;
        const start = raw.length - raw.trimStart().length;
        const quote = raw.slice(start, start + 600).trimEnd();
        samples.push({
          source: {
            ...source,
            sha256: memoryContentSha(raw),
            quote,
            range: { start, end: start + quote.length },
          },
        });
      } catch {
        /* An invalid checkpoint gives no independent evidence. */
      }
    }
  }
  return samples;
}

// Independent reviewers also see possible counterexamples outside the chosen
// ranges. Only genuine messages readable under the original memory policy can
// appear here. These are veto material, never evidence of a new rule.
export function counterexamples(
  store: Store,
  owner: string,
  project: string,
  samples: HistorySample[],
) {
  const output: { session: string; message: number; offset: number; text: string }[] = [];
  for (const id of new Set(
    samples.filter((s) => s.source.role === 'user').map((s) => s.source.sessionId),
  )) {
    const seen = samples.filter((s) => s.source.sessionId === id && s.source.role === 'user');
    const first = Math.min(...seen.map((s) => s.sequence ?? 0));
    const messages = store.db
      .prepare(
        `
      SELECT json_extract(m.value,'$.id') AS id, CAST(m.key AS INTEGER) AS sequence
      FROM records r, json_each(r.data,'$.messages') m
      WHERE r.kind='session' AND r.owner=? AND r.id=? AND json_extract(r.data,'$.projectId')=?
        AND json_extract(m.value,'$.role')='user' AND coalesce(json_extract(m.value,'$.steering.applied'),1)=1
        AND CAST(m.key AS INTEGER)>=? ORDER BY sequence DESC LIMIT 48
    `,
      )
      .all(owner, id, project, first) as { id: string; sequence: number }[];
    for (const m of messages) {
      const cited = seen.filter((s) => s.source.ref === m.id);
      if (cited.length && !cited[0].truncated) continue;
      const raw = readHistoryEvidence(store, owner, project, {
        kind: 'message',
        role: 'user',
        ref: m.id,
        sessionId: id,
        quote: '',
        sha256: '',
      });
      if (!raw) continue;
      let next = raw.length;
      for (const pos of offsets(raw).reverse()) {
        if (
          pos >= next ||
          cited.some(
            (s) =>
              s.source.range!.start <= pos && s.source.range!.end >= Math.min(pos + 48, raw.length),
          )
        )
          continue;
        next = Math.max(0, pos - 90);
        output.push({
          session: id,
          message: m.sequence,
          offset: next,
          text: raw.slice(next, pos + 150),
        });
        if (output.length === 12) return output;
      }
    }
  }
  return output;
}
