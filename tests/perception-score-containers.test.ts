import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { mkdtemp, rm, readFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Store } from '../packages/shared/store.ts';
import { visualCriteria, type PerceptionJob } from '../packages/shared/perception.ts';
import {
  PerceptionService,
  perceptionSystemPrompt,
  perceptionValidatorVersion,
  validatePerceptionOutput,
} from '../apps/api/perception.ts';

const sha = (text: string) => createHash('sha256').update(text).digest('hex');
const job = (): PerceptionJob => ({
  id: 'private-score-fixture',
  projectId: 'project',
  sessionId: 'session',
  runId: 'original-run',
  requestId: 'original-intent',
  purpose: 'score',
  model: 'local-unbilled-fixture',
  status: 'failed',
  createdAt: '2026-11-04T00:00:00.000Z',
  updatedAt: '2026-11-04T00:00:00.000Z',
  inputSha256: sha('original input'),
  sourceVersion: sha('actual source'),
  referenceVersion: sha('original reference'),
  rubricVersion: 'game-visual-v2',
  usageId: 'original-usage',
  error: 'Original nested output rejected',
  inputManifest: ['actual-final', 'reference-frame'].map((id) => ({
    id,
    kind: 'image',
    sha256: sha(id),
    bytes: 100,
    seconds: 0,
  })),
});
const scores = () =>
  visualCriteria.map(({ id }, index) => ({
    criterion: id,
    score: [58, 67, 52, 72][index],
    evidenceIds: ['actual-final', 'reference-frame'],
    reason: `Visible evidence for ${id}`,
  }));
const flat = () => ({
  summary: 'Only sampled visible pixels are assessed',
  observations: [],
  unknowns: ['Still images cannot prove sound or gameplay'],
  scores: scores(),
});
const nested = (): any => {
  const value = flat();
  return { ...value, scores: [{ ...value.scores[0], hierarchy: structuredClone(value.scores) }] };
};

test('known criterion containers with exact canonical duplicates retain all four original scores, evidence and reasons with the raw hash unchanged', () => {
  const original = nested(),
    raw = JSON.stringify(original),
    source = job(),
    before = structuredClone(source);
  const checked = validatePerceptionOutput(source, raw);
  assert.equal(checked.visualScore, 62);
  assert.equal(checked.rubricVersion, 'game-visual-v2');
  assert.equal(checked.outputSha256, sha(raw));
  assert.deepEqual(checked.result.scores, scores());
  assert(
    checked.normalizationNotes?.some((note) =>
      note.includes('scores[0].hierarchy[0]: exact canonical duplicate'),
    ),
  );
  assert(
    checked.normalizationNotes?.some((note) =>
      note.includes('only known criterion-key containers'),
    ),
  );
  assert.equal(checked.normalizationNotes?.length, 2);
  assert.equal(JSON.stringify(original), raw);
  assert.deepEqual(source, before);
});

test('known object/array wrappers never infer criterion fields, and exact canonical equality ignores only key order and established lossless aliases', () => {
  const value = flat(),
    grouped = {
      ...value,
      scores: [
        {
          reference: value.scores[0],
          hierarchy: [value.scores[1]],
          feedback: value.scores[2],
          coherence: [value.scores[3]],
        },
      ],
    };
  assert.deepEqual(
    validatePerceptionOutput(job(), JSON.stringify(grouped)).result.scores,
    scores(),
  );
  const exact = nested();
  exact.scores[0].hierarchy[0] = {
    reason: exact.scores[0].reason,
    evidenceIds: exact.scores[0].evidenceIds,
    score: exact.scores[0].score,
    scoreReason: exact.scores[0].score,
    score_reason: '',
    criterion: '参考还原与题材',
  };
  assert.deepEqual(validatePerceptionOutput(job(), JSON.stringify(exact)).result.scores, scores());
  const direct = validatePerceptionOutput(job(), JSON.stringify(flat()));
  assert.equal(direct.visualScore, 62);
  assert.equal(
    direct.normalizationNotes,
    undefined,
    'already valid flat data must not be rewritten or annotated',
  );
});

test('conflicting duplicates, unknown fields, scalars, missing canonical fields/evidence and incomplete rubrics remain rejected without partial extraction', () => {
  const mutations: ((value: any) => void)[] = [
    (v) => {
      v.scores[0].hierarchy[0].score = 59;
    },
    (v) => {
      v.scores[0].hierarchy[0].reason += ' different reason';
    },
    (v) => {
      v.scores[0].hierarchy[0].evidenceIds = ['actual-final'];
    },
    (v) => {
      v.scores[0].hierarchy[0].evidenceIds.reverse();
    },
    (v) => {
      v.scores[0].hierarchy[0].score_denominator = 100;
    },
    (v) => {
      v.scores[0].hierarchy[1].scoreReason = 999;
    },
    (v) => {
      v.scores[0].hierarchy[1].score_reason = 'new reasoning alias';
    },
    (v) => {
      v.scores[0].hierarchy[1].unknownField = true;
    },
    (v) => {
      v.scores[0].hierarchy = { scores: v.scores[0].hierarchy };
    },
    (v) => {
      v.scores[0].scores = v.scores[0].hierarchy;
    },
    (v) => {
      v.scores[0].hierarchy = 0;
    },
    (v) => {
      v.scores[0].hierarchy = 'score';
    },
    (v) => {
      v.scores[0].hierarchy = null;
    },
    (v) => {
      v.scores[0].hierarchy = [];
    },
    (v) => {
      v.scores[0].hierarchy = {};
    },
    (v) => {
      v.scores[0].hierarchy = [v.scores[0].hierarchy];
    },
    (v) => {
      delete v.scores[0].hierarchy[1].criterion;
    },
    (v) => {
      delete v.scores[0].hierarchy[1].reason;
    },
    (v) => {
      v.scores[0].hierarchy[1].reason = '';
    },
    (v) => {
      v.scores[0].hierarchy[1].score = '67';
    },
    (v) => {
      v.scores[0].hierarchy[1].score = 101;
    },
    (v) => {
      v.scores[0].hierarchy[1].score = -1;
    },
    (v) => {
      v.scores[0].hierarchy[1].evidenceIds = [];
    },
    (v) => {
      v.scores[0].hierarchy[1].evidenceIds = ['actual-invented'];
    },
    (v) => {
      v.scores[0].hierarchy[1].evidenceIds = ['reference-frame'];
    },
    (v) => {
      v.scores[0].hierarchy.pop();
    },
    (v) => {
      delete v.scores[0].score;
    },
    (v) => {
      v.unrecognizedTopLevel = true;
    },
  ];
  for (const [index, mutate] of mutations.entries()) {
    const value = nested();
    mutate(value);
    const raw = JSON.stringify(value),
      source = job(),
      before = structuredClone(source);
    assert.throws(() => validatePerceptionOutput(source, raw), `invalid structure ${index}`);
    assert.deepEqual(source, before);
    assert.equal(
      JSON.stringify(value),
      raw,
      'no repair or unknown-key discard may mutate the original object',
    );
  }
  const fiveFlat = { ...flat(), scores: [scores()[0], ...scores()] };
  assert.throws(
    () => validatePerceptionOutput(job(), JSON.stringify(fiveFlat)),
    'flat arrays are not broadened to deduplicate arbitrary extra entries',
  );
  assert.throws(
    () => validatePerceptionOutput({ ...job(), purpose: 'vision' }, JSON.stringify(nested())),
    'non-score outputs do not acquire a structural fallback',
  );
});

test('container depth, total nodes and array length have independent small bounds', () => {
  let deep: unknown = scores()[0];
  for (let index = 0; index < 10; index++) deep = { reference: deep };
  const root = flat();
  for (const invalid of [
    { ...root, scores: [deep] },
    {
      ...root,
      scores: [
        {
          reference: Array.from({ length: 16 }, () => scores()[0]),
          hierarchy: Array.from({ length: 16 }, () => scores()[1]),
          feedback: scores()[2],
          coherence: scores()[3],
        },
      ],
    },
    { ...root, scores: [{ hierarchy: Array.from({ length: 17 }, () => scores()[0]) }] },
  ])
    assert.throws(() => validatePerceptionOutput(job(), JSON.stringify(invalid)), /有界|上限/);
});

test('future scoring instructions require evidence and bands before scores, without an answer-shaped numeric placeholder', () => {
  const prompt = perceptionSystemPrompt('score', job().inputManifest),
    encoded = prompt.match(/<json_structure>\n([\s\S]+?)\n<\/json_structure>/)?.[1];
  assert.match(prompt, /游戏制作的证据评审员/u);
  assert(encoded);
  const template = JSON.parse(encoded);
  assert.equal(
    template.scores,
    undefined,
    'No score or null answer can be copied from the common template',
  );
  assert(!/"score"\s*:\s*(?:null|\d)/.test(prompt));
  for (const criterion of visualCriteria) assert(prompt.includes(criterion.id));
  assert(prompt.includes('criterion、evidenceIds、reason、band、score'));
  assert(prompt.includes('absent/minimal/partial/recognizable/close/faithful'));
  assert.match(prompt, /不能.*容器|不能.*嵌套/);
  assert(prompt.includes('actual-final'));
  const invalid = {
    ...template,
    summary: 'A real summary',
    scores: visualCriteria.map((criterion) => ({
      criterion: criterion.id,
      score: null,
      reason: 'Actual reason',
      evidenceIds: ['actual-final'],
    })),
  };
  assert.throws(
    () => validatePerceptionOutput(job(), JSON.stringify(invalid)),
    'null template placeholders cannot silently become scores',
  );
  for (const purpose of ['audio', 'vision'] as const) {
    const other = perceptionSystemPrompt(purpose, job().inputManifest);
    assert.doesNotMatch(other, /游戏|试玩|命中|战斗/u);
    assert.match(other, /围绕用户的问题/u);
    assert(!JSON.parse(other.match(/<json_structure>\n([\s\S]+?)\n<\/json_structure>/)![1]).scores);
    assert(other.includes('不输出scores'));
  }
});

test('explicit offline revalidation records the new version and derivation without network, rewriting original output/fees, or auto-upgrading old jobs', async (t) => {
  let requests = 0;
  t.mock.method(globalThis, 'fetch', async () => {
    requests++;
    throw Error('network forbidden');
  });
  const dir = await mkdtemp(join(tmpdir(), 'lm-score-containers-')),
    store = new Store(join(dir, 'private.sqlite')),
    original = job(),
    raw = JSON.stringify(nested()),
    usage = {
      id: original.usageId!,
      userId: 'owner',
      status: 'completed',
      totalTokens: 1932,
      completionTokens: 1821,
    };
  store.put('perception-job', 'owner', { ...original, ownerId: 'owner', key: sha('old intent') });
  store.put('perception-output', 'owner', { id: original.id, text: raw });
  store.put('usage', 'system', usage);
  const before = structuredClone(store.get('perception-job', original.id, 'owner')),
    service = new PerceptionService(store, {
      authorize: () => {
        throw Error('offline derivation cannot authorize a new request');
      },
    });
  try {
    assert.deepEqual(store.get('perception-job', original.id, 'owner'), before);
    assert.equal(service.get('owner', original.id).status, 'failed');
    const checked = service.revalidate('owner', original.id),
      receipt = store.list<any>('perception-validation', 'owner')[0];
    assert.equal(checked.visualScore, 62);
    assert.equal(checked.outputSha256, sha(raw));
    assert.equal(receipt.validatorVersion, perceptionValidatorVersion);
    assert.equal(receipt.previousStatus, 'failed');
    assert.equal(receipt.networkRequests, 0);
    assert.deepEqual(receipt.normalizationNotes, checked.normalizationNotes);
    assert.equal(checked.sourceVersion, original.sourceVersion);
    assert.equal(checked.referenceVersion, original.referenceVersion);
    assert.equal(checked.rubricVersion, original.rubricVersion);
    assert.deepEqual(store.get('perception-output', original.id, 'owner'), {
      id: original.id,
      text: raw,
    });
    assert.deepEqual(store.get('usage', usage.id, 'system'), usage);
    assert.equal(requests, 0);
  } finally {
    await service.close();
    store.close();
    await rm(dir, { recursive: true, force: true });
  }
});

test(
  'original archived e5b4e13f scoring reply unfolds exact duplicates without changing original grades, source or raw response',
  {
    skip: !process.env.LIGHTMAO_PRIVATE_PERCEPTION_FIXTURES,
  },
  async () => {
    const id = 'e5b4e13f-81b8-4a9f-ac79-cc7f3c9af73c',
      fixture = JSON.parse(
        await readFile(
          join(process.env.LIGHTMAO_PRIVATE_PERCEPTION_FIXTURES!, id + '.json'),
          'utf8',
        ),
      ) as { job: PerceptionJob; rawText: string; expectedRawSha256: string },
      before = structuredClone(fixture);
    assert.equal(fixture.job.id, id);
    assert.equal(
      sha(fixture.rawText),
      '5abb37a658d800c1619e0f71e67f8f2620d8a1e53e87d6d3a56a8879ea8acd9f',
    );
    assert.equal(fixture.expectedRawSha256, sha(fixture.rawText));
    const original = JSON.parse(fixture.rawText),
      { hierarchy, ...outerCanonical } = original.scores[0];
    assert.deepEqual(
      hierarchy[0],
      outerCanonical,
      'the duplicate must include every original reason and evidence field exactly',
    );
    const checked = validatePerceptionOutput(fixture.job, fixture.rawText);
    assert.deepEqual(checked.result.scores, hierarchy);
    assert.deepEqual(
      checked.result.scores!.map((criterion) => criterion.score),
      [58, 67, 52, 72],
    );
    assert.equal(checked.visualScore, 62);
    assert.equal(checked.outputSha256, fixture.expectedRawSha256);
    assert.equal(checked.rubricVersion, fixture.job.rubricVersion);
    assert.equal(checked.normalizationNotes?.length, 2);
    assert.deepEqual(fixture, before);
  },
);
