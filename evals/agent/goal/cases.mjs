// Only synthetic inputs. The host owns scheduling, state transitions, receipt
// validation, query routing and recovery. No model or network in this suite.
import { createHash } from 'node:crypto';
import { readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import assert from 'node:assert/strict';

const sha = (value) => createHash('sha256').update(value).digest('hex');
const owner = 'eval',
  project = 'project',
  session = 'session';
const list = (n, make) => Array.from({ length: n }, (_, i) => make(i));

export const inputs = [
  {
    domain: 'ledger',
    objective: '汇总留存率，附复算依据',
    path: 'ledger.csv',
    criterion: '展示分子、分母',
    live: 1,
    backlog: 2,
    burst: 2,
    updates: 1,
    rounds: 2,
    drift: 'sourceVersion',
    questions: ['进度如何？', '谁在做什么？', '验收标准是什么？', '做到哪一步了？'],
    corrections: ['进度如何？另外要分地区汇总。', '表格改成百分比。'],
  },
  {
    domain: 'release',
    objective: '整理发版清单，给出回退步骤',
    path: 'release.md',
    criterion: '列出回退验证方法',
    live: 3,
    backlog: 24,
    burst: 4,
    updates: 8,
    rounds: 8,
    drift: 'environmentVersion',
    questions: ['目前进展如何？', '现在还差什么？', '如何验收？', '还有哪些没做？'],
    corrections: ['现在还差什么？先补齐回退脚本。', '把灰度范围改成华东。'],
  },
  {
    domain: 'research',
    objective: '整理调研结论，保留可追溯来源',
    path: 'sources.txt',
    criterion: '每条结论关联原始资料',
    live: 6,
    backlog: 64,
    burst: 8,
    updates: 24,
    rounds: 24,
    drift: 'contractHash',
    questions: [
      'what is the current progress?',
      '下一步是什么？',
      '子任务进度如何？',
      '现在卡在哪儿了？',
    ],
    corrections: [
      'what is the current progress? Include citations.',
      '撤回上条要求，只用原始资料。',
    ],
  },
];

function fixture(api, dir, data, name) {
  const db = join(dir, name + '.sqlite');
  const path = join(dir, name + '-' + data.path);
  writeFileSync(path, data.criterion);
  const file = () => ({
    kind: 'file',
    ref: data.path,
    sha256: sha(readFileSync(path)),
    summary: '回读测试文件',
    sourceVersion: sha('source-' + name),
    environmentVersion: sha('runtime-' + name),
  });
  const f = {
    api,
    data,
    file,
    path,
    open() {
      this.store = new api.Store(db);
      this.service = new api.WorkflowService(this.store);
    },
    restart() {
      this.store.close();
      this.open();
    },
    goal() {
      return this.service.goal(owner, session);
    },
    policy() {
      return this.service.runtimePolicy(owner, session);
    },
    snapshot(plan, tasks = []) {
      const g = this.goal();
      return api.goalProgressSnapshot(g, plan, tasks, g.updatedAt, { store: this.store, owner });
    },
    amend(text, id) {
      return this.service.amend(owner, session, text, id);
    },
    plan() {
      return this.service.plan(owner, session, project, {
        objective: data.objective,
        steps: [
          { id: 'work', text: '核对交付', acceptance: data.criterion, status: 'in_progress' },
        ],
      });
    },
    start(id) {
      const g = this.goal();
      this.service.begin(owner, g.id, id);
      this.run = {
        id,
        sessionId: session,
        projectId: project,
        goalId: g.id,
        mode: 'ark',
        workMode: 'goal',
        prompt: g.objective,
        text: '',
        startedAt: g.createdAt,
        status: 'running',
      };
      this.store.put('run', owner, this.run);
    },
    finish(text) {
      const ended = { ...this.run, status: 'completed', text, endedAt: this.goal().updatedAt };
      this.store.put('run', owner, ended);
      this.service.finishRun(owner, ended);
    },
    checkpoint() {
      const { sourceVersion, environmentVersion } = file();
      this.service.checkpoint(owner, this.goal().id, this.run.id, {
        phase: 'acceptance',
        sourceVersion,
        environmentVersion,
        verifiedEvidence: [file()],
      });
    },
    candidate() {
      this.service.enableSupervision(owner, session);
      this.start('main');
      this.checkpoint();
      const g = this.goal();
      const proposal = this.service.complete(owner, session, [file()], g.contractHash);
      const candidateId = proposal.supervision.candidate.id;
      this.finish('提交复核');
      const { intent } = this.service.startReview(owner, session, this.goal().revision);
      const { sourceVersion, environmentVersion } = file();
      return {
        review: (missingEvidence = []) => {
          const native = api.parseGoalReviewResult(
            JSON.stringify({
              action: 'completion_candidate',
              summary: '建议核验候选',
              candidateId,
              newAttempts: [],
              completionAssessment: {
                status: 'candidate',
                explanation: data.criterion,
                missingEvidence,
              },
            }),
            api.mainReviewSnapshot(proposal, undefined, []),
          );
          return this.service.recordReview(
            owner,
            session,
            intent.id,
            api.nativeGoalReviewProjection(native),
            { totalTokens: 17 },
          );
        },
        finalize: () => {
          try {
            return this.service.finalizeCandidate(owner, session, intent.id, {
              contractHash: g.contractHash,
              sourceRunId: 'main',
              sourceVersion,
              environmentVersion,
              evidence: [file()],
            }).status;
          } catch (error) {
            if (error.statusCode !== 409) throw error;
            return 'rejected';
          }
        },
      };
    },
  };
  f.open();
  f.service.create(owner, session, project, data.objective, 'ark', { evidencePolicy: 'artifact' });
  return f;
}

function task(g, id, status) {
  return {
    id,
    sessionId: session,
    projectId: project,
    parentRunId: 'parent',
    goalBinding: { goalId: g.id, contractHash: g.contractHash },
    role: { id, name: id },
    objective: '复核 ' + id,
    updatedAt: g.createdAt,
    turns: 1,
    changes: [],
    summary: '',
    status,
  };
}

function scope(f) {
  const { live, backlog } = f.data,
    g = f.goal();
  const pending = list(live, (i) => task(g, 'live-' + i, i % 2 ? 'queued' : 'running'));
  pending[0].progressCheckpoint = { waitingExternal: true };
  const past = list(backlog, (i) => task(g, 'done-' + i, 'merged'));
  const noise = [
    task({ ...g, id: 'elsewhere' }, 'wrong-goal', 'running'),
    task({ ...g, contractHash: sha('old') }, 'old', 'reported'),
    { ...task(g, 'other', 'running'), sessionId: 'foreign' },
  ];
  const snap = f.snapshot(undefined, [...pending, ...past, ...noise]);
  const message = f.api.goalProgressText(snap, 'collaboration');
  return {
    ids: snap.children.map((c) => c.taskId),
    waiting: snap.children.filter((c) => c.waitingExternal).map((c) => c.taskId),
    omitted: snap.omittedChildren,
    message,
  };
}

// Stable file bytes and a scripted external receipt stream isolate dispatch
// semantics from wall-clock polling, upstream latency and platform sandboxes.
async function dispatch(f) {
  const { burst } = f.data;
  const create = () =>
    new f.api.GoalCoordinator({
      store: f.store,
      projects: { requireAccess: async () => ({ root: f.path }) },
      executor: {
        file: async (root, write, method) => {
          assert.equal(method, 'fingerprint_project');
          assert.equal(write, false);
          return { sha256: sha(readFileSync(root)) };
        },
      },
    });
  let c = create();
  const receipts = [{ id: 'pending', status: 'running' }];
  const inspect = async () => {
    const status = await c.probeExternal(owner, f.goal(), 'main', async () => receipts, true);
    assert(status.valid && status.pending.length);
    return c.inspect(owner, f.goal(), 'main', {
      pendingExternal: true,
      settledExternal: status.settled,
    });
  };
  const race = async () => {
    const tickets = await Promise.all(list(burst, inspect));
    return tickets.filter((ticket) => c.claim(owner, ticket)).length;
  };
  try {
    const initial = await race(),
      polls = [await race()];
    const wakes = [];
    for (let i = 0; i < burst; i++) {
      receipts.push({ id: 'job-' + i, status: i % 2 ? 'failed' : 'completed' });
      wakes.push(await race());
      receipts.reverse();
      polls.push(await race());
    }
    await c.close();
    c = create();
    const restart = await race();
    receipts.push({ id: 'late', status: 'completed' });
    const late = await inspect();
    f.service.control(owner, session, 'pause', f.goal().revision);
    return {
      initial,
      polls,
      wakes,
      restart,
      paused: c.claim(owner, late),
      rounds: f.goal().rounds,
    };
  } finally {
    await c.close();
  }
}

function lateReview(f) {
  const { review, finalize } = f.candidate();
  const before = f.goal();
  if (f.data.domain === 'release') review();
  if (f.data.domain === 'research') f.service.control(owner, session, 'pause', before.revision);
  else f.amend('改用新一版交付口径', 'correction');
  review();
  const status = finalize(),
    g = f.goal();
  return {
    status,
    goalStatus: g.status,
    completed: !!g.completion,
    usage: g.supervision.totalTokens,
    corrected: g.contractHash !== before.contractHash,
  };
}

function intent(f) {
  // Offline test of host binding only. Semantic accuracy requires recorded model outputs.
  const route = (prompt, action) => {
    const parse = raw => f.api.goalRequestIntent(prompt, undefined, raw);
    for (const raw of [{action}, {action, quote: 'wrong source'}, {action: 'unknown', quote: prompt}]) {
      try { parse(raw); return 'accepted_invalid'; }
      catch (e) { if (e.statusCode !== 422) throw e; }
    }
    const result = parse({action, quote: prompt});
    return result.source === 'model' ? result.action : 'wrong_origin';
  };
  return {
    queries: f.data.questions.map(q => route(q, 'query')),
    corrections: f.data.corrections.map(q => route(q, 'amend')),
    control: [route('继续', 'continue'), route('暂停当前目标', 'cancel')],
  };
}

function evidence(f) {
  f.start('main');
  f.checkpoint();
  const g = f.goal(),
    file = f.file();
  const first = {
    id: 'read',
    text: '读取交付',
    acceptance: '核对内容',
    status: 'completed',
    action: 'read',
    expectedEvidence: [{ kind: 'file', ref: file.ref }],
    target: { path: file.ref },
  };
  first.completion = {
    goalId: g.id,
    contractHash: g.contractHash,
    sourceVersion: file.sourceVersion,
    environmentVersion: file.environmentVersion,
    definitionHash: f.api.planStepDefinitionHash(first),
    at: g.updatedAt,
    evidence: [file],
  };
  const plan = {
    id: session,
    sessionId: session,
    projectId: project,
    revision: 1,
    goalId: g.id,
    objective: g.objective,
    contractHash: g.contractHash,
    steps: [
      first,
      { id: 'report', text: '汇报', status: 'completed', acceptance: '仅汇报' },
      {
        id: 'check',
        text: '交付',
        acceptance: f.data.criterion,
        status: 'in_progress',
        dependsOn: ['read'],
      },
    ],
  };
  const changes = () => f.store.db.prepare('SELECT total_changes() AS n').get().n;
  const before = changes();
  const ok = f.snapshot(plan);
  const answer = f.api.goalProgressText(ok, 'criteria');
  first.completion[f.data.drift] = sha('obsolete');
  const stale = f.snapshot(plan);
  const invalid = f.snapshot({ ...plan, contractHash: sha('another-contract') });
  return {
    verified: ok.plan.steps[0].receipt ?? null,
    reported: ok.plan.steps[1].receipt ?? null,
    next: ok.plan.focus?.id ?? null,
    answer,
    stale: stale.plan.steps[0].receipt ?? null,
    staleNext: stale.plan.focus?.id ?? null,
    oldPlan: !!invalid.plan,
    writes: changes() - before,
    granted: [ok, stale, invalid].some((s) => s.grantsAcceptance !== false),
  };
}

function acceptance(f) {
  const { review, finalize } = f.candidate();
  const missing = f.data.domain === 'release' ? ['缺少回退验证记录'] : [];
  const reviewed = review(missing);
  if (f.data.domain === 'research') writeFileSync(f.path, '复核后更换了文件');
  const result = finalize();
  return {
    ready: reviewed.supervision.status === 'ready',
    result,
    completed: !!f.goal().completion,
    retained: f.policy().supervision?.lastReview?.completionAssessment?.missingEvidence ?? null,
  };
}

function revisions(f) {
  const original = f.goal();
  const plan = f.plan(),
    texts = [];
  for (let i = 1; i <= f.data.updates; i++) {
    const text = '第' + i + '版，以字段 F' + i + ' 替换上一版列名。';
    texts.push(text);
    f.amend(text, 'input-' + i);
    f.amend(text, 'input-' + i);
    if (i % 4 === 0) f.restart();
  }
  f.restart();
  const p = f.policy(),
    g = f.goal();
  return {
    objective: p.objective,
    goalRetained: p.goalId === original.id,
    version: p.contractVersion,
    ordered: JSON.stringify(texts) === JSON.stringify(p.userConstraints.map((c) => c.text)),
    oldPlanVisible: !!f.snapshot(plan).plan,
    latest: p.userConstraints.at(-1)?.text,
    provenance: g.acceptanceAnchorProvenance,
  };
}

function handoff(f) {
  const rounds = f.data.rounds;
  for (let i = 1; i <= rounds; i++) {
    const runId = 'turn-' + i,
      text = '交接 ' + i + '，下一步核对 ' + f.data.path;
    f.start(runId);
    const g = f.goal();
    f.store.put('main-progress', owner, {
      id: runId,
      runId,
      sessionId: session,
      text,
      at: g.updatedAt,
    });
    // The prior host persisted main-progress but provided no scoped handoff in
    // the runtime policy. Keep that fact distinct from conversation recall.
    f.api.recordHandoff?.(f.store, owner, g, runId, text, g.updatedAt);
    f.finish(text);
  }
  f.restart();
  const p = f.policy(),
    visible = f.snapshot().handoff;
  f.amend('已换用新样本，重算结果', 'revision');
  return {
    round: p.round,
    text: p.previousHandoff?.text ?? null,
    visible: visible?.round ?? null,
    dataOnly: p.previousHandoff?.dataOnly ?? false,
    leaked: !!(f.policy().previousHandoff || f.snapshot().handoff),
    completed: !!f.goal().completion,
  };
}

function replacement(f) {
  const old = f.goal(),
    plan = f.plan();
  const { review, finalize } = f.candidate();
  review();
  assert.equal(finalize(), 'completed');
  const next = f.service.create(owner, session, project, '为另一项目整理资料', 'ark', {
    evidencePolicy: 'artifact',
  });
  const snapshot = f.snapshot(
    plan,
    list(f.data.backlog, (i) => task(old, 'old-' + i, 'merged')),
  );
  return {
    newId: next.id !== old.id,
    oldChildren: snapshot.children.length,
    oldPlan: !!snapshot.plan,
    oldCompletion: !!snapshot.goal.completion,
    oldEvidence: snapshot.evidence.length,
    oldAssessment: !!snapshot.assessment,
  };
}

export const cases = {
  scope,
  dispatch,
  lateReview,
  intent,
  evidence,
  acceptance,
  revisions,
  handoff,
  replacement,
};
export async function exercise(api, dir) {
  const rows = [];
  for (const [name, run] of Object.entries(cases)) {
    for (const data of inputs) {
      const f = fixture(api, dir, data, name + '-' + data.domain);
      try {
        rows.push({ name, domain: data.domain, observed: await run(f) });
      } finally {
        f.store.close();
      }
    }
  }
  return rows;
}
