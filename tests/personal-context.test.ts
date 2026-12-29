import { deferred } from './helpers/personal.ts';
import { test, type TestContext } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, rm, writeFile, readFile } from 'node:fs/promises';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { Store } from '../packages/shared/store.ts';
import { Account, setupIndex, type RecordMessage } from '../apps/agent/personal/account.ts';
import {
  Activity,
  recognize,
  type ActivitySensor,
  type Sample,
} from '../apps/agent/personal/activity.ts';
import { PersonalSoulStore } from '../apps/agent/personal/soul.ts';
import { parseSample } from '../apps/agent/personal/sensor.ts';
import { materials, remember, forget, opportunity } from '../apps/agent/personal/context.ts';
import type { PersonalPreferences } from '../packages/shared/personal-agent.ts';

async function fixture(t: TestContext) {
  const dir = await mkdtemp(join(tmpdir(), 'lightmao-context-test-'));
  const db = new Store(join(dir, 'local.sqlite'));
  setupIndex(db);
  t.after(async () => {
    db.close();
    await rm(dir, { recursive: true, force: true });
  });
  const user = (owner = 'user-1', env = 'https://test.invalid') => new Account(db, owner, dir, env);
  const a = user();
  const change = (p: Partial<PersonalPreferences>) => a.configure(p, a.preferences().revision);
  let at = Date.now() - 120000;
  let fg: Sample | undefined;
  let probes = 0,
    captures = 0;
  const sensor: ActivitySensor = {
    snapshots: true,
    foreground: async () => {
      probes++;
      return fg;
    },
    excerpt: async () => {
      captures++;
      return '窗口可见 异常';
    },
  };
  const activity = new Activity(sensor, () => at);
  activity.select(a);
  const tick = async (s?: Sample, seconds = 10) => {
    fg = s;
    at += seconds * 1000;
    await activity.observe(a);
  };
  return {
    a,
    dir,
    db,
    user,
    activity,
    change,
    sensor,
    tick,
    counts: () => ({ probes, captures }),
    time: () => at,
  };
}
const window: Sample = {
  app: 'TextEdit',
  bundle: 'com.apple.TextEdit',
  title: '项目演示.txt',
  window: '54',
  idle: 3,
  key: '567',
};

test('one soul and local conversation per backend and user, invalid external changes never replace the accepted version', async (t) => {
  const f = await fixture(t),
    a = f.a,
    b = f.user('user-2'),
    c = f.user('user-1', 'https://prod.invalid');
  const store = new PersonalSoulStore(a),
    start = store.read();
  store.update({ ...start, action: 'write', content: 'only-user-a' });
  a.say('私密');
  remember(a, '尽量简短');
  a.saveDraft({ revision: 0, text: '草稿', attachments: [] });
  for (const other of [b, c]) {
    const soul = new PersonalSoulStore(other).read();
    assert.notEqual(start.path, soul.path);
    assert.doesNotMatch(soul.content, /only-user-a/);
    assert.equal(other.seq, 0);
    assert.equal(other.draft().text, '');
    assert.equal(other.memory().length, 0);
  }
  await writeFile(start.path, Buffer.from([255, 0, 255]));
  const corrupted = store.read();
  assert.ok(corrupted.issue);
  assert.equal(corrupted.content, 'only-user-a');
  const fixed = store.update({ ...corrupted, action: 'discard' });
  assert.equal(fixed.issue, undefined);
  assert.equal((await readFile(start.path, 'utf8')).trim(), 'only-user-a');
  assert.equal(store.update({ ...fixed, action: 'reset' }).content, start.content);
});

test('no observation before consent, foreground time ignores helpers, idle, gaps, title leakage and excluded IM', async (t) => {
  const f = await fixture(t);
  const im = {
    ...window,
    app: '飞书',
    bundle: 'com.bytedance.feishu',
    title: '机密群聊敏感标题',
    related: ['导出'],
  };
  await f.tick(window);
  await f.tick(window);
  assert.deepEqual(f.counts(), { probes: 0, captures: 0 });
  await writeFile(
    join(f.dir, 'system-inventory.json'),
    JSON.stringify({
      schema: 1,
      system: {},
      collectedAt: new Date().toISOString(),
      software: [
        { name: 'WeChat.app' },
        { name: 'WeChat' },
        { name: '飞书' },
        { name: 'DingTalk' },
        { name: 'SomePrivateApp' },
      ],
    }),
  );
  f.change({ history: true, recognizeIm: true, applications: false });
  await f.tick(im);
  await f.tick(im);
  await f.tick(im, 20);
  await f.tick({ ...im, idle: 125 });
  await f.tick(im);
  await f.tick(im, 400);
  await f.tick(im);
  await f.tick(undefined);
  await f.tick(window);
  await f.tick(window);
  const activity = await f.activity.overview(f.a);
  assert.equal(activity.im.length, 3);
  assert.equal(activity.im.find((i) => i.id === 'feishu')!.activeSeconds, 40);
  assert.equal(activity.im.find((i) => i.id === 'wechat')!.activeSeconds, 0);
  assert.equal(activity.recent.length, 0);
  assert.doesNotMatch(JSON.stringify(f.a.list('activity')), /机密|敏感标题|导出|567/);
  assert.equal(f.counts().captures, 0);
  f.change({ excluded: ['Feishu'] });
  assert.ok(!(await f.activity.overview(f.a)).im.some((i) => i.id === 'feishu'));
  f.change({ history: false });
  assert.equal(f.activity.list(f.a).length, 0);
  assert.equal((await f.activity.overview(f.a)).im.length, 0);
  assert.equal(recognize('WeChat Helper'), undefined);
  assert.equal(recognize('WXWork.exe'), 'wecom');
  assert.equal(recognize('Microsoft Teams'), 'teams');
});

test('on-device summaries require a supported stable window and explicit sharing, throttle, redact, purge and expire', async (t) => {
  const f = await fixture(t);
  f.change({ history: true });
  await f.tick(window);
  await f.tick(window);
  assert.equal(f.counts().captures, 0);
  f.change({ snapshots: true });
  const secrets = [
    '.env',
    '银行卡号码',
    'password field',
    '登录确认',
    'https://mail.example/',
    '账户支付',
  ];
  for (const title of secrets) {
    const fg = { ...window, title };
    await f.tick(fg);
    await f.tick(fg);
  }
  for (const [app, bundle] of [
    ['Google Chrome', 'com.google.Chrome'],
    ['WeChat', 'com.tencent.xinWeChat'],
    ['未知编辑器', 'cn.unknown'],
  ]) {
    const fg = { ...window, app, bundle, title: app === '未知编辑器' ? '本地笔记' : '不可见标题' };
    await f.tick(fg);
    await f.tick(fg);
  }
  assert.doesNotMatch(
    JSON.stringify(f.activity.list(f.a)),
    /不可见标题|银行卡|password|\.env|mail\.example/,
  );
  assert.equal(f.counts().captures, 0);
  await f.tick(window);
  await f.tick({ ...window, window: '55' });
  assert.equal(f.counts().captures, 0);
  await f.tick(window);
  await f.tick(window);
  await f.tick(window);
  assert.equal(f.counts().captures, 1);
  assert.deepEqual(f.activity.forModel(f.a, '刚才看了什么'), []);
  f.change({ shareSummaries: true });
  assert.ok(f.activity.forModel(f.a, '刚才看了什么').some((v) => v.excerpt?.includes('异常')));
  assert.deepEqual(f.activity.forModel(f.a, '你好'), []);
  for (let i = 0; i < 12; i++) {
    const fg = { ...window, title: '当前窗口 ' + i };
    await f.tick(fg, 100);
    await f.tick(fg);
  }
  assert.equal(f.counts().captures, 8);
  f.change({ pausedUntil: new Date(f.time() + 360000).toISOString() });
  assert.deepEqual(f.activity.forModel(f.a, '刚才看了什么'), []);
  const count = f.counts().probes;
  await f.tick(window);
  assert.equal(f.counts().probes, count);
  const rev = f.a.preferences().revision;
  f.activity.purge(f.a, f.time() - 3600000);
  assert.ok(f.a.preferences().revision > rev);
  assert.equal(f.activity.list(f.a).length, 0);
  f.change({ pausedUntil: undefined, retentionDays: 1 });
  await f.tick(window);
  await f.tick(window);
  assert.ok(f.activity.list(f.a).length);
  await f.tick(undefined, 2 * 86400);
  f.activity.maintain(f.a);
  assert.deepEqual(f.a.list('activity'), []);
});

test('late captures cannot be recorded after a pause, account switch, or purge and raw process payload is not accepted', async (t) => {
  const f = await fixture(t);
  f.change({ history: true, snapshots: true });
  for (const event of ['pause', 'switch', 'clear']) {
    f.activity.select(f.a);
    const started = deferred<void>(),
      gate = deferred<string>();
    f.sensor.excerpt = async () => {
      started.resolve();
      return gate.promise;
    };
    const sample = { ...window, key: event };
    await f.tick(sample, 100);
    const pending = f.tick(sample);
    await started.promise;
    if (event === 'pause') f.activity.pause();
    if (event === 'switch') f.activity.select(f.user('other'));
    if (event === 'clear') f.activity.purge(f.a, 0);
    gate.resolve('过期的隐私摘录');
    await pending;
    assert.deepEqual(f.a.list('activity'), []);
  }
  assert.deepEqual(parseSample({ ...window, env: 'sensitive', args: ['unexpected'] }), window);
  assert.equal(parseSample({ ...window, key: '../../escape' }), undefined);
});

test('only deliberate memory survives. removed sources and local excerpts never enter a prompt. suggestions are bounded', async (t) => {
  const { a, change } = await fixture(t);
  const source = a.say('记住 旧偏好', { role: 'user' });
  const note = remember(a, '旧偏好', source.id);
  a.say('不外传的聊天片段', { localOnly: true });
  a.say('活动材料', { sourceVersion: 1 });
  forget(a, note);
  const recent = a.say('请问现在的偏好', { role: 'user' });
  assert.doesNotMatch(JSON.stringify(materials(a, [], recent).context), /旧偏好|不外传|活动材料/);
  assert.ok(a.get<RecordMessage>('message', source.id)?.localOnly);
  change({ initiative: 'quiet', quietStart: 0, quietEnd: 0 });
  assert.equal(opportunity(a, 'one', '不要发送', {}), undefined);
  change({ initiative: 'balanced' });
  assert.ok(opportunity(a, 'one', '相关建议', {}));
  assert.equal(opportunity(a, 'two', '第二条', {}), undefined);
  assert.equal(opportunity(a, 'one', '不要重复', {}), undefined);
});

test('clearing or expiring history redacts dependent replies without removing user instructions, memory or project messages', async (t) => {
  const { a, change, activity, time } = await fixture(t);
  change({ history: true, retentionDays: 1 });
  a.say('请保留我确认过的要求', { role: 'user' });
  a.say('屏幕上的临时文件名', {
    sourceVersion: 1,
    sourceFrom: new Date(time() - 90000000).toISOString(),
  });
  a.say('近期看过的活动', { sourceVersion: 1 });
  a.say('项目已交回材料', { kind: 'result' });
  remember(a, '保留独立偏好');
  activity.expire(a);
  assert.doesNotMatch(JSON.stringify(a.page()), /临时文件名/);
  assert.match(JSON.stringify(a.page()), /近期看过的活动/);
  activity.purge(a, 0);
  const messages = a.page().messages;
  assert.equal(messages.length, 4);
  assert.doesNotMatch(JSON.stringify(messages), /近期看过的活动/);
  assert.match(messages[0].text, /确认过的要求/);
  assert.match(messages.at(-1)!.text, /交回材料/);
  assert.equal(a.historyRevision, 2);
  assert.equal(a.memory()[0].text, '保留独立偏好');
});

test('local priorities expire at calendar boundaries without being turned into a memory or resurrected by stale settings', async (t) => {
  const { focusRequest } = await import('../apps/agent/personal/attention.ts');
  const { a, change } = await fixture(t);
  const time = new Date(2026, 11, 29, 9, 42);
  const focus = focusRequest('上午我只看演示的消息', time)!;
  assert.equal(focus.focusUntil, new Date(2026, 11, 29, 12).toISOString());
  assert.equal(
    focusRequest('本周我最关注年底总结', time)?.focusUntil,
    new Date(2027, 0, 4, 0).toISOString(),
  );
  assert.equal(focusRequest('我最关注什么？'), undefined);
  assert.equal(focusRequest('今天我最关注汇报，帮我整理一下'), undefined);
  const past = change({ ...focus, focusUntil: new Date(Date.now() - 100).toISOString() });
  assert.equal(a.preferences().focus, '');
  assert.throws(() => a.configure({ history: true }, past.revision), /设置/);
  assert.equal(a.preferences().history, false);
  assert.equal(a.memory().length, 0);
  change(focusRequest('现在先看发版', time)!);
  assert.equal(a.preferences().focus, '发版');
});

test('an empty window sample can retry after the cooldown, without continuous captures or retaining pixels', async (t) => {
  const f = await fixture(t);
  f.change({ history: true, snapshots: true });
  let count = 0;
  f.sensor.excerpt = async () => (++count === 1 ? undefined : '窗口可见 failed');
  await f.tick(window);
  await f.tick(window);
  assert.equal(count, 1);
  for (let i = 0; i < 8; i++) await f.tick(window);
  assert.equal(count, 1);
  await f.tick(window);
  assert.equal(count, 2);
  assert.equal(f.activity.list(f.a)[0].excerpt, '窗口可见 failed');
  for (let i = 0; i < 12; i++) await f.tick(window);
  assert.equal(count, 2);
});
