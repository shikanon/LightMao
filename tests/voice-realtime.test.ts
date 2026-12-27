import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import { mkdtemp, readFile, rm } from 'node:fs/promises';
import { createRequire } from 'node:module';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';

const load = createRequire(import.meta.url);
const { connectVoice } = load('../apps/desktop/voice-realtime.cjs');
const { voiceCommands } = load('../apps/desktop/voice-session.cjs');
const { voiceCredentials } = load('../apps/desktop/voice-credentials.cjs');
const completed = 'conversation.item.input_audio_transcription.completed';
const speech = 'input_audio_buffer.speech_started';

function setup(mode: 'control' | 'chat') {
  let socket!: Socket;
  class Socket extends EventEmitter {
    readyState = 1;
    sent: { type: string; audio?: string; session?: { modalities: string[] } }[] = [];
    constructor(readonly url: string) {
      super();
      socket = this;
    }
    close() { this.readyState = 3; this.emit('close'); }
    send(payload: string) { this.sent.push(JSON.parse(payload)); }
    event(type: string, data = {}) {
      this.emit('message', Buffer.from(JSON.stringify({ type, ...data })));
    }
  }
  const commands: string[] = [];
  const output: { type: string; text?: string; audio?: Uint8Array }[] = [];
  const stream = connectVoice({
    mode, key: 'fixture', Socket,
    emit: (value: typeof output[number]) => output.push(value),
    onCommand: (text: string) => commands.push(text),
  });
  socket.event('session.created');
  return { socket, stream, commands, output };
}

test('chat streams audio and captions, interrupts playback and never executes speech', async () => {
  const { socket, stream, commands, output } = setup('chat');
  assert.match(socket.url, /^wss:\/\/dashscope\.aliyuncs\.com\/.*omni/);
  assert.deepEqual(socket.sent[0].session?.modalities, ['text', 'audio']);
  socket.event('session.updated');
  await stream.ready;
  stream.audio(new Uint8Array([1, 2]));
  assert.equal(socket.sent.at(-1)?.audio, 'AQI=');
  socket.event(completed, { transcript: '打开计算器', item_id: 'a' });
  socket.event('response.created');
  socket.event('response.audio_transcript.delta', { delta: '早' });
  socket.event('response.audio_transcript.delta', { delta: '安' });
  assert.equal(output.at(-1)?.text, '早安');
  socket.event('response.audio.delta', { delta: 'AgE=' });
  assert.deepEqual(output.at(-1)?.audio, new Uint8Array([2, 1]));
  stream.cancel();
  assert.equal(socket.sent.at(-1)?.type, 'response.cancel');
  socket.event('response.audio.delta', { delta: 'AgE=' });
  assert.equal(output.filter(e => e.type === 'audio').length, 1);
  assert.deepEqual(commands, []);
  stream.close();
  assert.equal(socket.readyState, 3);
});

test('interrupt before the response starts also silences late audio until new speech', async () => {
  const { socket, stream, output } = setup('chat');
  socket.event('session.updated');
  await stream.ready;
  socket.event(speech, { item_id: 'first' });
  stream.cancel();
  socket.event('response.created');
  assert.equal(socket.sent.at(-1)?.type, 'response.cancel');
  socket.event('response.audio.delta', { delta: 'AQI=' });
  socket.event('response.done');
  socket.event(speech, { item_id: 'second' });
  socket.event('response.created');
  socket.event('response.audio.delta', { delta: 'AwQ=' });
  assert.deepEqual(output.filter(e => e.type === 'audio').map(e => e.audio), [new Uint8Array([3, 4])]);
  stream.close();
});

test('commands run once per final recognizer item and ignore partial, muted, cancelled and late speech', async () => {
  const { socket, stream, commands } = setup('control');
  assert.match(socket.url, /asr-flash/);
  socket.event('session.updated');
  await stream.ready;
  socket.event(speech, { item_id: 'a' });
  socket.event('conversation.item.input_audio_transcription.text', { text: '点击', stash: '完成' });
  assert.equal(commands.length, 0);
  stream.mute(true);
  const before = socket.sent.length;
  stream.audio(new Uint8Array([1, 2]));
  assert.equal(socket.sent.length, before);
  stream.mute(false);
  socket.event(speech, { item_id: 'b' });
  socket.event(completed, { item_id: 'a', transcript: '点击完成' });
  stream.cancel();
  socket.event(speech, { item_id: 'c' });
  socket.event(completed, { item_id: 'b', transcript: '点击提交' });
  const event = { item_id: 'c', transcript: '打开计算器' };
  socket.event(completed, event);
  socket.event(completed, event);
  stream.close();
  socket.event(completed, { item_id: 'd', transcript: '立即执行' });
  assert.deepEqual(commands, ['打开计算器']);
});

test('connection error is sanitized and failed connection releases socket', async () => {
  const { socket, stream } = setup('control');
  socket.emit('error', Error('401 secret diagnostics'));
  await assert.rejects(stream.ready, (error: Error) =>
    error.message.includes('密钥') && !error.message.includes('secret'));
  assert.equal(socket.readyState, 3);
});

test('direct actions finish locally, complex turns cancel by their own ID and never overlap', async () => {
  const sent: { id: string; cancel?: boolean }[] = [];
  const events: { type: string; text: string }[] = [];
  const broker = voiceCommands({
    execute: async (text: string) => text === '打开计算器' ? '已打开' : null,
    dispatch: (task: typeof sent[number]) => sent.push(task),
    emit: (event: typeof events[number]) => events.push(event),
  });
  await broker.command('嗯。');
  await broker.command('打开计算器');
  assert.equal(sent.length, 0);
  assert(events.some(e => e.type === 'speak' && e.text === '已打开'));
  await broker.command('分析这份报表');
  await broker.command('再整理文件');
  assert.equal(sent.length, 1);
  await broker.command('停止。');
  assert.equal(sent[1].id, sent[0].id);
  assert.equal(sent[1].cancel, true);
  broker.update({ id: sent[0].id, status: 'completed', text: '过期结果' });
  assert(!events.some(e => e.text === '过期结果'));
});

test('voice settings save only the encrypted value and keep it on a failed replacement', async t => {
  const profile = await mkdtemp(join(tmpdir(), 'voice-secret-'));
  t.after(() => rm(profile, { recursive: true, force: true }));
  let available = true;
  const fixture = ['sk', 'local-test-fixture'].join('-');
  const secrets = voiceCredentials(profile, {
    isAsyncEncryptionAvailable: async () => available,
    encryptStringAsync: async (value: string) => {
      assert.equal(value, fixture);
      return Buffer.from('ciphertext');
    },
    decryptStringAsync: async (data: Buffer) => {
      assert.equal(data.toString(), 'ciphertext');
      return { result: fixture };
    },
  });
  assert.equal(secrets.configured(), false);
  await assert.rejects(secrets.save('invalid'), /完整/);
  await secrets.save(fixture);
  assert.equal((await readFile(join(profile, 'voice-bailian.bin'))).toString(), 'ciphertext');
  assert.equal(await secrets.read(), fixture);
  available = false;
  await assert.rejects(secrets.save(fixture), /安全保存/);
  assert.equal(await secrets.read(), fixture);
  await secrets.save(null);
  assert.equal(secrets.configured(), false);
  await assert.rejects(secrets.read(), /请先/);
});
