import test from 'node:test';
import { mkdtemp, readFile, readdir, rm, symlink, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { Download } from 'playwright-core';
import { downloadName, saveDownload, verifyFile } from '../apps/agent/computer/downloads.ts';
import assert from 'node:assert/strict';
import type { AgentMessage } from '@earendil-works/pi-agent-core';
import { ComputerSession, archivedComputerArgs } from '../apps/agent/computer/tools.ts';
import { desktopComputerHost, type Approval } from '../apps/agent/computer/host.ts';
import {
  chromePage,
  nativeTree,
  permissionStatus,
  windowTitle,
} from '../apps/agent/computer/native.ts';
import { publicAddress, webAddress } from '../apps/agent/computer/browser.ts';
import { capabilityLoader } from '../apps/agent/capability-loader.ts';
import { computerNames, computerPlugin, computerSkill } from '../packages/shared/computer-use.ts';
import { skillAvailable, pluginsInExpertScope } from '../packages/shared/expert-teams.ts';
import type { Action, Target } from '../apps/agent/computer/target.ts';

function fixture(handoff?: (p: Approval, signal: AbortSignal) => Promise<boolean>) {
  const state = {
    active: true,
    grant: true,
    valid: true,
    applied: 0,
    version: 0,
    closed: 0,
    shot: 0,
    interrupted: false,
    after: false,
    vision: true,
    snapshots: 0,
    chosenFile: undefined as string | undefined,
  };
  let stop = () => {};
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
  const session = new ComputerSession({
    run: 'qa',
    host: {
      async chooseFile(_, file) {
        assert.equal(file.mode, 'verify');
        return state.chosenFile;
      },
      async ask(_, p, s, cancel) {
        stop = cancel;
        prompts.push(p.kind);
        if (p.kind === 'handoff' && handoff) return handoff(p, s);
        if (state.after) state.valid = false;
        return state.grant;
      },
      async preview() {
        return { data: 'image', width: 400, height: 300 };
      },
      end() {},
    },
    native: async () => ({ target }),
    web: async () => target,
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
      details: result.details as { outcome: string; failed?: boolean },
    };
  }
  return {
    state,
    target,
    step,
    session,
    actions,
    prompts,
    stop: () => stop(),
    open: () => step('session', { action: 'open', app: 'Fixture' }),
  };
}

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
  const pause = f.step('session', { action: 'handoff', text: '请完成登录' });
  assert.deepEqual(await shown, {
    kind: 'handoff',
    detail: '请完成登录',
    target: 'fixture',
    resume: 'window',
  });
  assert.doesNotMatch(JSON.stringify(f.session.project([old.archive])), /private-view|测试控件/);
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

test('text models never receive pixels; authorized coordinates scale to window points', async () => {
  const f = fixture();
  await f.open();
  f.state.vision = false;
  assert((await f.step('observe', { screenshot: true })).details.failed);
  assert(!f.prompts.includes('screenshot'));
  f.state.vision = true;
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

test('the group loads only on demand, respects workbench boundaries and the 64 tool ceiling', () => {
  const f = fixture();
  const tools = f.session.tools();
  const names = (prompt: string) =>
    capabilityLoader(tools, prompt, false, undefined, { gameTeamActive: false })
      .select()
      .map((t) => t.name);
  assert(!names('hello').includes('computer_session'));
  assert(computerNames.every((n) => names('电脑操作').includes(n)));
  const list = capabilityLoader(
    [...tools, ...Array.from({ length: 62 }, (_, i) => ({ ...tools[0], name: 'mcp_x_' + i }))],
    'computer use',
    false,
    undefined,
    { gameTeamActive: false },
  ).select();
  assert.equal(list.length, 64);
  assert(computerNames.every((n) => list.some((t) => t.name === n)));
  for (const team of [null, 'game-canvas-2d', 'game-development', null] as const) {
    assert.equal(skillAvailable(computerSkill, 'p', team), !team);
    assert.equal(pluginsInExpertScope([computerPlugin], team).length, team ? 0 : 1);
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
      foreground: true,
      ...(mode === 'path' ? { path: '/tmp/private.mp4' } : {}),
    });
    if (mode === 'accept') {
      assert.deepEqual(f.prompts, ['open', 'download']);
      assert.deepEqual(f.actions, [{ action: 'press', key: 'return', ref, foreground: true }]);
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
