import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import { createRequire } from 'node:module';
import test from 'node:test';
import { recordingLimits } from '../packages/shared/skill-recording.ts';
import type { BrowserPanelEvent } from '../apps/web/src/desktop.ts';

const { createBrowserRecorder } = createRequire(import.meta.url)(
  '../apps/desktop/browser-recording.cjs',
);
type Snapshot = Extract<BrowserPanelEvent, { type: 'recording' }>;

function fixture() {
  const events: Snapshot[] = [];
  let revision = 0;
  const wc = Object.assign(new EventEmitter(), {
    mainFrame: {},
    ipc: new EventEmitter(),
    getURL: () => 'https://example.invalid/?token=forbidden',
    isDestroyed: () => false,
    send: (_: string, mode?: { revision: number }) => {
      revision = mode?.revision ?? 0;
    },
  });
  const tab = { key: 'account', token: 'tab', view: { webContents: wc }, visible: true };
  const recorder = createBrowserRecorder({
    visible: (t: typeof tab) => t.visible,
    send: (e: Snapshot) => events.push(structuredClone(e)),
  });
  recorder.attach(tab);
  return {
    tab,
    wc,
    recorder,
    events,
    get revision() {
      return revision;
    },
    get last() {
      return events.at(-1)!;
    },
    event: (name = '导出', id = revision, senderFrame = wc.mainFrame) =>
      wc.ipc.emit('lightmao:record-step', { sender: wc, senderFrame }, id, {
        name,
        role: 'button',
        action: 'click',
        value: 'forbidden',
      }),
    command: (op: string) => recorder.command(tab, 'record-' + op),
  };
}

test('browser recording binds one visible human tab and never resumes stale step events', () => {
  const f = fixture();
  for (const change of [{ key: undefined }, { child: {} }, { visible: false }])
    assert.throws(() => f.recorder.command({ ...f.tab, ...change }, 'record-start'));
  f.command('start');
  assert.throws(() => f.recorder.command({ ...f.tab, token: 'other' }, 'record-start'));
  const first = f.revision;
  f.event('secret');
  f.event('https://test.invalid');
  f.event('订单', first, {});
  f.command('pause');
  f.event();
  f.command('resume');
  f.event('过期', first);
  const second = f.revision;
  f.wc.emit('dom-ready');
  f.event('旧页面', second);
  assert.equal(f.last.steps.length, 0);
  f.event();
  assert.equal(f.last.steps[0].note, '点击「导出」按钮');
  f.command('discard');
  assert.equal(f.last.state, 'stopped');
  assert.deepEqual(f.last.steps, []);
  assert(!JSON.stringify(f.events).includes('forbidden'));
  f.command('start');
  f.command('stop');
  assert.match(f.last.reason!, /没有记录/);
});

test('browser recording enforces the same step count and duration as model drafts', (t) => {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  const f = fixture();
  f.command('start');
  for (let i = 0; i <= recordingLimits.actions; i++) f.event();
  assert.equal(f.last.steps.length, recordingLimits.actions);
  assert.equal(f.last.state, 'stopped');
  f.command('start');
  f.event();
  t.mock.timers.tick(recordingLimits.durationMs - 1);
  assert.equal(f.last.state, 'recording');
  t.mock.timers.tick(1);
  assert.equal(f.last.state, 'stopped');
  assert.equal(f.last.steps.length, 1);
});
