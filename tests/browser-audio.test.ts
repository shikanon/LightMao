import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createServer } from 'node:http';
import { mkdtemp, mkdir, writeFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createHash, randomBytes } from 'node:crypto';
import { createRequire } from 'node:module';
import { BrowserDriver, type BrowserAudioCaptureResult } from '../apps/agent/browser-driver.ts';

const require = createRequire(import.meta.url);
const { captureOptions, capturedBytes } = require('../apps/desktop/playtest-audio-recorder.cjs');
const native = { skip: process.platform !== 'darwin', timeout: 45000 };
const delay = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));
const digest = (bytes: Buffer) => createHash('sha256').update(bytes).digest('hex');

function fixture(silent = false) {
  return `<!doctype html><meta charset="utf-8"><title>Actual audio capture fixture</title>
  <button id="start">Start actual tones</button><button id="capture">Game capture attempt</button><button id="navigate">Change source document</button>
  <script type="application/json" data-lightmao-playtest></script><script>
  let displayDenied=false;const publish=()=>document.querySelector('[data-lightmao-playtest]').textContent=JSON.stringify({state:{phase:'fixture',audioPlaying:true,audioBgmTicks:999999,displayDenied,recorderApiAvailable:typeof globalThis.__lightmaoAudioRecorder!=='undefined'},actions:[]});
  function wav(){const rate=24000,n=rate,b=new ArrayBuffer(44+n*2),v=new DataView(b),str=(p,s)=>{for(let i=0;i<s.length;i++)v.setUint8(p+i,s.charCodeAt(i))};str(0,'RIFF');v.setUint32(4,36+n*2,true);str(8,'WAVEfmt ');v.setUint32(16,16,true);v.setUint16(20,1,true);v.setUint16(22,1,true);v.setUint32(24,rate,true);v.setUint32(28,rate*2,true);v.setUint16(32,2,true);v.setUint16(34,16,true);str(36,'data');v.setUint32(40,n*2,true);for(let i=0;i<n;i++)v.setInt16(44+2*i,${silent ? '0' : 'Math.round(.12*Math.sin(2*Math.PI*880*i/rate)*32767)'},true);return new Blob([b],{type:'audio/wav'})}
  const media=new Audio(URL.createObjectURL(wav()));media.loop=true;media.preload='auto';media.load();
  document.querySelector('#start').onclick=async()=>{if(globalThis.started)return;globalThis.started=true;const ac=new AudioContext();await ac.resume();for(const frequency of[440,660]){const osc=ac.createOscillator(),gain=ac.createGain();osc.frequency.value=frequency;gain.gain.value=${silent ? '0' : '.12'};osc.connect(gain).connect(ac.destination);osc.start();}await media.play();publish();};
  document.querySelector('#capture').onclick=async()=>{try{const s=await navigator.mediaDevices.getDisplayMedia({video:true,audio:true});s.getTracks().forEach(t=>t.stop());}catch{displayDenied=true;}publish();};
  document.querySelector('#navigate').onclick=()=>location.replace('next.html');publish();</script>`;
}

async function withDriver(
  silent: boolean,
  run: (driver: BrowserDriver, url: string) => Promise<void>,
) {
  const root = await mkdtemp(join(tmpdir(), 'lm-native-audio-'));
  const prefix = '/' + randomBytes(24).toString('hex') + '/';
  const html = fixture(silent);
  const server = createServer((_req, res) =>
    res.writeHead(200, { 'content-type': 'text/html;charset=utf-8' }).end(html),
  );
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  const driver = new BrowserDriver(join(root, 'profile'));
  try {
    const url = `http://127.0.0.1:${(server.address() as { port: number }).port}${prefix}index.html`;
    await driver.init(url, false, { width: 640, height: 480 });
    await run(driver, url);
  } finally {
    await driver.close();
    await new Promise<void>((resolve) => server.close(() => resolve()));
    await rm(root, { recursive: true, force: true });
  }
}

async function click(driver: BrowserDriver, label: string) {
  const observation = await driver.observe();
  const action = observation.actions.find((candidate) => candidate.label === label);
  assert(action, 'Native fixture button is actually observed: ' + label);
  return driver.act(observation.id, action.id);
}

function pcm(result: BrowserAudioCaptureResult) {
  assert.equal(result.status, 'captured', result.status === 'unavailable' ? result.reason : '');
  if (result.status !== 'captured') throw Error('capture unavailable');
  const wav = Buffer.from(result.wavBase64, 'base64');
  const webm = Buffer.from(result.webmBase64, 'base64');
  assert.equal(digest(wav), result.wavSha256);
  assert.equal(digest(webm), result.webmSha256);
  assert.equal(webm.subarray(0, 4).toString('hex'), '1a45dfa3');
  assert.equal(wav.toString('ascii', 0, 4), 'RIFF');
  assert.equal(wav.readUInt32LE(4), wav.length - 8);
  assert.equal(wav.toString('ascii', 8, 16), 'WAVEfmt ');
  assert.equal(wav.readUInt16LE(20), 1);
  assert.equal(wav.readUInt16LE(22), 1);
  assert.equal(wav.readUInt32LE(24), 24000);
  assert.equal(wav.readUInt16LE(34), 16);
  assert.equal(wav.readUInt32LE(40), wav.length - 44);
  assert.equal(result.frameCount, (wav.length - 44) / 2);
  assert.equal(result.durationSeconds, result.frameCount / 24000);
  assert.equal(result.wavBytes, wav.length);
  assert.equal(result.webmBytes, webm.length);
  assert(wav.length + webm.length <= 1800000);
  assert.equal(result.hostAudioMuted, true);
  assert.equal(result.enableLocalEcho, false);
  assert(Date.parse(result.endedAt) >= Date.parse(result.startedAt));
  assert(BigInt(result.endedMonotonicNs) > BigInt(result.startedMonotonicNs));
  const samples = Float64Array.from(
    { length: result.frameCount },
    (_, i) => wav.readInt16LE(44 + i * 2) / 32768,
  );
  return { result, wav, webm, samples };
}

function fftBands(samples: Float64Array) {
  const size = 8192,
    start = Math.floor((samples.length - size) / 2);
  assert(start >= 0, 'Real decoded recording contains an FFT window');
  const re = new Float64Array(size),
    im = new Float64Array(size);
  let totalWindow = 0;
  for (let i = 0; i < size; i++) {
    const window = 0.5 - 0.5 * Math.cos((2 * Math.PI * i) / (size - 1));
    re[i] = samples[start + i] * window;
    totalWindow += window;
  }
  for (let i = 1, j = 0; i < size; i++) {
    let bit = size >> 1;
    for (; j & bit; bit >>= 1) j ^= bit;
    j ^= bit;
    if (i < j) [re[i], re[j]] = [re[j], re[i]];
  }
  for (let length = 2; length <= size; length *= 2)
    for (let i = 0; i < size; i += length)
      for (let j = 0; j < length / 2; j++) {
        const angle = (-2 * Math.PI * j) / length,
          k = i + j + length / 2;
        const x = re[k] * Math.cos(angle) - im[k] * Math.sin(angle);
        const y = re[k] * Math.sin(angle) + im[k] * Math.cos(angle);
        re[k] = re[i + j] - x;
        im[k] = im[i + j] - y;
        re[i + j] += x;
        im[i + j] += y;
      }
  return Object.fromEntries(
    [440, 660, 880].map((frequency) => {
      const bin = Math.round((frequency * size) / 24000);
      let amplitude = 0;
      for (let i = bin - 2; i <= bin + 2; i++)
        amplitude = Math.max(amplitude, (2 * Math.hypot(re[i], im[i])) / totalWindow);
      return [frequency, amplitude];
    }),
  );
}

async function artifact(capture: ReturnType<typeof pcm>, extra: object = {}) {
  if (!process.env.LIGHTMAO_QA_ARTIFACT_DIR) return;
  const dir = process.env.LIGHTMAO_QA_ARTIFACT_DIR;
  await mkdir(dir, { recursive: true });
  const name = 'native-audio-' + capture.result.captureId;
  const { wavBase64: _, webmBase64: __, ...metadata } = capture.result;
  await writeFile(join(dir, name + '.wav'), capture.wav, { flag: 'wx' });
  await writeFile(join(dir, name + '.webm'), capture.webm, { flag: 'wx' });
  await writeFile(join(dir, name + '.json'), JSON.stringify({ ...metadata, ...extra }, null, 2), {
    flag: 'wx',
  });
}

test('audio byte validation rejects malformed envelopes and enforces binary limits', () => {
  assert.deepEqual(captureOptions({ maxSeconds: 12 }), { maxSeconds: 12, maxBytes: 1800000 });
  for (const input of [{ maxSeconds: 0 }, { maxSeconds: 31 }, { maxSeconds: 1, maxBytes: 1800001 }])
    assert.throws(() => captureOptions(input), /AUDIO_INVALID_LIMITS/);
  assert.throws(
    () => capturedBytes({ webmBase64: 'AA==', wavBase64: 'AA==' }, { maxBytes: 1 }),
    /AUDIO_CAPTURE_TOO_LARGE/,
  );
  assert.throws(
    () => capturedBytes({ webmBase64: 'AA==', wavBase64: 'AA==' }, { maxBytes: 100 }),
    /AUDIO_INVALID_BYTES/,
  );
});

test(
  'real muted Electron records WebAudio and HTMLAudio, auto-stops, and supports consecutive idempotent windows',
  native,
  async () => {
    await withDriver(false, async (driver, url) => {
      assert.equal((await driver.finishAudioCapture()).status, 'unavailable');
      const started = await driver.startAudioCapture({ maxSeconds: 1.4 });
      assert.equal(
        started.status,
        'started',
        started.status === 'unavailable' ? started.reason : '',
      );
      assert.equal(started.sourceURL, url);
      const duplicate = await driver.startAudioCapture({ maxSeconds: 1 });
      assert.equal(duplicate.status, 'unavailable');
      if (duplicate.status === 'unavailable')
        assert.equal(duplicate.reason, 'AUDIO_ALREADY_STARTED');
      await click(driver, 'Start actual tones');
      await click(driver, 'Game capture attempt');
      await delay(1600);
      const observed = await driver.observe();
      assert.equal(
        observed.gameState?.displayDenied,
        true,
        'Game cannot acquire capture permission',
      );
      assert.equal(observed.gameState?.recorderApiAvailable, false);
      const first = pcm(await driver.finishAudioCapture());
      assert.equal(first.result.stopReason, 'max_seconds');
      assert.equal(first.result.silent, false);
      assert(first.result.durationSeconds >= 1 && first.result.durationSeconds <= 1.9);
      const bands = fftBands(first.samples);
      for (const frequency of [440, 660, 880])
        assert(
          bands[frequency] > 0.025,
          `Real captured PCM contains ${frequency}Hz: ${JSON.stringify(bands)}`,
        );
      const repeated = await driver.finishAudioCapture();
      assert.equal(repeated.status, 'captured');
      if (repeated.status === 'captured') assert.equal(repeated.wavSha256, first.result.wavSha256);
      if (repeated.status === 'captured') assert.equal(repeated.stopReason, 'max_seconds');
      const secondStart = await driver.startAudioCapture({ maxSeconds: 0.9 });
      assert.equal(secondStart.status, 'started');
      await delay(1150);
      const second = pcm(await driver.finishAudioCapture());
      assert.equal(second.result.stopReason, 'max_seconds');
      assert.notEqual(second.result.captureId, first.result.captureId);
      assert.equal(second.result.sourceWebContentsId, first.result.sourceWebContentsId);
      assert.equal(second.result.sourceURL, url);
      for (const amplitude of Object.values(fftBands(second.samples))) assert(amplitude > 0.025);
      const thirdStart = await driver.startAudioCapture({ maxSeconds: 30 });
      assert.equal(thirdStart.status, 'started');
      await delay(650);
      const manual = pcm(await driver.finishAudioCapture());
      assert.equal(manual.result.stopReason, 'finish');
      assert(manual.result.durationSeconds >= 0.4 && manual.result.durationSeconds < 30);
      for (const amplitude of Object.values(fftBands(manual.samples))) assert(amplitude > 0.025);
      const manualRepeated = await driver.finishAudioCapture();
      assert.equal(manualRepeated.status, 'captured');
      if (manualRepeated.status === 'captured') {
        assert.equal(manualRepeated.stopReason, 'finish');
        assert.equal(manualRepeated.wavSha256, manual.result.wavSha256);
      }
      const screenshot = await driver.screenshot();
      assert(Buffer.from(screenshot.base64, 'base64').subarray(1, 4).equals(Buffer.from('PNG')));
      await artifact(first, { fftBands: bands });
      await artifact(second, { fftBands: fftBands(second.samples) });
      await artifact(manual, { fftBands: fftBands(manual.samples) });
    });
  },
);

test(
  'actual silent PCM ignores fake page counters; byte overflow and changed sources return no audio body',
  native,
  async () => {
    await withDriver(true, async (driver) => {
      await driver.startAudioCapture({ maxSeconds: 0.7 });
      await click(driver, 'Start actual tones');
      await delay(900);
      const silent = pcm(await driver.finishAudioCapture());
      assert.equal(silent.result.silent, true);
      assert(silent.samples.every((sample) => Math.abs(sample) <= 0.0001));
      assert.equal((await driver.observe()).gameState?.audioBgmTicks, 999999);
      assert.equal('passed' in silent.result, false);
      await artifact(silent, { fixture: 'actual-zero-gain-and-zero-valued-media' });
      assert.equal(
        (await driver.startAudioCapture({ maxSeconds: 0.5, maxBytes: 1 })).status,
        'started',
      );
      await delay(700);
      const over = await driver.finishAudioCapture();
      assert.equal(over.status, 'unavailable');
      if (over.status === 'unavailable') assert.equal(over.reason, 'AUDIO_CAPTURE_TOO_LARGE');
      assert.equal('wavBase64' in over || 'webmBase64' in over, false);
      assert.equal((await driver.startAudioCapture({ maxSeconds: 5 })).status, 'started');
      await click(driver, 'Change source document').catch(() => {});
      await delay(250);
      const changed = await driver.finishAudioCapture();
      assert.equal(changed.status, 'unavailable');
      if (changed.status === 'unavailable') assert.equal(changed.reason, 'AUDIO_SOURCE_CHANGED');
      assert.equal('wavBase64' in changed || 'webmBase64' in changed, false);
    });
  },
);

test(
  'closing an active native audio capture exits the owned worker without waiting for its window limit',
  native,
  async () => {
    await withDriver(false, async (driver) => {
      assert.equal((await driver.startAudioCapture({ maxSeconds: 30 })).status, 'started');
      await click(driver, 'Start actual tones');
      const before = Date.now();
      await driver.close();
      assert(Date.now() - before < 5000);
    });
  },
);
