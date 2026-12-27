import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import { readFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import { test } from 'node:test';
import { runInNewContext } from 'node:vm';

const { configureNarration } = createRequire(import.meta.url)(
  '../apps/desktop/skill-narration.cjs',
);
const barURL = new URL('../apps/desktop/skill-recording.html', import.meta.url).href;
const ticket = 'a'.repeat(43);
type Message = { type: string; text?: string; final?: boolean; id?: number };
type Start = (event: object, ticket: string) => Promise<void>;
type Check = (sender: object, permission: string, origin: string, details: object) => boolean;

function deferred<T>() {
  let resolve!: (value: T) => void;
  const promise = new Promise<T>((finish) => {
    resolve = finish;
  });
  return { promise, resolve };
}

function fixture() {
  let start: Start | undefined;
  let check!: Check;
  let channel!: { emit: (message: Message) => void; onCommand: (value: string) => void };
  let closed = 0;
  const ready = deferred<void>();
  const audio: Uint8Array[] = [];
  const messages: Message[] = [];
  const controls: Message[] = [];
  const bar = {
    session: {
      setPermissionCheckHandler(fn: Check) {
        check = fn;
      },
      setPermissionRequestHandler() {},
    },
    mainFrame: {},
    getURL: () => barURL,
    isDestroyed: () => false,
    send: (_: string, message: Message) => controls.push(message),
    ipc: new EventEmitter(),
  };
  const workbench = Object.assign(new EventEmitter(), {
    ipc: {
      handle(_: string, fn: Start) {
        start = fn;
      },
      removeHandler() {
        start = undefined;
      },
    },
    isDestroyed: () => false,
    send: (_: string, message: Message) => messages.push(message),
  });
  const panel = Object.assign(new EventEmitter(), {
    webContents: bar,
    isDestroyed: () => false,
    isVisible: () => true,
  });
  const trusted = {};
  const recorder = configureNarration(
    panel,
    { webContents: workbench },
    'https://example.test',
    (event: object) => {
      if (event !== trusted) throw Error('untrusted');
    },
    (options: typeof channel & { mode: string }) => {
      assert.equal(options.mode, 'control');
      channel = options;
      return {
        ready: ready.promise,
        audio: (data: Uint8Array) => audio.push(data),
        close: () => closed++,
      };
    },
  );
  return {
    recorder,
    controls,
    messages,
    audio,
    ready,
    get channel() {
      return channel;
    },
    get closed() {
      return closed;
    },
    get removed() {
      return start === undefined;
    },
    start: (event = trusted, value = ticket) => start!(event, value),
    allowed: (mediaType = 'audio', isMainFrame = true) =>
      check(bar, 'media', barURL, { mediaType, isMainFrame, requestingUrl: barURL }),
    state: (type: string, id = controls.at(-1)?.id) =>
      bar.ipc.emit('skill-narration:state', { senderFrame: bar.mainFrame }, { type, id }),
    frame: (senderFrame = bar.mainFrame, size = 1280) =>
      bar.ipc.emit('skill-narration:audio', { senderFrame }, new Uint8Array(size).fill(1)),
  };
}

test('narration opens audio only on request, pauses capture and drains the last utterance', async (t) => {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  const f = fixture();
  assert.equal(f.allowed(), false);
  await assert.rejects(f.start({}), /untrusted/);
  await assert.rejects(f.start(undefined, 'bad-ticket'));
  const starting = f.start();
  assert.equal(f.allowed(), false);
  f.ready.resolve();
  await starting;
  assert.equal(f.allowed(), true);
  assert.equal(f.allowed('video'), false);
  assert.equal(f.allowed('audio', false), false);
  await assert.rejects(f.start());
  f.frame();
  f.state('ready');
  f.frame({});
  f.frame(undefined, 32);
  f.frame();
  assert.equal(f.audio.length, 1);
  f.channel.emit({ type: 'user', text: '点击', final: false });
  f.channel.onCommand('停止');
  assert.deepEqual(
    f.messages.map((m) => m.type),
    ['ready'],
  );
  f.recorder.pause();
  assert.equal(f.allowed(), false);
  f.frame();
  assert.deepEqual(f.audio.at(-1), Buffer.alloc(19200));
  f.recorder.resume();
  f.state('ready', f.controls[0].id);
  f.frame();
  assert.equal(f.audio.length, 2);
  f.state('ready');
  f.frame();
  const draining = f.recorder.stop();
  assert.equal(f.allowed(), false);
  assert.deepEqual(
    f.audio.map((data) => data.length),
    [1280, 19200, 1280, 19200],
  );
  f.channel.emit({ type: 'user', text: '确认报表日期', final: true });
  t.mock.timers.tick(1500);
  await draining;
  assert.equal(f.closed, 1);
  assert.ok(f.removed);
  assert.deepEqual(
    f.controls.map((c) => c.type),
    ['start', 'pause', 'start', 'stop'],
  );
  assert.deepEqual(f.messages.at(-1), { type: 'text', text: '确认报表日期' });
});

test('cancel during connection drops late transcripts and never starts the microphone', async () => {
  const f = fixture();
  const starting = f.start();
  f.recorder.cancel();
  f.ready.resolve();
  await starting;
  f.channel.emit({ type: 'user', text: '取消后的回调', final: true });
  assert.equal(f.allowed(), false);
  assert.equal(f.closed, 1);
  assert.ok(f.removed);
  assert.deepEqual(f.messages, []);
  assert.ok(!f.controls.some((c) => c.type === 'start'));
});

test('a microphone failure reports the text fallback and closes the voice session', async () => {
  const f = fixture();
  f.ready.resolve();
  await f.start();
  f.state('error');
  assert.equal(f.closed, 1);
  assert.equal(f.allowed(), false);
  assert.equal(f.messages[0].type, 'error');
  assert.match(f.messages[0].text!, /文字/);
});

test('a late device grant after pause stops the microphone track without transmitting audio', async () => {
  const page = readFileSync(new URL('../apps/desktop/skill-narration.js', import.meta.url), 'utf8');
  let control!: (command: Message) => void;
  let requests = 0,
    stopped = 0;
  const stream = deferred<unknown>();
  const skillNarration = {
    onControl(cb: typeof control) {
      control = cb;
    },
    sendState: assert.fail,
    sendAudio: assert.fail,
  };
  runInNewContext(page, {
    document: { getElementById: () => ({}) },
    window: { skillNarration, addEventListener() {} },
    navigator: {
      mediaDevices: {
        getUserMedia() {
          requests++;
          return stream.promise;
        },
      },
    },
  });
  assert.equal(requests, 0);
  control({ type: 'start', id: 1 });
  control({ type: 'pause', id: 2 });
  stream.resolve({ getTracks: () => [{ stop: () => stopped++ }] });
  await new Promise((resolve) => setImmediate(resolve));
  assert.equal(requests, 1);
  assert.equal(stopped, 1);
});
