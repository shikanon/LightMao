import { test, type TestContext } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { randomUUID } from 'node:crypto';
import { createServer } from 'node:http';
import { Store } from '../packages/shared/store.ts';
import { encodePng } from '../packages/shared/rgba-png.ts';
import {
  visualBriefSchema,
  verifyVisualVerdict,
  validVisualInputs,
  visualReviewPrompt,
  type VisualVerdict,
} from '../packages/shared/visual-review-protocol.ts';
import { visualCriteriaFor, visualToolNames, frameMetrics } from '../apps/agent/visual-quality.ts';
import {
  ReviewHistory,
  visualHash,
  type StoredReview,
} from '../apps/agent/visual-review-history.ts';
import { VisualRun, type VisualRunOptions } from '../apps/agent/visual-review.ts';
import { createVisualReviewTools } from '../apps/agent/visual-review-tools.ts';
import { capabilityLoader } from '../apps/agent/capability-loader.ts';
import {
  independentReview,
  lookupReview,
  UnsettledReview,
  type ReviewRequest,
} from '../apps/agent/visual-review-transport.ts';
import { modelImageToolPayload } from '../apps/agent/model-image-tools.ts';
import {
  modelImageInput,
  DEFAULT_AGENT_MODEL,
  DEFAULT_VISION_MODEL,
} from '../packages/shared/model-budget.ts';
import { perceptionInput, type PerceptionJob } from '../packages/shared/perception.ts';
import { perceptionSystemPrompt, validatePerceptionOutput } from '../apps/api/perception.ts';
import type { VisualArtifact } from '../apps/agent/visual-artifacts.ts';

const scope = { ownerId: 'alpha', sessionId: 'session', projectId: 'project' };
const png = (v: number) =>
  encodePng({ width: 2, height: 1, data: new Uint8Array([0, 0, 0, 255, v, v, v, 255]) });
const flags = { version: 'visual-review-v1', mode: 'pair', criteria: ['层次', '间距'] } as const;
async function fixture(t: TestContext) {
  const dir = await mkdtemp(join(tmpdir(), 'lm-review-'));
  const store = new Store(join(dir, 'local.sqlite'));
  t.after(async () => {
    store.close();
    await rm(dir, { force: true, recursive: true });
  });
  const history = new ReviewHistory(store);
  const make = (id = visualHash(randomUUID())): StoredReview => ({
    id,
    objectiveKey: 'objective',
    reviewKey: id,
    baseId: randomUUID(),
    candidateId: randomUUID(),
    modelJobId: randomUUID(),
    visualPass: true,
    view: {
      id,
      ...scope,
      runId: 'run',
      createdAt: new Date().toISOString(),
      objective: '目标',
      criteria: ['层次'],
      frames: [],
      decision: 'candidate',
      summary: '反馈',
      findings: [],
      unknowns: [],
      modelId: 'fixture',
      sourceSha256: visualHash('source'),
    },
  });
  return { history, make };
}

test('visual criteria follow the chosen checks, reference and artifact type', () => {
  const items = visualCriteriaFor('report.pptx', {}, ['比较核心数值是否醒目'], true);
  assert.match(items.join(''), /幻灯片.*光影.*空间.*材质.*构图/);
  assert.match(visualCriteriaFor('index.html', {}).join(''), /视口/);
  const prompt = perceptionSystemPrompt(
    'vision',
    [],
    undefined,
    undefined,
    undefined,
    visualBriefSchema.parse(flags),
  );
  assert.ok(prompt.includes(visualReviewPrompt));
  assert.doesNotMatch(prompt + items.join(''), /游戏|战斗|玩法|权重/);
  assert.equal(frameMetrics(png(0)).contrast, 0);
  assert.ok(frameMetrics(png(250)).contrast > 100);
});

test('blind review requires aligned inputs, every criterion, evidence on both sides and a falsifiable fix', () => {
  const brief = visualBriefSchema.parse(flags);
  const ids = ['a-1', 'b-1', 'reference-1'];
  assert.ok(validVisualInputs(brief, ids));
  for (const bad of [['a-1', 'b-2'], ['a-1', 'b-1', 'a-1'], ['a-1'], ['b-1', 'candidate-1']])
    assert.equal(validVisualInputs(brief, bad), false);
  const spec = { mode: 'pair' as const, count: 2 };
  const verdict: VisualVerdict = {
    preferred: 'b',
    findings: [1, 2].map((index) => ({
      index,
      status: 'gap',
      observation: '间距不足',
      experiment: '加大间距并对照',
      evidenceIds: ids,
    })),
  };
  verifyVisualVerdict(spec, verdict, ids);
  const fail = (patch: Partial<VisualVerdict['findings'][number]>) =>
    assert.throws(() =>
      verifyVisualVerdict(
        spec,
        { ...verdict, findings: [verdict.findings[0], { ...verdict.findings[1], ...patch }] },
        ids,
      ),
    );
  fail({ index: 1 });
  fail({ experiment: undefined });
  fail({ evidenceIds: ['a-1'] });
  fail({ evidenceIds: ['b-1', 'a-1', 'forged'] });
  assert.throws(() => verifyVisualVerdict(spec, verdict, [...ids, 'reference-2']));
  const raw = JSON.stringify({
    summary: '观察',
    observations: [],
    unknowns: [],
    visualReview: verdict,
  });
  const job = {
    purpose: 'vision',
    inputManifest: ids.map((id) => ({ id, kind: 'image', seconds: 0 })),
  } as PerceptionJob;
  assert.throws(() => validatePerceptionOutput(job, raw), /普通观察/);
  const input = {
    purpose: 'vision',
    question: '页面评审',
    projectId: 'p',
    requestId: 'request',
    sourceVersion: visualHash('scene'),
    visualReview: brief,
    frames: ids.map((id) => ({
      id,
      mime: 'image/png',
      data: png(30).toString('base64'),
      seconds: 0,
    })),
  };
  assert.ok(perceptionInput.safeParse(input).success);
  assert.equal(perceptionInput.safeParse({ ...input, purpose: 'score' }).success, false);
});

test('preference pause, scoped memory, cancellation, revocation and old reviews remain isolated', async (t) => {
  const { history, make } = await fixture(t),
    row = make();
  history.save(scope, row);
  for (let i = 0; i < 14; i++) history.save(scope, make());
  const sameProject = { ...scope, sessionId: 'other' },
    other = { ...scope, projectId: 'else' },
    stranger = { ...scope, ownerId: 'else' };
  const controller = new AbortController();
  let notified = false;
  const waiting = history.ask(scope, row.id, '是否保留留白？', controller.signal, () => {
    notified = true;
  });
  assert.ok(notified);
  assert.equal(history.list(scope).reviews[0].waitingForPreference, true);
  assert.equal(history.list(sameProject).reviews.length, 0);
  await assert.rejects(
    history.ask(scope, row.id, '再问', controller.signal, () => {}),
    /已在等待/,
  );
  assert.throws(() => history.choose(scope, row.id, { choice: 'baseline', scope: 'project' }));
  const pref = history.choose(scope, row.id, { choice: 'candidate' });
  assert.equal(history.list(scope).reviews[0].waitingForPreference, false);
  assert.equal((await waiting).id, pref.id);
  assert.equal(history.preferences(sameProject).length, 0);
  assert.throws(() => history.get(stranger, row.id));
  history.choose(scope, row.id, {
    choice: 'candidate',
    scope: 'project',
    note: '面向演示的报告需要大字',
  });
  assert.equal(history.preferences(sameProject).length, 1);
  assert.equal(history.preferences(other).length, 0);
  history.choose(scope, row.id, { choice: 'candidate', scope: 'global', note: '优先考虑亮色数字' });
  assert.equal(history.preferences(other).length, 1);
  assert.throws(() => history.revoke(stranger, pref.id));
  history.revoke(other, pref.id);
  assert.equal(history.preferences(scope).length, 0);
  const second = history.ask(scope, row.id, '请比较', controller.signal, () => {});
  controller.abort();
  await assert.rejects(second);
  assert.ok(!history.list(scope).reviews.some((v) => v.waitingForPreference));
  const bytes = png(20),
    sha = visualHash(bytes);
  history.image(scope, sha, bytes);
  assert.deepEqual(history.image(scope, sha), bytes);
  assert.throws(() => history.image(sameProject, sha));
  assert.throws(() => history.image(scope, sha, png(50)));
});

async function server(t: TestContext) {
  let posts = 0,
    lookups = 0,
    drop = false,
    forge = false;
  const jobs = new Map<string, object>();
  let observations: string | undefined;
  let verdict: 'pass' | 'revise' | 'uncertain' | undefined;
  const listener = createServer(async (req, res) => {
    let key = '';
    if (req.method === 'POST') {
      posts++;
      const chunks: Buffer[] = [];
      for await (const c of req) chunks.push(c);
      const input = perceptionInput.parse(JSON.parse(Buffer.concat(chunks).toString()));
      const { requestId, projectId, sessionId, runId, purpose, sourceVersion } = input;
      key = requestId;
      observations = input.visualReview?.localObservations;
      const ids = input.frames.map((f) => f.id);
      const visualReview = {
        version: 'visual-review-v1',
        mode: input.visualReview!.mode,
        count: input.visualReview!.criteria.length,
        contextSha256: visualHash(input.visualReview),
      };
      jobs.set(key, {
        id: randomUUID(),
        projectId,
        sessionId,
        runId,
        requestId,
        purpose,
        sourceVersion,
        visualReview,
        model: 'fixture',
        inputManifest: input.frames.map((f) => ({
          id: f.id,
          sha256: visualHash(Buffer.from(f.data, 'base64')),
          kind: 'image',
        })),
        inputSha256: visualHash({ ...input, requestId: undefined }),
        status: 'completed',
        result: {
          summary: '按实际画面比较',
          unknowns: [],
          observations: [],
          visualReview: {
            preferred: 'a',
            verdict,
            findings: input.visualReview!.criteria.map((_, i) => ({
              index: i + 1,
              status: 'met',
              observation: '已看到',
              evidenceIds: ids,
            })),
          },
        },
      });
      if (drop) {
        res.destroy();
        return;
      }
    } else {
      lookups++;
      key = new URL('http://localhost' + req.url).searchParams.get('requestId') ?? '';
    }
    const job = jobs.get(key);
    res.writeHead(job ? 200 : 404, { 'content-type': 'application/json' });
    res.end(JSON.stringify({ ...job, ...(forge ? { inputSha256: 'forged' } : {}) }));
  });
  await new Promise<void>((r) => listener.listen(0, '127.0.0.1', r));
  t.after(() => {
    listener.closeAllConnections();
    listener.close();
  });
  return {
    apiUrl: 'http://127.0.0.1:' + (listener.address() as { port: number }).port,
    count: () => ({ posts, lookups }),
    observed: () => observations,
    decide: (decision: typeof verdict) => {
      verdict = decision;
    },
    drop: () => {
      drop = true;
    },
    forge: () => {
      forge = true;
    },
  };
}

test('lost paid response resolves only through the original scoped request, never by a second POST', async (t) => {
  const { history } = await fixture(t),
    remote = await server(t),
    bytes = png(200);
  const r: ReviewRequest = {
    ...scope,
    apiUrl: remote.apiUrl,
    token: 'fixture',
    objective: '复核版面',
    reviewKey: visualHash('key'),
    runId: 'run',
    sourceSha256: visualHash('source'),
    criteria: ['可读性'],
    frames: [
      {
        role: 'baseline',
        id: 'baseline-1',
        label: 'real',
        bytes,
        width: 2,
        height: 1,
        mime: 'image/png',
        sha256: visualHash(bytes),
      },
    ],
  };
  const s = new AbortController().signal;
  remote.drop();
  await assert.rejects(independentReview(history, r, s), UnsettledReview);
  const resumed = new ReviewHistory(history.store);
  assert.equal((await lookupReview(resumed, r, r.reviewKey, s)).status, 'completed');
  const result = await independentReview(resumed, { ...r, runId: 'other-run' }, s);
  assert.deepEqual(result.findings[0].evidenceIds, ['baseline-1']);
  assert.deepEqual(remote.count(), { posts: 1, lookups: 2 });
  await assert.rejects(independentReview(resumed, { ...r, criteria: ['改动判据'] }, s), /漂移/);
  remote.forge();
  await assert.rejects(independentReview(resumed, r, s), UnsettledReview);
  assert.equal(remote.count().posts, 1);
});

async function harness(t: TestContext) {
  const { history } = await fixture(t),
    remote = await server(t);
  let constraints: import('../packages/shared/task-requirements.ts').TaskConstraint[] = [];
  let contract = 'original',
    objective = '创建网页，写入 index.html，做视觉验收。',
    current = true;
  const bytes = png(200),
    s = new AbortController().signal;
  const base: VisualArtifact = {
    id: randomUUID(),
    kind: 'baseline',
    sourceSha256: visualHash('project'),
    baseSha256: visualHash('project'),
    input: { path: 'index.html' },
    createdAt: new Date().toISOString(),
    frames: [
      {
        id: 'sample',
        errors: [],
        availableActionIds: [],
        viewport: { width: 400, height: 300 },
        width: 2,
        height: 1,
        webGL: false,
        sha256: visualHash(bytes),
      },
    ],
  };
  const options = {
    ...scope,
    history,
    runId: 'run',
    apiUrl: remote.apiUrl,
    token: 'fixture',
    target: () => ({ objective, contract, constraints }),
    signal: s,
    writable: true,
    referenceIds: new Set<string>(),
    assetIds: new Set<string>(),
    authorize: async () => {},
    canReadPixels: async () => false,
    artifacts: {
      get: (id: string) => (id === base.id ? base : { ...base, id, input: { path: 'other.html' } }),
      verifyCurrent: async () => {
        if (!current) throw Error('版本过期');
      },
      readFrame: async () => bytes,
      capture: async (input: VisualArtifact['input']) => ({ ...base, input }),
    },
  } as unknown as VisualRunOptions;
  return {
    options,
    remote,
    s,
    base,
    run: new VisualRun(options),
    amend: () => {
      contract = 'changed';
    },
    invalidate: () => {
      current = false;
    },
    set: (p: string, forbid?: 'cloudReview'|'sendImages') => {
      objective = p;
      constraints = forbid ? [{messageId: 'user', action: forbid, value: 'forbid', quote:p}] : [];
    },
  };
}

test('the reviewer sees local warnings and can accept a deliberate design, including on reuse', async (t) => {
  const { run, base, s, remote, options } = await harness(t);
  options.onQualityGap = () => assert.fail('an advisory measurement or passing verdict is not a quality rejection');
  remote.decide('pass');
  base.frames[0].errors = ['[control-clipped] page-controlled text'];
  const capture = await run.capture({ path: 'index.html', checks: { review: true } }, s);
  assert.equal(capture.basicCheck.passed, false);
  assert.match(capture.basicCheck.problem!, /裁切/);
  assert.doesNotMatch(JSON.stringify(capture.basicCheck), /page-controlled/);
  for (let i = 0; i < 2; i++) {
    const reply = await run.assess(base.id, [], undefined, s);
    assert.deepEqual(reply.basicChecks?.baseline, capture.basicCheck);
    assert(reply.findings.every((f) => f.status === 'met'));
    assert.equal(reply.meetsVisibleCriteria, true);
    assert.equal(reply.verdict, 'pass');
    assert.match(remote.observed()!, /裁切/);
    assert.match(remote.observed()!, /a-1/);
    assert.doesNotMatch(remote.observed()!, /index.html|page-controlled|baseline|candidate/);
    const proof = (await run.check(['index.html']))!.get('index.html')!;
    options.history.verifyProof(scope, proof, base.sourceSha256);
  }
  assert.equal(remote.count().posts, 1);
});

test('clean measurements cannot override the visual reviewer’s holistic decision', async (t) => {
  const { run, base, s, remote, set, options } = await harness(t);
  let gaps = 0;
  options.onQualityGap = () => { gaps++; };
  set('改善高级感和呼吸感');
  remote.decide('revise');
  const result = await run.assess(base.id, [], undefined, s);
  assert.equal(result.basicChecks?.baseline.passed, true);
  assert.equal(result.meetsVisibleCriteria, false);
  assert.equal(result.decision, 'revise');
  assert.equal(gaps, 1);
  await assert.rejects(run.check(), /尚未核实/);
});

test('explicitly local checks never schedule a model or create an impossible review gate', async (t) => {
  const { run, base, s, set, remote, options } = await harness(t);
  set('仅本地检查，不上传', 'sendImages');
  const capture = await run.capture({ path: 'index.html', checks: { review: true } }, s);
  assert.equal(capture.basicCheck.passed, true);
  assert.equal(new VisualRun(options).requiresCheck(), false);
  await assert.rejects(run.assess(base.id, [], undefined, s), /限制上传/);
  assert.equal(remote.count().posts, 0);
});

test('unchanged renders reuse receipts, while scope, rejection, path, goal and version invalidate acceptance', async (t) => {
  const { s, options, run, base, remote, invalidate, amend } = await harness(t);
  assert.equal(await run.finish(), undefined);
  await run.capture({ path: 'index.html', checks: { review: true } }, s);
  assert.equal(await run.finish(), 'retry');
  const reply = await run.assess(base.id, [], undefined, s);
  assert.equal(reply.grantsAcceptance, false);
  await run.assess(base.id, [], undefined, s);
  assert.equal(remote.count().posts, 1);
  await run.check(['index.html']);
  await assert.rejects(run.check(['decoy.html']), /交付物/);
  await assert.rejects(run.check(['decoy.txt']), /交付物/);
  await assert.rejects(run.check(['index.html', 'unreviewed.svg']), /未核对/);
  await assert.rejects(
    new VisualRun({ ...options, selectedAssetIds: new Set([randomUUID()]) }).check(),
    /采集/,
  );
  const pref = options.history.choose(scope, reply.reviewId, { choice: 'neither' });
  await assert.rejects(run.check(), /尚未核实/);
  options.history.revoke(scope, pref.id);
  await run.check();
  await assert.rejects(run.assess(base.id, [], { assetId: randomUUID() }, s), /用户提供/);
  await assert.rejects(run.assess(base.id, [], { artifactId: base.id }, s), /自身/);
  await new VisualRun({ ...options, runId: 'resumed' }).check();
  invalidate();
  await assert.rejects(run.check(), /过期/);
  amend();
  await assert.rejects(run.check(), /修订|采集/);
  assert.equal(remote.count().posts, 1);
});

test('restarting after a lost response blocks new experiments until the original job is identified', async (t) => {
  const { s, options, run, base, remote } = await harness(t);
  remote.drop();
  await assert.rejects(run.assess(base.id, [], undefined, s), UnsettledReview);
  const resumed = new VisualRun({ ...options, runId: 'continued' });
  assert.ok(resumed.list().pending);
  await assert.rejects(resumed.assess(base.id, ['换一个标准'], undefined, s), UnsettledReview);
  assert.equal((await resumed.reconcile(s)).status?.status, 'completed');
  await assert.rejects(resumed.check(), /未确认/);
  await resumed.assess(base.id, [], undefined, s);
  await resumed.check();
  assert.equal(remote.count().posts, 1);
});

test('read, write, plan, direct image input and independent upload use distinct permissions', async (t) => {
  const { options, run, base, s, set, remote } = await harness(t);
  let policy: 'normal' | 'read-only' = 'normal';
  const pool = createVisualReviewTools(run, visualToolNames, () => policy);
  const readOnly = createVisualReviewTools(
    new VisualRun({ ...options, writable: false }),
    visualToolNames,
  );
  assert.equal(readOnly.filter((t) => /experiment|promote/.test(t.name)).length, 0);
  assert.equal(createVisualReviewTools(run, []).length, 0);
  const selected = (text: string, plan: boolean) =>
    capabilityLoader(pool, text, plan).loadedGroups().includes('visual');
  assert.equal(selected('制作演示幻灯片', true), false);
  assert.equal(selected('普通文档', false), false);
  assert.equal(selected('制作网页', false), false);
  const direct = pool.find((t) => t.name === 'inspect_visual_frame')!;
  const raw = { tools: [{ type: 'function', function: direct }] };
  assert.ok(modelImageInput(DEFAULT_AGENT_MODEL) && modelImageInput(DEFAULT_VISION_MODEL));
  assert.equal(
    modelImageToolPayload(raw, { provider: 'lightmao:main', input: ['text'] }).tools.length,
    0,
  );
  assert.equal(
    modelImageToolPayload(raw, { provider: 'lightmao:main', input: ['text', 'image'] }).tools
      .length,
    1,
  );
  await assert.rejects(
    direct.execute('call', { artifactId: base.id, frameId: 'sample' }, s),
    /不能读取/,
  );
  set('只读评审，不要修改项目文件');
  policy = 'read-only';
  assert.ok(
    !createVisualReviewTools(run, visualToolNames, () => policy).some(
      (t) => t.name === 'promote_visual_candidate',
    ),
  );
  await assert.rejects(
    pool.find((t) => t.name === 'promote_visual_candidate')!.execute('call', {}, s),
    /只读/,
  );
  set('只在本地制作网页，禁止上传', 'sendImages');
  await assert.rejects(
    direct.execute('call', { artifactId: base.id, frameId: 'sample' }, s),
    /限制传图/,
  );
  await assert.rejects(run.assess(base.id, [], undefined, s), /限制上传/);
  assert.equal(remote.count().posts, 0);
});

test('a user choice during independent review invalidates the saved proof before host acceptance', async (t) => {
  const { options, run, base, s } = await harness(t);
  const result = await run.assess(base.id, [], undefined, s);
  const proofs = await run.check(['index.html']);
  const proof = proofs?.get('index.html');
  assert.ok(proof);
  options.history.verifyProof(scope, proof, base.sourceSha256);
  assert.throws(() => options.history.verifyProof(scope, proof, visualHash('changed')), /发生变化/);
  const review = options.history.get(scope, result.reviewId);
  options.history.choose(scope, result.reviewId, { choice: 'neither' });
  assert.throws(() => options.history.verifyProof(scope, proof, base.sourceSha256), /选择/);
  options.history.save(scope, {
    ...review,
    candidateId: randomUUID(),
    view: { ...review.view, decision: 'baseline' },
  });
  options.history.choose(scope, result.reviewId, { choice: 'candidate' });
  await assert.rejects(run.check(), /候选还未应用/);
  options.history.choose(scope, result.reviewId, { choice: 'baseline' });
  await run.check();
  options.history.save(scope, {
    ...review,
    candidateId: randomUUID(),
    view: { ...review.view, decision: 'candidate' },
  });
  await assert.rejects(run.check(), /尚未核实/);
});

test('a new contract can reconcile an older pending job but cannot inherit its approval', async (t) => {
  const { run, options, remote, s, base, amend } = await harness(t);
  await run.assess(base.id, [], undefined, s);
  await run.check();
  remote.drop();
  await assert.rejects(run.assess(base.id, ['重点比较边距'], undefined, s), UnsettledReview);
  assert.equal((await run.reconcile(s)).requiresOriginalReview, true);
  await assert.rejects(new VisualRun(options).check(), /未确认/);
  amend();
  const resumed = new VisualRun({ ...options, runId: 'continuation' });
  await assert.rejects(resumed.assess(base.id, [], undefined, s), UnsettledReview);
  assert.equal(remote.count().posts, 2);
  assert.equal((await resumed.reconcile(s)).status?.status, 'completed');
  assert.ok(!resumed.list().pending);
  await resumed.capture({ path: 'index.html', checks: { review: true } }, s);
  await assert.rejects(resumed.check(), /采集/);
});

test('review context retains late corrections and removes secrets before transport', async () => {
  const { safeReviewText } = await import('../packages/shared/provider-error.ts');
  const prompt =
    '首页说明'.repeat(1700) +
    '\n最后修订要求保留红色标题。\nAuthorization: Bearer demo_access_token\nhttps://test.invalid/path?q=private';
  const text = safeReviewText(prompt);
  assert.match(text, /保留红色标题/);
  assert.doesNotMatch(text, /demo_access_token|test.invalid|private/);
  assert.throws(() => safeReviewText('字符'.repeat(12001)), /24000/);
});

test('a request for every slide binds all page receipts to the final proof', async (t) => {
  const { options, run, base, s, set } = await harness(t);
  set('制作幻灯片，写入 deck.pdf，逐页做视觉验收。');
  base.input = { path: 'deck.pdf', page: 1 };
  base.frames[0].pageCount = 2;
  const second = { ...base, id: randomUUID(), input: { path: 'deck.pdf', page: 2 } };
  options.artifacts.get = (id) => (id === second.id ? second : base);
  await run.capture({ path: 'deck.pdf', page: 1, checks: { allPages: true, review: true } }, s);
  const first = await run.assess(base.id, [], undefined, s);
  await assert.rejects(run.check(), /第 2 页/);
  await run.assess(second.id, [], undefined, s);
  const proof = (await run.check())!.get('deck.pdf')!;
  assert.equal(proof.pages?.[0].id, first.reviewId);
  options.history.verifyProof(scope, proof, base.sourceSha256);
  const row = options.history.get(scope, first.reviewId);
  options.history.save(scope, { ...row, visualPass: false });
  assert.throws(() => options.history.verifyProof(scope, proof, base.sourceSha256), /差距/);
  await assert.rejects(run.check(), /尚未核实/);
});

test('required source references cannot be omitted or substitute a project image for an attachment', async (t) => {
  const { options, run, base, s, set, remote } = await harness(t);
  set('按附件还原网页，写入 index.html。');
  options.selectedAssetIds = new Set([randomUUID()]);
  await run.capture({ path: 'index.html', checks: { reference: true } }, s);
  await assert.rejects(run.assess(base.id, [], undefined, s), /实际参考/);
  await assert.rejects(run.assess(base.id, [], { artifactId: randomUUID() }, s), /实际参考/);
  set('按附件还原网页，不要评审', 'cloudReview');
  await assert.rejects(run.assess(base.id, [], undefined, s), /限制上传/);
  assert.equal(remote.count().posts, 0);
});

test('a Goal resumes CSS work across a correction but only a current entry loading that file can pass', async (t) => {
  const { options, run, base, s, set, amend } = await harness(t);
  set('把网页按钮调亮，修改 app.css，仅本地', 'sendImages');
  options.goalScope = { id: 'goal', revision: 2 };
  options.artifacts.htmlEntry = async () => 'index.html';
  options.artifacts.capture = async () => base;
  let linked = false;
  options.artifacts.observed = (_id, path) => linked && path === 'app.css';
  run.noteWrite('edit_file', { path: 'app.css' });
  await run.capture(base.input, s);
  await assert.rejects(run.check(), /未加载/);
  amend();
  const continuation = new VisualRun(options);
  assert.ok(continuation.requiresCheck());
  await assert.rejects(continuation.check(), /已在本地采集/);
  linked = true;
  await continuation.check();
  continuation.noteWrite('delete_file', { path: 'app.css' });
  assert.equal(new VisualRun(options).requiresCheck(), false);
  assert.equal(
    new VisualRun({ ...options, goalScope: { id: 'other', revision: 2 } }).requiresCheck(),
    false,
  );
});

test('local-only multi-page check requires each actual page without uploading', async (t) => {
  const { options, run, base, s, set, remote } = await harness(t);
  set('创建 PDF，写入 memo.pdf，逐页检查，仅本地', 'sendImages');
  base.frames[0].pageCount = 2;
  options.artifacts.capture = async (input) => ({ ...base, input });
  await run.capture({ path: 'memo.pdf', page: 1, checks: { allPages: true } }, s);
  await assert.rejects(run.check(), /第 2 页/);
  await run.capture({ path: 'memo.pdf', page: 2 }, s);
  await run.check();
  assert.equal(remote.count().posts, 0);
});

test('local warnings go to Main once per version and do not veto its judgment', async (t) => {
  const { options, run, base, set } = await harness(t);
  set('字再大一点，仅本地', 'sendImages');
  options.artifacts.capture = async () => base;
  base.frames[0].errors = ['[control-contrast] unreadable'];
  run.noteWrite('edit_file', { path: 'index.html' });
  assert.equal(await run.finish(), 'retry');
  assert.match(run.hint(), /对比度/);
  assert.equal(await run.finish(), undefined);
  base.frames[0].errors = [];
  run.noteWrite('edit_file', { path: 'index.html' });
  assert.equal(await run.finish(), 'retry');
  assert.equal(await run.finish(), undefined);
});

test('visual language alone never creates a gate, the model can select one explicitly', async (t) => {
  const { run, set, s } = await harness(t);
  set('修改首页使画面更精致');
  assert.equal(run.requiresCheck(), false);
  set('创建网页并做视觉验收');
  assert.equal(run.requiresCheck(), false);
  await run.capture({ path: 'index.html', checks: { review: true } }, s);
  assert.equal(run.requiresCheck(), true);
  await assert.rejects(run.check(), /需要视觉核验/);
});
