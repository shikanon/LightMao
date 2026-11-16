import test, { type TestContext } from 'node:test';
import assert from 'node:assert/strict';
import { createHash, randomUUID } from 'node:crypto';
import { DatabaseSync } from 'node:sqlite';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Store } from '../packages/shared/store.ts';
import type { AgentGoal, Run, Session } from '../packages/shared/types.ts';
import { WorkflowService } from '../apps/agent/workflows.ts';
import { TraceService } from '../apps/agent/trace.ts';
import { ConversationCitationGraph } from '../apps/agent/conversation-citation-graph.ts';
import {
  GoalFailureRecoveryJournal,
  attestGoalRecoveryHostSnapshot,
  failureRecoveryProjection,
} from '../apps/agent/goal-failure-recovery.ts';
import { verifyGoalRecoveryContext } from '../apps/agent/goal-recovery-context.ts';
import { goalFailureFromRecoveryCheck } from '../apps/agent/goal-recovery-host.ts';
import {
  GOAL_RECOVERY_CONTEXT_ENVELOPE_KIND,
  readActiveGoalRecoveryContext,
  sealGoalRecoveryContext,
} from '../apps/agent/goal-recovery-active-context.ts';

const hash = (value: unknown) => createHash('sha256').update(JSON.stringify(value)).digest('hex');
type Value = { id: string; [key: string]: any };
function fixture(
  t: TestContext,
  options: {
    memory?: boolean;
    unknownSummary?: boolean;
    initial?: boolean;
    refs?: string[];
    largeArchives?: number;
  } = {},
) {
  const root = mkdtempSync(join(tmpdir(), 'lm-active-recovery-')),
    path = join(root, 'isolated.sqlite');
  const store = new Store(path),
    ownerId = randomUUID(),
    projectId = randomUUID(),
    sessionId = randomUUID();
  const oldRunId = randomUUID(),
    historyRunId = randomUUID(),
    currentRunId = randomUUID();
  let clock = Date.parse('2026-11-05T00:00:00.000Z');
  const at = new Date(clock).toISOString();
  const workflows = new WorkflowService(store, () => clock);
  const goal = workflows.create(
    ownerId,
    sessionId,
    projectId,
    'Preserve the authorized Goal and all unknown receipts.',
    'ark',
    { evidencePolicy: 'artifact' },
  );
  const oldRun: Run = {
    id: oldRunId,
    goalId: goal.id,
    projectId,
    sessionId,
    mode: 'ark',
    workMode: 'goal',
    status: 'failed',
    prompt: 'Continue authorized work.',
    text: '',
    error: 'ECONNRESET synthetic upstream',
    startedAt: at,
    endedAt: at,
  };
  const originalMessages: Session['messages'] = options.initial
    ? []
    : [
        { id: randomUUID(), role: 'user', text: oldRun.prompt, mode: 'ark', at, runId: oldRunId },
        {
          id: randomUUID(),
          role: 'assistant',
          text: 'The original result remains unknown.',
          mode: 'ark',
          at,
          runId: oldRunId,
          origin: 'host-diagnostic',
        },
      ];
  if (options.memory) {
    const history: Run = {
      ...oldRun,
      id: historyRunId,
      status: 'completed',
      prompt: goal.objective,
      text: 'Previously reported observations require current verification.',
    };
    store.put('run', ownerId, history);
    originalMessages.unshift(
      {
        id: randomUUID(),
        role: 'user',
        text: history.prompt,
        mode: 'ark',
        at,
        runId: historyRunId,
      },
      {
        id: randomUUID(),
        role: 'assistant',
        text: history.text,
        mode: 'ark',
        at,
        runId: historyRunId,
      },
    );
  }
  const session: Session = {
    id: sessionId,
    projectId,
    title: 'Private active-context fixture',
    messages: originalMessages,
    transcript: [
      {
        role: 'system',
        content: 'PRIVATE_TRANSCRIPT_MUST_NOT_BE_READ:' + 'x'.repeat(2_000_000),
        timestamp: 0,
      },
    ],
    status: 'failed',
    createdAt: at,
    updatedAt: at,
  };
  store.put('session', ownerId, session);
  if (!options.initial) store.put('run', ownerId, oldRun);
  const traces = new TraceService(store);
  if (!options.initial) {
    traces.start(
      { owner: ownerId, project: projectId, session: sessionId, run: oldRunId },
      { goalId: goal.id },
    );
    traces.append(ownerId, oldRunId, {
      kind: 'run.finished',
      name: 'Original native failure',
      spanId: oldRunId,
      status: 'failed',
    });
  }
  store.put('agent-goal', ownerId, {
    ...goal,
    status: 'interrupted',
    ...(options.initial ? {} : { lastRunId: oldRunId }),
  });
  const scope = {
    ownerId,
    projectId,
    sessionId,
    goalId: goal.id,
    runId: options.initial ? goal.id : oldRunId,
    contractHash: goal.contractHash!,
  };
  let memory: Value | undefined, work: Value | undefined, citationRef: string | undefined;
  if (options.memory) {
    const graph = new ConversationCitationGraph(store, { ownerId, projectId });
    const prefix = originalMessages
      .slice(0, 2)
      .map((message) => ({ ...message, outcome: 'completed' }));
    const units = prefix.map((message) => {
      const body = {
        messageId: message.id,
        role: message.role,
        part: 0,
        parts: 1,
        text: message.text,
        outcome: message.outcome,
      };
      return { ...body, hash: hash(body) };
    });
    const refs = units.map((unit) => graph.leaf({ sessionId, unit, byteLimit: 4000 }).ref);
    citationRef = graph.union(refs).ref;
    const items = [
      { kind: 'goal', text: originalMessages[0].text, citationRef: refs[0] },
      { kind: 'reported', text: 'Earlier observations remain unverified data.', citationRef },
    ];
    const sourceHash = hash(prefix),
      body = {
        id: hash({ owner: ownerId, project: projectId, sourceHash, mode: 'ark', version: 1 }),
        projectId,
        mode: 'ark',
        sourceIds: prefix.map((message) => message.id),
        sourceHash,
        items,
        unconfirmedRuns: 0,
        at,
      };
    memory = { ...body, sha256: hash(body) };
    store.put('conversation-memory', ownerId, memory);
    const unitHashes = units.map((unit) => unit.hash),
      workBody = {
        id: hash({ owner: ownerId, project: projectId, units: unitHashes, mode: 'ark' }),
        projectId,
        mode: 'ark',
        unitHashes,
        items,
        at,
      };
    work = { ...workBody, sha256: hash(workBody) };
    store.put('conversation-work', ownerId, work);
  }
  const attemptId = hash('original unknown summary');
  if (options.unknownSummary) {
    store.put('conversation-attempt', ownerId, {
      id: attemptId,
      projectId,
      sessionId,
      runId: oldRunId,
      state: 'started',
      outcome: 'unknown',
      inputArchiveSha256: hash('original input'),
      responseArchiveSha256: hash('partial response'),
    });
    store.put('conversation-summary-input', ownerId, {
      id: attemptId,
      text: 'PRIVATE_ORIGINAL_UNKNOWN_REQUEST',
      sha256: hash('original input'),
    });
    store.put('conversation-summary-response', ownerId, {
      id: attemptId,
      text: 'UNCOMMITTED_UNKNOWN_MEMORY_MUST_NOT_APPEAR',
      outcome: 'unknown',
      sha256: hash('partial response'),
    });
  }
  for (let n = 0; n < (options.largeArchives || 0); n++) {
    const key = hash(['large-unadopted-summary', n]);
    store.put('conversation-attempt', ownerId, {
      id: key,
      projectId,
      sessionId,
      runId: oldRunId,
      state: 'started',
      outcome: 'unknown',
      inputArchiveSha256: hash(['input', n]),
      responseArchiveSha256: hash(['response', n]),
    });
    store.put('conversation-summary-input', ownerId, {
      id: key,
      text: 'UNADOPTED_ARCHIVE_BODY:' + 'x'.repeat(2 * 1024 * 1024),
    });
    store.put('conversation-summary-response', ownerId, {
      id: key,
      text: 'UNADOPTED_ARCHIVE_BODY:' + 'y'.repeat(1024 * 1024),
    });
  }
  const archiveReads = { attempted: 0 };
  const guardArchiveReads = (db: DatabaseSync) => {
    const prepare = db.prepare.bind(db);
    t.mock.method(db, 'prepare', (sql: string) => {
      const statement = prepare(sql);
      return new Proxy(statement, {
        get(target, property) {
          const member = Reflect.get(target, property, target);
          if (typeof member !== 'function') return member;
          return (...args: unknown[]) => {
            if (
              ['get', 'all', 'iterate'].includes(String(property)) &&
              (/conversation-(?:summary|recomposition)-(?:input|response)/.test(sql) ||
                args.some(
                  (arg) =>
                    typeof arg === 'string' &&
                    /^conversation-(?:summary|recomposition)-(?:input|response)$/.test(arg),
                ))
            ) {
              archiveReads.attempted++;
              throw Error('An unadopted archive body must never be read');
            }
            return Reflect.apply(member, target, args);
          };
        },
      });
    });
  };
  if (options.largeArchives) guardArchiveReads(store.db);
  const originalRows = () =>
    store.db.prepare('SELECT kind,id,owner,data FROM records ORDER BY kind,id').all();
  const beforeSeal = options.largeArchives ? [] : originalRows();
  const journal = new GoalFailureRecoveryJournal(store, () => clock);
  const stopped = store.get<AgentGoal>('agent-goal', goal.id, ownerId)!;
  const incident = journal.enqueue(ownerId, stopped, scope.runId, { kind: 'network' });
  clock += 1001;
  const claim = journal.claim(ownerId, stopped, incident.id);
  const sealed = sealGoalRecoveryContext({ store, scope });
  assert.equal(sealed.verification.status, 'verified', sealed.verification.errorClass);
  assert.ok(sealed.ref);
  const snapshot = attestGoalRecoveryHostSnapshot({
    version: 1,
    goalId: goal.id,
    projectId,
    sessionId,
    contractHash: goal.contractHash!,
    sourceRunId: scope.runId,
    observedAt: new Date(clock).toISOString(),
    sourceVersion: hash('current source'),
    environmentVersion: hash('current host'),
    connectivity: 'available',
    permissions: 'authorized',
    canonicalVerified: true,
    citationsVerified: true,
    quarantines: [],
    observationRefs: options.refs || [sealed.ref],
  });
  const activated = journal.reconcile(ownerId, stopped, claim.state.claimId!, snapshot, 0).record;
  const currentRun: Run = {
    id: currentRunId,
    goalId: goal.id,
    projectId,
    sessionId,
    mode: 'ark',
    workMode: 'goal',
    status: 'running',
    prompt: 'New independent inference after the original failure.',
    text: '',
    startedAt: new Date(clock).toISOString(),
  };
  store.put('run', ownerId, currentRun);
  store.put('agent-goal', ownerId, {
    ...stopped,
    status: 'active',
    currentRunId,
    revision: stopped.revision + 1,
  });
  store.put('session', ownerId, {
    ...session,
    activeRunId: currentRunId,
    status: 'running',
    messages: [
      ...originalMessages,
      {
        id: randomUUID(),
        role: 'user',
        text: currentRun.prompt,
        mode: 'ark',
        at: currentRun.startedAt,
        runId: currentRunId,
      },
    ],
  });
  traces.start(
    { owner: ownerId, project: projectId, session: sessionId, run: currentRunId },
    { goalId: goal.id },
  );
  const readonly = new DatabaseSync(path, { readOnly: true });
  readonly.exec('PRAGMA query_only=ON');
  if (options.largeArchives) guardArchiveReads(readonly);
  const reader: Pick<Store, 'db' | 'get'> = {
    db: readonly,
    get<T>(kind: string, key: string, owner?: string): T | undefined {
      assert.notEqual(kind, 'session', 'must not deserialize the full raw Session');
      const row = readonly
        .prepare('SELECT data FROM records WHERE kind=? AND id=? AND owner=?')
        .get(kind, key, owner!) as { data: string } | undefined;
      return row && JSON.parse(row.data);
    },
  };
  const currentScope = { ...scope, runId: currentRunId };
  const recovery = () =>
    failureRecoveryProjection(
      journal.read(ownerId, store.get<AgentGoal>('agent-goal', goal.id, ownerId)!),
      store.get<{ revision: number }>('agent-plan', sessionId, ownerId)?.revision || 0,
    )!;
  const check = () =>
    readActiveGoalRecoveryContext({ store: reader, scope: currentScope, recovery: recovery() });
  t.mock.method(globalThis, 'fetch', () => {
    throw Error('No provider or network request is permitted');
  });
  t.after(() => {
    readonly.close();
    store.close();
    rmSync(root, { recursive: true, force: true });
  });
  return {
    store,
    reader,
    root,
    path,
    scope,
    currentScope,
    goal,
    stopped,
    currentRun,
    oldRun,
    session,
    originalMessages,
    beforeSeal,
    traces,
    journal,
    activated,
    sealed,
    check,
    recovery,
    originalRows,
    memory,
    work,
    citationRef,
    attemptId,
    archiveReads,
  };
}
function change(
  f: ReturnType<typeof fixture>,
  kind: string,
  key: string,
  update: (value: Value) => void,
) {
  const value = f.store.get<Value>(kind, key, f.scope.ownerId)!;
  update(value);
  f.store.db
    .prepare('UPDATE records SET data=? WHERE kind=? AND id=? AND owner=?')
    .run(JSON.stringify(value), kind, key, f.scope.ownerId);
}
function invalid(fn: () => unknown, classification?: string) {
  assert.throws(
    fn,
    (error: Error & { code?: string; submission?: string; classification?: string }) => {
      assert.equal(error.code, 'GOAL_RECOVERY_CONTEXT_INVALID');
      assert.equal(error.submission, 'not_started');
      if (classification) assert.equal(error.classification, classification);
      return true;
    },
  );
}

test('real stopped-context seal survives a genuinely read-only active Main check; original rows are unchanged and verification has no envelope id', (t) => {
  const f = fixture(t),
    before = JSON.stringify(f.originalRows());
  const schema = JSON.stringify(
    f.store.db.prepare('SELECT name,sql FROM sqlite_master ORDER BY name').all(),
  );
  const result = f.check();
  assert.deepEqual(result, f.sealed.verification);
  assert.equal('id' in result, false);
  const { sha256, ...body } = result;
  assert.equal(hash(body), sha256);
  assert.equal(
    verifyGoalRecoveryContext({ store: f.reader, scope: f.scope }).errorClass,
    'context_in_use',
  );
  assert.equal(JSON.stringify(f.originalRows()), before);
  assert.equal(
    JSON.stringify(f.store.db.prepare('SELECT name,sql FROM sqlite_master ORDER BY name').all()),
    schema,
  );
  for (const row of f.beforeSeal) {
    if (row.kind === 'agent-goal' || row.kind === 'session') continue;
    assert.deepEqual(
      f.store.db
        .prepare('SELECT kind,id,owner,data FROM records WHERE kind=? AND id=?')
        .get(row.kind, row.id),
      row,
    );
  }
});

test('verified committed Memory/Work/citation refs remain valid while unknown summaries are excluded and never adopted', (t) => {
  const f = fixture(t, { memory: true, unknownSummary: true }),
    before = JSON.stringify(f.originalRows());
  const result = f.check();
  assert.equal(result.memory?.ref.id, f.memory!.id);
  assert.ok(result.memory!.citationNodes > 0);
  assert.equal(result.ordinaryPrepareBarrier.status, 'present');
  assert.equal(result.excludedSummaries.refs[0].id, f.attemptId);
  assert.equal(result.grantsSummaryReplay, false);
  assert.equal(result.grantsAcceptance, false);
  assert.doesNotMatch(
    JSON.stringify(result),
    /UNCOMMITTED_UNKNOWN_MEMORY|PRIVATE_ORIGINAL_UNKNOWN_REQUEST|PRIVATE_TRANSCRIPT/,
  );
  assert.equal(JSON.stringify(f.originalRows()), before);
});

test('initial Goal proof binds its original empty source and then the genuine first Main, without fabricating an old Run', (t) => {
  const f = fixture(t, { initial: true });
  const result = f.check();
  assert.equal(result.contextOrigin, 'initial-goal');
  assert.equal(result.scope.runId, f.goal.id);
  assert.equal(result.source?.count, 0);
  assert.equal(f.store.get('run', f.goal.id, f.scope.ownerId), undefined);
});

test('old Trace append extension is allowed and original sealed events remain immutable', (t) => {
  const f = fixture(t);
  f.traces.append(f.scope.ownerId, f.scope.runId, {
    kind: 'goal.recovery.observed',
    name: 'Later host observation',
    spanId: f.scope.runId,
  });
  assert.equal(f.check().status, 'verified');
  assert.throws(
    () => f.store.db.prepare("UPDATE records SET data=data WHERE kind='trace-event'").run(),
    /immutable trace event/,
  );
});

test('only the current Main may append after the complete sealed visible prefix', (t) => {
  const f = fixture(t);
  change(f, 'session', f.scope.sessionId, (session) =>
    session.messages.push({
      id: randomUUID(),
      role: 'assistant',
      mode: 'ark',
      at: new Date().toISOString(),
      runId: f.currentRun.id,
      text: 'New Main tool observations are still data.',
    }),
  );
  assert.equal(f.check().status, 'verified');
});

for (const [name, mutate] of [
  [
    'old prefix text',
    (s: Value) => {
      s.messages[0].text += ' altered';
    },
  ],
  [
    'old prefix id',
    (s: Value) => {
      s.messages[0].id = randomUUID();
    },
  ],
  [
    'old prefix order',
    (s: Value) => {
      [s.messages[0], s.messages[1]] = [s.messages[1], s.messages[0]];
    },
  ],
  [
    'old prefix removal',
    (s: Value) => {
      s.messages.splice(0, 1);
    },
  ],
  [
    'foreign suffix',
    (s: Value) => {
      s.messages.at(-1).runId = 'foreign-run';
    },
  ],
  [
    'untagged suffix',
    (s: Value) => {
      delete s.messages.at(-1).runId;
    },
  ],
  [
    'duplicate id',
    (s: Value) => {
      s.messages.at(-1).id = s.messages[0].id;
    },
  ],
  [
    'current input text',
    (s: Value) => {
      s.messages.at(-1).text = 'forged prompt';
    },
  ],
  [
    'sample suffix',
    (s: Value) => {
      s.messages.at(-1).sample = true;
    },
  ],
  [
    'active session scope',
    (s: Value) => {
      s.activeRunId = 'another-main';
    },
  ],
] as const)
  test('rejects ' + name + ' without changing any row', (t) => {
    const f = fixture(t);
    change(f, 'session', f.scope.sessionId, mutate);
    const before = JSON.stringify(f.originalRows());
    invalid(f.check);
    assert.equal(JSON.stringify(f.originalRows()), before);
  });

for (const [name, mutate] of [
  [
    'objective',
    (g: Value) => {
      g.objective += ' unauthorized';
    },
  ],
  [
    'constraint',
    (g: Value) => {
      g.userConstraints = [{ text: 'new unsealed constraint', at: new Date().toISOString() }];
    },
  ],
  [
    'reference selection',
    (g: Value) => {
      g.referenceIds = ['new-reference'];
    },
  ],
  [
    'acceptance anchor',
    (g: Value) => {
      g.acceptanceAnchors = [{ text: 'new unauthorized anchor' }];
    },
  ],
  [
    'provider',
    (g: Value) => {
      g.provider = 'demo';
    },
  ],
  [
    'user pause',
    (g: Value) => {
      g.status = 'paused';
    },
  ],
  [
    'current run pointer',
    (g: Value) => {
      g.currentRunId = 'foreign';
    },
  ],
] as const)
  test('rejects canonical/authority drift: ' + name, (t) => {
    const f = fixture(t);
    change(f, 'agent-goal', f.goal.id, mutate);
    invalid(f.check);
  });

for (const [name, mutate] of [
  [
    'foreign Goal',
    (r: Value) => {
      r.goalId = 'foreign-goal';
    },
  ],
  [
    'foreign project',
    (r: Value) => {
      r.projectId = 'foreign-project';
    },
  ],
  [
    'foreign session',
    (r: Value) => {
      r.sessionId = 'foreign-session';
    },
  ],
  [
    'terminal run',
    (r: Value) => {
      r.status = 'failed';
      r.endedAt = r.startedAt;
    },
  ],
  [
    'child run mode',
    (r: Value) => {
      r.workMode = 'chat';
    },
  ],
] as const)
  test('rejects current Run mismatch: ' + name, (t) => {
    const f = fixture(t);
    change(f, 'run', f.currentRun.id, mutate);
    invalid(f.check, 'current_run_source_invalid');
  });

test('rejects a fabricated projection or stale event, even when status and citationsVerified are self asserted', (t) => {
  const f = fixture(t);
  invalid(
    () =>
      readActiveGoalRecoveryContext({
        store: f.reader,
        scope: f.currentScope,
        recovery: { ...f.recovery(), eventId: hash('forged event') },
      }),
    'activation_invalid',
  );
  const stale = f.recovery();
  const goal = f.store.get<AgentGoal>('agent-goal', f.goal.id, f.scope.ownerId)!;
  f.journal.append(f.scope.ownerId, goal, 'cancelled', {
    ...f.activated.state,
    status: 'cancelled',
  });
  invalid(
    () =>
      readActiveGoalRecoveryContext({ store: f.reader, scope: f.currentScope, recovery: stale }),
    'activation_invalid',
  );
});

test('an activated host snapshot cannot use an unsealed bare verification digest or omit the envelope', (t) => {
  const f = fixture(t, { refs: [hash('unsealed verification')] });
  invalid(f.check, 'envelope_reference_invalid');
});

test('duplicate envelope refs and foreign owner/Goal/current-run scope are rejected', (t) => {
  const f = fixture(t);
  for (const field of [
    'ownerId',
    'projectId',
    'sessionId',
    'goalId',
    'runId',
    'contractHash',
  ] as const) {
    const scope = {
      ...f.currentScope,
      [field]: field === 'contractHash' ? hash('foreign contract') : randomUUID(),
    };
    invalid(() =>
      readActiveGoalRecoveryContext({ store: f.reader, scope, recovery: f.recovery() }),
    );
  }
  const goal = f.store.get<AgentGoal>('agent-goal', f.goal.id, f.scope.ownerId)!;
  f.journal.append(
    f.scope.ownerId,
    goal,
    'activated',
    {
      ...f.activated.state,
      snapshotHash: hash({
        ...f.activated.observation!,
        observationRefs: [f.sealed.ref!, f.sealed.ref!],
      }),
    },
    { ...f.activated.observation!, observationRefs: [f.sealed.ref!, f.sealed.ref!] },
  );
  invalid(f.check, 'envelope_reference_invalid');
});

for (const name of ['old Run', 'Memory', 'Work', 'citation node'] as const)
  test('detects immutable original drift: ' + name, (t) => {
    const f = fixture(t, { memory: true, unknownSummary: true });
    const [kind, key] =
      name === 'old Run'
        ? ['run', f.oldRun.id]
        : name === 'Memory'
          ? ['conversation-memory', f.memory!.id]
          : name === 'Work'
            ? ['conversation-work', f.work!.id]
            : ['conversation-citation-node', f.citationRef!];
    if (kind === 'conversation-citation-node')
      f.store.db.exec('DROP TRIGGER immutable_conversation_citation_update');
    change(f, kind, key, (value) => {
      value.syntheticCorruption = true;
    });
    invalid(f.check, 'original_reference_changed');
  });

for (const field of [
  'state',
  'outcome',
  'inputArchiveSha256',
  'responseArchiveSha256',
  'runId',
  'projectId',
  'sessionId',
] as const)
  test('unknown summary metadata drift remains a strict barrier: ' + field, (t) => {
    const f = fixture(t, { unknownSummary: true });
    change(f, 'conversation-attempt', f.attemptId, (value) => {
      value[field] = field.endsWith('Sha256')
        ? hash('changed archive reference')
        : field === 'state'
          ? 'failed'
          : field === 'outcome'
            ? 'complete'
            : randomUUID();
    });
    invalid(f.check, 'summary_metadata_changed');
  });

test('unadopted raw summary text never supplies authority; its native metadata remains isolated and no body is exposed', (t) => {
  const f = fixture(t, { unknownSummary: true });
  change(f, 'conversation-summary-response', f.attemptId, (value) => {
    value.text = 'UNADOPTED_RAW_TEXT_IS_NEVER_CONTEXT';
  });
  const result = f.check();
  assert.equal(result.status, 'verified');
  assert.equal(result.ordinaryPrepareBarrier.status, 'present');
  assert.equal(result.grantsSummaryReplay, false);
  assert.doesNotMatch(JSON.stringify(result), /UNADOPTED_RAW_TEXT_IS_NEVER_CONTEXT/);
});

test(
  '72MiB of unadopted summary archives never enter seal/active SQL reads or its bounded envelope; adopted citations still verify',
  { timeout: 15000 },
  (t) => {
    const f = fixture(t, { memory: true, largeArchives: 24 });
    // This independent fixture-size measurement is outside the helper. Its
    // guarded application queries never SELECT any of these archive kinds.
    const bytes = f.store.db
      .prepare(
        "SELECT SUM(length(data)) AS bytes FROM records WHERE owner=? AND kind LIKE 'conversation-summary-%'",
      )
      .get(f.scope.ownerId)!.bytes as number;
    assert(bytes >= 72 * 1024 * 1024);
    assert.equal(
      f.archiveReads.attempted,
      0,
      'Sealing must not fetch unknown input/response bodies',
    );
    const result = f.check();
    assert.equal(result.status, 'verified');
    assert.equal(result.excludedSummaries.total, 24);
    assert.equal(result.ordinaryPrepareBarrier.status, 'present');
    assert.equal(result.memory?.ref.id, f.memory!.id);
    assert.equal(
      f.archiveReads.attempted,
      0,
      'Active verification must not fetch unknown input/response bodies',
    );
    const envelope = f.store.get<Value>(
      GOAL_RECOVERY_CONTEXT_ENVELOPE_KIND,
      f.sealed.ref!.split(':')[1],
      f.scope.ownerId,
    )!;
    assert(Buffer.byteLength(JSON.stringify(envelope)) < 50000);
    assert(
      envelope.originalRefs.every(
        (ref: { kind: string }) =>
          !/conversation-(?:summary|recomposition)-(?:input|response)/.test(ref.kind),
      ),
    );
  },
);

test('a coherent rewrite of the entire old Trace chain still fails its sealed prefix witness', (t) => {
  const f = fixture(t);
  f.store.db.exec('DROP TRIGGER immutable_trace_event_update');
  const rows = f.store.db
    .prepare(
      "SELECT id,data FROM records WHERE kind='trace-event' AND json_extract(data,'$.traceId')=? ORDER BY json_extract(data,'$.sequence')",
    )
    .all(f.scope.runId) as { id: string; data: string }[];
  let previousHash = '';
  for (const row of rows) {
    const { hash: _, ...body } = JSON.parse(row.data);
    body.previousHash = previousHash;
    body.name += ' rewritten';
    previousHash = hash(body);
    f.store.db
      .prepare("UPDATE records SET data=? WHERE kind='trace-event' AND id=?")
      .run(JSON.stringify({ ...body, hash: previousHash }), row.id);
  }
  change(f, 'trace-head', f.scope.runId, (head) => {
    head.lastHash = previousHash;
  });
  invalid(f.check, 'run_trace_prefix_changed');
});

test('mutable Trace head cannot claim an extension without corresponding immutable events', (t) => {
  const f = fixture(t);
  change(f, 'trace-head', f.scope.runId, (head) => {
    head.sequence++;
    head.lastHash = hash('invented append');
  });
  invalid(f.check, 'run_trace_head_invalid');
});

test('envelope is insert-only, same-source reseal is idempotent across Store reopen, and no failed seal writes', (t) => {
  const f = fixture(t),
    key = f.sealed.ref!.split(':')[1];
  assert.throws(
    () =>
      f.store.db
        .prepare('UPDATE records SET data=data WHERE kind=? AND id=?')
        .run(GOAL_RECOVERY_CONTEXT_ENVELOPE_KIND, key),
    /immutable goal recovery context envelope/,
  );
  assert.throws(
    () => f.store.remove(GOAL_RECOVERY_CONTEXT_ENVELOPE_KIND, key, f.scope.ownerId),
    /immutable goal recovery context envelope/,
  );
  // The active verifier remains usable through a separate reopened Store connection.
  const reopened = new Store(f.path);
  try {
    assert.deepEqual(
      readActiveGoalRecoveryContext({
        store: reopened,
        scope: f.currentScope,
        recovery: f.recovery(),
      }),
      f.sealed.verification,
    );
  } finally {
    reopened.close();
  }
  // Reconstitute the pre-activation fixture in this disposable DB. The same
  // original proof must keep its content identity across independent writers.
  const activeGoal = f.store.get<AgentGoal>('agent-goal', f.goal.id, f.scope.ownerId)!;
  const activeSession = f.store.get<Session>('session', f.scope.sessionId, f.scope.ownerId)!;
  f.store.put('agent-goal', f.scope.ownerId, f.stopped);
  f.store.put('session', f.scope.ownerId, f.session);
  const writer = new Store(f.path);
  try {
    const resealed = sealGoalRecoveryContext({ store: writer, scope: f.scope });
    assert.equal(resealed.ref, f.sealed.ref);
    assert.deepEqual(resealed.verification, f.sealed.verification);
    assert.equal(f.store.list(GOAL_RECOVERY_CONTEXT_ENVELOPE_KIND, f.scope.ownerId).length, 1);
  } finally {
    writer.close();
    f.store.put('agent-goal', f.scope.ownerId, activeGoal);
    f.store.put('session', f.scope.ownerId, activeSession);
  }
  const before = JSON.stringify(f.originalRows());
  const rejected = sealGoalRecoveryContext({ store: f.store, scope: f.scope });
  assert.equal(rejected.verification.status, 'deferred');
  assert.equal(rejected.verification.errorClass, 'context_in_use');
  assert.equal(rejected.ref, undefined);
  assert.equal(JSON.stringify(f.originalRows()), before);
});

test('tampered envelope cannot grant active-context acceptance', (t) => {
  const f = fixture(t),
    key = f.sealed.ref!.split(':')[1];
  f.store.db.exec('DROP TRIGGER immutable_goal_recovery_context_envelope_update');
  change(f, GOAL_RECOVERY_CONTEXT_ENVELOPE_KIND, key, (envelope) => {
    envelope.verification.grantsAcceptance = true;
  });
  invalid(f.check, 'envelope_invalid');
});

test('tampered activation journal fails closed through the actual pure journal reader', (t) => {
  const f = fixture(t),
    recovery = f.recovery();
  f.store.db.exec('DROP TRIGGER immutable_goal_failure_recovery_update');
  change(f, 'goal-failure-recovery', f.activated.id, (event) => {
    event.observation.citationsVerified = false;
  });
  invalid(
    () => readActiveGoalRecoveryContext({ store: f.reader, scope: f.currentScope, recovery }),
    'context_witness_invalid',
  );
});

test('an envelope insert remains inside the callers rollback and cannot leave a partial proof', (t) => {
  const f = fixture(t),
    original = f.sealed.ref!.split(':')[1];
  const activeGoal = f.store.get<AgentGoal>('agent-goal', f.goal.id, f.scope.ownerId)!;
  f.store.db.exec('BEGIN IMMEDIATE');
  try {
    // A distinct inactive source snapshot creates a distinct envelope only in
    // this transaction; rollback restores the original live-shaped fixture.
    f.store.put('agent-goal', f.scope.ownerId, { ...f.stopped, revision: f.stopped.revision + 10 });
    f.store.put('session', f.scope.ownerId, f.session);
    const result = sealGoalRecoveryContext({ store: f.store, scope: f.scope });
    assert.equal(result.verification.status, 'verified');
    assert.notEqual(result.ref, f.sealed.ref);
    assert.equal(f.store.list(GOAL_RECOVERY_CONTEXT_ENVELOPE_KIND, f.scope.ownerId).length, 2);
  } finally {
    f.store.db.exec('ROLLBACK');
  }
  assert.deepEqual(f.store.get<AgentGoal>('agent-goal', f.goal.id, f.scope.ownerId), activeGoal);
  assert.equal(
    f.store.list<Value>(GOAL_RECOVERY_CONTEXT_ENVELOPE_KIND, f.scope.ownerId)[0].id,
    original,
  );
  assert.equal(f.store.list(GOAL_RECOVERY_CONTEXT_ENVELOPE_KIND, f.scope.ownerId).length, 1);
  assert.equal(f.check().status, 'verified');
});

test('read abort defers without inventing corruption and preserves records and transaction state', (t) => {
  const f = fixture(t),
    before = JSON.stringify(f.originalRows()),
    controller = new AbortController();
  controller.abort();
  assert.throws(
    () =>
      readActiveGoalRecoveryContext({
        store: f.reader,
        scope: f.currentScope,
        recovery: f.recovery(),
        signal: controller.signal,
      }),
    (error: any) => {
      assert.equal(error.code, 'GOAL_RECOVERY_CONTEXT_DEFERRED');
      assert.equal(error.classification, 'cancelled');
      assert.equal(goalFailureFromRecoveryCheck(error).kind, 'local_context');
      return true;
    },
  );
  assert.equal(JSON.stringify(f.originalRows()), before);
  f.store.db.exec('BEGIN');
  try {
    assert.equal(f.check().status, 'verified');
  } finally {
    f.store.db.exec('ROLLBACK');
  }
});

test('seal cancellation before and during its snapshot leaves no envelope or hard hold', (t) => {
  const f = fixture(t);
  f.store.put('agent-goal', f.scope.ownerId, f.stopped);
  f.store.put('session', f.scope.ownerId, f.session);
  const before = f.store.db
    .prepare('SELECT kind,id,owner,data FROM records ORDER BY kind,id')
    .all();
  for (const duringSnapshot of [false, true]) {
    const controller = new AbortController();
    if (!duringSnapshot) controller.abort(new DOMException('deadline expired', 'TimeoutError'));
    let savepointOpened = false;
    const db = new Proxy(f.store.db, {
      get(target, key) {
        const value = Reflect.get(target, key);
        if (key === 'exec')
          return (sql: string) => {
            const result = target.exec(sql);
            if (sql.startsWith('SAVEPOINT goal_active_context_')) {
              savepointOpened = true;
              controller.abort();
            }
            return result;
          };
        return typeof value === 'function' ? value.bind(target) : value;
      },
    });
    assert.throws(
      () =>
        sealGoalRecoveryContext({
          store: { db, get: f.store.get.bind(f.store) },
          scope: f.scope,
          signal: controller.signal,
        }),
      (error: any) => {
        assert.equal(error.code, 'GOAL_RECOVERY_CONTEXT_DEFERRED');
        assert.equal(goalFailureFromRecoveryCheck(error).kind, 'local_context');
        return true;
      },
    );
    assert.equal(savepointOpened, duringSnapshot);
    assert.equal(f.store.db.isTransaction, false);
    assert.deepEqual(
      f.store.db.prepare('SELECT kind,id,owner,data FROM records ORDER BY kind,id').all(),
      before,
    );
  }
  assert.equal(
    sealGoalRecoveryContext({ store: f.store, scope: f.scope }).verification.status,
    'verified',
  );
});
