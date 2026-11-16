import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { test } from 'node:test';
import {
  subagentDispositionInputSchema,
  type SubagentDispositionRead,
} from '../packages/shared/subagent-disposition.ts';
import { subagentDispositionAttemptId } from '../apps/agent/subagent-disposition.ts';
import {
  dispositionWorkRequestPayload,
  selectSubagentDispositionWork,
  type SubagentDispositionWorkCandidate,
  type SubagentDispositionWorkInput,
  type SubagentDispositionWorkRequestState,
  type SubagentDispositionWorkScope,
} from '../apps/agent/subagent-disposition-work.ts';
import { durableGoalSection } from '../apps/agent/request-context.ts';

const hash = (value: string) => createHash('sha256').update(value).digest('hex');
function freeze<T>(value: T): T {
  if (value && typeof value === 'object') {
    Object.freeze(value);
    for (const child of Object.values(value)) freeze(child);
  }
  return value;
}
function fixture() {
  const scope: SubagentDispositionWorkScope = {
    ownerId: 'owner',
    projectId: 'project',
    sessionId: 'session',
    runId: 'main-run',
    goalId: 'original-goal',
    contractHash: hash('original-contract'),
    mainSourceSha256: hash('current-main'),
  };
  const text = '@@ -1 +1 @@\n-const identity = "旧角色";\n+const identity = "原角色";';
  const page = {
    path: 'src/renderer.js',
    view: 'diff' as const,
    ref: hash('page-ref'),
    sha256: hash(text),
    offset: 0,
    end: text.length,
    totalChars: text.length,
    nextOffset: null,
    textSha256: hash(text),
    contentStatus: 'text' as const,
    text,
  };
  const projection = {
    taskId: 'original-source-task',
    key: hash('host-intake-key'),
    taskStatus: 'reported' as const,
    privateSha256: hash('immutable-private-source'),
    manifestRef: hash('complete-manifest'),
    totalFiles: 2,
    files: [],
    omittedFiles: 2,
    page,
  };
  const intake = {
    version: 'subagent-intake-v1',
    currentMainSha256: scope.mainSourceSha256,
    tasks: [projection],
    omittedTasks: 0,
  };
  const candidate: SubagentDispositionWorkCandidate = {
    scope: { ...scope },
    taskId: projection.taskId,
    taskSha256: hash('complete-stored-task'),
    privateSourceSha256: projection.privateSha256,
    status: 'reported',
    hostEligible: true,
    sourceOnlyObserved: true,
    active: false,
    locked: false,
    intakeText: JSON.stringify(intake),
    intakeKey: projection.key,
    intakePage: { view: page.view, contentStatus: page.contentStatus, text },
    expectedLatestDispositionReceiptRef: null,
  };
  const { runId: _run, mainSourceSha256: _main, ...ledgerScope } = scope;
  const read: SubagentDispositionRead = {
    attemptId: subagentDispositionAttemptId(ledgerScope, {
      taskId: candidate.taskId,
      taskSha256: candidate.taskSha256,
      privateSourceSha256: candidate.privateSourceSha256,
    }),
    head: null,
    receipt: null,
    closed: false,
    coverage: 'source-delivery-decision-only',
    cloudArtifacts: 'not-assessed',
    runtimeAcceptance: 'not-assessed',
    grantsAcceptance: false,
    grantsPermissions: false,
  };
  const selectedAttemptKeys = new Set<string>();
  const input: SubagentDispositionWorkInput = {
    scope,
    candidates: [candidate],
    dispositions: [read],
    selectedAttemptKeys,
  };
  return { scope, page, projection, intake, candidate, read, selectedAttemptKeys, input };
}
const decisions = ['integrate_requested', 'rework', 'defer', 'reject'] as const;
function tool(name: string) {
  return {
    type: 'function',
    function: {
      name,
      description: 'Host authorized tool',
      parameters: {
        type: 'object',
        properties: {
          taskId: { type: 'string' },
          decision: { type: 'string', enum: [...decisions] },
          reason: { type: 'string' },
          missingEvidence: { type: 'array', items: { type: 'string' } },
        },
        required: ['taskId', 'decision', 'reason'],
      },
    },
  };
}
function wireFixture() {
  const f = fixture();
  const selected = selectSubagentDispositionWork(f.input);
  assert(selected);
  const contract = {
    goalId: f.scope.goalId,
    contractHash: f.scope.contractHash,
    objective: '按原参考制作游戏，并通过真实试玩和视觉验收',
    userConstraints: [
      { id: 'original-constraint', text: '保留原角色身份和场景', sourceMessageId: 'original-user' },
    ],
  };
  const payload = {
    model: 'ark-model',
    stream: true,
    messages: [
      { role: 'system', content: durableGoalSection(contract) + '\n' + f.candidate.intakeText },
      { role: 'user', content: '继续原Goal及全部约束' },
    ],
    tools: [tool('edit_file'), tool('record_subagent_disposition'), tool('get_subagent_result')],
    tool_choice: 'auto',
    max_tokens: 128000,
    reasoning_effort: 'high',
    thinking: { type: 'enabled', budget_tokens: 4096 },
    parallel_tool_calls: true,
    temperature: 0.4,
    stream_options: { include_usage: true },
    retryBudget: { remaining: 3, used: 2 },
    goalBudget: { rounds: 648, totalTokens: 1234567 },
  };
  const state: SubagentDispositionWorkRequestState = {
    selected,
    scope: f.scope,
    conversationMode: 'goal',
    needsPlanRefresh: false,
    selectedAttemptKeys: f.selectedAttemptKeys,
  };
  return { ...f, selected, contract, payload, state };
}

test('host-selected source work is pure, snapshots its identity, and does not mark an attempt or change Goal state', () => {
  const f = fixture(),
    before = structuredClone(f.input);
  const selected = selectSubagentDispositionWork(f.input);
  assert(selected);
  assert.equal(selected.candidate.taskId, f.candidate.taskId);
  assert.equal(selected.attemptId, f.read.attemptId);
  assert.equal(selected.grantsAcceptance, false);
  assert.equal(selected.grantsPermissions, false);
  assert.equal(f.selectedAttemptKeys.size, 0);
  assert.deepEqual(f.input, before);
  assert.equal(Object.isFrozen(f.candidate), false);
  assert.throws(() => {
    selected.candidate.intakePage.text = 'changed';
  }, TypeError);
  f.candidate.intakePage.text = 'later host observation';
  assert.notEqual(selected.candidate.intakePage.text, f.candidate.intakePage.text);
});

test('a missing/ambiguous read is unknown; without new host evidence an existing defer or integrate prevents forcing', () => {
  const f = fixture();
  assert.equal(selectSubagentDispositionWork({ ...f.input, dispositions: [] }), undefined);
  assert.equal(
    selectSubagentDispositionWork({ ...f.input, dispositions: [f.read, f.read] }),
    undefined,
  );
  for (const decision of decisions) {
    // The unit's trust boundary is the host's verified read. Every nonempty
    // projection without a host reassessment is rejected regardless of decision.
    const read = {
      ...f.read,
      head: { receiptRef: hash(decision) },
      receipt: { input: { decision } },
      closed: ['reject', 'rework'].includes(decision),
    } as SubagentDispositionRead;
    assert.equal(
      selectSubagentDispositionWork({ ...f.input, dispositions: [read] }),
      undefined,
      decision,
    );
  }
  for (const patch of [
    { head: undefined },
    { receipt: undefined },
    { closed: true },
    { grantsAcceptance: true },
    { coverage: 'unknown' },
  ])
    assert.equal(
      selectSubagentDispositionWork({
        ...f.input,
        dispositions: [{ ...f.read, ...patch } as SubagentDispositionRead],
      }),
      undefined,
    );
  f.candidate.expectedLatestDispositionReceiptRef = hash('existing-receipt');
  assert.equal(selectSubagentDispositionWork(f.input), undefined);
});

test('foreign/stale Task, private source, Main scope and unobserved or active/locked source roles fail closed', () => {
  for (const patch of [
    { taskId: 'different-task' },
    { taskSha256: hash('changed-full-task') },
    { privateSourceSha256: hash('changed-private') },
    { intakeKey: hash('different-intake') },
    { hostEligible: false },
    { sourceOnlyObserved: false },
    { active: true },
    { locked: true },
    { active: undefined },
    { locked: undefined },
    { expectedLatestDispositionReceiptRef: undefined },
    ...['queued', 'running', 'cancelled', 'stale', 'interrupted', 'unknown'].map((status) => ({
      status,
    })),
  ]) {
    const f = fixture();
    assert.equal(
      selectSubagentDispositionWork({
        ...f.input,
        candidates: [{ ...f.candidate, ...patch } as SubagentDispositionWorkCandidate],
      }),
      undefined,
      JSON.stringify(patch),
    );
  }
  for (const key of Object.keys(fixture().scope) as (keyof SubagentDispositionWorkScope)[]) {
    const f = fixture(),
      changed = {
        ...f.scope,
        [key]: ['contractHash', 'mainSourceSha256'].includes(key)
          ? hash('foreign-' + key)
          : 'foreign-' + key,
      };
    assert.equal(selectSubagentDispositionWork({ ...f.input, scope: changed }), undefined, key);
  }
});

test('only the exact intake task with verified nonempty diff/after text is selectable; archive metadata alone is insufficient', () => {
  for (const modify of [
    (f: ReturnType<typeof fixture>) => {
      delete (f.projection as { page?: unknown }).page;
    },
    (f: ReturnType<typeof fixture>) => {
      f.intake.tasks.push(f.projection);
    },
    (f: ReturnType<typeof fixture>) => {
      f.page.contentStatus = 'binary' as 'text';
    },
    (f: ReturnType<typeof fixture>) => {
      f.page.view = 'manifest' as 'diff';
    },
    (f: ReturnType<typeof fixture>) => {
      f.page.textSha256 = hash('not-the-delivered-text');
    },
    (f: ReturnType<typeof fixture>) => {
      f.page.end--;
    },
    (f: ReturnType<typeof fixture>) => {
      f.intake.currentMainSha256 = hash('old-main');
    },
  ]) {
    const f = fixture();
    modify(f);
    f.candidate.intakeText = JSON.stringify(f.intake);
    assert.equal(selectSubagentDispositionWork(f.input), undefined);
  }
  const blank = fixture();
  blank.candidate.intakePage.text = ' \n';
  assert.equal(selectSubagentDispositionWork(blank.input), undefined);
  const after = fixture();
  after.page.view = 'after' as 'diff';
  after.candidate.intakePage.view = 'after';
  after.candidate.intakeText = JSON.stringify(after.intake);
  assert(selectSubagentDispositionWork(after.input));
  const broken = fixture();
  broken.candidate.intakeText = '{not-json';
  assert.equal(selectSubagentDispositionWork(broken.input), undefined);
});

test('one attempt per Main run is host-marked after an actual call, survives Main/intake refresh, and is not a Goal step limit', () => {
  const f = fixture(),
    first = selectSubagentDispositionWork(f.input);
  assert(first);
  assert.equal(
    selectSubagentDispositionWork(f.input)?.attemptKey,
    first.attemptKey,
    'selection alone consumes nothing',
  );
  f.selectedAttemptKeys.add(first.attemptKey);
  assert.equal(selectSubagentDispositionWork(f.input), undefined);
  f.scope.mainSourceSha256 = hash('later-main-source');
  f.candidate.scope = { ...f.scope };
  f.intake.currentMainSha256 = f.scope.mainSourceSha256;
  f.candidate.intakeKey = f.projection.key = hash('fresh-intake-after-main-edit');
  f.candidate.intakeText = JSON.stringify(f.intake);
  assert.equal(selectSubagentDispositionWork(f.input), undefined);
  f.scope.runId = 'independent-next-main';
  f.candidate.scope = { ...f.scope };
  const next = selectSubagentDispositionWork(f.input);
  assert(next);
  assert.notEqual(next.attemptKey, first.attemptKey);
  const defer = {
    ...f.read,
    head: { receiptRef: hash('defer') },
    receipt: { input: { decision: 'defer' } },
  } as SubagentDispositionRead;
  assert.equal(
    selectSubagentDispositionWork({ ...f.input, dispositions: [defer] }),
    undefined,
    'a persisted defer does not force again even in the next run',
  );
});

test('wire projection preserves original Goal, constraints, messages, tool declarations, permissions and retry budgets exactly', () => {
  const f = wireFixture(),
    payload = freeze(f.payload),
    before = structuredClone(payload);
  const forced = dispositionWorkRequestPayload(payload, f.state);
  assert(forced);
  assert.deepEqual(forced, {
    ...before,
    tool_choice: { type: 'function', function: { name: 'record_subagent_disposition' } },
    reasoning_effort: 'none',
    thinking: { type: 'disabled' },
    parallel_tool_calls: false,
    max_tokens: 8192,
  });
  assert.equal(forced.messages, payload.messages);
  assert.equal(forced.tools, payload.tools);
  assert.equal(forced.retryBudget, payload.retryBudget);
  assert.equal(forced.goalBudget, payload.goalBudget);
  assert.deepEqual(payload, before);
  assert.equal(f.selectedAttemptKeys.size, 0);
  const original = JSON.parse(
    payload.messages[0].content.match(/<lightmao-goal-contract>\s*([\s\S]*?)\s*<\//)![1],
  );
  assert.deepEqual(original, f.contract);
});

test('missing, malformed, duplicate, disabled or explicitly forbidden actual tools never expand the request', () => {
  const f = wireFixture();
  for (const tools of [
    [],
    [tool('read_subagent_changes')],
    [tool('record_subagent_disposition'), tool('record_subagent_disposition')],
    [{ type: 'custom', function: { name: 'record_subagent_disposition' } }],
    [{ ...tool('record_subagent_disposition'), enabled: false }],
    [{ ...tool('record_subagent_disposition'), disabled: true }],
    [{ type: 'function', function: { name: 'record_subagent_disposition', enabled: false } }],
    [null],
    undefined,
  ])
    assert.equal(dispositionWorkRequestPayload({ ...f.payload, tools }, f.state), undefined);
  for (const tool_choice of [
    'none',
    { type: 'function', function: { name: 'update_plan' } },
    { type: 'unknown' },
  ])
    assert.equal(dispositionWorkRequestPayload({ ...f.payload, tool_choice }, f.state), undefined);
});

test('only the complete literal or JSON-quoted intake in actual system/developer wire qualifies, never an archive or page fragment', () => {
  const f = wireFixture();
  for (const messages of [
    [],
    [{ role: 'system', content: 'archive available at receiptRef' }],
    ...['user', 'tool', 'assistant'].map((role) => [{ role, content: f.candidate.intakeText }]),
    [{ role: 'system', content: f.candidate.intakeText.slice(1) }],
    [
      {
        role: 'system',
        content: JSON.stringify({ subagentIntake: f.candidate.intakeText.slice(1) }),
      },
    ],
    [{ role: 'system', content: JSON.stringify({ subagentIntake: f.candidate.intakePage.text }) }],
    [
      {
        role: 'developer',
        content: [
          { type: 'text', text: f.candidate.intakeText.slice(0, 30) },
          { type: 'text', text: f.candidate.intakeText.slice(30) },
        ],
      },
    ],
  ])
    assert.equal(dispositionWorkRequestPayload({ ...f.payload, messages }, f.state), undefined);
  assert(
    dispositionWorkRequestPayload(
      {
        ...f.payload,
        messages: [
          {
            role: 'developer',
            content: [{ type: 'text', text: 'prefix\n' + f.candidate.intakeText + '\nsuffix' }],
          },
        ],
      },
      f.state,
    ),
  );
  const sdkStyle = freeze({
    ...f.payload,
    messages: [
      {
        role: 'system',
        content: JSON.stringify({
          agentPolicy: 'original host policy',
          subagentIntake: f.candidate.intakeText,
        }),
      },
    ],
  });
  const before = structuredClone(sdkStyle);
  const forced = dispositionWorkRequestPayload(sdkStyle, f.state);
  assert(forced, 'actual SDK system sections contain the complete JSON-escaped intake string');
  assert.equal(forced.messages, sdkStyle.messages);
  assert.deepEqual(sdkStyle, before);
});

test('Plan, report, required refresh, stale scope and a consumed host selection retain their priority', () => {
  const f = wireFixture();
  for (const patch of [
    { conversationMode: 'plan' },
    { conversationMode: 'progressReport' },
    { conversationMode: 'unknown' },
    { progressReport: true },
    { needsPlanRefresh: true },
    { needsPlanRefresh: undefined },
    { selected: undefined },
    { scope: { ...f.scope, runId: 'different-run' } },
    { selected: { ...f.selected, attemptKey: hash('forged-key') } },
  ])
    assert.equal(
      dispositionWorkRequestPayload(f.payload, {
        ...f.state,
        ...patch,
      } as SubagentDispositionWorkRequestState),
      undefined,
    );
  f.selectedAttemptKeys.add(f.selected.attemptKey);
  assert.equal(dispositionWorkRequestPayload(f.payload, f.state), undefined);
});

test('Ark output-limit compatibility leaves all four model decisions and concrete defer evidence free to choose', () => {
  const f = wireFixture(),
    payload = freeze({ ...f.payload, max_completion_tokens: 128000 });
  const forced = dispositionWorkRequestPayload(payload, f.state);
  assert(forced);
  assert.equal(forced.max_tokens, 8192);
  assert.equal(Object.hasOwn(forced, 'max_completion_tokens'), false);
  assert.equal(payload.max_completion_tokens, 128000);
  assert.deepEqual(forced.tool_choice, {
    type: 'function',
    function: { name: 'record_subagent_disposition' },
  });
  assert.equal(forced.tools, payload.tools);
  assert.deepEqual(payload.tools[1].function.parameters.properties.decision.enum, decisions);
  for (const decision of decisions)
    assert(
      subagentDispositionInputSchema.safeParse({
        taskId: f.candidate.taskId,
        decision,
        reason: '根据当前交付证据作出决定',
        ...(decision === 'defer'
          ? { missingEvidence: ['需要该私有角色在实际浏览器中的遮挡截图证据'] }
          : {}),
      }).success,
    );
  assert.equal(
    subagentDispositionInputSchema.safeParse({
      taskId: f.candidate.taskId,
      decision: 'defer',
      reason: '证据不足',
    }).success,
    false,
  );
  assert.equal(
    f.selectedAttemptKeys.size,
    0,
    'wire preparation never executes or records a decision',
  );
});
