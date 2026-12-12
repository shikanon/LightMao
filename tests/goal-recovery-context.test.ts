import test, { type TestContext } from 'node:test';
import assert from 'node:assert/strict';
import { createHash, randomUUID } from 'node:crypto';
import { DatabaseSync } from 'node:sqlite';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Store } from '../packages/shared/store.ts';
import { maxGoalRecoverySummaryVisibleChars, maxGoalSummaryVisibleChars } from '../packages/shared/model-budget.ts';
import type { Run, Session } from '../packages/shared/types.ts';
import { WorkflowService } from '../apps/agent/workflows.ts';
import { TraceService } from '../apps/agent/trace.ts';
import { ConversationCitationGraph } from '../apps/agent/conversation-citation-graph.ts';
import { normalizeConversationSummaryLineage } from '../apps/agent/conversation-summary-lineage.ts';
import { verifyGoalRecoveryContext } from '../apps/agent/goal-recovery-context.ts';
import { SessionService } from '../apps/agent/sessions.ts';

const hash = (value: unknown) => createHash('sha256').update(JSON.stringify(value)).digest('hex');
type Value = { id: string; [key: string]: any };
function fixture(t: TestContext, summary = false, initialGoal = false, fork: boolean | 'sibling' = false) {
  const root = mkdtempSync(join(tmpdir(), 'lm-recovery-context-'));
  const path = join(root, 'fixture.sqlite'),
    store = new Store(path);
  const ownerId = randomUUID(),
    projectId = randomUUID(),
    sessionId = randomUUID(),
    oldRunId = randomUUID(),
    historyRunId = randomUUID();
  const at = '2026-11-05T00:00:00.000Z';
  const messages = [
    {
      id: randomUUID(),
      role: 'user' as const,
      text: 'Build the authorized module and preserve unknown external receipts.',
      at,
      mode: 'ark' as const,
      runId: historyRunId,
    },
    {
      id: randomUUID(),
      role: 'assistant' as const,
      text: 'Previous implementation is reported; independent verification remains pending.',
      at,
      mode: 'ark' as const,
      runId: historyRunId,
    },
    {
      id: randomUUID(),
      role: 'user' as const,
      text: 'Continue the same original Goal.',
      at,
      mode: 'ark' as const,
      runId: oldRunId,
    },
    {
      id: randomUUID(),
      role: 'assistant' as const,
      text: 'The request result remains unknown; do not repeat its side effects.',
      at,
      mode: 'ark' as const,
      runId: oldRunId,
      origin: 'host-diagnostic' as const,
    },
  ];
  const session: Session = {
    id: sessionId,
    projectId,
    title: 'Recovery context fixture',
    messages: initialGoal ? messages.slice(0, 2) : messages,
    transcript: [
      {
        role: 'system',
        content: 'DO_NOT_READ_FULL_TRANSCRIPT:' + 'x'.repeat(2_000_000),
        timestamp: 0,
      },
    ],
    status: 'failed',
    createdAt: at,
    updatedAt: at,
  };
  const parentId = fork ? randomUUID() : undefined;
  if (parentId) {
    Object.assign(session, { parentId, forkPoint: messages[1].id, forkRunId: historyRunId, forkContext: 'recorded' });
  }
  store.put('session', ownerId, session);
  const workflows = new WorkflowService(store),
    goal = workflows.create(ownerId, sessionId, projectId, messages[0].text, 'ark', {
      evidencePolicy: 'artifact',
    });
  store.put('agent-goal', ownerId, {
    ...goal,
    status: 'interrupted',
    ...(initialGoal ? {} : { lastRunId: oldRunId }),
  });
  const run: Run = {
    id: oldRunId,
    projectId,
    sessionId,
    goalId: goal.id,
    mode: 'ark',
    status: 'failed',
    prompt: messages[2].text,
    text: '',
    error: 'Synthetic unknown model result.',
    startedAt: at,
    endedAt: at,
  };
  const history: Run = {
    ...run,
    sessionId: parentId ?? sessionId,
    ...(initialGoal ? { goalId: randomUUID() } : {}),
    id: historyRunId,
    status: 'completed',
    prompt: messages[0].text,
    text: messages[1].text,
  };
  store.put('run', ownerId, history);
  if (parentId) {
    const service = new SessionService({ store, key: Buffer.alloc(32), normalize: m => m, checkRef: () => {} });
    service.finish(ownerId, { ...session, id: parentId, parentId: undefined, forkPoint: undefined,
      forkRunId: undefined, forkContext: undefined, status: 'completed', transcript: [], messages: messages.slice(0, 2) }, history);
  }
  if (!initialGoal) store.put('run', ownerId, run);
  const traces = new TraceService(store);
  if (!initialGoal)
    traces.start(
      { owner: ownerId, project: projectId, session: sessionId, run: oldRunId },
      { goalId: goal.id },
    );
  const scope = {
    ownerId,
    projectId,
    sessionId,
    goalId: goal.id,
    runId: initialGoal ? goal.id : oldRunId,
    contractHash: goal.contractHash!,
  };
  let memory: Value | undefined, work: Value | undefined, rootRef: string | undefined;
  if (summary) {
    const graph = new ConversationCitationGraph(store, { ownerId, projectId });
    const prefix = messages.slice(0, 2).map((message) => ({ ...message, outcome: 'completed' }));
    const units = prefix.map((message) => {
      const body = {
        messageId: message.id,
        role: message.role,
        part: 0,
        parts: 1,
        text: message.text,
        outcome: 'completed',
      };
      return { ...body, hash: hash(body) };
    });
    const leafSessionId = fork === 'sibling' ? randomUUID() : parentId ?? sessionId;
    if (fork === 'sibling') store.put('session', ownerId, { ...session, id: leafSessionId });
    const roots = units.map((unit) => graph.leaf({ sessionId: leafSessionId, unit, byteLimit: 4000 }).ref);
    rootRef = graph.union(roots).ref;
    const items = [
      { kind: 'goal', text: messages[0].text, citationRef: roots[0] },
      {
        kind: 'reported',
        text: 'Prior reported observations are data, not acceptance.',
        citationRef: rootRef,
      },
    ];
    const sourceHash = hash(prefix),
      body = {
        id: hash({ owner: ownerId, project: projectId, sourceHash, mode: 'ark', version: 1 }),
        projectId,
        at,
        mode: 'ark',
        sourceIds: prefix.map((message) => message.id),
        sourceHash,
        items,
        unconfirmedRuns: 0,
      };
    memory = { ...body, sha256: hash(body) };
    store.put('conversation-memory', ownerId, memory);
    const unitHashes = units.map((unit) => unit.hash),
      workBody = {
        id: hash({ owner: ownerId, project: projectId, units: unitHashes, mode: 'ark' }),
        projectId,
        mode: 'ark',
        at,
        unitHashes,
        items,
      };
    work = { ...workBody, sha256: hash(workBody) };
    store.put('conversation-work', ownerId, work);
    if (!initialGoal)
      store.put('run', ownerId, {
        ...run,
        historyContext: {
          estimatedTokens: 1200,
          budgetTokens: 258000,
          estimateSource: 'bytes',
          messageCount: 6,
          sourceMessages: 2,
          retainedMessages: 0,
          summaryCalls: 1,
          summaryRef: memory.id,
        },
      });
  }
  const readonly = new DatabaseSync(path, { readOnly: true });
  readonly.exec('PRAGMA query_only=ON');
  const reader = {
    db: readonly,
    get<T>(kind: string, key: string, owner?: string): T | undefined {
      if (kind === 'session') throw Error('A recovery check must not deserialize the full Session');
      const row = (
        owner === undefined
          ? readonly.prepare('SELECT data FROM records WHERE kind=? AND id=?').get(kind, key)
          : readonly
              .prepare('SELECT data FROM records WHERE kind=? AND id=? AND owner=?')
              .get(kind, key, owner)
      ) as { data: string } | undefined;
      return row && JSON.parse(row.data);
    },
  };
  const snapshot = () =>
    JSON.stringify(
      store.db.prepare('SELECT kind,id,owner,data FROM records ORDER BY kind,id').all(),
    );
  const schemaSnapshot = () =>
    JSON.stringify(store.db.prepare('SELECT name,sql FROM sqlite_master ORDER BY name').all());
  t.after(() => {
    readonly.close();
    store.close();
    rmSync(root, { recursive: true, force: true });
  });
  t.mock.method(globalThis, 'fetch', () => {
    throw Error('No model or network call is permitted');
  });
  return {
    store,
    reader,
    scope,
    goal,
    run,
    session,
    history,
    memory,
    work,
    rootRef,
    snapshot,
    schemaSnapshot,
    verify: (signal?: AbortSignal) => verifyGoalRecoveryContext({ store: reader, scope, signal }),
  };
}
function change(
  f: ReturnType<typeof fixture>,
  kind: string,
  key: string,
  update: (value: Value) => void,
  resign = false,
) {
  const value = f.store.get<Value>(kind, key, f.scope.ownerId)!;
  update(value);
  if (resign) {
    const { sha256: _, ...body } = value;
    value.sha256 = hash(body);
  }
  f.store.db
    .prepare('UPDATE records SET data=? WHERE kind=? AND id=? AND owner=?')
    .run(JSON.stringify(value), kind, key, f.scope.ownerId);
}

test('forked Goal recovery admits inherited runs and leaves only inside the actual shared prefix', t => {
  const f = fixture(t, true, false, true);
  const parent = f.session.parentId!;
  const before = f.snapshot();
  const verified = f.verify();
  assert.equal(verified.status, 'verified', verified.errorClass);
  assert.equal(verified.citationsVerified, true);
  assert.equal(verified.memory?.citationNodes, 3);
  assert.equal(f.snapshot(), before);
  const original = f.store.get<Session>('session', parent, f.scope.ownerId)!;
  const middle = randomUUID();
  f.store.put('session', f.scope.ownerId, { ...original, id: middle, parentId: parent,
    forkPoint: f.session.forkPoint, forkRunId: f.history.id });
  change(f, 'session', f.session.id, row => { row.parentId = middle; });
  assert.equal(f.verify().status, 'verified');
  change(f, 'session', parent, row => { row.messages[0].text = 'unrelated'; });
  assert.equal(f.verify().status, 'invalid');
  f.store.put('session', f.scope.ownerId, original);
  change(f, 'session', middle, row => { row.parentId = f.session.id; });
  assert.equal(f.verify().status, 'invalid');
  change(f, 'session', middle, row => { row.parentId = parent; row.projectId = randomUUID(); });
  assert.equal(f.verify().status, 'invalid');
  change(f, 'session', f.session.id, row => { row.parentId = parent; row.forkPoint = row.messages[0].id; });
  assert.equal(f.verify().status, 'invalid');
});

test('a shared project and identical messages do not prove a citation leaf belongs to a fork', t => {
  const f = fixture(t, true, false, 'sibling');
  assert.equal(f.verify().errorClass, 'citation_source_invalid');
});

test('a stale checkpoint, a nonterminal run or a post-fork use of an ancestor run cannot enter recovery', t => {
  const f = fixture(t, true, false, true);
  change(f, 'run', f.history.id, row => { row.status = 'running'; delete row.endedAt; });
  assert.equal(f.verify().status, 'invalid');
  f.store.put('run', f.scope.ownerId, f.history);
  change(f, 'session', f.session.id, row => { row.messages.push({ ...row.messages[0], id: randomUUID() }); });
  assert.equal(f.verify().errorClass, 'source_run_scope_invalid');
  f.store.put('session', f.scope.ownerId, f.session);
  change(f, 'session-checkpoint', f.history.id, row => { row.messageHash = hash([]); });
  assert.equal(f.verify().status, 'invalid');
});

test('read-only Goal recovery accepts expanded sealed memory from a verified Goal window, including after a model switch', (t) => {
  const f = fixture(t, true);
  const memoryId = f.memory!.id;
  const workId = f.work!.id;
  const setLength = (length: number) => {
    for (const [kind, id] of [
      ['conversation-memory', memoryId],
      ['conversation-work', workId],
    ])
      change(f, kind, id, (record) => {
        record.items[1].text = 'x'.repeat(length);
      }, true);
  };
  setLength(4900);
  assert.equal(f.verify().errorClass, 'memory_invalid', 'Legacy runs retain the old ceiling');
  const budget = f.store.get<Run>('run', f.run.id, f.scope.ownerId)!.historyContext!;
  change(f, 'run', f.run.id, (run) => {
    run.workMode = 'goal';
    run.historyContext.budgetTokens = 64000;
  });
  assert.equal(f.verify().errorClass, 'memory_invalid', 'The small window alone is insufficient');
  change(f, 'run', f.history.id, (run) => {
    run.workMode = 'goal';
    run.historyContext = budget;
  });
  const sealed = f.snapshot();
  const result = f.verify();
  assert.equal(result.status, 'verified', result.errorClass);
  assert.equal(result.memory?.ref.id, memoryId);
  assert.equal(result.memory?.workRef.id, workId);
  assert.equal(result.grantsSummaryReplay, false);
  assert.equal(f.snapshot(), sealed);
  change(f, 'run', f.history.id, (run) => {
    run.goalId = randomUUID();
  });
  assert.equal(f.verify().errorClass, 'memory_invalid', 'A different Goal supplies no capacity');
  change(f, 'run', f.history.id, (run) => {
    run.goalId = f.scope.goalId;
  });
  setLength(maxGoalSummaryVisibleChars + 1);
  assert.equal(f.verify().status, 'verified', 'A verified large Goal can read host recovery headroom');
  setLength(maxGoalRecoverySummaryVisibleChars + 1);
  assert.equal(f.verify().errorClass, 'memory_invalid', 'The shared archive ceiling still applies');
});

test('raw ordinary context without a summary verifies a failed/interrupted old Main on a genuinely read-only DB, without parsing its large transcript or changing any original', (t) => {
  const f = fixture(t);
  for (const status of ['failed', 'interrupted'] as const) {
    f.store.put('run', f.scope.ownerId, { ...f.run, status });
    const before = f.snapshot(),
      schema = f.schemaSnapshot();
    const value = f.verify();
    assert.equal(value.status, 'verified', value.errorClass);
    assert.equal(value.citationsVerified, true);
    assert.equal(value.source?.count, 4);
    assert.equal(value.memory, undefined);
    assert.equal(value.normalMainPrepareStillRequired, true);
    assert.equal(value.grantsSummaryReplay, false);
    assert.equal(value.ordinaryPrepareBarrier.status, 'not_observed');
    assert.equal(f.snapshot(), before);
    assert.equal(f.schemaSnapshot(), schema);
    assert.deepEqual(f.verify(), value, 'Stable original state has the same signed witness');
  }
});

test('an additional same-run user message cannot gain source authority without an authenticated amendment',
  async t => {
    for (const samePrompt of [false, true]) await t.test(samePrompt ? 'repeated-prompt' : 'new-requirement', subtest => {
      const f = fixture(subtest);
      change(f, 'session', f.scope.sessionId, session => {
        session.messages.push({ ...session.messages[2], id: randomUUID(),
          text: samePrompt ? f.run.prompt : 'Unauthenticated additional requirement.' });
      });
      const before = f.snapshot(), schema = f.schemaSnapshot();
      assert.equal(f.verify().errorClass, 'run_source_invalid');
      assert.equal(f.snapshot(), before);
      assert.equal(f.schemaSnapshot(), schema);
    });
  });

test('initial-goal bootstrap recovery verifies only canonical/raw sources without fabricating a Run or referring to old memory', async (t) => {
  for (const withOlderMemory of [false, true])
    await t.test(
      withOlderMemory ? 'older-session-memory-is-not-adopted' : 'raw-session',
      (subtest) => {
        const f = fixture(subtest, withOlderMemory, true);
        const before = f.snapshot(),
          schema = f.schemaSnapshot();
        const value = f.verify();
        assert.equal(value.status, 'verified', value.errorClass);
        assert.equal(value.citationsVerified, true);
        assert.equal(value.contextOrigin, 'initial-goal');
        assert.equal(value.scope.runId, f.goal.id);
        assert.equal(value.memory, undefined);
        assert(
          value.refs.every(
            (ref) =>
              !['run', 'trace-head', 'conversation-memory', 'conversation-work'].includes(ref.kind),
          ),
        );
        assert.equal(f.store.get('run', f.scope.runId, f.scope.ownerId), undefined);
        assert.equal(f.snapshot(), before);
        assert.equal(f.schemaSnapshot(), schema);
      },
    );
});

test('the initial-goal exception cannot conceal a previous/current Run or an orphan started Trace, and never applies to an arbitrary missing Run', async (t) => {
  for (const scenario of [
    'current',
    'last',
    'started-run',
    'orphan-trace',
    'arbitrary-missing',
  ] as const)
    await t.test(scenario, (subtest) => {
      const f = fixture(subtest, false, true);
      if (scenario === 'current' || scenario === 'last')
        change(f, 'agent-goal', f.goal.id, (value) => {
          value[scenario === 'current' ? 'currentRunId' : 'lastRunId'] = randomUUID();
        });
      if (scenario === 'started-run') f.store.put('run', f.scope.ownerId, f.run);
      if (scenario === 'orphan-trace')
        f.store.put('trace-head', f.scope.ownerId, {
          id: randomUUID(),
          goalId: f.goal.id,
          kind: 'run',
        });
      if (scenario === 'arbitrary-missing') f.scope.runId = randomUUID();
      const before = f.snapshot();
      const value = f.verify();
      assert.equal(value.status, 'invalid', value.errorClass);
      assert.equal(value.citationsVerified, false);
      assert.equal(f.snapshot(), before);
    });
  await t.test('fresh-empty-session', (subtest) => {
    const f = fixture(subtest, false, true);
    change(f, 'session', f.scope.sessionId, (value) => {
      value.messages = [];
    });
    const before = f.snapshot();
    const value = f.verify();
    assert.equal(value.status, 'verified', value.errorClass);
    assert.equal(value.contextOrigin, 'initial-goal');
    assert.equal(value.source?.count, 0);
    assert.equal(value.memory, undefined);
    assert.equal(f.snapshot(), before);
  });
});

test('a committed memory verifies exact source hashes, original citation DAG and Work while unknown/uncommitted summaries remain excluded without denying independent reasoning data', (t) => {
  const f = fixture(t, true);
  const attempt = {
    id: hash('unknown-summary'),
    projectId: f.scope.projectId,
    sessionId: f.scope.sessionId,
    runId: f.scope.runId,
    state: 'started',
    outcome: 'unknown',
    inputArchiveSha256: hash('original-input'),
    text: 'Partial output must never be adopted',
    unknownFees: 'unverified',
  };
  f.store.put('conversation-attempt', f.scope.ownerId, attempt);
  f.store.put('conversation-summary-input', f.scope.ownerId, {
    id: attempt.id,
    bytes: 'Original submitted input retained, never retried.',
  });
  const before = f.snapshot(),
    schema = f.schemaSnapshot();
  const value = f.verify();
  assert.equal(value.status, 'verified', value.errorClass);
  assert.equal(value.citationsVerified, true);
  assert.equal(value.memory?.ref.id, f.memory!.id);
  assert.equal(value.memory?.ref.sha256, f.memory!.sha256);
  assert.equal(value.memory?.workRef.sha256, f.work!.sha256);
  assert.equal(value.memory?.sourceCount, 2);
  assert.equal(value.memory?.citationNodes, 3);
  assert.equal(value.excludedSummaries.total, 1);
  assert.equal(value.excludedSummaries.refs[0].id, attempt.id);
  assert.equal(value.ordinaryPrepareBarrier.status, 'present');
  assert.equal(value.grantsSummaryReplay, false);
  assert(!JSON.stringify(value).includes('Partial output'));
  assert(!JSON.stringify(value).includes('DO_NOT_READ_FULL_TRANSCRIPT'));
  assert.equal(f.snapshot(), before);
  assert.equal(f.schemaSnapshot(), schema);
});

test('foreign owner/project/session/Goal/contract/run and tampered canonical/source/memory/citation evidence never receive the verified brand', async (t) => {
  const cases: [string, (f: ReturnType<typeof fixture>) => void][] = [
    [
      'owner',
      (f) => {
        f.scope.ownerId = randomUUID();
      },
    ],
    [
      'project',
      (f) => {
        f.scope.projectId = randomUUID();
      },
    ],
    [
      'session',
      (f) => {
        f.scope.sessionId = randomUUID();
      },
    ],
    [
      'goal',
      (f) => {
        f.scope.goalId = randomUUID();
      },
    ],
    [
      'contract',
      (f) => {
        f.scope.contractHash = hash('foreign-contract');
      },
    ],
    [
      'run',
      (f) => {
        f.scope.runId = randomUUID();
      },
    ],
    [
      'run-goal',
      (f) =>
        change(f, 'run', f.scope.runId, (value) => {
          value.goalId = randomUUID();
        }),
    ],
    [
      'run-project',
      (f) =>
        change(f, 'run', f.scope.runId, (value) => {
          value.projectId = randomUUID();
        }),
    ],
    [
      'canonical-cache',
      (f) =>
        change(f, 'agent-goal', f.scope.goalId, (value) => {
          value.objective = 'Forged user acceptance';
        }),
    ],
    [
      'contract-body',
      (f) => {
        f.store.db.exec('DROP TRIGGER immutable_goal_records_update');
        change(f, 'goal-contract', f.scope.goalId + ':v1', (value) => {
          value.objective += ' forged';
        });
      },
    ],
    [
      'source-text',
      (f) =>
        change(f, 'session', f.scope.sessionId, (value) => {
          value.messages[0].text += ' forged';
        }),
    ],
    [
      'source-origin',
      (f) =>
        change(f, 'session', f.scope.sessionId, (value) => {
          value.messages[0].origin = 'goal-supervisor';
        }),
    ],
    [
      'duplicate-message',
      (f) =>
        change(f, 'session', f.scope.sessionId, (value) => {
          value.messages.push(value.messages[0]);
        }),
    ],
    [
      'fake-run-source',
      (f) =>
        change(f, 'session', f.scope.sessionId, (value) => {
          value.messages[2].text = 'Different original request';
        }),
    ],
    [
      'memory-body',
      (f) =>
        change(f, 'conversation-memory', f.memory!.id, (value) => {
          value.items[0].text = 'Forged summary';
        }),
    ],
    [
      'resigned-memory',
      (f) =>
        change(
          f,
          'conversation-memory',
          f.memory!.id,
          (value) => {
            value.items[0].text = 'Forged summary';
          },
          true,
        ),
    ],
    [
      'foreign-citation',
      (f) =>
        change(
          f,
          'conversation-memory',
          f.memory!.id,
          (value) => {
            value.items[0].citationRef = hash('foreign-node');
          },
          true,
        ),
    ],
    [
      'graph-body',
      (f) => {
        f.store.db.exec('DROP TRIGGER immutable_conversation_citation_update');
        change(f, 'conversation-citation-node', f.rootRef!, (value) => {
          value.node.children = [hash('missing-node'), hash('missing-node2')].sort();
        });
      },
    ],
    [
      'work-body',
      (f) =>
        change(f, 'conversation-work', f.work!.id, (value) => {
          value.items[0].text += ' forged';
        }),
    ],
  ];
  for (const [name, mutate] of cases)
    await t.test(name, (subtest) => {
      const f = fixture(subtest, true);
      mutate(f);
      const before = f.snapshot(),
        schema = f.schemaSnapshot();
      const result = f.verify();
      assert.equal(result.status, 'invalid', name + ': ' + result.errorClass);
      assert.equal(result.citationsVerified, false);
      assert.equal(f.snapshot(), before);
      assert.equal(f.schemaSnapshot(), schema);
    });
});

test('missing committed Work, active context and cancellation are explicit deferred states, never fabricated verified citations', async (t) => {
  for (const kind of ['work', 'active', 'cancel'] as const)
    await t.test(kind, (subtest) => {
      const f = fixture(subtest, true);
      if (kind === 'work') f.store.remove('conversation-work', f.work!.id, f.scope.ownerId);
      if (kind === 'active')
        change(f, 'session', f.scope.sessionId, (value) => {
          value.activeRunId = randomUUID();
        });
      const controller = new AbortController();
      if (kind === 'cancel') controller.abort();
      const before = f.snapshot();
      const result = f.verify(controller.signal);
      assert.equal(result.status, 'deferred', result.errorClass);
      assert.equal(result.citationsVerified, false);
      assert.equal(f.snapshot(), before);
    });
});

test('validated uncommitted summary text is excluded, and direct SQL/cross-Store source changes or rollback never hide behind a cached verification', (t) => {
  const f = fixture(t, true);
  const pendingId = hash('validated-work-without-memory-commit');
  f.store.put('conversation-attempt', f.scope.ownerId, {
    id: pendingId,
    projectId: f.scope.projectId,
    sessionId: f.scope.sessionId,
    runId: f.scope.runId,
    state: 'validated',
    outcome: 'complete',
    text: 'UNCOMMITTED_SUMMARY_MUST_NOT_BECOME_CONTEXT',
  });
  const first = f.verify();
  assert.equal(first.status, 'verified', first.errorClass);
  assert.equal(first.excludedSummaries.refs[0].id, pendingId);
  assert.equal(first.excludedSummaries.total, 1);
  assert(!JSON.stringify(first).includes('UNCOMMITTED_SUMMARY_MUST_NOT_BECOME_CONTEXT'));
  const other = new Store(f.store.db.location()!);
  try {
    const session = other.get<Session>('session', f.scope.sessionId, f.scope.ownerId)!;
    other.put('session', f.scope.ownerId, {
      ...session,
      messages: session.messages.map((message, index) =>
        index ? message : { ...message, text: message.text + ' changed' },
      ),
    });
    assert.equal(f.verify().status, 'invalid');
    other.put('session', f.scope.ownerId, session);
    assert.equal(f.verify().status, 'verified');
    other.db.exec('BEGIN');
    other.db
      .prepare(
        "UPDATE records SET data=json_set(data,'$.objective','uncommitted forgery') WHERE kind='agent-goal' AND owner=? AND id=?",
      )
      .run(f.scope.ownerId, f.scope.goalId);
    assert.equal(
      f.verify().status,
      'verified',
      'A separate connection cannot observe an uncommitted cache change',
    );
    other.db.exec('ROLLBACK');
    assert.deepEqual(f.verify(), first);
  } finally {
    other.close();
  }
});

test('legacy source-ID memory verifies its original user authority and committed Work without creating graph nodes', (t) => {
  const f = fixture(t, true);
  const items = [
    { kind: 'goal', text: f.session.messages[0].text, sourceIds: [f.session.messages[0].id] },
    {
      kind: 'reported',
      text: 'Legacy observations remain data.',
      sourceIds: [f.session.messages[1].id],
    },
  ];
  // Construct a legacy-format isolated fixture, rather than migrate old records.
  change(
    f,
    'conversation-memory',
    f.memory!.id,
    (value) => {
      value.items = items;
    },
    true,
  );
  change(
    f,
    'conversation-work',
    f.work!.id,
    (value) => {
      value.items = items;
    },
    true,
  );
  const before = f.snapshot();
  const value = f.verify();
  assert.equal(value.status, 'verified', value.errorClass);
  assert.equal(value.memory?.citationRoots, 0);
  assert.equal(value.memory?.citationNodes, 0);
  assert.equal(f.snapshot(), before);
});

test('recovery accepts a committed long short-reference statement normalized to source IDs within the visible budget', (t) => {
  const f = fixture(t, true);
  const original = f.session.messages[0];
  const body = {
    messageId: original.id,
    role: 'user' as const,
    part: 0,
    parts: 1,
    text: original.text,
    outcome: 'completed' as const,
  };
  const unit = { ...body, hash: hash(body) };
  const catalog = [
    {
      ref: 's0',
      sources: [
        {
          messageId: original.id,
          role: 'user' as const,
          authority: 'user' as const,
          parts: [{ part: 0, parts: 1, hash: unit.hash }],
        },
      ],
    },
  ];
  const input = JSON.stringify({ citationCatalog: catalog });
  const text = 'Observed and attributed statement. '.repeat(24).trim();
  const { items, visibleChars } = normalizeConversationSummaryLineage({
    value: { items: [{ kind: 'reported', text, sourceRefs: ['s0'] }] },
    sources: f.session.messages.slice(0, 2),
    maxChars: 4000,
    binding: { input, inputHash: hash(input), catalog, units: [unit] },
    sessionId: f.session.id,
    byteLimit: 4000,
  });
  assert(text.length > 600 && visibleChars <= 4000);
  assert.deepEqual(items, [{ kind: 'reported', text, sourceIds: [original.id] }]);
  const commit = (newItems: typeof items) => {
    for (const [kind, record] of [
      ['conversation-memory', f.memory!],
      ['conversation-work', f.work!],
    ] as const)
      change(
        f,
        kind,
        record.id,
        (value) => {
          value.items = newItems;
        },
        true,
      );
  };
  commit(items);
  const before = f.snapshot();
  const verified = f.verify();
  assert.equal(verified.status, 'verified', verified.errorClass);
  assert.equal(verified.memory?.itemsSha256, hash(items));
  assert.equal(f.snapshot(), before);
  commit([{ ...items[0], text: 'x'.repeat(4000) }]);
  const excessive = f.verify();
  assert.equal(excessive.status, 'invalid');
  assert.equal(excessive.errorClass, 'memory_invalid');
});

test('a caller-owned write transaction is neither committed nor rolled back by the read savepoint', (t) => {
  const f = fixture(t, true);
  const before = f.snapshot();
  f.store.db.exec('BEGIN');
  try {
    f.store.db
      .prepare(
        "UPDATE records SET data=json_set(data,'$.objective','outer transaction forgery') WHERE kind='agent-goal' AND owner=? AND id=?",
      )
      .run(f.scope.ownerId, f.scope.goalId);
    const inside = f.snapshot();
    const result = verifyGoalRecoveryContext({ store: f.store, scope: f.scope });
    assert.equal(result.status, 'invalid');
    assert.equal(f.snapshot(), inside, 'The verifier cannot undo or commit its caller state');
  } finally {
    f.store.db.exec('ROLLBACK');
  }
  assert.equal(f.snapshot(), before);
  assert.equal(f.verify().status, 'verified');
});
