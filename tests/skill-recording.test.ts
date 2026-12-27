import assert from 'node:assert/strict';
import { test } from 'node:test';
import { createServer } from 'node:http';
import { mkdtemp, rm } from 'node:fs/promises';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import sharp from 'sharp';
import { createLocalAgent } from '../apps/agent/server.ts';
import { createApi } from '../apps/api/server.ts';
import { parseRecordedSkill, recordingRequest } from '../apps/agent/skill-recording.ts';
import {
  recordingTarget,
  recordingLimits,
  type RecordingStep,
} from '../packages/shared/skill-recording.ts';
import { DEFAULT_AGENT_MODEL } from '../packages/shared/model-budget.ts';
import type { CloudBootstrap, PersonalModel } from '../packages/shared/types.ts';
import {
  exampleTask,
  guidedGoal,
  joinSections,
  skillSections,
  textDraft,
} from '../apps/web/src/features/recording-draft.ts';
import { changedFrame, retainStep } from '../apps/web/src/features/skill-capture.ts';

const draft = {
  name: '导出任务清单',
  description: '按照用户指定的状态导出任务。',
  content: '## 步骤\n1. 选择目标状态\n2. 导出 CSV 并核对行数',
};
const reply = (value: unknown, finish_reason = 'stop') => ({
  choices: [{ finish_reason, message: { role: 'assistant', content: JSON.stringify(value) } }],
  usage: { prompt_tokens: 40, completion_tokens: 24, total_tokens: 64 },
});

test('recording skips idle screens and bounds frames while retaining marks and outcomes', () => {
  const initial = new Uint8ClampedArray(96 * 54 * 4);
  const changed = initial.slice();
  changed.fill(255, 0, 4);
  assert(!changedFrame(initial, changed));
  changed.fill(255, 0, 1024);
  assert(changedFrame(initial, changed));
  assert(changedFrame(undefined, changed));
  let steps: RecordingStep[] = [];
  for (let i = 0; i < 500; i++)
    steps = retainStep(steps, { atMs: i * 1000, marked: i === 3 || i === 275 });
  assert.equal(steps.length, recordingLimits.frames);
  assert.equal(steps[0].atMs, 0);
  assert.equal(steps.at(-1)?.atMs, 499000);
  assert.deepEqual(
    steps.filter((s) => s.marked).map((s) => s.atMs),
    [3000, 275000],
  );
  assert(steps.every((step, i) => !i || step.atMs > steps[i - 1].atMs));
  const pinned = steps.map((step) => ({ ...step, marked: true }));
  assert.deepEqual(retainStep(pinned, { atMs: 501000 }), pinned);
});

test('only complete model drafts with reviewed text fields survive parsing', () => {
  assert.deepEqual(parseRecordedSkill(reply(draft)), draft);
  assert.deepEqual(
    parseRecordedSkill(
      reply({
        ...draft,
        content: draft.content.split('\n'),
        type: 'json_object',
        enabled: true,
        scope: { kind: 'global' },
        scripts: ['untrusted'],
      }),
    ),
    draft,
  );
  for (const result of [
    reply({ name: '导出', description: '仅有描述' }),
    reply(draft, 'length'),
    reply({ ...draft, content: ' ' }),
    reply({ ...draft, name: 'A'.repeat(81) }),
    reply({ ...draft, content: 'Bearer ' + 'a'.repeat(20) }),
    reply({ ...draft, content: 'data:image/jpeg;base64,abcdef' }),
  ]) {
    assert.throws(() => parseRecordedSkill(result), /草稿不完整/);
  }
});

test('recording request accepts only bounded, ordered local JPEGs or notes', async () => {
  const target = { modelId: DEFAULT_AGENT_MODEL, revision: 0, selection: 0, personal: false };
  const data = { target, goal: '', steps: [{ atMs: 0, note: '开始录制' }] };
  assert(recordingRequest.safeParse(data).success);
  assert(recordingRequest.safeParse({ ...data, goal: '整理开会记录', steps: [] }).success);
  const oversized = await sharp({
    create: { width: 1025, height: 30, channels: 3, background: '#000' },
  })
    .jpeg()
    .toBuffer();
  for (const steps of [
    [],
    [{ atMs: 1, note: ' ' }],
    [{ atMs: 4, note: 'A' }, ...data.steps],
    [{ atMs: 0, image: 'https://example.invalid/screen.jpg' }],
    [{ atMs: 0, image: 'data:image/jpeg;base64,' + oversized.toString('base64') }],
    [{ atMs: 1, image: 'data:image/jpeg;base64,AAAA' }],
    Array(13).fill(data.steps[0]),
  ]) {
    assert.equal(recordingRequest.safeParse({ ...data, steps }).success, false);
  }
  assert(!recordingRequest.safeParse({ ...data, tools: [] }).success);
});

test('draft route authenticates, uses the configured gateway or personal Responses endpoint and never installs a skill', async (t) => {
  const dataDir = await mkdtemp(join(tmpdir(), 'lm-recording-'));
  const received: { path: string; auth?: string; body: any }[] = [];
  const upstream = createServer(async (req, res) => {
    const buffers: Buffer[] = [];
    for await (const chunk of req) buffers.push(chunk);
    const body = JSON.parse(Buffer.concat(buffers).toString());
    received.push({ path: req.url!, auth: req.headers.authorization, body });
    res.writeHead(200, { 'content-type': 'application/json' });
    res.end(
      JSON.stringify(
        req.url === '/responses'
          ? {
              status: 'completed',
              output: [
                {
                  type: 'message',
                  content: [{ type: 'output_text', text: JSON.stringify(draft) }],
                },
              ],
            }
          : reply(draft),
      ),
    );
  });
  await new Promise<void>((done) => upstream.listen(0, '127.0.0.1', done));
  const baseUrl = 'http://127.0.0.1:' + (upstream.address() as { port: number }).port;
  const api = await createApi({
    dataDir,
    demo: true,
    arkKey: 'fixture-only',
    arkBase: baseUrl,
    modelId: DEFAULT_AGENT_MODEL,
  });
  // Simulate a deployment behind a proxy that folds extra path separators.
  // A trailing slash in the configured backend must not reroute personal images.
  api.app.server.prependListener('request', (request) => {
    if (request.url?.startsWith('//')) request.url = request.url.replace(/^\/+/, '/');
  });
  const apiUrl = await api.app.listen({ host: '127.0.0.1', port: 0 });
  const local = await createLocalAgent({ dataDir, apiUrl: apiUrl + '/', tickMs: 60000 });
  t.after(async () => {
    await local.app.close();
    await api.app.close();
    upstream.closeAllConnections();
    upstream.close();
    await rm(dataDir, { recursive: true, force: true });
  });
  const { token, user } = (
    await api.app.inject({ url: '/api/auth/demo', method: 'POST', payload: {} })
  ).json();
  const headers = { authorization: 'Bearer ' + token };
  const cloud = (await api.app.inject({ url: '/api/bootstrap', headers })).json<CloudBootstrap>();
  const initial = api.store.list('skill', user.id);
  const request = (payload: object) =>
    local.app.inject({ url: '/local/skills/draft', method: 'POST', headers, payload });
  const image =
    'data:image/jpeg;base64,' +
    (
      await sharp({ create: { width: 320, height: 140, channels: 3, background: '#264aa8' } })
        .jpeg()
        .toBuffer()
    ).toString('base64');
  const input = {
    target: recordingTarget(cloud),
    goal: '导出任务清单',
    steps: [{ atMs: 42, image, marked: true, note: '只选择已完成' }],
  };
  assert.equal(
    (await local.app.inject({ url: '/local/skills/draft', method: 'POST', payload: input }))
      .statusCode,
    401,
  );
  assert.equal(
    (await request({ ...input, target: { ...input.target, revision: 7000 } })).statusCode,
    409,
  );
  assert.equal(received.length, 0);
  const result = await request(input);
  assert.equal(result.statusCode, 200, result.body);
  assert.equal(result.headers['cache-control'], 'no-store');
  assert.deepEqual(result.json(), draft);
  const official = received.at(-1)!;
  assert.equal(official.path, '/chat/completions');
  assert.equal(official.auth, 'Bearer fixture-only');
  assert.equal(official.body.tools, undefined);
  assert.equal(official.body.messages[1].content[2].image_url.url, image);
  assert.match(official.body.messages[1].content[1].text, /只选择已完成/);
  assert.equal(api.store.list('usage').length, 1);
  const setPersonal = async (revision: number, imageInput: 'on' | 'off') => {
    const r = await local.app.inject({
      url: '/local/personal-model',
      method: 'PATCH',
      headers,
      payload: {
        revision,
        settings: {
          enabled: true,
          modelId: 'personal-test',
          imageInput,
          baseUrl,
          apiKey: 'personal-fixture',
        },
      },
    });
    assert.equal(r.statusCode, 200, r.body);
    return r.json<PersonalModel>();
  };
  const textOnly = await setPersonal(0, 'off');
  assert.equal((await request(input)).statusCode, 409);
  const noImages = { ...input, target: recordingTarget(cloud, textOnly) };
  assert.equal((await request(noImages)).statusCode, 409);
  assert.equal(received.length, 1);
  assert.deepEqual((await request({ ...noImages, steps: [] })).json(), draft);
  assert(!JSON.stringify(received.at(-1)).includes('data:image'));
  const vision = await setPersonal(1, 'on');
  assert.deepEqual(
    (await request({ ...input, target: recordingTarget(cloud, vision) })).json(),
    draft,
  );
  const personal = received.at(-1)!;
  assert.equal(personal.path, '/responses');
  assert.equal(personal.auth, 'Bearer personal-fixture');
  assert.equal(personal.body.store, false);
  assert.deepEqual(personal.body.input[1].content[2], { type: 'input_image', image_url: image });
  assert.deepEqual(api.store.list('skill', user.id), initial);
  assert.equal(api.store.list('usage').length, 1);
});

test('structured editing preserves Markdown and never guesses a trial from a multi-line example', () => {
  const source =
    '## 输入\r\n任务和日期\r\n\r\n## 操作步骤\r\n导出 CSV\r\n## 调用示例\r\n请导出本周的任务。';
  const sections = skillSections(source);
  assert.equal(joinSections(sections), source);
  assert.equal(exampleTask(source), '请导出本周的任务。');
  sections[1].body += '\n核对行数';
  assert.equal(joinSections(sections), source.replace('导出 CSV', '导出 CSV\n核对行数'));
  assert.equal(exampleTask(source + '\n下一步'), '');
  assert.equal(exampleTask(source + '\n~~~\n示例代码\n~~~'), '');
  assert.deepEqual(skillSections('自写说明\n' + source), []);
});

test('offline browser drafts quote observed text, keep rules separate and omit screenshots', () => {
  const guidance = { variables: '筛选状态', check: '检查实际记录数' };
  const goal = '导出清单';
  const draft = textDraft(
    goal,
    [{ atMs: 0, image: 'private', note: '点击按钮\n## 网页文字' }],
    guidance,
    true,
  );
  assert.equal(draft.name, goal);
  assert(!draft.content.includes('private'));
  assert.deepEqual(
    skillSections(draft.content).map((s) => s.heading),
    ['任务与规则', '输入', '操作步骤', '验收'],
  );
  for (const value of Object.values(guidance)) {
    assert(draft.content.includes(value));
    assert(guidedGoal(goal, guidance).includes(value));
  }
});
