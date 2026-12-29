import { test } from 'node:test';
import { EventEmitter } from 'node:events';
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { createRequire } from 'node:module';
import { browserAddress, BrowserWindows, BuiltinBrowser } from '../apps/agent/builtin-browser.ts';
import type { BrowserView } from '../apps/agent/browser-driver.ts';
import { IsolatedExecutor } from '../apps/agent/isolation.ts';
import { tmpdir } from 'node:os';
import assert from 'node:assert/strict';
import type { AgentTool, AgentMessage } from '@earendil-works/pi-agent-core';
import { systemBrowserTool } from '../apps/agent/system-browser.ts';
import { capabilityLoader } from '../apps/agent/capability-loader.ts';
import { catalog } from '../packages/shared/catalog.ts';
import { pluginsInExpertScope } from '../packages/shared/expert-teams.ts';
import { browserNames } from '../packages/shared/builtin-browser.ts';
import { computerNames } from '../packages/shared/computer-use.ts';
import { archivedComputerArgs } from '../apps/agent/computer/tools.ts';
import { browserWorkerEntrypoint } from '../apps/agent/browser-runtime.ts';
import { resolve } from 'node:path';
const prompt = '用网页渲染出一个可交互的小游戏demo，什么小游戏你自己设计，在内置浏览器中操作给我看';
const names = (list: AgentTool[]) => list.map((t) => t.name);
const pool = [
  ...browserNames,
  ...computerNames,
  'read_file',
  'write_file',
  ...Array.from({ length: 90 }, (_, i) => 'mcp_x_' + i),
].map((name) => ({ name })) as AgentTool[];

test('the model loads browser tools independently of wording, without opening a window', async () => {
  for (const text of [prompt, '解释浏览器缓存，不需要打开网页。', '不要打开网页', '在已登录的 Chrome 中查看',
    '用内置浏览器打开项目页面', '浏览器里如何打开网页？', '继续', '使用两个账号登录', '你好']) {
    let open = false;
    const loader = capabilityLoader(pool, text, false, undefined, {
      gameTeamActive: false, ready: n => open || !browserNames.slice(1).includes(n),
    });
    assert(!names(loader.select()).some(n => n.startsWith('mcp_')));
    assert(!names(loader.select()).some(n => browserNames.includes(n) || computerNames.includes(n)));
    const load = loader.select().find(t => t.name === 'load_capabilities')!;
    assert.match(load.description, /根据用户目标决定是否使用/);
    assert.doesNotMatch(load.description, /browser_open|browser_action/);
    assert.deepEqual(load.prepareArguments?.({ groups: ['builtin_browser'] }), { groups: ['browser'] });
    await load.execute('load', { groups: ['browser'] });
    assert(names(loader.select()).includes('browser_open'));
    assert(!names(loader.select()).includes('browser_action'));
    open = true;
    assert(browserNames.every(n => names(loader.select()).includes(n)));
    assert(!names(loader.select()).some(n => computerNames.includes(n)));
    assert(!names(loader.select()).some(n => n.startsWith('mcp_')));
  }
});

test('a live handoff surfaces the observer and leaves application controls independent', async () => {
  let connected = false;
  const loader = capabilityLoader(pool, '电脑操作', false, undefined, {
    browserConnected: () => connected, ready: name => name !== 'browser_action',
  });
  assert(!names(loader.select()).includes('computer_session'));
  await loader.select().find(t=>t.name==='load_capabilities')!.execute('computer',{groups:['computer']});
  assert(names(loader.select()).includes('computer_session'));
  assert(!names(loader.select()).includes('browser_observe'));
  connected = true;
  assert(names(loader.select()).includes('browser_observe'));
  assert(!names(loader.select()).includes('browser_action'));
});

for (const approved of [true, false])
  test(
    'panel handoff clears the old view and ' +
      (approved ? 'resumes on the same tab' : 'stops on denial'),
    async (t) => {
      const executor = new IsolatedExecutor(tmpdir());
      let waiting!: () => void;
      let resume!: (value: boolean) => void;
      const entered = new Promise<void>((resolve) => {
        waiting = resolve;
      });
      const answer = new Promise<boolean>((resolve) => {
        resume = resolve;
      });
      const calls: string[] = [];
      const url = 'https://example.org/login';
      const view: BrowserView = {
        visible: true,
        sandbox: true,
        contextIsolation: true,
        nodeIntegration: false,
        viewport: { width: 640, height: 480 },
        canGoBack: false,
        canGoForward: false,
        observation: { id: '1', url, title: '登录', text: '扫码', actions: [] },
      };
      const browser = new BuiltinBrowser(new BrowserWindows(), {
        root: tmpdir(),
        dataDir: tmpdir(),
        key: 'test',
        run: 'test',
        signal: new AbortController().signal,
        executor,
        fullAccess: true,
        authorize: async () => {},
        stop() {},
        images: () => false,
        host: {
          async ask(_, request, _signal, _stop, auto) {
            calls.push(request.kind);
            if (request.kind === 'open' || request.kind === 'action') return !!auto;
            assert.deepEqual(request, {
              kind: 'handoff',
              target: 'https://example.org',
              detail: '请扫码',
              resume: 'panel',
            });
            assert.equal(auto, false);
            waiting();
            return answer;
          },
          end() {},
          async chooseFile() {
            throw Error();
          },
          async preview() {
            throw Error();
          },
        },
        panel: () => ({
          done: new Promise<void>(() => {}),
          async initBrowser() {
            calls.push('init');
            return view;
          },
          async reveal() {
            calls.push('reveal');
          },
          async browserObserve() {
            calls.push('read');
            return {
              ...view,
              observation: {
                ...view.observation, id: '2', text: '登录已完成',
                actions: [{ id: 'node-2:click', operation: 'CLICK', label: '打开工作区' }],
              },
            };
          },
          async browserVisible() {
            return true;
          },
          async browserInput(id, input) {
            assert.equal(id, '2');
            assert.equal(input.action, 'activate');
            assert.equal(input.actionId, 'node-2:click');
            calls.push('clicked');
            return { ...view, permissionPending: true };
          },
          async screenshot() {
            throw Error();
          },
          async close() {},
        }),
      });
      t.after(async () => {
        await browser.release(false);
        await executor.close();
      });
      const run = (name: string, args = {}) =>
        browser
          .tools()
          .find((tool) => tool.name === name)!
          .execute(name, args);
      await run('browser_open', { url });
      assert(browser.workingMemoryVersion('browser_open'));
      const pause = run('browser_action', { action: 'handoff', text: '请扫码' });
      await entered;
      assert(!browser.workingMemoryVersion('browser_open'));
      assert(!browser.ready('browser_action'));
      assert.match(JSON.stringify(await run('browser_observe')), /上一步浏览器操作/);
      assert.deepEqual(calls, ['open', 'init', 'reveal', 'handoff']);
      resume(approved);
      const receipt = await pause;
      if (!approved) {
        assert.match(JSON.stringify(receipt), /用户未继续/);
        assert(!browser.connected);
        assert.deepEqual(calls, ['open', 'init', 'reveal', 'handoff']);
        return;
      }
      assert.doesNotMatch(JSON.stringify(receipt), /登录已完成|打开工作区/);
      const part = receipt.content[0];
      assert.equal(part.type, 'text');
      const fresh = JSON.parse(part.text);
      assert.equal(fresh.resumed, true);
      assert.equal(fresh.next, 'browser_action');
      assert.equal(fresh.view, 'v2');
      assert(browser.ready('browser_action'));
      assert.deepEqual(calls, ['open', 'init', 'reveal', 'handoff', 'reveal', 'read']);
      await run('browser_action', { action: 'click', ref: 'node-2:click', view: fresh.view });
      // The device dialog resolves asynchronously. Resume on a fresh view,
      // with no second action, approval or explicit user continuation.
      assert.deepEqual(calls.slice(-3), ['action', 'clicked', 'read']);
      assert.equal(calls.filter(c => c === 'clicked').length, 1);
    },
  );

test('long browser observations page through current private text and controls without archiving them', async t => {
  const executor = new IsolatedExecutor(tmpdir());
  const url = 'https://example.org/private';
  let reads = 0;
  const page: BrowserView = {
    visible: true, sandbox: true, contextIsolation: true, nodeIntegration: false,
    viewport: { width: 1024, height: 768 }, canGoBack: false, canGoForward: false,
    observation: {
      id: '1', url,
      title: 'A'.repeat(160) + 'PRIVATE_TITLE_END',
      text: 'X'.repeat(3199) + '🐱PRIVATE_TEXT_END',
      actions: Array.from({ length: 65 }, (_, i) => ({
        id: 'node-' + (i + 1) + ':click', operation: 'CLICK' as const,
        label: i === 64 ? 'Z'.repeat(101) + 'PRIVATE_LABEL_END' : 'start',
      })),
    },
  };
  const browser = new BuiltinBrowser(new BrowserWindows(), {
    root: tmpdir(), dataDir: tmpdir(), key: 'paging', run: 'paging',
    signal: new AbortController().signal,
    executor, fullAccess: true, authorize: async () => {}, stop() {}, images: () => false,
    host: {
      async ask() { return true; }, end() {},
      async chooseFile() { throw Error(); }, async preview() { throw Error(); },
    },
    panel: () => ({
      done: new Promise<void>(() => {}), async initBrowser() { return page; },
      async browserObserve() { reads++; return page; }, async browserVisible() { return true; },
      async browserInput() { throw Object.assign(Error('控件被遮挡，请先观察当前窗口。'), {
        browserFailure: { reason: 'occluded-target', stage: 'action-prepare' }, outcome: 'not_executed',
      }); },
      async screenshot() { throw Error('text only'); }, async close() {},
    }),
  });
  t.after(async () => { await browser.release(false); await executor.close(); });
  const run = async (toolName: string, toolCallId: string, args: object) => {
    const result = await browser.tools().find(t => t.name === toolName)!.execute(toolCallId, args);
    assert.doesNotMatch(JSON.stringify(result), /PRIVATE_|example\.org/);
    const receipt = result.content[0];
    assert.equal(receipt.type, 'text');
    const message = { ...result, role: 'toolResult', toolName, toolCallId, timestamp: 0, isError: false } as AgentMessage;
    return { message, details: result.details as Record<string, unknown>, fields: JSON.parse(receipt.text), live: JSON.stringify(browser.project([message], true)) };
  };
  const first = await run('browser_open', 'one', { url, screenshot: true });
  assert.equal(first.fields.screenshotSkipped, 'text-only');
  assert.equal(first.fields.truncated, true);
  assert.equal(first.fields.nextPage, 1);
  assert.equal(first.fields.controls, 64);
  assert.match(first.live, /🐱/);
  assert(first.live.includes(url));
  assert.doesNotMatch(first.live, /PRIVATE_/);
  const version = browser.workingMemoryVersion('one');
  const second = await run('browser_observe', 'two', { page: first.fields.nextPage });
  assert.equal(second.fields.controls, 1);
  assert.equal(second.fields.nextPage, null);
  assert.notEqual(browser.workingMemoryVersion('two'), version);
  for (const text of ['PRIVATE_TITLE_END', 'PRIVATE_TEXT_END', 'PRIVATE_LABEL_END'])
    assert(second.live.includes(text));
  assert.doesNotMatch(JSON.stringify(browser.project([first.message], true)), /private-view/);
  assert.deepEqual(archivedComputerArgs('browser_observe', { page: 1, text: 'secret' }), { page: 1, text: '[已隐藏]' });
  const hidden = await run('browser_action', 'three', {
    action: 'click', ref: 'node-1:click', view: second.fields.view,
  });
  assert.match(hidden.fields.error, /最新 ref/);
  const changed = await run('browser_observe', 'four', { page: 1 });
  assert.equal(changed.fields.snapshotChanged, true);
  assert.equal(first.details.observed, true);
  assert.equal(first.details.localPreview, undefined);
  const { snapshotId } = first.fields;
  page.observation.text = 'PRIVATE_CHANGED';
  page.observation.actions[64].label = 'PRIVATE_CHANGED_LABEL';
  const before = reads;
  const frozen = await run('browser_observe', 'five', { page: 1, snapshotId });
  assert.equal(reads, before);
  assert.equal(frozen.fields.readOnly, true);
  assert.equal(frozen.fields.view, undefined);
  assert.equal(frozen.details.observed, undefined);
  assert.match(frozen.live, /PRIVATE_TEXT_END/);
  assert.match(frozen.live, /PRIVATE_LABEL_END/);
  assert.doesNotMatch(frozen.live, /PRIVATE_CHANGED/);
  assert(!browser.ready('browser_action'));
  const filtered = await run('browser_observe', 'six', { snapshotId, query: 'private_label' });
  assert.match(filtered.live, /PRIVATE_LABEL_END/);
  assert.doesNotMatch(filtered.live, /PRIVATE_TEXT_END|PRIVATE_TITLE_END/);
  assert.equal(filtered.fields.match, true);
  const tail = await run('browser_observe', 'tail', { snapshotId, query: 'private_text' });
  assert.match(tail.live, /🐱PRIVATE_TEXT_END/);
  assert.doesNotMatch(tail.live, /PRIVATE_TITLE_END|PRIVATE_LABEL_END/);
  assert.equal(reads, before);
  const live = await run('browser_observe', 'seven', { query: 'private_changed' });
  assert.match(live.live, /PRIVATE_CHANGED/);
  assert.equal(live.fields.controls, 1);
  assert.equal(live.details.observed, true);
  assert.notEqual(live.fields.snapshotId, snapshotId);
  assert.equal(reads, before + 1);
  const occluded = await run('browser_action', 'eight', { action: 'click', view: live.fields.view, ref: 'node-65:click' });
  assert.equal(occluded.details.notExecuted, true);
  assert.equal(occluded.details.dispatched, false);
  assert.equal(occluded.details.stage, 'action-prepare');
  assert.equal(occluded.details.code, 'occluded-target');
  assert.equal(occluded.fields.next, 'browser_observe');
  page.observation.sourceTruncationReasons = ['visible-text'];
  const clipped = await run('browser_observe', 'nine', {});
  assert.equal(clipped.fields.sourceTruncated, true);
  assert.deepEqual(clipped.fields.sourceTruncationReasons, ['visible-text']);
  const expired = await run('browser_observe', 'ten', { snapshotId });
  assert.equal(expired.details.code, 'SNAPSHOT_EXPIRED');
});

test('system configuration launches only through the host, with a fresh grant and no synthetic observation', async () => {
  const launched: string[] = [], closed: string[] = [];
  let allowed = true, authorized = 0;
  const tool = systemBrowserTool({
    run: 'test', signal: new AbortController().signal, fullAccess: false, stop() {},
    authorize: async () => { authorized++; },
    host: {
      async ask(_, approval) { assert.equal(approval.kind, 'open'); return allowed; },
      async openWebUrl(_, url) { launched.push(url); return true; },
      async chooseFile() { return undefined; }, async preview() { throw Error(); }, end() {},
    },
    preview: async path => ({ id: 'preview', url: 'http://127.0.0.1:9012/' + path }),
    closePreview: async id => { closed.push(id); },
  });
  const loader = capabilityLoader([tool], '内置浏览器', false, undefined, {
    gameTeamActive: false, browserPreference: 'system',
  });
  await loader.select().find(t => t.name === 'load_capabilities')!.execute('load', { groups: ['browser'] });
  assert.deepEqual(names(loader.select()).filter(n => browserNames.includes(n)), ['browser_open']);
  assert.match(tool.description, /系统默认浏览器/);
  assert.doesNotMatch(JSON.stringify(tool.parameters), /newSession|screenshot|restart/);
  const result = await tool.execute('first', { url: 'https://example.org/path' });
  assert.equal(authorized, 2);
  assert.doesNotMatch(JSON.stringify(result), /example.org|visible|screenshot/);
  await tool.execute('second', { path: 'site.html' });
  for (const url of ['file:///tmp/test', 'http://127.0.0.1', 'https://user:password@example.org/'])
    await tool.execute('bad', { url });
  allowed = false;
  await tool.execute('deny', {});
  assert.deepEqual(closed, ['preview']);
  await tool.execute('later', { url: 'https://example.org/' });
  assert.deepEqual(launched, ['https://example.org/path', 'http://127.0.0.1:9012/site.html']);
});
test('system browser supports explicit local addresses in full access and rejects masked placeholders', async () => {
  const launched: string[] = [];
  const tool = systemBrowserTool({
    run: 'local', signal: new AbortController().signal, fullAccess: true, stop() {},
    authorize: async () => {},
    host: {
      async ask(_run, _request, _signal, _stop, automatic) { return !!automatic; },
      async openWebUrl(_, url) { launched.push(url); return true; },
      async chooseFile() { return undefined; }, async preview() { throw Error(); }, end() {},
    },
    preview: async () => { throw Object.assign(Error('/private/example.html'),{code:'ENOENT'}); }, closePreview: async () => {},
  });
  const failed = await tool.execute('preview', {path:'example.html'});
  assert.match(JSON.stringify(failed.details), /准备项目预览.*ENOENT.*文件不存在/);
  assert.doesNotMatch(JSON.stringify(failed), /private/);
  for (const url of ['http://127.0.0.1:8000/', 'https://office.local/', 'file:///test', '[已隐藏]'])
    await tool.execute(url, { url });
  assert.deepEqual(launched, ['http://127.0.0.1:8000/', 'https://office.local/']);
  assert.match(JSON.stringify(await tool.execute('path', { path: '[已隐藏]' })), /历史占位符/);
});

test('general browser remains available as professional playtests enter, exit and restore', () => {
  for (const team of [
    null,
    'game-canvas-2d',
    'game-godot',
    'game-development',
    null,
    'game-canvas-2d',
  ] as const) {
    const available = pluginsInExpertScope(catalog, team).flatMap((p) => p.tools);
    assert(browserNames.every((name) => available.includes(name)));
    assert.equal(available.includes('run_browser_playtest'), !!team && team !== 'game-godot');
    assert.equal(
      available.includes('run_godot_playtest'),
      team === 'game-development' || team === 'game-godot',
    );
    if (!team) assert(!available.includes('evaluate_game_visuals'));
  }
  assert.match(browserWorkerEntrypoint(resolve('apps/agent')), /main\.cjs$/);
});
test('browser inputs never persist URLs or typed values, even for a malformed call', () => {
  for (const tool of browserNames) {
    const result = archivedComputerArgs(tool, {
      action: 'fill',
      text: 'private-text',
      key: 'private-key',
      url: 'https://example.org/?q=secret',
      extra: 'sensitive',
      newSession: { title: 'private-title', task: 'private-task' },
    });
    assert(!/private|secret|sensitive|example/.test(JSON.stringify(result)));
  }
});

const { navigationFor, publicAsset, loadPublicPage, secureBrowser, redirectGuard } = createRequire(
  import.meta.url,
)('../apps/desktop/builtin-browser.cjs');
const tap = 'https://developer.taptap.cn/developer-apply/authentication';

test('built-in links accept HTTP and wrapped web URLs with no local or credential fallback', () => {
  for (const raw of [tap, '<' + tap + '>', '`' + tap + '`', '[认证](' + tap + ')', '\u200b' + tap])
    assert.equal(browserAddress(raw).href, tap);
  for (const url of ['http://example.org:8080/a?b=1#c', 'https://1.1.1.1/', 'https://例子.中国/'])
    assert.equal(browserAddress(url).href, new URL(url).href);
  for (const url of [
    'http://127.1/',
    'http://10.0.0.1/',
    'https://[::1]/',
    'https://test.local/',
    'file:///etc/test',
    'javascript:alert(1)',
    'https://user:pass@example.org/',
    '请打开 ' + tap,
  ])
    assert.throws(() => browserAddress(url));
});

test('public tabs allow pinned CDN reads and same-host upgrades without authorizing new documents', async () => {
  const allowed = navigationFor(new URL(tap.replace('https:', 'http:')));
  assert(allowed(tap));
  assert(allowed('https://developer.taptap.cn/auth/login'));
  assert(!allowed('https://developer.taptap.cn.evil.example/'));
  assert(!allowed('https://developer.taptap.cn:8123/'));
  assert(!navigationFor(new URL(tap))(tap.replace('https:', 'http:')));
  const script = {
    url: 'https://assets.tapimg.com/main.js',
    resourceType: 'script',
    method: 'GET',
  };
  assert(publicAsset(script));
  assert(!publicAsset({ ...script, method: 'POST' }));
  for (const resourceType of ['mainFrame', 'subFrame'])
    assert(!publicAsset({ ...script, resourceType }));
  let detached = false;
  const login = 'https://accounts.taptap.cn/login';
  const controlled = navigationFor(new URL(tap), () => detached);
  assert(!controlled(login));
  detached = true;
  assert(controlled(login));
  for (const scheme of ['file:///private', 'javascript:alert(1)', 'custom://app'])
    assert(!controlled(scheme));
  const handlers = new Map<string, (request: Request) => Promise<Response>>();
  await secureBrowser(
    {
      setDevicePermissionHandler() {},
      setDisplayMediaRequestHandler() {},
      protocol: { handle: handlers.set.bind(handlers) },
    },
    new URL('http://1.1.1.1/'),
    undefined,
    false,
    () => true,
  );
  assert(handlers.has('http'));
  for (const scheme of ['http', 'https']) {
    const handle = handlers.get(scheme)!;
    for (const url of [
      'https://127.0.0.1/',
      'http://10.0.0.1/',
      'https://169.254.169.254/',
      'https://office.local/',
    ])
      assert.equal((await handle(new Request(url))).type, 'error');
  }
});

test('an interrupted first navigation succeeds only after an allowed main frame finishes', async () => {
  const abort = Object.assign(Error('aborted'), { code: 'ERR_ABORTED', errno: -3 });
  const allowed = navigationFor(new URL(tap));
  const run = (target: string, error = abort, failed = false) => {
    const contents = Object.assign(new EventEmitter(), {
      isDestroyed: () => false,
      getURL: () => target,
      async loadURL() {
        if (failed) contents.emit('did-fail-load', {}, -2, 'ERR_FAILED', target, true);
        contents.emit('did-finish-load');
        throw error;
      },
    });
    return loadPublicPage(contents, tap, {}, allowed).finally(() => {
      assert.deepEqual(contents.eventNames(), []);
    });
  };
  await run('https://developer.taptap.cn/auth/login');
  await assert.rejects(run('https://example.org/'), /aborted/);
  await assert.rejects(run(tap, abort, true), /aborted/);
  await assert.rejects(
    run(tap, Object.assign(Error('offline'), { code: 'ERR_FAILED', errno: -2 })),
    /offline/,
  );
});

test('navigation loops stop before DOM ready, independent of query strings', () => {
  const redirects = redirectGuard();
  for (let i = 0; i < 5; i++) {
    assert(!redirects.repeated(tap + '?step=' + i));
    assert(!redirects.repeated('https://accounts.taptap.cn/login'));
  }
  assert(redirects.repeated(tap));
  redirects.reset();
  assert(!redirects.repeated(tap));
});

const { profileKey, publicRequest, prepareProfile } = createRequire(import.meta.url)(
  '../apps/desktop/browser-profiles.cjs',
);

test('account partitions bind the environment, owner and stable profile id, never its name or UA', () => {
  const shared = { id: 'shared', name: '共享', userAgent: '' };
  const work = { ...shared, id: '47ab818c-e31e-4baa-a8c6-dceca2093b3b', name: '工作' };
  const key = profileKey('production', 'one', work);
  assert.match(key, /^persist:lightmao-web-[a-f0-9]{64}$/);
  assert.equal(
    profileKey('production', 'one', { ...work, name: '重命名', userAgent: 'SiteQA/2.0' }),
    key,
  );
  assert.notEqual(profileKey('dev', 'one', work), key);
  assert.notEqual(profileKey('production', 'two', work), key);
  assert.notEqual(profileKey('production', 'one', shared), key);
  assert.throws(() => profileKey('production', 'one', { ...work, id: '../other' }));
  assert.throws(() => profileKey('production', 'one', { ...work, userAgent: 'one\r\nOther: two' }));
});

test('isolated browser logins follow a chat, shared profiles keep the original partition', () => {
  const shared = { id: 'shared', name: '共享', userAgent: '' };
  const isolated = { ...shared, id: 'isolated', name: '隔离' };
  const scope = { project: 'project', session: 'chat', run: 'first' };
  const key = profileKey('production', 'one', isolated, scope);
  assert.match(key, /^persist:lightmao-web-[a-f0-9]{64}$/);
  assert.equal(profileKey('production', 'one', isolated, { ...scope, run: 'next' }), key);
  assert.notEqual(profileKey('production', 'one', isolated, { ...scope, session: 'other' }), key);
  assert.notEqual(profileKey('production', 'one', isolated, { ...scope, project: 'other' }), key);
  assert.notEqual(profileKey('production', 'two', isolated, scope), key);
  assert.notEqual(profileKey('dev', 'one', isolated, scope), key);
  assert.notEqual(profileKey('production', 'one', shared, scope), key);
  assert.equal(profileKey('production', 'one', shared, scope), profileKey('production', 'one', shared));
  assert.throws(() => profileKey('production', 'one', isolated));
  assert.throws(() => profileKey('production', 'one', isolated, { ...scope, session: '' }));
});

test('saved tabs check the destination, including mixed DNS and local addresses', async () => {
  const resolver = (...ips: string[]) => ({
    resolveHost: async () => ({ endpoints: ips.map((address) => ({ address })) }),
  });
  const site = 'https://test.example/';
  assert(await publicRequest(resolver('1.1.1.1'), 'wss://test.example/progress'));
  assert.equal(browserAddress('http://localhost:3000', true).hostname, 'localhost');
  assert.throws(() => browserAddress('[已隐藏]'), /browser_observe/);
  assert(await publicRequest(resolver('1.1.1.1', '2606:4700:4700::1111'), site));
  for (const ip of [
    '10.0.0.1',
    '127.0.0.1',
    '169.254.169.254',
    '::1',
    'fd00::123',
    '::ffff:127.0.0.1',
  ])
    assert(!(await publicRequest(resolver('1.1.1.1', ip), site)));
  for (const url of [
    'file:///private',
    'http://127.1',
    'http://[::1]',
    'https://office.local',
    'https://u:p@test.example',
  ])
    assert(!(await publicRequest(resolver('1.1.1.1'), url)));
});

test('a shared Electron session preserves per-tab policy and removes a closed view', async () => {
  let handler: Function | undefined;
  const noop = () => {};
  const partition = Object.assign(new EventEmitter(), {
    setPermissionRequestHandler: noop,
    setPermissionCheckHandler: noop,
    setDevicePermissionHandler: noop,
    setDisplayMediaRequestHandler: noop,
    setProxy: async () => {},
    flushStorageData: noop,
    cookies: { flushStore: async () => {} },
    webRequest: {
      onBeforeRequest(fn: Function) {
        assert.equal(handler, undefined);
        handler = fn;
      },
    },
  });
  const first = Object.assign(new EventEmitter(), { id: 10 });
  const second = Object.assign(new EventEmitter(), { id: 11 });
  const register = await prepareProfile(partition);
  register(first, (_: unknown, cb: Function) => cb({ cancel: false }));
  (await prepareProfile(partition))(second, (_: unknown, cb: Function) => cb({ cancel: true }));
  const cancelled = (webContentsId: number) =>
    new Promise((resolve) =>
      handler!({ webContentsId, url: 'https://1.1.1.1/' }, ({ cancel }: { cancel: boolean }) =>
        resolve(cancel),
      ),
    );
  assert.equal(await cancelled(10), false);
  assert.equal(await cancelled(11), true);
  const local = Object.assign(new EventEmitter(), { id: 12 });
  register(local, (_: unknown, cb: Function) => cb({ cancel: false }),
    { directOrigin: 'http://127.0.0.1:7790' });
  const allowed = (webContentsId: number, url: string) => new Promise(resolve =>
    handler!({ webContentsId, url }, ({ cancel }: { cancel: boolean }) => resolve(!cancel)));
  assert(await allowed(12, 'http://127.0.0.1:7790/upload'));
  assert(!(await allowed(12, 'http://127.0.0.1:7791/upload')));
  assert(!(await allowed(10, 'http://127.0.0.1:7790/upload')));
  local.emit('destroyed');
  second.emit('destroyed');
  assert.equal(await cancelled(10), false);
  first.emit('destroyed');
  assert.equal(await cancelled(10), true);
});

test('uploads respect file scope, view freshness and revocation and distinguish selection from publication', async t => {
  const dir = await mkdtemp(resolve(tmpdir(), 'lm-upload-'));
  const root = await mkdtemp(resolve(dir, 'project-'));
  const file = resolve(dir, 'external.mp4');
  await writeFile(file, 'fixture');
  await writeFile(resolve(root, 'video.mp4'), 'fixture');
  t.after(() => rm(dir, { recursive: true, force: true }));
  for (const fullAccess of [false, true]) {
    const page: BrowserView = {
      visible: true, contextIsolation: true, sandbox: true, nodeIntegration: false,
      viewport: { width: 1024, height: 768 }, canGoBack: false, canGoForward: false,
      observation: {
        id: 'original', url: 'https://test.example/first', title: '', text: '', actions: [],
        uploads: [{ id: 'node-1:upload', label: 'choose', multiple: true, accept: 'video/*' }],
      },
    };
    let grant = true;
    const commands: unknown[] = [];
    const browser = new BuiltinBrowser(new BrowserWindows(), {
      root, dataDir: dir, key: 'upload', run: 'upload', signal: new AbortController().signal,
      executor: {} as IsolatedExecutor, fullAccess, authorize: async () => {}, stop() {}, images: () => false,
      host: {
        async ask(_run, approval, _signal, _stop, automatic) {
          assert.equal(automatic, fullAccess);
          if (approval.kind === 'action') assert.match(approval.detail, /文件/);
          return grant;
        },
        end() {}, async chooseFile() { throw Error(); }, async preview() { throw Error(); },
      },
      panel: () => ({
        done: new Promise<void>(() => {}), async initBrowser() { return page; },
        async browserObserve() { return page; }, async browserVisible() { return true; },
        async browserInput(id, input) {
          assert.equal(id, 'original');
          commands.push(input);
          assert.equal(input.action, 'upload');
          assert.equal(input.origin, 'https://test.example');
          assert.equal(input.files.length, 2);
          return { ...page, fileSelection: { count: 2, verified: true } };
        },
        async screenshot() { throw Error(); }, async close() {},
      }),
    });
    const run = async (name: string, args: object = {}) => {
      const reply = await browser.tools().find(t => t.name === name)!.execute(String(Math.random()), args);
      const part = reply.content[0];
      assert.equal(part.type, 'text');
      assert.doesNotMatch(JSON.stringify(reply), /external.mp4|video.mp4|test\.example/);
      return { ...JSON.parse(part.text), ...(reply.details as object) };
    };
    const choose = (view: string, paths: string[]) =>
      run('browser_action', { action: 'upload', view, ref: 'node-1:upload', paths });
    await run('browser_open', { url: page.observation.url });
    assert.match((await choose('v2', ['video.mp4'])).error, /页面已更新/);
    const missing = await choose((await run('browser_observe')).view, ['missing.mp4']);
    assert.match(missing.error, /ENOENT/);
    assert.equal(missing.code, 'ENOENT');
    assert.equal(missing.notExecuted, true);
    assert.equal(missing.dispatched, false);
    assert.equal(missing.filesDispatched, false);
    if (!fullAccess) assert.match((await choose((await run('browser_observe')).view, [file])).error, /权限/);
    assert.equal(commands.length, 0);
    const result = await choose((await run('browser_observe')).view, ['video.mp4', fullAccess ? file : 'video.mp4']);
    assert.deepEqual(result.fileSelection, { count: 2, verified: true });
    assert.equal(result.dispatched, true);
    assert.equal(result.filesDispatched, true);
    assert.equal(result.observed, true);
    assert.match(result.uploadHint, /不能据此认定已发布/);
    grant = false;
    assert.match((await choose(result.view, ['video.mp4'])).error, /未获授权/);
    assert.equal(commands.length, 1);
    await browser.release(false);
  }
});
