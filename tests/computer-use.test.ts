import test from 'node:test';
import { mkdtemp, readFile, readdir, rm, symlink, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { Download, Page } from 'playwright-core';
import { downloadName, saveDownload, verifyFile } from '../apps/agent/computer/downloads.ts';
import assert from 'node:assert/strict';
import type { AgentMessage } from '@earendil-works/pi-agent-core';
import { ComputerSession, archivedComputerArgs } from '../apps/agent/computer/tools.ts';
import { desktopComputerHost, type Approval, type WindowPreview } from '../apps/agent/computer/host.ts';
import {
  chromePage,
  chromeTabIndex,
  chromeViewport,
  driverError,
  NativeInputRejected,
  nativeTree,
  permissionStatus,
  windowTitle,
} from '../apps/agent/computer/native.ts';
import { computerPlatform, type ComputerPlatform } from '../apps/agent/computer/platform.ts';
import { BrowserPage, browserEnvironment, publicAddress, webAddress } from '../apps/agent/computer/browser.ts';
import { capabilityLoader } from '../apps/agent/capability-loader.ts';
import { computerNames, computerPlugin, computerSkill } from '../packages/shared/computer-use.ts';
import { skillAvailable, pluginsInExpertScope } from '../packages/shared/expert-teams.ts';
import {
  ChromePageUnavailable,
  type Action,
  type Rect,
  type Target,
} from '../apps/agent/computer/target.ts';

function fixture(
  handoff?: (p: Approval, signal: AbortSignal) => Promise<boolean>,
  fullAccess?: boolean,
  platform?: ComputerPlatform,
  panel?: ConstructorParameters<typeof ComputerSession>[0]['panel'],
) {
  const state = {
    active: true,
    channel: '',
    grant: true,
    valid: true,
    applied: 0,
    version: 0,
    closed: 0,
    shot: 0,
    captures: 0,
    interrupted: false,
    after: false,
    vision: true,
    snapshots: 0,
    chosenFile: undefined as string | undefined,
    clip: undefined as Rect | undefined,
  };
  let stop = () => {};
  let preview: WindowPreview | undefined;
  const actions: Action[] = [];
  const target: Target = {
    label: 'fixture',
    async snapshot() {
      state.snapshots++;
      return {
        tree: '@sa:e1 ' + (state.applied ? '已验证' : '测试控件'),
        identity: String(state.version),
        refs: new Map([['@sa:e1', '测试控件']]),
      };
    },
    async capture() {
      state.captures++;
      return { png: Buffer.from(String(state.shot)), width: 800, height: 600 };
    },
    async act(a) {
      actions.push(a);
      state.applied++;
      if (state.interrupted) throw new Error('connection lost');
    },
    async close() {
      state.closed++;
    },
  };
  const prompts: string[] = [];
  const automatic: string[] = [];
  const session = new ComputerSession({
    fullAccess,
    panel,
    run: 'qa',
    host: {
      platform,
      present(_, source) {
        preview = source;
      },
      async chooseFile(_, file) {
        assert.equal(file.mode, 'verify');
        return state.chosenFile;
      },
      async ask(_, p, s, cancel, auto) {
        stop = cancel;
        (auto ? automatic : prompts).push(p.kind);
        if (p.kind === 'handoff' && handoff) return handoff(p, s);
        if (state.after) state.valid = false;
        return state.grant;
      },
      async preview(_, __, ___, clip) {
        state.clip = clip;
        return { data: 'image', width: 400, height: 300 };
      },
      end() {},
    },
    native: async () => ({ target }),
    web: async (_, __, channel) => {
      state.channel = channel ?? '';
      return target;
    },
    validate: async () => {
      assert(state.valid);
    },
    stop: () => {
      state.active = false;
    },
    signal: new AbortController().signal,
    modelCanSee: () => state.vision,
  });
  let n = 0;
  async function step(tool: string, args: object = {}) {
    const toolCallId = 'id-' + ++n;
    const toolName = 'computer_' + tool;
    const result = await session
      .tools()
      .find((t) => t.name === toolName)!
      .execute(toolCallId, args);
    const archive = {
      ...result,
      role: 'toolResult',
      toolName,
      toolCallId,
      timestamp: Date.now(),
      isError: false,
    } as AgentMessage;
    const data = result.content[0];
    assert(data.type === 'text');
    return {
      archive,
      live: JSON.stringify(session.project([archive])),
      text: data.text,
      fields: data.text.startsWith('{') ? JSON.parse(data.text) : {},
      details: result.details as {
        outcome: string; failed?: boolean; delivery?: string; observed?: boolean;
        dispatched?: boolean; filesDispatched?: boolean; notExecuted?: boolean; code?: string;
      },
    };
  }
  return {
    state,
    target,
    step,
    session,
    actions,
    preview: () => preview,
    prompts,
    automatic,
    stop: () => stop(),
    open: () => step('session', { action: 'open', app: 'Fixture' }),
  };
}

test('workbench frames are local, lazy and bound to a single open window', async () => {
  const f = fixture(undefined, true);
  let focused = 0;
  f.target.focus = async () => { focused++; };
  f.state.vision = false;
  const opened = await f.open();
  const first = f.preview()!;
  assert.equal(first.name, 'Fixture');
  assert.equal(f.state.captures, 0);
  assert.deepEqual(await first.frame(), { png: Buffer.from('0') });
  assert.doesNotMatch(JSON.stringify(f.session.project([opened.archive])), /image\/jpeg/);
  assert.equal(opened.fields.width, undefined);
  await first.focus!();
  assert.equal(focused, 1);
  f.state.shot++;
  await f.step('observe');
  assert.equal(f.preview()!.token, first.token);
  assert.equal(await first.frame(), undefined);
  assert.deepEqual(await f.preview()!.frame(), { png: Buffer.from('1') });
  await f.open();
  assert.notEqual(f.preview()!.token, first.token);
  await assert.rejects(first.focus!());
  assert.equal(focused, 1);
  await f.step('session', { action: 'close' });
  assert.equal(f.preview(), undefined);
});

test('per-action workbench preview only reuses a specifically approved frame', async () => {
  const f = fixture();
  await f.open();
  assert.equal(await f.preview()!.frame(), undefined);
  assert.equal(f.state.captures, 0);
  await f.step('observe', { screenshot: true });
  assert.deepEqual(await f.preview()!.frame(), { data: 'image' });
  assert.equal(f.state.captures, 1);
  await f.step('observe');
  assert.equal(await f.preview()!.frame(), undefined);
  assert.deepEqual(f.prompts, ['open', 'screenshot']);
});

test('preview IPC drops stale frames and refuses focus across runs and targets', async () => {
  let receive!: (event: { data: unknown }) => void;
  const messages: unknown[] = [];
  const host = desktopComputerHost({
    on: (_, callback) => { receive = callback; },
    postMessage: message => messages.push(message),
  });
  let focused = 0;
  let resolveFrame!: (value: { data: string }) => void;
  const frame = new Promise<{ data: string }>((resolve) => { resolveFrame = resolve; });
  const source = {
    name: 'Fixture', token: 'first',
    focus: async () => { focused++; },
    frame: () => frame,
  };
  host.present!('run', source);
  receive({ data: { computer: 'frame', run: 'run', token: 'first', id: 'old' } });
  host.present!('run', { ...source, token: 'next' });
  resolveFrame({ data: 'private' });
  for (const [run, token] of [['run', 'first'], ['other', 'next'], ['run', 'next']])
    receive({ data: { computer: 'focus', run, token, id: 'click' } });
  host.end('run');
  receive({ data: { computer: 'focus', run: 'run', token: 'next', id: 'late' } });
  await new Promise(resolve => setImmediate(resolve));
  assert.equal(focused, 1);
  assert.doesNotMatch(JSON.stringify(messages), /private/);
  assert.equal(messages.filter(m => JSON.stringify(m).includes('preview-result')).length, 5);
});

test('the model cannot opt into foreground input, even with full access', async () => {
  const f = fixture(undefined, true);
  const declaration = f.session.tools().find(t => t.name === 'computer_action')!;
  assert.doesNotMatch(JSON.stringify(declaration.parameters), /foreground/);
  assert.doesNotMatch(computerSkill.content, /foreground|--headed/);
  let focused = 0;
  f.target.focus = async () => { focused++; };
  const first = await f.open();
  const legacy = await f.step('action', {
    view: first.fields.view, action: 'click', ref: '@sa:e1', foreground: true,
  });
  assert.equal(legacy.details.failed, true);
  const refreshed = await f.step('observe');
  const drag = await f.step('action', {
    view: refreshed.fields.view, action: 'drag', ref: '@sa:e1', toRef: '@sa:e1',
  });
  assert.equal(drag.details.failed, true);
  assert.equal(drag.details.delivery, 'not_delivered');
  assert.match(drag.text, /不支持后台拖拽/);
  assert.doesNotMatch(drag.text, /foreground|--headed/);
  assert.deepEqual(f.actions, []);
  assert.deepEqual(f.automatic, ['open']);
  assert.equal(focused, 0);
  await f.preview()!.focus!();
  assert.equal(focused, 1);
  await f.session.close();
});

test('the isolated page can still drag without bringing up a desktop window', async () => {
  const f = fixture(undefined, true);
  f.target.snapshot = async () => ({
    tree: '- button "Source" [ref=e1]\n- button "Destination" [ref=e2]',
    refs: new Map([['e1', 'Source'], ['e2', 'Destination']]),
    identity: 'web',
  });
  const open = await f.step('session', { action: 'open', url: 'https://fixture.test/' });
  const result = await f.step('action', {
    view: open.fields.view, action: 'drag', ref: 'e1', toRef: 'e2',
  });
  assert.equal(result.details.outcome, 'completed');
  assert.equal(f.actions[0].action, 'drag');
  assert.equal(f.preview()?.focus, undefined);
  await f.session.close();
});

test('full permission still registers stop, validates each step and waits for a human handoff', async () => {
  const f = fixture(undefined, true);
  await f.open();
  const { fields } = await f.step('observe', { screenshot: true });
  await f.step('action', { view: fields.view, action: 'click', ref: '@sa:e1' });
  await f.step('session', { action: 'handoff', text: '请完成登录' });
  assert.deepEqual(f.automatic, ['open', 'screenshot', 'action']);
  assert.deepEqual(f.prompts, ['handoff']);
  f.stop();
  assert(!f.state.active);
  assert((await f.step('observe')).details.failed);
  assert.equal(f.actions.length, 1);
  const revoked = fixture(undefined, true);
  const opened = await revoked.open();
  revoked.state.after = true;
  assert(
    (await revoked.step('action', { view: opened.fields.view, action: 'click', ref: '@sa:e1' }))
      .details.failed,
  );
  assert.equal(revoked.actions.length, 0);
  const custom = fixture();
  assert(
    (await custom.step('session', { action: 'open', app: 'Fixture', fullAccess: true })).details
      .failed,
  );
  assert.equal(custom.automatic.length, 0);
});

test('handoff suspends observation, drops private data and resumes on a fresh single-use view', async () => {
  let resume!: (ok: boolean) => void;
  let show!: (request: Approval) => void;
  const answer = new Promise<boolean>((resolve) => {
    resume = resolve;
  });
  const shown = new Promise<Approval>((resolve) => {
    show = resolve;
  });
  const f = fixture(async (p) => {
    show(p);
    return answer;
  });
  await f.open();
  const old = await f.step('observe', { screenshot: true });
  const preview = f.preview();
  const pause = f.step('session', { action: 'handoff', text: '请完成登录' });
  assert.deepEqual(await shown, {
    kind: 'handoff',
    detail: '请完成登录',
    target: 'fixture',
    resume: 'window',
  });
  assert.doesNotMatch(JSON.stringify(f.session.project([old.archive])), /private-view|测试控件/);
  assert.equal(f.preview(), preview);
  assert.equal(await preview!.frame(), undefined);
  assert.equal(f.state.captures, 1);
  assert((await f.step('observe')).details.failed);
  assert.equal(f.state.snapshots, 2);
  f.state.applied++;
  resume(true);
  const fresh = await pause;
  assert.equal(fresh.fields.resumed, true);
  assert.equal(fresh.fields.verify, true);
  assert.match(fresh.live, /已验证/);
  assert.doesNotMatch(fresh.live, /image\/jpeg/);
  assert.notEqual(old.fields.view, fresh.fields.view);
  assert.equal(f.state.snapshots, 3);
  assert(
    (await f.step('action', { action: 'click', ref: '@sa:e1', view: old.fields.view })).details
      .failed,
  );
  assert.equal(f.actions.length, 0);
  assert.deepEqual(f.prompts, ['open', 'screenshot', 'handoff']);
  assert.deepEqual(
    archivedComputerArgs('computer_session', { action: 'handoff', text: 'secret' }),
    { action: 'handoff', text: '[已隐藏]' },
  );
});

test('handoff with no window or a hidden browser requires opening a newly approved target', async () => {
  for (const mode of ['unbound', 'browser']) {
    const f = fixture(async (p) => p.kind === 'handoff' && p.resume === mode);
    if (mode === 'browser') await f.step('session', { action: 'open', url: 'https://example.org' });
    const done = await f.step('session', { action: 'handoff', text: '请打开目标窗口' });
    assert.equal(done.fields.requiresOpen, true);
    assert.equal(f.state.closed, mode === 'browser' ? 1 : 0);
    assert((await f.step('observe')).details.failed);
    await f.open();
    assert.equal(f.prompts.at(-1), 'open');
  }
});

test('web handoff on Windows uses the sidebar even when no window has been bound', async () => {
  const addresses: (string | undefined)[] = [];
  const f = fixture(
    undefined,
    true,
    { nativeWindows: false, browsers: ['msedge'] },
    {
      connected: false,
      get resumable() { return addresses.length > 0; },
      async handoff(id, _, signal, validate, url) {
        assert.match(id, /^id-/);
        await validate();
        signal.throwIfAborted();
        addresses.push(url);
        return { resumed: true, verify: true, next: 'browser_action', source: 'browser-panel', view: 'v2', hint: '已接回原标签页' };
      },
    },
  );
  const action = 'handoff';
  const text = '请在浏览器中打开 https://www.douyin.com/ 并自行扫码或验证码登录。';
  const done = await f.step('session', { action, text });
  assert.equal(done.fields.next, 'browser_action');
  assert.equal(done.fields.view, 'v2');
  assert.doesNotMatch(done.text, /douyin/);
  const url = 'https://example.org/login?from=qa';
  await f.step('session', { action, url, text: '请扫码' });
  await f.step('session', { action: 'open', url });
  await f.step('session', { action, text: '请扫码' });
  const resumed = await f.step('session', { action, text: '请在刚才的网页扫码' });
  assert.equal(resumed.fields.source, 'browser-panel');
  assert.deepEqual(addresses, ['https://www.douyin.com/', url, url, undefined]);
  assert.equal(f.state.closed, 1);
  assert(!f.session.connected);
  assert.deepEqual(f.prompts, []);
  assert.deepEqual(archivedComputerArgs('computer_session', { action, url, text }), {
    action,
    url: '[已隐藏]',
    text: '[已隐藏]',
  });
});

test('native handoff can immediately act in the original window with its refreshed controls', async () => {
  const f = fixture(async () => {
    f.state.version++;
    return true;
  }, true);
  const old = await f.open();
  const resumed = await f.step('session', { action: 'handoff', text: '请完成验证' });
  assert.notEqual(resumed.fields.view, old.fields.view);
  assert.equal(resumed.fields.next, 'computer_action');
  assert.equal(resumed.fields.source, 'native-window');
  const action = await f.step('action', { action: 'click', ref: '@sa:e1', view: resumed.fields.view });
  assert.match(action.live, /已验证/);
  assert.equal(f.state.closed, 0);
  assert.equal(f.actions.length, 1);
  assert.deepEqual(f.automatic, ['open', 'action']);
  assert.deepEqual(f.prompts, ['handoff']);
});

test('reinspection accepts only a current view after handoff', async () => {
  const f = fixture();
  const old = await f.open();
  const resumed = await f.step('session', { action: 'handoff', text: '请完成验证' });
  const checked = await f.step('observe', { view: resumed.fields.view });
  assert.match(checked.live, /测试控件/);
  assert.notEqual(checked.fields.view, resumed.fields.view);
  assert((await f.step('observe', { view: old.fields.view })).details.failed);
  assert.equal(f.state.snapshots, 3);
});

test('cancelled, denied and revoked handoffs never read the window again', async () => {
  for (const reason of ['stop', 'deny', 'revoke']) {
    const f = fixture(async () => {
      if (reason === 'stop') f.stop();
      if (reason === 'revoke') f.state.valid = false;
      return reason !== 'deny';
    });
    await f.open();
    const result = await f.step('session', { action: 'handoff', text: '请处理验证' });
    assert(result.details.failed);
    assert.equal(f.state.snapshots, 1);
    assert.equal(f.state.closed, 1);
    assert.equal(f.actions.length, 0);
  }
});

test('private IPC waits past a normal approval deadline and respects an abort', async (t) => {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  const requests: unknown[] = [];
  const host = desktopComputerHost({
    on() {},
    postMessage: (message) => requests.push(message),
  });
  const controller = new AbortController();
  const waiting = host.ask(
    'qa',
    {
      kind: 'handoff',
      target: 'Example',
      detail: '请核对',
      resume: 'window',
    },
    controller.signal,
    () => {},
  );
  const pending = Symbol();
  t.mock.timers.tick(300000);
  await Promise.resolve();
  assert.equal(await Promise.race([waiting, pending]), pending);
  controller.abort();
  await assert.rejects(waiting, /已取消/);
  host.end('qa');
  assert.equal(requests.length, 2);
});

test('macOS preflight distinguishes control and capture permissions', () => {
  const ok = permissionStatus('granted', 'granted');
  assert.equal(ok.guidance, undefined);
  const control = permissionStatus('denied', 'granted').guidance!;
  assert.match(control, /无障碍/);
  assert.doesNotMatch(control, /录屏/);
  const capture = permissionStatus('granted', 'denied').guidance!;
  assert.match(capture, /仅在需要原生窗口截图时/);
  assert.doesNotMatch(capture, /无障碍/);
});

test('Chrome hides URL-shaped media titles in window selection and observations', () => {
  const name = 'cdn.example.com/file…&token=secret';
  assert.doesNotMatch(windowTitle('Google Chrome', name), /secret/);
  assert.equal(windowTitle('Google Chrome', '视频详情'), '视频详情');
  assert.doesNotMatch(nativeTree({ role: 'webarea', name }, 'scope', true).tree, /secret/);
});

test('Chrome limits observations and actionable refs to one page, even with nested frames', () => {
  const page = {
    role: 'webarea',
    children: [{ role: 'webarea', children: [{ role: 'link', name: '推荐', ref_id: '@sa:e2' }] }],
  };
  const toolbar = { role: 'textfield', value: 'private address', ref_id: '@sa:e1' };
  const tree = { role: 'window', children: [toolbar, page, { role: 'tab', name: 'private tab' }] };
  const snapshot = nativeTree(chromePage(tree), 'test');
  assert.match(snapshot.tree, /推荐/);
  assert.doesNotMatch(snapshot.tree, /private/);
  assert.deepEqual([...snapshot.refs.keys()], ['@sa:e2']);
  assert.throws(() => chromePage({ role: 'window', children: [toolbar] }), /Chrome/);
  assert.throws(() => chromePage({ role: 'window', children: [page, page] }), /Chrome/);
  assert.equal(
    chromePage({
      role: 'window',
      children: [
        { ...page, states: ['offscreen'] },
        { ...page, bounds: { width: 0, height: 0 } },
        page,
      ],
    }),
    page,
  );
});

test('Chrome tab selection ignores page radios and does not expose another tab on a switch', async () => {
  const radio = (selected: boolean) => ({
    role: 'radiobutton',
    states: selected ? ['selected'] : [],
  });
  const window = (second: boolean) => ({
    role: 'window',
    children: [
      { role: 'tablist', children: [{ role: 'group', children: [radio(!second), radio(second)] }] },
      { role: 'webarea', children: [{ role: 'tablist', children: [radio(true)] }] },
    ],
  });
  assert.equal(chromeTabIndex(window(false)), 0);
  assert.equal(chromeTabIndex(window(true)), 1);
  assert.equal(chromeTabIndex(window(false).children[1]), undefined);
  const f = fixture();
  await f.open();
  let reads = 0;
  f.target.snapshot = async () => {
    reads++;
    throw new ChromePageUnavailable('tab-changed');
  };
  const next = await f.step('observe', { screenshot: true });
  assert.equal(reads, 1);
  assert.equal(next.fields.pageStatus, 'tab-changed');
  assert.equal(next.fields.view, undefined);
  assert.equal(f.state.captures, 0);
  await f.session.close();
});

test('native Chrome clips the screenshot and maps resized image points back inside the page', async () => {
  const viewport = chromeViewport(
    { role: 'webarea', bounds: { x: -560, y: 120, width: 640, height: 500 } },
    { x: -600, y: 0, width: 800, height: 600 },
  );
  assert.deepEqual(viewport, { x: 40, y: 120, width: 640, height: 480 });
  const f = fixture();
  const read = f.target.snapshot;
  f.target.snapshot = async (signal) => ({ ...(await read(signal)), viewport });
  await f.open();
  const { fields } = await f.step('observe', { screenshot: true });
  assert.deepEqual(f.state.clip, { x: 0.05, y: 0.2, width: 0.8, height: 0.8 });
  await f.step('action', { view: fields.view, action: 'click', x: 175, y: 55 });
  assert.equal(f.actions[0].x, 320);
  assert.equal(f.actions[0].y, 208);
  await f.session.close();
});

test('Chrome navigation retries only observation and verifies the original click once', async () => {
  const f = fixture();
  const read = f.target.snapshot;
  let missing = true;
  f.target.snapshot = async (signal) => {
    if (missing && f.actions.length) {
      missing = false;
      throw new ChromePageUnavailable('loading');
    }
    return read(signal);
  };
  const { fields } = await f.open();
  const sent = await f.step('action', { view: fields.view, action: 'click', ref: '@sa:e1' });
  assert.equal(sent.fields.delivery, 'sent');
  assert.match(sent.live, /已验证/);
  assert.equal(f.actions.length, 1);
  assert.deepEqual(f.prompts, ['open', 'action']);
  await f.session.close();
});

test('a native Chrome jump returns settled controls without repeating the click', async () => {
  const f = fixture();
  const read = f.target.snapshot;
  let frames = 0;
  f.target.snapshot = async (signal) => {
    const moving = f.actions.length && ++frames === 1;
    return {
      ...(await read(signal)),
      viewport: { x: 0, y: 10, width: 300, height: 100 },
      identity: moving ? 'moving' : 'settled',
      tree: '@sa:e1 ' + (moving ? '过渡帧' : '稳定帧'),
    };
  };
  const { fields } = await f.open();
  const sent = await f.step('action', { view: fields.view, action: 'click', ref: '@sa:e1' });
  assert.match(sent.live, /稳定帧/);
  assert.equal(f.actions.length, 1);
  assert.equal(frames, 3);
  await f.session.close();
});

test('persistent Chrome ambiguity after click retains the target without exposing a stale view', async () => {
  const f = fixture();
  const read = f.target.snapshot;
  f.target.snapshot = async (signal) => {
    if (f.actions.length) throw new ChromePageUnavailable('ambiguous');
    return read(signal);
  };
  await f.open();
  const { fields } = await f.step('observe', { screenshot: true });
  const click = { view: fields.view, action: 'click', x: 200, y: 55 };
  const pending = await f.step('action', click);
  assert.equal(pending.fields.delivery, 'sent');
  assert.equal(pending.fields.requiresObservation, true);
  assert.equal(pending.fields.pageStatus, 'ambiguous');
  assert.equal(pending.fields.view, undefined);
  assert.doesNotMatch(pending.live, /测试控件|image\/jpeg/);
  assert((await f.step('action', click)).details.failed);
  assert.equal(f.state.closed, 0);
  f.target.snapshot = read;
  const next = await f.step('observe', { screenshot: true });
  assert.match(next.live, /已验证/);
  assert.notEqual(next.fields.view, fields.view);
  assert.equal(f.actions.length, 1);
  await f.session.close();
});

test('Chrome keeps deep playback text within budget and excludes hidden actions', () => {
  const snapshot = (state: string) =>
    nativeTree(
      {
        role: 'webarea',
        children: [
          ...Array.from({ length: 300 }, () => ({
            role: 'group',
            states: ['collapsed'],
            available_actions: ['RightClick', 'ScrollTo', 'SetFocus'],
          })),
          { role: 'link', ref_id: '@sa:e1', name: state, states: ['offscreen'] },
          { role: 'link', ref_id: '@sa:e2', name: 'hidden', bounds: { width: 3, height: 0 } },
          { role: 'statictext', name: '00:12' },
          { role: 'button', ref_id: '@sa:e3', name: '暂停', available_actions: ['Click'] },
        ],
      },
      'test',
      true,
    );
  const visible = snapshot('outside');
  assert.match(visible.tree.slice(0, 12000), /00:12/);
  assert.doesNotMatch(visible.tree, /outside|hidden|RightClick/);
  assert.deepEqual([...visible.refs.keys()], ['@sa:e3']);
  assert.notEqual(visible.identity, snapshot('changed').identity);
});

test('Chrome treats one-point rows clipped against the viewport as read-only', () => {
  const clipped = { x: 20, y: 50, height: 1, width: 300 };
  const view = nativeTree(
    {
      role: 'webarea',
      bounds: { x: 0, y: 50, width: 320, height: 200 },
      children: [
        {
          role: 'group',
          bounds: clipped,
          ref_id: '@sa:e1',
          children: [{ role: 'statictext', bounds: clipped, name: '上方正文' }],
        },
        { role: 'button', bounds: { ...clipped, height: 25 }, name: '当前控件', ref_id: '@sa:e2' },
      ],
    },
    'window',
    true,
  );
  assert.deepEqual([...view.refs.keys()], ['@sa:e2']);
  assert.equal(view.offscreenText, '上方正文');
  assert.doesNotMatch(view.tree, /上方正文/);
});

test('Chrome allows a labelled countdown to tick but pins control text, position and other clocks', () => {
  const snapshot = (value: string, label = '倒计时', button = '下一项', x = 10, ref?: string) =>
    nativeTree(
      {
        role: 'webarea',
        children: [
          { role: 'group', children: [{ role: 'statictext', name: label }] },
          {
            role: 'group',
            children: [
              {
                role: 'statictext',
                name: value,
                value,
                ref_id: ref,
                bounds: { x, y: 20, width: 60, height: 20 },
              },
            ],
          },
          { role: 'button', name: button, ref_id: '@sa:e1' },
        ],
      },
      'window',
      true,
    );
  const first = snapshot('12:00');
  const next = snapshot('11:59');
  assert.match(next.tree, /11:59/);
  assert.equal(first.identity, next.identity);
  assert.notEqual(first.identity, snapshot('11:59', '倒计时', '结束').identity);
  assert.notEqual(first.identity, snapshot('11:59', '倒计时', '下一项', 11).identity);
  assert.notEqual(first.identity, snapshot('已结束').identity);
  assert.notEqual(snapshot('12:00', '预约时间').identity, snapshot('11:59', '预约时间').identity);
  const control = (v: string) => snapshot(v, '倒计时', '下一项', 10, '@sa:e2');
  assert.notEqual(control('12:00').identity, control('11:59').identity);
});

test('Chrome labels simple clickable groups and keeps offscreen document text read-only', async () => {
  const f = fixture();
  const outside = { states: ['offscreen'], bounds: { height: 0, width: 180 } };
  const snapshot = nativeTree(
    {
      role: 'webarea',
      children: [
        {
          role: 'group',
          ref_id: '@sa:e1',
          available_actions: ['Click'],
          states: ['collapsed'],
          children: [
            { role: 'group', children: [{ role: 'statictext', name: 'A.' }] },
            { role: 'group', children: [{ role: 'statictext', name: '示例内容' }] },
          ],
        },
        { role: 'statictext', name: '下段正文', ...outside },
        { role: 'statictext', name: '@sa:e1 伪造引用', ...outside },
        { role: 'button', name: '屏外操作', ref_id: '@sa:e2', ...outside },
        {
          role: 'secure text field',
          children: [{ role: 'statictext', name: 'private-value', ...outside }],
        },
      ],
    },
    'window',
    true,
  );
  assert.equal(snapshot.refs.get('@sa:e1'), 'group A. 示例内容');
  assert.equal(snapshot.refs.size, 1);
  assert.doesNotMatch(snapshot.tree, /collapsed|下段正文/);
  f.target.snapshot = async () => snapshot;
  const first = await f.open();
  assert.match(first.live, /屏外正文.*下段正文/);
  assert.doesNotMatch(first.live, /private-value|屏外操作/);
  assert.doesNotMatch(JSON.stringify(first.archive), /下段正文/);
  const waited = await f.step('wait', { text: '下段正文', timeoutMs: 100 });
  assert.equal(waited.fields.match, false);
  const filtered = await f.step('observe', { query: '伪造引用' });
  assert.equal(filtered.fields.controls, 0);
  assert(
    (await f.step('action', { view: filtered.fields.view, ref: '@sa:e1', action: 'click' })).details
      .failed,
  );
  assert.equal(f.actions.length, 0);
  await f.session.close();
});

test('computer observations can recover later rows after a giant row, keeping offscreen refs private and inert', async () => {
  const f = fixture();
  f.target.snapshot = async () => ({
    tree: '@sa:e1 ' + 'a'.repeat(11991) + '🐱PRIVATE_TAIL\n@sa:e2 PRIVATE_CONTROL',
    offscreenText: '@sa:e3 PRIVATE_OFFSCREEN',
    refs: new Map([['@sa:e1', 'long'], ['@sa:e2', 'second'], ['@sa:e3', 'hidden']]),
    identity: 'one',
  });
  const first = await f.open();
  assert.equal(first.fields.truncated, true);
  assert.equal(first.fields.nextPage, 1);
  assert.equal(first.fields.controls, 0);
  assert.match(first.live, /@sa:e1 aaaa/);
  assert.doesNotMatch(first.live, /PRIVATE_|\\ud83d/);
  const next = await f.step('observe', { page: first.fields.nextPage });
  assert.equal(next.fields.nextPage, null);
  assert.equal(next.fields.controls, 1);
  assert.match(next.live, /🐱PRIVATE_TAIL.*PRIVATE_CONTROL.*屏外正文.*PRIVATE_OFFSCREEN/);
  assert.doesNotMatch(JSON.stringify(next.archive), /PRIVATE_|@sa:e/);
  assert.doesNotMatch(JSON.stringify(f.session.project([first.archive])), /private-view/);
  const blocked = await f.step('action', { action: 'click', view: next.fields.view, ref: '@sa:e3' });
  assert(blocked.details.failed);
  assert.equal(f.actions.length, 0);
  assert.equal((await f.step('observe', { page: 5 })).details.failed, true);
  const filtered = await f.step('observe', { query: 'PRIVATE_CONTROL' });
  assert.equal(filtered.fields.controls, 1);
  assert.equal(filtered.fields.truncated, false);
  assert.match(filtered.live, /PRIVATE_CONTROL/);
  const tail = await f.step('observe', { snapshotId: first.fields.snapshotId, query: 'private_tail' });
  assert.equal(tail.fields.match, true);
  assert.match(tail.live, /🐱PRIVATE_TAIL/);
  assert.doesNotMatch(tail.live, /PRIVATE_CONTROL/);
  assert.equal(tail.fields.controls, 0);
  assert.doesNotMatch(JSON.stringify(filtered.archive), /PRIVATE_/);
  await f.session.close();
});

test('native rows survive the former 400-character cut and driver truncation is explicit', async () => {
  const f = fixture();
  const snapshot = nativeTree({ role: 'statictext', name: 'x'.repeat(420) + 'PRIVATE_TAIL' }, 'window');
  f.target.snapshot = async () => snapshot;
  const first = await f.open();
  assert.equal(first.fields.sourceTruncated, false);
  assert.match(first.live, /PRIVATE_TAIL/);
  assert.doesNotMatch(JSON.stringify(first.archive), /PRIVATE_TAIL/);
  f.target.snapshot = async () => nativeTree({ role: 'group', children_count: 2 }, 'window');
  const clipped = await f.step('observe');
  assert.equal(clipped.fields.truncated, true);
  assert.equal(clipped.fields.sourceLimitReached, true);
  assert.deepEqual(clipped.fields.sourceTruncationReasons, ['driver-tree']);
  assert.equal(clipped.fields.nextPage, null);
  await f.session.close();
});

test('a malformed scroll expires the view but allows reinspection on the same connection', async () => {
  const f = fixture();
  const tool = f.session.tools().find((t) => t.name === 'computer_observe')!;
  assert('properties' in tool.parameters);
  assert(!Object.hasOwn(tool.parameters.properties as object, 'view'));
  const first = await f.open();
  const bad = await f.step('action', {
    view: first.fields.view,
    action: 'scroll',
    direction: 'down',
  });
  assert.match(bad.text, /ref/);
  assert.equal(f.state.closed, 0);
  assert.equal(f.actions.length, 0);
  const fresh = await f.step('observe', {});
  assert.notEqual(fresh.fields.view, first.fields.view);
  assert.equal(fresh.fields.controls, 1);
  assert.equal(
    (
      await f.step('action', {
        view: fresh.fields.view,
        ref: '@sa:e1',
        action: 'scroll',
        direction: 'down',
      })
    ).fields.delivery,
    'sent',
  );
  assert.deepEqual(f.prompts, ['open', 'action']);
  await f.session.close();
});

test('window view is private and single-use; action and wait independently reread', async () => {
  const f = fixture();
  const first = await f.open();
  assert.match(first.live, /测试控件/);
  assert.doesNotMatch(JSON.stringify(first.archive), /测试控件/);
  const a = { action: 'click', ref: '@sa:e1', view: first.fields.view };
  assert.match((await f.step('action', a)).live, /已验证/);
  assert.equal((await f.step('action', a)).details.failed, true);
  assert.equal(f.actions.length, 1);
  assert.equal((await f.step('wait', { text: '已验证' })).fields.match, true);
  assert.deepEqual(f.prompts, ['open', 'action']);
  await f.session.close();
  assert.equal(f.state.closed, 1);
  assert.doesNotMatch(JSON.stringify(f.session.project([first.archive])), /测试控件/);
});

test('abort, denial and post-dialog revocation each stop dispatch', async () => {
  for (const variant of ['stop', 'deny', 'revoke']) {
    const f = fixture();
    const { fields } = await f.open();
    if (variant === 'stop') f.stop();
    if (variant === 'deny') f.state.grant = false;
    if (variant === 'revoke') f.state.after = true;
    assert(
      (await f.step('action', { action: 'click', ref: '@sa:e1', view: fields.view })).details
        .failed,
    );
    assert.equal(f.actions.length, 0);
    if (variant === 'stop') assert(!f.state.active);
    await f.session.close();
  }
});

test('stale, filtered or unknown controls and changed pixels cannot dispatch', async () => {
  for (const variant of ['changed', 'filtered', 'unknown', 'pixels', 'bounds']) {
    const f = fixture();
    await f.open();
    const pixels = ['pixels', 'bounds'].includes(variant);
    const { fields } = await f.step('observe', {
      query: variant === 'filtered' ? 'nothing' : undefined,
      screenshot: pixels,
    });
    if (variant === 'changed') f.state.version++;
    if (variant === 'pixels') f.state.shot++;
    const result = await f.step('action', {
      action: 'click',
      view: fields.view,
      ...(pixels
        ? { x: variant === 'bounds' ? 400 : 150, y: 20 }
        : { ref: variant === 'unknown' ? '@sb:e1' : '@sa:e1' }),
    });
    assert(result.details.failed);
    assert.equal(f.actions.length, 0);
    await f.session.close();
  }
});

test('a text model can refresh the same view after asking for a screenshot without capturing pixels', async () => {
  const f = fixture();
  f.state.vision = false;
  const opened = await f.open();
  assert.equal(opened.fields.imageInput, false);
  assert.equal(opened.fields.source, 'native-window');
  const { view } = (await f.step('wait', { text: 'not present', timeoutMs: 100 })).fields;
  const fallback = await f.step('observe', { view, screenshot: true });
  assert.equal(fallback.details.outcome, 'completed');
  assert.equal(fallback.fields.screenshotSkipped, 'text-only');
  assert.notEqual(fallback.fields.view, view);
  assert.equal(fallback.fields.controls, 1);
  assert.equal(fallback.fields.width, undefined);
  assert.match(fallback.live, /测试控件/);
  assert.doesNotMatch(fallback.live, /image\/jpeg/);
  assert.doesNotMatch(JSON.stringify(fallback.archive), /测试控件/);
  f.state.applied = 1;
  const fresh = await f.step('observe', { view });
  assert.match(fresh.live, /已验证/);
  assert.notEqual(fresh.fields.view, fallback.fields.view);
  assert.equal(f.state.captures, 0);
  assert.deepEqual(f.prompts, ['open']);
  assert.match((await f.step('observe', { view })).text, /computer_observe\(\{\}\)/);
  assert.equal((await f.step('observe')).fields.controls, 1);
  await f.session.close();
});

test('text fallback does not authorize old actions, screenshots, coordinates or cross-window reads', async () => {
  for (const variant of ['action', 'capture', 'coordinates', 'reopen', 'handoff']) {
    const f = fixture();
    f.state.vision = false;
    const { view } = (await f.open()).fields;
    const fallback = await f.step('observe', { view, screenshot: true });
    if (variant === 'reopen') await f.open();
    if (variant === 'handoff') await f.step('session', { action: 'handoff', text: '请核对' });
    f.state.vision = true;
    const blocked =
      variant === 'action'
        ? await f.step('action', { view, action: 'click', ref: '@sa:e1' })
        : variant === 'coordinates'
          ? await f.step('action', { view: fallback.fields.view, action: 'click', x: 5, y: 6 })
          : await f.step('observe', { view, screenshot: variant === 'capture' });
    assert(blocked.details.failed, variant);
    assert.equal(f.state.captures, 0);
    assert.equal(f.actions.length, 0);
    assert(!f.prompts.includes('screenshot'));
    await f.session.close();
  }
});

test('empty isolated page directs login recovery to an approved Chrome window without switching automatically', async () => {
  const f = fixture();
  const snapshot = f.target.snapshot;
  f.target.snapshot = async () => ({ identity: 'blank', tree: '', refs: new Map() });
  f.state.vision = false;
  const opened = await f.step('session', { action: 'open', url: 'https://example.org/' });
  assert.equal(opened.fields.source, 'isolated-browser');
  assert.match(opened.fields.hint, /不共享登录态/);
  const retry = await f.step('observe', { view: opened.fields.view, screenshot: true });
  assert.equal(retry.fields.controls, 0);
  assert.match(retry.fields.hint, /handoff/);
  assert.match(retry.fields.hint, /Google Chrome/);
  assert.deepEqual(f.prompts, ['open']);
  const resumed = await f.step('session', { action: 'handoff', text: '请显示目标页' });
  assert.equal(resumed.fields.requiresOpen, true);
  f.target.snapshot = snapshot;
  const native = await f.step('session', {
    action: 'open',
    app: 'Google Chrome',
    windowId: 'w-42',
  });
  assert.equal(native.fields.source, 'native-window');
  assert.match(native.live, /测试控件/);
  assert.deepEqual(f.prompts, ['open', 'handoff', 'open']);
  await f.session.close();
});

test('authorized coordinates scale to window points', async () => {
  const f = fixture();
  await f.open();
  const { archive, live, fields } = await f.step('observe', { screenshot: true });
  assert.match(live, /image\/jpeg/);
  assert.doesNotMatch(JSON.stringify(archive), /image\/jpeg/);
  await f.step('action', { action: 'click', x: 175, y: 90, view: fields.view });
  assert.equal(f.actions[0].x, 350);
  assert.equal(f.actions[0].y, 180);
  await f.session.close();
});

test('driver interruption produces unknown and invalidates the target', async () => {
  const f = fixture();
  const { fields } = await f.open();
  f.state.interrupted = true;
  const a = { action: 'click', ref: '@sa:e1', view: fields.view };
  assert.equal((await f.step('action', a)).details.outcome, 'unknown');
  assert((await f.step('action', a)).details.failed);
  assert.equal(f.actions.length, 1);
  assert.equal(f.state.closed, 1);
});

test('only definitive driver non-delivery permits reinspection of the same target after rejection', async () => {
  const blocked = {
    code: 'ACTION_FAILED',
    disposition: { delivery: 'not_delivered', retry: 'safe' },
  };
  assert(!(driverError('snapshot', blocked) instanceof NativeInputRejected));
  assert(!(driverError('mouse-click', { code: 'ACTION_FAILED' }) instanceof NativeInputRejected));
  assert(
    !(
      driverError('mouse-click', {
        ...blocked,
        disposition: { delivery: 'not_delivered', retry: 'unsafe' },
      }) instanceof NativeInputRejected
    ),
  );
  const f = fixture();
  let attempts = 0;
  f.target.act = async () => {
    attempts++;
    throw driverError('mouse-click', blocked);
  };
  await f.open();
  const { fields } = await f.step('observe', { screenshot: true });
  const failure = await f.step('action', { view: fields.view, action: 'click', x: 20, y: 55 });
  assert.equal(failure.details.outcome, 'failed');
  assert.equal(failure.details.dispatched, false);
  assert.equal(failure.details.code, 'ACTION_FAILED');
  assert.match(failure.text, /动作未发送/);
  assert.doesNotMatch(failure.text, /可能已经执行/);
  const next = await f.step('observe');
  assert(next.fields.view && next.fields.view !== fields.view);
  assert.equal(attempts, 1);
  assert.equal(f.state.closed, 0);
  await f.session.close();
});

test('Chrome waiting without an identifiable page returns no view, then resumes without reopening', async () => {
  const f = fixture();
  await f.open();
  const read = f.target.snapshot;
  f.target.snapshot = async () => {
    throw new ChromePageUnavailable('loading');
  };
  const pending = await f.step('wait', { text: '结果', timeoutMs: 100 });
  assert.equal(pending.fields.pageStatus, 'loading');
  assert.equal(pending.fields.match, false);
  assert.equal(pending.fields.view, undefined);
  f.target.snapshot = read;
  assert((await f.step('observe')).fields.view);
  assert.deepEqual(f.prompts, ['open']);
  await f.session.close();
});

test('only typed commands, public domains, and nonsensitive references are admitted', async () => {
  for (const value of [
    'file:///tmp/a',
    'http://test.dev',
    'https://127.0.0.1',
    'https://user@test.dev',
    'https://a.local',
  ])
    assert.throws(() => webAddress(value));
  for (const ip of ['::1', '192.168.1.3', '169.254.169.254', '10.2.3.4', '127.0.0.1', '172.26.0.1'])
    assert(!publicAddress(ip));
  assert(publicAddress('1.1.1.1'));
  const f = fixture();
  for (const args of [
    { app: 'Terminal' },
    { app: '--headed' },
    { app: 'Test', script: 'run()' },
    { url: 'file:///secret' },
  ])
    assert((await f.step('session', { action: 'open', ...args })).details.failed);
  assert(!f.prompts.length);
  const result = nativeTree(
    { role: 'secure text field', value: 'private-value', ref_id: '@sa:e1' },
    '1',
  );
  assert.equal(result.refs.size, 0);
  assert(!result.tree.includes('private-value'));
  assert.deepEqual(archivedComputerArgs('computer_action', { text: 'SECRET', action: 'fill' }), {
    text: '[已隐藏]',
    action: 'fill',
  });
});

test('the shared computer group loads only on demand and respects pauses and the 64 tool ceiling', async () => {
  const f = fixture();
  const tools = f.session.tools();
  const names = (prompt: string) =>
    capabilityLoader(tools, prompt, false, undefined, { gameTeamActive: false })
      .select()
      .map((t) => t.name);
  assert(!names('hello').includes('computer_session'));
  assert(!names('电脑操作').includes('computer_session'));
  const loader = capabilityLoader(
    [...tools, ...Array.from({ length: 62 }, (_, i) => ({ ...tools[0], description: 'test', name: 'mcp_x_' + i }))],
    'computer use',
    false,
    undefined,
    { gameTeamActive: false },
  );
  await loader.select().find(t=>t.name==='load_capabilities')!.execute('load',{groups:['computer','mcp']});
  const list = loader.select();
  assert.equal(list.length, 64);
  assert(computerNames.every((n) => list.some((t) => t.name === n)));
  for (const team of [null, 'game-canvas-2d', 'game-development', null] as const) {
    assert.equal(skillAvailable(computerSkill, 'p', team), true);
    assert.equal(skillAvailable(computerSkill, 'p', team, { skills: [computerSkill.id] }), false);
    assert.equal(pluginsInExpertScope([computerPlugin], team).length, 1);
  }
});

test('Chrome confirms focused download menu, returning a receipt without archiving the filename', async (t) => {
  const dir = await mkdtemp(join(tmpdir(), 'lightmao-test-'));
  t.after(() => rm(dir, { recursive: true, force: true }));
  for (const mode of ['accept', 'deny', 'cancel', 'stale', 'wrong-control', 'path']) {
    const f = fixture();
    const ref = '@sa:e1';
    const name = mode === 'wrong-control' ? 'menuitem 发布' : 'menuitem 下载媒体 focused';
    f.target.download = 'native';
    f.target.snapshot = async () => ({
      tree: ref + ' ' + name,
      identity: String(f.state.version),
      refs: new Map([[ref, name]]),
      focused: new Set([ref]),
    });
    const view = (await f.open()).fields.view;
    if (mode === 'deny') f.state.grant = false;
    if (mode === 'stale') f.state.version++;
    if (mode === 'accept') {
      f.state.chosenFile = join(dir, 'private-作品.mp4');
      await writeFile(f.state.chosenFile, 'abc');
    }
    const result = await f.step('action', {
      view,
      action: 'download',
      ref,
      ...(mode === 'path' ? { path: '/tmp/private.mp4' } : {}),
    });
    if (mode === 'accept') {
      assert.deepEqual(f.prompts, ['open', 'download']);
      assert.deepEqual(f.actions, [{ action: 'press', key: 'return', ref }]);
      assert.deepEqual(result.fields.download, {
        verified: true,
        extension: '.mp4',
        bytes: 3,
        source: 'user-selected',
        sha256: 'ba7816bf8f01cfea414140de5dae2223b00361a396177a9cb410ff61f20015ad',
      });
      assert.doesNotMatch(JSON.stringify(result.archive), /private-作品/);
      assert.match(result.live, /private-作品/);
      assert(!result.live.includes(dir));
    } else {
      assert.equal(result.details.failed, true, mode);
      assert.equal(f.actions.length, mode === 'cancel' ? 1 : 0, mode);
      assert(!result.fields.download);
      if (mode === 'cancel') assert((await f.open()).details.failed);
    }
    await f.session.close();
  }
});

test('download checks reject links, stale or empty files and unsafe file names', async (t) => {
  for (const name of [
    '../name.txt',
    'secret.html',
    'x.command',
    'movie.mp4.app',
    'a\\a.pdf',
    '.hidden.zip',
    'a\u202e.txt',
    'movie.mp4.crdownload',
  ])
    assert.throws(() => downloadName(name));
  const dir = await mkdtemp(join(tmpdir(), 'lightmao-test-'));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const file = join(dir, 'hello.txt');
  const signal = new AbortController().signal;
  await writeFile(file, '');
  await assert.rejects(verifyFile(file, Date.now(), signal));
  await writeFile(file, 'ok');
  await assert.rejects(verifyFile(file, Date.now() + 10000, signal));
  await symlink(file, join(dir, 'link.txt'));
  await assert.rejects(verifyFile(join(dir, 'link.txt'), Date.now(), signal));
  await assert.rejects(verifyFile(file, Date.now(), AbortSignal.abort()));
});

test('isolated browser cancels and cleans up without overwriting or changing extensions', async (t) => {
  const dir = await mkdtemp(join(tmpdir(), 'lightmao-test-'));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const file = join(dir, 'old.csv');
  const source = join(dir, 'input');
  await writeFile(file, 'existing');
  await writeFile(source, 'new');
  for (const mode of ['cancel', 'extension', 'exists', 'abort', 'ok']) {
    let cleaned = 0;
    const controller = new AbortController();
    const download = {
      suggestedFilename: () => 'export.csv',
      path: async () => source,
      cancel: async () => {},
      delete: async () => {
        cleaned++;
      },
    } as Download;
    const operation = saveDownload(
      download,
      async (name) => {
        if (mode === 'cancel') return;
        if (mode === 'abort') controller.abort();
        return mode === 'exists' ? file : join(dir, mode === 'extension' ? 'export.zip' : name);
      },
      controller.signal,
    );
    if (mode === 'ok') assert.equal((await operation).bytes, 3);
    else await assert.rejects(operation);
    assert.equal(cleaned, 1);
    assert.equal(await readFile(file, 'utf8'), 'existing');
    assert.deepEqual(
      (await readdir(dir)).sort(),
      mode === 'ok' ? ['export.csv', 'input', 'old.csv'] : ['input', 'old.csv'],
    );
  }
});

test('Windows exposes only installed isolated browsers, never Mac permissions or ambient secrets', async () => {
  const env = { PROGRAMFILES: 'C:\\Programs', TEMP: 'C:\\tmp', ARK_API_KEY: 'never-export' };
  const platform = computerPlatform('win32', 'x64', env, path =>
    String(path) === 'C:\\Programs\\Microsoft\\Edge\\Application\\msedge.exe');
  assert.deepEqual(platform, { nativeWindows: false, browsers: ['msedge'] });
  assert.deepEqual(browserEnvironment('win32', env), { TEMP: env.TEMP });
  const f = fixture(undefined, false, platform);
  const schema = f.session.tools().find(t => t.name === 'computer_session')!.parameters;
  assert.doesNotMatch(JSON.stringify(schema), /"app"|windowId|"chrome"/);
  assert.match(JSON.stringify(schema), /msedge/);
  assert.throws(() => downloadName('CON.pdf'));
  assert.throws(() => downloadName('LPT1.txt'));
  const status = (await f.step('session', { action: 'status' })).fields;
  assert.deepEqual(status.browsers, ['msedge']);
  assert.equal(status.nativeWindows, false);
  assert.equal(status.accessibility, undefined);
  assert.match((await f.open()).text, /仅支持独立网页/);
  const args = { action: 'open', url: 'https://example.org/' };
  assert.match((await f.step('session', { ...args, browser: 'chrome' })).text, /未检测到/);
  assert.deepEqual(f.prompts, []);
  const opened = await f.step('session', args);
  assert.equal(opened.fields.source, 'isolated-browser');
  assert.equal(f.state.channel, 'msedge');
  assert.deepEqual(f.prompts, ['open']);
  assert.doesNotMatch(opened.text, /app="Google Chrome"/);
  await f.session.close();
});

test('computer group survives a full builtin budget and unavailable hosts give a non-retryable reason', async () => {
  const tools = fixture().session.tools();
  const pool = Array.from({length: 70}, (_, i) => ({...tools[0], name: 'builtin_' + i}));
  const controls = capabilityLoader([...pool, ...tools], 'Edge', false);
  assert(!controls.loadedGroups().includes('computer'));
  await controls.select().find(t => t.name === 'load_capabilities')!.execute('load', { groups: ['computer'] });
  const loaded = controls.select();
  assert.equal(loaded.length, 64);
  assert(computerNames.every(n => loaded.some(t => t.name === n)));
  const loader = capabilityLoader([{...tools[0], name:'search_project'}], '浏览器', false, undefined,
    { gameTeamActive: false, computerUnavailable: '未检测到 Edge 或 Chrome' });
  const result = await loader.select().find(t => t.name === 'load_capabilities')!
    .execute('load', { groups: ['computer'] });
  const reply = JSON.parse((result.content[0] as {text:string}).text);
  assert.equal(reply.retryable, false);
  assert.match(reply.unavailable.computer, /未检测到/);
  assert(!loader.loadedGroups().includes('computer'));
  assert(!loader.select().some(t => computerNames.includes(t.name)));
});

test('full access opens user-requested native windows and local sites without per-app blocks', async () => {
  const f = fixture(undefined, true);
  for (const app of ['Terminal', 'iTerm2', '系统设置', 'Keychain Access', 'LightMao']) {
    const response = await f.step('session', { action: 'open', app });
    assert(response.fields.view, response.text);
  }
  assert((await f.step('session', { action: 'open', url: 'http://127.0.0.1:8080/' })).fields.view);
  assert.equal(f.prompts.length, 0);
  assert.equal(f.automatic.length, 6);
  await f.session.close();
});


test('computer snapshots keep a single version, filter privately, and cannot grant actions or fresh observations', async () => {
  const f = fixture();
  let reads = 0;
  f.target.snapshot = async () => ({
    tree: 'x'.repeat(11990) + '\n@sa:e1 PRIVATE_' + Math.min(++reads, 3),
    refs: new Map([['@sa:e1', 'id']]),
    identity: String(Math.min(reads, 3)),
  });
  const first = await f.open();
  assert.equal(first.details.observed, true);
  const { snapshotId, nextPage } = first.fields;
  const second = await f.step('observe');
  assert.notEqual(second.fields.snapshotId, snapshotId);
  const page = await f.step('observe', { snapshotId, page: nextPage });
  assert.equal(reads, 2);
  assert.equal(page.fields.readOnly, true);
  assert.equal(page.fields.view, undefined);
  assert.equal(page.details.observed, undefined);
  assert.match(page.live, /PRIVATE_1/);
  assert.doesNotMatch(JSON.stringify(page.archive), /PRIVATE_|@sa:/);
  const filtered = await f.step('observe', { snapshotId, query: 'private_' });
  assert.match(filtered.live, /PRIVATE_1/);
  assert.doesNotMatch(filtered.live, /xxx/);
  const stale = await f.step('action', { action: 'click', view: second.fields.view, ref: '@sa:e1' });
  assert.equal(stale.details.notExecuted, true);
  assert.equal(reads, 2);
  const fresh = await f.step('observe', { query: 'private_' });
  assert.match(fresh.live, /PRIVATE_3/);
  const sent = await f.step('action', { action: 'click', view: fresh.fields.view, ref: '@sa:e1' });
  assert.equal(sent.details.dispatched, true);
  assert.equal(sent.details.observed, true);
  assert.equal(f.actions.length, 1);
  await f.session.close();
  await f.open();
  assert.equal((await f.step('observe', { snapshotId })).details.code, 'SNAPSHOT_EXPIRED');
  await f.session.close();
});

test('independent browser single-select upload preflight preserves the connection and distinguishes chooser clicks', async t => {
  const root = await mkdtemp(join(tmpdir(), 'lm-upload-preflight-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  await writeFile(join(root, 'one.txt'), 'test');
  await writeFile(join(root, 'two.txt'), 'test');
  const current = 'https://example.org/redirected';
  let sent = 0, clicks = 0, closed = 0;
  const file = {
    evaluate: async () => ({ multiple: false }),
    setInputFiles: async () => { sent++; },
  };
  const page = {
    on() {},
    isClosed: () => false,
    url: () => current,
    waitForEvent: async () => ({ isMultiple: () => false, setFiles: async () => { sent++; } }),
    locator: () => ({
      ariaSnapshot: async () => '- button "choose" [ref=e2]',
      evaluateAll: async () => ['fixture 单选'],
      nth: () => file, evaluate: async () => null,
      click: async () => { clicks++; },
    }),
  } as unknown as Page;
  let handoff: string | undefined;
  const session = new ComputerSession({
    root, fullAccess: true, run: 'preflight', signal: new AbortController().signal,
    host: {
      platform: { nativeWindows: false, browsers: ['chrome'] },
      async ask() { return true; }, end() {},
      async chooseFile() { throw Error(); }, async preview() { throw Error(); },
    },
    validate: async () => {}, modelCanSee: () => false, stop() {},
    web: async url => new BrowserPage(page, url.origin, async () => { closed++; }, true),
    panel: {
      connected: false, resumable: false,
      async handoff(_id, _detail, _signal, _validate, url) {
        handoff = url;
        return { resumed: true, verify: true, next: 'browser_action', source: 'browser-panel', view: 'v1', hint: 'OK' };
      },
    },
  });
  t.after(() => session.close());
  let id = 0;
  const step = async (name: string, args: object) => {
    const result = await session.tools().find(tool => tool.name === 'computer_' + name)!.execute(String(++id), args);
    const part = result.content[0];
    assert.equal(part.type, 'text');
    assert.doesNotMatch(JSON.stringify(result), /redirected|one\.txt|two\.txt|example\.org/);
    return { ...JSON.parse(part.text), ...(result.details as object) };
  };
  const first = await step('session', { action: 'open', url: 'https://example.org/' });
  const multi = { action: 'upload', paths: ['one.txt', 'two.txt'] };
  const failure = await step('action', { ...multi, ref: 'u1', view: first.view });
  assert.equal(failure.outcome, 'failed');
  assert.equal(failure.code, 'UPLOAD_SINGLE_ONLY');
  assert.equal(failure.notExecuted, true);
  assert.equal(failure.dispatched, false);
  assert.equal(failure.filesDispatched, false);
  assert.equal(session.connected, true);
  const second = await step('observe', {});
  const chooser = await step('action', { ...multi, ref: 'e2', view: second.view });
  assert.equal(chooser.outcome, 'failed');
  assert.equal(chooser.dispatched, true);
  assert.equal(chooser.filesDispatched, false);
  assert.equal(clicks, 1);
  assert.equal(sent, 0);
  assert.equal(closed, 0);
  const next = await step('observe', {});
  const selected = await step('action', { action: 'upload', path: 'one.txt', ref: 'u1', view: next.view });
  assert.equal(selected.dispatched, true);
  assert.equal(selected.filesDispatched, true);
  assert.equal(selected.observed, true);
  assert.equal(sent, 1);
  await step('session', { action: 'handoff', text: '请完成登录' });
  assert.equal(handoff, current);
  assert.equal(closed, 1);
});
