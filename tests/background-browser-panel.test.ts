import { test } from 'node:test';
import { EventEmitter, once } from 'node:events';
import { createRequire } from 'node:module';
import { randomUUID } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { runInNewContext } from 'node:vm';
import assert from 'node:assert/strict';

test('the background tab stays offscreen until a double-click or handoff, then the same view resumes', async () => {
  const require = createRequire(import.meta.url);
  const panelSource = readFileSync(new URL('../apps/desktop/browser-panel.cjs', import.meta.url), 'utf8');
  const { profileKey } = require('../apps/desktop/browser-profiles.cjs');
  const token = randomUUID();
  const target = {
    owner: 'owner', project: 'project', session: 'task', run: 'first', background: true,
    profile: { id: randomUUID(), name: 'named', userAgent: '' },
  };
  const other = { ...target, session: 'another', profile: { ...target.profile, id: 'shared' } };
  const events: string[] = [];
  let ipc!: (event: object, op: string, token: string, value: unknown) => void;
  const select = (value: unknown) => ipc({}, 'profile-select', randomUUID(), value);
  const table = { x: 20, y: 120, width: 600, height: 500 };
  let created = 0, closed = 0, dropLayout = false;
  let request!: (...args: unknown[]) => void;
  let share!: (...args: unknown[]) => void;
  const prompts: string[] = [];
  const wc = Object.assign(new EventEmitter(), {
    id: 1, mainFrame: {}, getURL: () => 'https://example.org',
    session: { setPermissionCheckHandler() {},
      setDisplayMediaRequestHandler(fn: typeof share) { share = fn; },
      setPermissionRequestHandler(fn: typeof request) { request = fn; } },
    ipc: new EventEmitter(), isDestroyed: () => closed > 0,
    setAudioMuted() {}, send() {}, close: () => { closed++; },
    capturePage: async () => ({ isEmpty: () => false,
      resize: () => ({ toJPEG: () => Buffer.from('mock-frame') }) }),
  });
  class View {
    webContents = wc;
    constructor() { created++; }
    setVisible(value: boolean) { events.push('visible:' + value); }
    setBounds() {}
  }
  const win = Object.assign(new EventEmitter(), {
    contentView: { addChildView() {}, removeChildView() {} },
    show() { events.push('show'); }, isVisible: () => true, isMinimized: () => false,
    isDestroyed: () => false, isFocused: () => true,
    getContentBounds: () => ({ width: 1024, height: 768 }),
    webContents: Object.assign(new EventEmitter(), {
      isDestroyed: () => false, getZoomFactor: () => 1,
      send(channel: string, event: { type: string; target: typeof target; token: string }) {
        if (channel !== 'lightmao:browser-event') return;
        events.push(event.type);
        if (event.type === 'activate') select(event.target);
        if (event.type === 'agent') {
          if (!dropLayout) ipc({}, 'layout', event.token, table);
          dropLayout = false;
        }
      },
    }),
  });
  const modules: Record<string, unknown> = {
    electron: {
      WebContentsView: View, ipcMain: { handle(_: string, fn: typeof ipc) { ipc = fn; } },
      session: { fromPartition: (s: string) => s },
    },
    './browser-profiles.cjs': { profileKey },
    './builtin-browser.cjs': require('../apps/desktop/builtin-browser.cjs'),
    './browser-recording.cjs': { createBrowserRecorder: () => ({ attach() {}, stop() {} }) },
    './browser-permissions.cjs': {
      bindPermissions: (view: unknown, host: unknown, visible: unknown, _a: unknown, _p: unknown, options: unknown) =>
        require('../apps/desktop/browser-permissions.cjs').bindPermissions(view, host, visible,
          async () => { prompts.push('media'); return false; },
          async () => { prompts.push('screen'); return null; }, options),
    },
    './playtest-worker.cjs': {
      createRuntime: (panel: { attach: (p: unknown) => Promise<{ canOperate(): boolean; canFocus(): boolean }>; partition: string }) => {
        let live: Awaited<ReturnType<typeof panel.attach>>;
        return { invalidate() {}, async request(input: { op: string; _filesDispatched?: boolean }) {
          if (input.op === 'init') live = await panel.attach(panel.partition);
          if (input.op === 'browser_input') {
            input._filesDispatched = false;
            throw Object.assign(Error('fake'), { browserStage: 'upload', browserReason: 'test-not-dispatched' });
          }
          return { usable: live.canOperate(), focus: live.canFocus(), key: panel.partition };
        } };
      },
    },
  };
  const mod = { exports: {} as { browserPanels?: (...args: unknown[]) => any } };
  runInNewContext(panelSource, {
    module: mod, require: (name: string) => modules[name] ?? require(name), __dirname: '.',
    setTimeout, clearTimeout,
  });
  const panel = mod.exports.browserPanels!(() => win, () => {}, 'fixture');
  const channel = Object.assign(new EventEmitter(), {
    postMessage(value: { browser: string }) { if (value.browser === 'reply') channel.emit('reply', value); },
  });
  panel.register();
  panel.connect(channel);
  select(other);
  async function send(op: string, args: object = {}) {
    const answer = once(channel, 'reply');
    channel.emit('message', { browser: 'command', token, id: 1, op, args, target });
    return (await answer)[0];
  }
  const init = await send('init', { url: 'https://example.org/', reveal: true });
  assert.equal(init.ok, true, JSON.stringify(init));
  assert.equal(init.result.key, profileKey('fixture', target.owner, target.profile, target));
  assert(init.result.usable && !init.result.focus);
  await send('reveal', { run: 'first' });
  assert.deepEqual(events, ['visible:false']);
  assert.equal((await panel.preview('read', 'first')).data, Buffer.from('mock-frame').toString('base64'));
  const permission = new Promise<boolean>(done => request(wc, 'media', done, { mediaTypes: ['video', 'audio'] }));
  await new Promise<void>(done => setImmediate(done));
  assert.equal((await panel.preview('read', 'first')).permissionPending, true);
  assert.deepEqual(prompts, []);
  assert.equal(await panel.preview('focus', 'first', 'stale-token'), false);
  assert.deepEqual(events, ['visible:false']);
  assert.equal(await panel.preview('focus', 'first', token), true);
  assert.deepEqual(events.slice(-4), ['activate', 'show', 'agent', 'visible:true']);
  assert.equal(await permission, false);
  assert.deepEqual(prompts, ['media']);
  assert((await send('browser_observe')).result.focus);
  select(other);
  assert.equal(closed, 0);
  assert(!(await send('browser_observe')).result.focus);
  const screen = new Promise<unknown>(done => share({
    userGesture: true, videoRequested: true, frame: wc.mainFrame, securityOrigin: wc.getURL(),
  }, done));
  assert.equal((await panel.preview('read', 'first')).permissionPending, true);
  wc.emit('did-start-navigation', { isMainFrame: true, url: 'https://another.example.org' });
  assert.equal(await screen, null);
  assert.deepEqual(prompts, ['media']);
  assert.equal((await panel.preview('read', 'first')).permissionPending, undefined);
  channel.emit('message', { browser: 'idle', token });
  await send('reveal', { run: 'second', background: true });
  assert((await send('browser_observe')).result.usable);
  assert.equal(await panel.preview('read', 'first'), undefined);
  assert.equal((await panel.preview('read', 'second')).token, token);
  dropLayout = true;
  assert.equal((await send('reveal', { handoff: true, run: 'second' })).ok, true);
  assert.deepEqual(events.slice(-3), ['agent', 'agent', 'visible:true']);
  assert((await send('browser_observe')).result.focus);
  const upload = await send('browser_input');
  assert.equal(upload.reason, 'test-not-dispatched');
  assert.equal(upload.stage, 'upload');
  assert.equal(upload.filesDispatched, false);
  assert.equal(created, 1);
  channel.emit('message', { browser: 'release', token });
  assert.equal(closed, 1);
});

test('a system permission refresh resumes only the original full-access request', async () => {
  const source = readFileSync(new URL('../apps/desktop/computer-request.cjs', import.meta.url), 'utf8');
  const require = createRequire(import.meta.url);
  let granted = false;
  let poll: (() => void) | undefined;
  let panel!: Panel;
  class Panel extends EventEmitter {
    webContents = Object.assign(new EventEmitter(), {
      mainFrame: {}, ipc: new EventEmitter(), setWindowOpenHandler() {}, send() {},
    });
    constructor() { super(); panel = this; }
    setContentProtection() {}
    setContentSize() {}
    showInactive() {}
    isDestroyed() { return this.closed; }
    closed = false;
    destroy() { this.closed = true; }
    async loadFile() {}
    request(action: string, value?: unknown) {
      this.webContents.ipc.emit('computer:request', { senderFrame: this.webContents.mainFrame }, action, value);
    }
  }
  const modules: Record<string, unknown> = {
    electron: {
      BrowserWindow: Panel, nativeTheme: {},
      screen: { getCursorScreenPoint() {}, getDisplayNearestPoint: () => ({
        workArea: { width: 1200, height: 860, x: 0, y: 0 },
      }) },
    },
    './system-permissions.cjs': {
      macPermissions: () => ({ accessibility: granted ? 'granted' : 'denied', screen: 'denied' }),
    },
  };
  const mod = { exports: {} as { showRequest: (...args: unknown[]) => Promise<boolean> } };
  runInNewContext(source, {
    module: mod, require: (name: string) => modules[name] ?? require(name), __dirname: '.',
    process: { platform: 'darwin' },
    setInterval: (fn: () => void) => { poll = fn; return 1; },
    clearInterval: () => { poll = undefined; },
  });
  for (const fullAccess of [true, false]) {
    granted = false;
    const done = mod.exports.showRequest({ kind: 'open', permission: 'accessibility' }, { fullAccess });
    await Promise.resolve();
    panel.request('size', 300);
    poll?.();
    assert(!panel.closed);
    granted = true;
    poll?.();
    assert.equal(panel.closed, fullAccess);
    if (!fullAccess) panel.request('allow');
    assert.equal(await done, true);
    assert.equal(poll, undefined);
  }
});

test('device authorization retains the same website request while system settings change', async () => {
  const require = createRequire(import.meta.url);
  const source = readFileSync(new URL('../apps/desktop/browser-permissions.cjs', import.meta.url), 'utf8');
  const mod = { exports: {} as { bindPermissions: (...args: unknown[]) => { pending(): boolean } } };
  let granted = false, settings = 0, approved = 0, requests = 0;
  const modules: Record<string, unknown> = {
    electron: {
      dialog: { async showMessageBox() { return { response: 0 }; } },
      shell: { async openExternal() { settings++; } },
      systemPreferences: {
        async askForMediaAccess() { requests++; return false; },
        getMediaAccessStatus() { return granted ? 'granted' : 'denied'; },
      },
    },
    './system-permissions.cjs': { privacyURL: () => 'test' },
    'node:timers/promises': { async setTimeout() { granted = true; } },
  };
  runInNewContext(source, {
    module: mod, require: (name: string) => modules[name] ?? require(name),
    process: { platform: 'darwin' }, AbortController, URL,
  });
  let request!: (...args: unknown[]) => void;
  const wc = Object.assign(new EventEmitter(), {
    id: 1, getURL: () => 'https://example.org', isDestroyed: () => false,
    session: { setPermissionCheckHandler() {}, setDisplayMediaRequestHandler() {},
      setPermissionRequestHandler(fn: typeof request) { request = fn; } },
  });
  const notice = mod.exports.bindPermissions(wc, {}, () => true);
  const answer = new Promise<boolean>(resolve => request(wc, 'media',
    (value: boolean) => { approved++; resolve(value); }, { mediaTypes: ['video'] }));
  assert.equal(notice.pending(), true);
  assert.equal(await answer, true);
  assert.equal(notice.pending(), false);
  assert.deepEqual([settings, requests, approved], [1, 1, 1]);
});
