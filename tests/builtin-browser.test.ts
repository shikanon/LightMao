import { test } from 'node:test';
import { EventEmitter } from 'node:events';
import { createRequire } from 'node:module';
import { browserAddress, BrowserWindows, BuiltinBrowser } from '../apps/agent/builtin-browser.ts';
import type { BrowserView } from '../apps/agent/browser-driver.ts';
import { IsolatedExecutor } from '../apps/agent/isolation.ts';
import { tmpdir } from 'node:os';
import assert from 'node:assert/strict';
import type { AgentTool, AgentMessage } from '@earendil-works/pi-agent-core';
import { browserIntent, continueBrowserIntent, isolatedBrowserIntent } from '../apps/agent/browser-intent.ts';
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

test('a local demonstration stays in the visible renderer through loading and tool budget changes', async () => {
  let open = false;
  const loader = capabilityLoader(pool, prompt, false, undefined, {
    gameTeamActive: false,
    ready: (n) => open || !browserNames.slice(1).includes(n),
  });
  assert(browserIntent(prompt).interact);
  assert.equal(loader.select().length, 64);
  assert(names(loader.select()).includes('browser_open'));
  assert(!names(loader.select()).includes('browser_action'));
  const load = loader.select().find((t) => t.name === 'load_capabilities')!;
  const blocked = await load.execute('load', { groups: ['computer'] });
  assert(JSON.parse((blocked.content[0] as { text: string }).text).unavailable.computer);
  assert(!loader.recoverMissingTool('computer_session'));
  open = true;
  assert(browserNames.every((n) => names(loader.select()).includes(n)));
  assert(!names(loader.select()).some((n) => computerNames.includes(n)));
  assert(!names(loader.select()).some((n) => n === 'run_browser_playtest'));
  assert.deepEqual(load.prepareArguments?.({ groups: ['builtin_browser'] }), {
    groups: ['browser'],
  });
});
test('official plugin names select the requested browser or desktop tools', () => {
  const selected = (text: string) => names(capabilityLoader(pool, text, false, undefined, {
    gameTeamActive: false,
  }).select());
  const browser = selected('用 browser use 打开网页并点击搜索');
  assert(browser.includes('browser_open'));
  assert(!browser.includes('computer_session'));
  const desktop = selected('用 computer use 操作桌面');
  assert(desktop.includes('computer_session'));
  assert(!desktop.includes('browser_open'));
  assert(!browserIntent('the browser user agent').embedded);
});

test('login requests prefer a visible browser and a computer handoff loads the observer', () => {
  assert(browserIntent('帮我在浏览器中登录抖音，等我扫码').requested);
  assert(!browserIntent('在已登录的 Chrome 浏览器中查看').requested);
  let connected = false;
  const loader = capabilityLoader(pool, '电脑操作', false, undefined, {
    browserConnected: () => connected,
    ready: (name) => name !== 'browser_action',
  });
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
        prompt: '在内置浏览器扫码登录',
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
            return view;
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
      assert.deepEqual(calls.slice(-2), ['action', 'clicked']);
    },
  );

test('long browser observations page through current private text and controls without archiving them', async t => {
  const executor = new IsolatedExecutor(tmpdir());
  const url = 'https://example.org/private';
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
    prompt: '在内置浏览器查看网页', signal: new AbortController().signal,
    executor, fullAccess: true, authorize: async () => {}, stop() {}, images: () => false,
    host: {
      async ask() { return true; }, end() {},
      async chooseFile() { throw Error(); }, async preview() { throw Error(); },
    },
    panel: () => ({
      done: new Promise<void>(() => {}), async initBrowser() { return page; },
      async browserObserve() { return page; }, async browserVisible() { return true; },
      async browserInput() { throw Error('unexpected input'); },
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
    return { message, fields: JSON.parse(receipt.text), live: JSON.stringify(browser.project([message], true)) };
  };
  const first = await run('browser_open', 'one', { url, screenshot: true });
  assert.equal(first.fields.screenshotSkipped, 'text-only');
  assert.equal(first.fields.truncated, true);
  assert.equal(first.fields.nextPage, 1);
  assert.equal(first.fields.controls, 64);
  assert.match(first.live, /🐱/);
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
});

test('account delegation is scoped to account requests, not arbitrary new chats', () => {
  assert(isolatedBrowserIntent('发起新会话并配置成隔离，扫码登录'));
  assert(isolatedBrowserIntent('两个账号分别操作'));
  assert(isolatedBrowserIntent('用内置浏览器为两个账号分别新建隔离会话，按顺序核对账号。'));
  assert(!isolatedBrowserIntent('两个账号，别新建隔离会话'));
  assert(!isolatedBrowserIntent('两个账号不要分别新建隔离会话'));
  assert(browserIntent('两个账号分别用内置浏览器登录').requested);
  assert(browserIntent('别用内置浏览器登录').forbidden);
  assert(browserIntent('不要分别用内置浏览器登录').forbidden);
  assert(isolatedBrowserIntent('请另开一个对话，用浏览器登录'));
  assert(!isolatedBrowserIntent('新建会话整理项目说明'));
  assert(!isolatedBrowserIntent('用原网页继续，不要新建隔离会话'));
  assert(!isolatedBrowserIntent('就用刚才已登录的页面'));
  assert(browserIntent('分别用两个账号登录').requested);
  assert(!browserIntent('不要用浏览器，列出多个账号名称').requested);
});

test('explicit system browser, informational request, prohibition and local execution are distinct', () => {
  assert.equal(browserIntent('打开默认浏览器，在系统浏览器上操作给我看').scoped, false);
  assert(browserIntent(continueBrowserIntent('继续', prompt)).scoped);
  assert(!browserIntent(continueBrowserIntent('继续，请改用系统浏览器', prompt)).scoped);
  assert.equal(browserIntent('怎么打开内置浏览器？').required, false);
  assert.equal(browserIntent('不要打开内置浏览器，仅生成 HTML').required, false);
  assert.equal(browserIntent('用内置浏览器打开项目页面').interact, false);
  assert.equal(browserIntent('本地网页实际操作一遍给我看').interact, true);
  assert.equal(
    browserIntent('Open index.html in the built-in browser and click start').interact,
    true,
  );
  const external = capabilityLoader(pool, '用系统 Chrome 浏览器打开网页', false, undefined, {
    gameTeamActive: false,
  });
  assert(names(external.select()).includes('computer_session'));
  assert(!names(external.select()).includes('browser_open'));
});
test('a professional playtest requires a visible demo only when requested', () => {
  const route = { professionalPlaytest: true };
  const testOnly = browserIntent('制作可玩的游戏，再实际试玩。', route);
  assert(testOnly.scoped);
  assert(!testOnly.requested && !testOnly.required);
  for (const text of ['制作游戏，在内置浏览器里试玩。', '制作游戏，实际试玩给我看。']) {
    const demo = browserIntent(text, route);
    assert(demo.required && demo.interact);
  }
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
  assert.equal(browserIntent('用内置浏览器打开 TapTap 官网').projectPreview, false);
  assert.equal(browserIntent('用内置浏览器打开项目页面').projectPreview, true);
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
  second.emit('destroyed');
  assert.equal(await cancelled(10), false);
  first.emit('destroyed');
  assert.equal(await cancelled(10), true);
});
