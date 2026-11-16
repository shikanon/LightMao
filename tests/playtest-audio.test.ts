import { test } from 'node:test';
import assert from 'node:assert/strict';
import {
  mkdtemp,
  mkdir,
  rm,
  readFile,
  writeFile,
  readdir,
  unlink,
  symlink,
} from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createHash, randomBytes, randomUUID } from 'node:crypto';
import { createServer } from 'node:http';
import {
  inspectCapturedWav,
  sealPlaytestAudio,
  readPlaytestAudio,
  PlaytestAudioSampler,
  PLAYTEST_AUDIO_LIMITS,
} from '../apps/agent/playtest-audio.ts';
import {
  BrowserDriver,
  type BrowserAudioStart,
  type BrowserAudioCaptureResult,
} from '../apps/agent/browser-driver.ts';
import type {
  PlaytestJob,
  PlaytestAudioMarker,
  PlaytestAudioSample,
} from '../packages/shared/types.ts';
import type { DecisionObservation } from '../packages/shared/system-one.ts';

const hash = (bytes: Buffer | string) => createHash('sha256').update(bytes).digest('hex');
const sourceURL = 'http://127.0.0.1:43210/' + 'a'.repeat(48) + '/index.html';
type Started = Extract<BrowserAudioStart, { status: 'started' }>;
type Captured = Extract<BrowserAudioCaptureResult, { status: 'captured' }>;

function wav(samples: number[] = Array.from({ length: 2400 }, (_, i) => (i % 2 ? -8192 : 8192))) {
  const bytes = Buffer.alloc(44 + samples.length * 2);
  bytes.write('RIFF', 0);
  bytes.writeUInt32LE(bytes.length - 8, 4);
  bytes.write('WAVEfmt ', 8);
  bytes.writeUInt32LE(16, 16);
  bytes.writeUInt16LE(1, 20);
  bytes.writeUInt16LE(1, 22);
  bytes.writeUInt32LE(24000, 24);
  bytes.writeUInt32LE(48000, 28);
  bytes.writeUInt16LE(2, 32);
  bytes.writeUInt16LE(16, 34);
  bytes.write('data', 36);
  bytes.writeUInt32LE(samples.length * 2, 40);
  samples.forEach((sample, i) => bytes.writeInt16LE(sample, 44 + i * 2));
  return bytes;
}
function job(status: PlaytestJob['status'] = 'passed'): PlaytestJob {
  return {
    id: randomUUID(),
    projectId: randomUUID(),
    sessionId: randomUUID(),
    runId: randomUUID(),
    requestId: randomUUID(),
    status,
    goal: 'Unbounded technical playtest fixture',
    startedAt: new Date(Date.now() - 5000).toISOString(),
    previewId: randomUUID(),
    sourceSha256: hash('explicit synthetic game source'),
    steps: 678,
    inputActions: 600,
    limits: { maxDurationSeconds: 900 },
    requestIds: [],
    audio: 'muted',
    assertions: [{ field: 'phase', op: 'eq', value: 'won', passed: true }],
  };
}
function envelope(bytes = wav(), options: Partial<Started> = {}) {
  // Data-only seal/clock tests use an explicit EBML-header placeholder, not a
  // decodable audio recording. The separate native test below captures real WebM.
  const webm = Buffer.concat([Buffer.from('1a45dfa3', 'hex'), Buffer.from('synthetic-envelope')]);
  const now = Date.now();
  const started: Started = {
    status: 'started',
    captureId: randomUUID(),
    sourceWebContentsId: 21,
    sourceURL,
    sourceFrameProcessId: 7,
    sourceFrameRoutingId: 1,
    hostAudioMuted: true,
    enableLocalEcho: false,
    startedAt: new Date(now - 100).toISOString(),
    captureReadyAt: new Date(now).toISOString(),
    startedMonotonicNs: '1000000000',
    maxSeconds: 12,
    maxBytes: PLAYTEST_AUDIO_LIMITS.clipBytes,
    ...options,
  };
  const result: Captured = {
    ...started,
    status: 'captured',
    webmBase64: webm.toString('base64'),
    wavBase64: bytes.toString('base64'),
    webmBytes: webm.length,
    wavBytes: bytes.length,
    webmSha256: hash(webm),
    wavSha256: hash(bytes),
    ...inspectCapturedWav(bytes),
    endedAt: new Date(Date.parse(started.startedAt) + 2000).toISOString(),
    endedMonotonicNs: (BigInt(started.startedMonotonicNs) + 2000000000n).toString(),
    stopReason: 'finish',
  };
  return { started, result, wav: bytes, webm };
}
function observation(phase: string, id = randomUUID()): DecisionObservation {
  return {
    id,
    url: sourceURL,
    title: 'Data-only protocol fixture',
    text: '',
    actions: [],
    gameState: { phase, audioPlaying: true, audioBgmTicks: 999999, passed: true },
  };
}
const marker = (phase = 'game-declared-menu'): PlaytestAudioMarker => ({
  observationId: randomUUID(),
  observedAt: new Date().toISOString(),
  step: 678,
  phase,
  phaseProvenance: 'game-declared-untrusted',
});
async function directory(run: (root: string) => Promise<void>) {
  const root = await mkdtemp(join(tmpdir(), 'lm-audio-seal-test-'));
  try {
    await run(root);
  } finally {
    await rm(root, { recursive: true, force: true });
  }
}
function sealInput(root: string, record = envelope(), target = job()) {
  return {
    directory: root,
    job: target,
    slot: 0,
    started: record.started,
    result: record.result,
    startObservation: marker(),
    endObservation: marker('game-declared-battle'),
  };
}
function attach(target: PlaytestJob, samples: PlaytestAudioSample[]) {
  target.audioCapture = {
    status: 'available',
    requestedSeconds: 12,
    maxSamples: 3,
    samples,
    provenance: 'host-webcontents-audio-capture',
    playbackMuted: true,
    acceptance: false,
  };
}

test('actual PCM mathematics determines duration, RMS, peak and silence independently of declarations', () => {
  assert.deepEqual(inspectCapturedWav(wav()), {
    sampleRate: 24000,
    channels: 1,
    frameCount: 2400,
    durationSeconds: 0.1,
    rms: 0.25,
    peak: 0.25,
    silent: false,
  });
  const silent = inspectCapturedWav(wav(Array(2400).fill(0)));
  assert.equal(silent.silent, true);
  assert.equal(silent.rms, 0);
  assert.equal(silent.peak, 0);
});

test('PCM parser rejects truncated, unsupported, oversized and incomplete RIFF chunks', async (t) => {
  const trailing = Buffer.concat([wav(), Buffer.from([1, 2, 3])]);
  trailing.writeUInt32LE(trailing.length - 8, 4);
  const badChunk = Buffer.from(wav());
  badChunk.writeUInt32LE(badChunk.length, 40);
  const stereo = Buffer.from(wav());
  stereo.writeUInt16LE(2, 22);
  const badRate = Buffer.from(wav());
  badRate.writeUInt32LE(48000, 24);
  for (const [label, bytes, reason] of [
    ['truncated payload', wav().subarray(0, -1), /音轨不是完整RIFF\/WAVE/],
    ['truncated data chunk', badChunk, /音轨数据块被截断/],
    ['incomplete trailing chunk header', trailing, /音轨末尾包含不完整数据块/],
    ['unsupported channels', stereo, /需要24kHz单声道PCM16/],
    ['unsupported rate', badRate, /需要24kHz单声道PCM16/],
    ['clip duration overflow', wav(Array(24000 * 32).fill(0)), /采音窗口超过实际媒体预算/],
    [
      'binary budget overflow',
      Buffer.alloc(PLAYTEST_AUDIO_LIMITS.clipBytes + 1),
      /音轨尺寸超出采样预算/,
    ],
  ] as const)
    await t.test(label, () => assert.throws(() => inspectCapturedWav(bytes), reason));
});

test('seal recomputes silence from real PCM despite fake host loudness metadata and page phase claims', async () => {
  await directory(async (root) => {
    const fixture = envelope(wav(Array(2400).fill(0)));
    fixture.result.silent = false;
    fixture.result.peak = 1;
    fixture.result.rms = 1;
    const input = sealInput(root, fixture);
    const sample = await sealPlaytestAudio(input);
    assert.equal(sample.silent, true);
    assert.equal(sample.peak, 0);
    assert.equal(sample.rms, 0);
    assert.equal(sample.acceptance, false);
    assert.equal(sample.playbackMuted, true);
    assert.equal(sample.startObservation.phaseProvenance, 'game-declared-untrusted');
    assert.equal('passed' in sample, false);
    assert.equal('wavBase64' in sample || 'webmBase64' in sample, false);
    assert.equal(input.job.status, 'passed', 'Audio evidence does not rewrite technical status');
  });
});

test('seal rejects cross-capture, window/source/clock, actual hash/sample and per-window budget mismatches', async (t) => {
  const cases: [string, (input: ReturnType<typeof sealInput>) => void][] = [
    [
      'cross capture ID',
      (i) => {
        i.result.captureId = randomUUID();
      },
    ],
    [
      'other window',
      (i) => {
        i.result.sourceWebContentsId++;
      },
    ],
    [
      'other URL',
      (i) => {
        i.result.sourceURL += '?other';
      },
    ],
    [
      'other renderer frame',
      (i) => {
        i.result.sourceFrameRoutingId++;
      },
    ],
    [
      'other host start clock',
      (i) => {
        i.result.startedMonotonicNs = '9';
      },
    ],
    [
      'capture-ready clock differs',
      (i) => {
        i.result.captureReadyAt = new Date(
          Date.parse(i.started.captureReadyAt!) + 1000,
        ).toISOString();
      },
    ],
    [
      'capture-ready is after recording end',
      (i) => {
        i.result.captureReadyAt = i.started.captureReadyAt = new Date(
          Date.parse(i.result.endedAt) + 1000,
        ).toISOString();
      },
    ],
    [
      'SHA mismatch',
      (i) => {
        i.result.wavSha256 = '0'.repeat(64);
      },
    ],
    [
      'actual sample mismatch',
      (i) => {
        i.result.frameCount++;
      },
    ],
    [
      'actual duration mismatch',
      (i) => {
        i.result.durationSeconds += 0.01;
      },
    ],
    [
      'binary size mismatch',
      (i) => {
        i.result.wavBytes++;
      },
    ],
    [
      'non-canonical base64',
      (i) => {
        i.result.wavBase64 += '\n';
      },
    ],
    [
      'negative host interval',
      (i) => {
        i.result.endedMonotonicNs = '1';
      },
    ],
    [
      'local playback was unmuted',
      (i) => {
        Object.assign(i.result, { hostAudioMuted: false });
      },
    ],
    [
      'requested byte limit exceeded',
      (i) => {
        i.started.maxBytes = 1;
      },
    ],
    [
      'window above maximum',
      (i) => {
        i.started.maxSeconds = 31;
      },
    ],
    [
      'disabled window claimed started',
      (i) => {
        i.started.maxSeconds = 0;
      },
    ],
    [
      'sample slot above budget',
      (i) => {
        i.slot = 3;
      },
    ],
  ];
  const expectedErrors: Record<string, RegExp> = {
    'cross capture ID': /采音来源或宿主时钟不匹配/,
    'other window': /采音来源或宿主时钟不匹配/,
    'other URL': /采音来源或宿主时钟不匹配/,
    'other renderer frame': /采音来源或宿主时钟不匹配/,
    'other host start clock': /采音来源或宿主时钟不匹配/,
    'capture-ready clock differs': /采音来源或宿主时钟不匹配/,
    'capture-ready is after recording end': /采音实际时间无效/,
    'SHA mismatch': /采音实际字节或哈希不匹配/,
    'actual sample mismatch': /采音实际样本与窗口时钟不一致/,
    'actual duration mismatch': /采音实际样本与窗口时钟不一致/,
    'binary size mismatch': /采音实际字节或哈希不匹配/,
    'non-canonical base64': /采音回包不是规范base64/,
    'negative host interval': /采音实际时间无效/,
    'local playback was unmuted': /采音来源或宿主时钟不匹配/,
    'requested byte limit exceeded': /采音实际字节或哈希不匹配/,
    'window above maximum': /宿主采音启动预算无效/,
    'disabled window claimed started': /宿主采音启动预算无效/,
    'sample slot above budget': /采音编号超出媒体预算/,
  };
  for (const [name, mutate] of cases)
    await t.test(name, async () =>
      directory(async (root) => {
        const input = sealInput(root);
        mutate(input);
        assert(expectedErrors[name]);
        await assert.rejects(() => sealPlaytestAudio(input), expectedErrors[name]);
        assert.deepEqual(await readdir(root), [], 'Reject before writing media artifacts');
      }),
    );
});

test('no-clobber seal preserves old WebM, WAV and manifest bytes', async () =>
  directory(async (root) => {
    const input = sealInput(root);
    await sealPlaytestAudio(input);
    const before = await Promise.all(
      ['webm', 'wav', 'json'].map((ext) => readFile(join(root, 'audio-0.' + ext))),
    );
    const second = sealInput(root, envelope(wav(Array(2400).fill(0))), input.job);
    await assert.rejects(
      () => sealPlaytestAudio(second),
      (error: NodeJS.ErrnoException) => error.code === 'EEXIST',
    );
    const after = await Promise.all(
      ['webm', 'wav', 'json'].map((ext) => readFile(join(root, 'audio-0.' + ext))),
    );
    assert.deepEqual(after.map(hash), before.map(hash));
  }));

test('reopened read checks job/source scope, both audio hashes and the immutable manifest', async (t) => {
  const cases: [string, (root: string, target: PlaytestJob) => Promise<void> | void][] = [
    [
      'other playtest',
      (_r, j) => {
        j.id = randomUUID();
      },
    ],
    [
      'other project',
      (_r, j) => {
        j.projectId = randomUUID();
      },
    ],
    [
      'other session',
      (_r, j) => {
        j.sessionId = randomUUID();
      },
    ],
    [
      'stale game source',
      (_r, j) => {
        j.sourceSha256 = 'f'.repeat(64);
      },
    ],
    [
      'changed metadata hash',
      (_r, j) => {
        j.audioCapture!.samples[0].durationSeconds++;
      },
    ],
    [
      'tampered WAV',
      async (r) => {
        const b = await readFile(join(r, 'audio-0.wav'));
        b[44] ^= 1;
        await writeFile(join(r, 'audio-0.wav'), b);
      },
    ],
    [
      'tampered WebM',
      async (r) => {
        const b = await readFile(join(r, 'audio-0.webm'));
        b[b.length - 1] ^= 1;
        await writeFile(join(r, 'audio-0.webm'), b);
      },
    ],
    [
      'tampered manifest',
      async (r) => {
        const p = join(r, 'audio-0.json'),
          m = JSON.parse(await readFile(p, 'utf8'));
        m.silent = !m.silent;
        await writeFile(p, JSON.stringify(m));
      },
    ],
    [
      'symlinked WAV',
      async (r) => {
        const p = join(r, 'audio-0.wav'),
          b = await readFile(p);
        await writeFile(join(r, 'elsewhere.wav'), b);
        await unlink(p);
        await symlink(join(r, 'elsewhere.wav'), p);
      },
    ],
  ];
  const expectedErrors: Record<string, RegExp> = {
    'other playtest': /音轨来源或清单哈希不匹配/,
    'other project': /音轨来源或清单哈希不匹配/,
    'other session': /音轨来源或清单哈希不匹配/,
    'stale game source': /音轨来源或清单哈希不匹配/,
    'changed metadata hash': /音轨来源或清单哈希不匹配/,
    'tampered WAV': /封存音轨字节哈希不匹配/,
    'tampered WebM': /封存音轨字节哈希不匹配/,
    'tampered manifest': /音轨原始清单已变化/,
    'symlinked WAV': /封存音轨文件类型或尺寸不匹配/,
  };
  for (const [name, mutate] of cases)
    await t.test(name, async () =>
      directory(async (root) => {
        const input = sealInput(root),
          sample = await sealPlaytestAudio(input);
        attach(input.job, [sample]);
        const reopened: PlaytestJob = JSON.parse(JSON.stringify(input.job));
        const read = await readPlaytestAudio(root, reopened, 'audio-0');
        assert.equal(hash(read.bytes), sample.sha256);
        await mutate(root, reopened);
        assert(expectedErrors[name]);
        await assert.rejects(
          () => readPlaytestAudio(root, reopened, 'audio-0'),
          expectedErrors[name],
        );
      }),
    );
});

test('three bounded synthetic windows follow phase hints without limiting steps or granting audio acceptance', async () =>
  directory(async (root) => {
    const target = job(),
      calls: { maxSeconds: number; maxBytes?: number }[] = [],
      observed: PlaytestAudioSample[] = [];
    let current: ReturnType<typeof envelope>,
      finishes = 0,
      saves = 0;
    const sampler = new PlaytestAudioSampler({
      job: target,
      directory: root,
      url: sourceURL,
      seconds: 12,
      driver: {
        async startAudioCapture(options) {
          calls.push(options);
          current = envelope();
          return current.started;
        },
        async finishAudioCapture() {
          finishes++;
          return current.result;
        },
      },
      save: () => {
        saves++;
      },
      observe: (sample) => observed.push(sample),
    });
    for (const phase of ['menu', 'preselect', 'battle', 'battle']) {
      target.steps += 100;
      await sampler.observe(observation(phase));
    }
    await sampler.finish(observation('won'));
    await sampler.observe(observation('page falsely claims everything passed'));
    await sampler.finish(observation('won-again'));
    assert.equal(calls.length, 3);
    assert.equal(finishes, 3);
    assert(saves >= 6);
    assert(
      calls.every((c) => c.maxSeconds === 12 && c.maxBytes === PLAYTEST_AUDIO_LIMITS.clipBytes),
    );
    assert.equal(target.steps, 1078);
    assert.equal(target.status, 'passed');
    assert.equal(target.limits?.maxSteps, undefined);
    const audio = target.audioCapture!;
    assert.equal(audio.status, 'available');
    assert.equal(audio.acceptance, false);
    assert.deepEqual(
      audio.samples.map((s) => s.id),
      ['audio-0', 'audio-1', 'audio-2'],
    );
    assert.deepEqual(
      audio.samples.map((s) => s.startObservation.phase),
      ['menu', 'preselect', 'battle'],
    );
    assert(
      audio.samples.every(
        (s) =>
          s.acceptance === false &&
          s.startObservation.phaseProvenance === 'game-declared-untrusted',
      ),
    );
    assert.equal(observed.length, 3);
    assert(
      !JSON.stringify(observed).includes('Base64'),
      'Callback receives metadata, never media bodies',
    );
    assert.equal((await readdir(root)).length, 9);
  }));

test('audio targets reserve the native windows for matching observations', async () =>
  directory(async (root) => {
    const target = job();
    target.audioSampleWhen = [{ field: 'phase', op: 'eq', value: 'battle' }];
    const begun: ReturnType<typeof envelope>[] = [];
    const sampler = new PlaytestAudioSampler({
      job: target,
      directory: root,
      url: sourceURL,
      seconds: 12,
      driver: {
        async startAudioCapture() {
          const session = envelope();
          begun.push(session);
          return session.started;
        },
        async finishAudioCapture() {
          return begun.at(-1)!.result;
        },
      },
      save: () => {},
    });
    for (const phase of ['loading', 'lineup', 'draft', 'draft'])
      await sampler.observe(observation(phase));
    assert.equal(begun.length, 0);
    assert.equal(target.audioCapture?.status, 'pending');
    await sampler.observe(observation('battle'));
    await sampler.observe(observation('battle'));
    await sampler.observe(observation('result'));
    await sampler.finish(observation('lineup'));
    assert.equal(begun.length, 1);
    assert.equal(target.audioCapture?.status, 'available');
    const [sample] = target.audioCapture!.samples;
    assert.equal(sample.startObservation.phase, 'battle');
    assert.equal(sample.endObservation?.phase, 'result');
    assert.equal(sample.startObservation.phaseProvenance, 'game-declared-untrusted');
    assert.equal(sample.acceptance, false);
    assert.equal((await readPlaytestAudio(root, target, sample.id)).metadata.sha256, sample.sha256);

    const missed = { ...job(), audioSampleWhen: target.audioSampleWhen };
    const waiting = new PlaytestAudioSampler({
      job: missed,
      directory: root,
      url: sourceURL,
      seconds: 12,
      driver: {},
      save: () => {},
    });
    await waiting.observe(observation('lineup'));
    await waiting.finish(observation('lineup'));
    assert.equal(missed.audioCapture?.status, 'unavailable');
    assert.equal(missed.audioCapture?.samples.length, 0);
    assert.match(missed.audioCapture?.reason ?? '', /未观察到满足采音条件/u);
  }));

test('elapsed native-window clocks allow a new sample even when the page phase never changes', async () =>
  directory(async (root) => {
    const target = job();
    let starts = 0,
      current: ReturnType<typeof envelope>;
    const sampler = new PlaytestAudioSampler({
      job: target,
      directory: root,
      url: sourceURL,
      seconds: 1,
      driver: {
        async startAudioCapture() {
          starts++;
          current = envelope(undefined, {
            maxSeconds: 1,
            startedAt: new Date(Date.now() - 2000).toISOString(),
            captureReadyAt: new Date(Date.now() - 1500).toISOString(),
          });
          return current.started;
        },
        async finishAudioCapture() {
          return current.result;
        },
      },
      save() {},
    });
    await sampler.observe(observation('unchanged'));
    await sampler.observe(observation('unchanged'));
    assert.equal(starts, 2);
    await sampler.finish(observation('unchanged'));
    assert.equal(target.audioCapture!.samples.length, 2);
  }));

test('zero disables capture; an old screenshot-only driver does not create fake audio evidence', async (t) => {
  for (const seconds of [0, 12])
    await t.test(seconds === 0 ? 'disabled' : 'unsupported', async () =>
      directory(async (root) => {
        const target = job(),
          old = JSON.stringify(target);
        let calls = 0;
        const driver =
          seconds === 0
            ? {
                async startAudioCapture() {
                  calls++;
                  throw Error('must not start');
                },
                async finishAudioCapture() {
                  calls++;
                  throw Error('must not finish');
                },
              }
            : {};
        const sampler = new PlaytestAudioSampler({
          job: target,
          driver,
          directory: root,
          url: sourceURL,
          seconds,
          save() {},
        });
        await sampler.observe(observation('won'));
        await sampler.finish(observation('won'));
        assert.equal(calls, 0);
        assert.equal(target.audioCapture!.samples.length, 0);
        assert.equal(target.audioCapture!.status, seconds === 0 ? 'disabled' : 'unavailable');
        assert.equal(target.audioCapture!.acceptance, false);
        const { audioCapture: _, ...technical } = target;
        assert.equal(JSON.stringify(technical), old);
        assert.deepEqual(await readdir(root), []);
      }),
    );
});

test('audio errors, foreign page results and bad hashes leave technical playtest status unchanged', async (t) => {
  for (const mode of [
    'start-error',
    'finish-error',
    'unavailable',
    'foreign-page',
    'bad-sha',
  ] as const)
    await t.test(mode, async () =>
      directory(async (root) => {
        const target = job('running'),
          technical = JSON.stringify(target),
          current = envelope();
        if (mode === 'foreign-page')
          current.result.sourceURL = current.started.sourceURL =
            'http://127.0.0.1:43210/' + 'b'.repeat(48) + '/index.html';
        if (mode === 'bad-sha') current.result.wavSha256 = '0'.repeat(64);
        const sampler = new PlaytestAudioSampler({
          job: target,
          directory: root,
          url: sourceURL,
          seconds: 12,
          driver: {
            async startAudioCapture() {
              if (mode === 'start-error') throw Error('native unavailable');
              return current.started;
            },
            async finishAudioCapture(): Promise<BrowserAudioCaptureResult> {
              if (mode === 'finish-error') throw Error('renderer closed');
              if (mode === 'unavailable')
                return { status: 'unavailable', reason: 'AUDIO_CAPTURE_TOO_LARGE' };
              return current.result;
            },
          },
          save() {},
        });
        await sampler.observe(observation('page claims passed'));
        await sampler.finish(observation('page claims passed'));
        const { audioCapture, ...after } = target;
        assert.equal(JSON.stringify(after), technical);
        assert.equal(audioCapture!.status, 'unavailable');
        assert.equal(audioCapture!.samples.length, 0);
        assert.equal(audioCapture!.acceptance, false);
        assert(audioCapture!.reason);
        assert.deepEqual(await readdir(root), []);
      }),
    );
});

test(
  'native captured WebAudio plus HTMLAudio actually seal and reopen through the helper',
  {
    skip: process.platform !== 'darwin',
    timeout: 30000,
  },
  async () =>
    directory(async (root) => {
      const media = wav(
        Array.from({ length: 24000 }, (_, i) =>
          Math.round(4096 * Math.sin((2 * Math.PI * 880 * i) / 24000)),
        ),
      );
      const html = `<!doctype html><meta charset="utf-8"><button>Start real audio</button><script>
  const media=new Audio('data:audio/wav;base64,${media.toString('base64')}');media.loop=true;
  document.querySelector('button').onclick=async()=>{const ac=new AudioContext();await ac.resume();const o=ac.createOscillator(),g=ac.createGain();o.frequency.value=440;g.gain.value=.125;o.connect(g).connect(ac.destination);o.start();await media.play();};</script>`;
      const prefix = '/' + randomBytes(24).toString('hex') + '/';
      const server = createServer((_req, res) =>
        res.writeHead(200, { 'content-type': 'text/html' }).end(html),
      );
      await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
      const driver = new BrowserDriver(join(root, 'profile'));
      try {
        const url = `http://127.0.0.1:${(server.address() as { port: number }).port}${prefix}index.html`,
          target = job();
        target.sourceSha256 = hash(html);
        target.startedAt = new Date().toISOString();
        const init = await driver.init(url);
        const started = await driver.startAudioCapture({ maxSeconds: 1.2 });
        assert.equal(started.status, 'started');
        const action = init.observation.actions.find((a) => a.label === 'Start real audio');
        assert(action);
        await driver.act(init.observation.id, action.id);
        await new Promise((resolve) => setTimeout(resolve, 1400));
        const result = await driver.finishAudioCapture();
        assert.equal(result.status, 'captured');
        const sample = await sealPlaytestAudio({
          directory: root,
          job: target,
          slot: 0,
          started,
          result,
          startObservation: marker('native-fixture'),
        });
        attach(target, [sample]);
        const reopened = await readPlaytestAudio(
          root,
          JSON.parse(JSON.stringify(target)),
          sample.id,
        );
        assert.equal(hash(reopened.bytes), result.wavSha256);
        assert.equal(sample.silent, false);
        assert.equal(sample.frameCount, result.frameCount);
        assert.equal(sample.sourceSha256, hash(html));
        assert.equal(sample.acceptance, false);
        assert(sample.rms > 0.02);
        assert.equal(sample.provenance, 'host-webcontents-audio-capture');
        assert(
          (await readFile(join(root, 'audio-0.webm'))).equals(
            Buffer.from(result.webmBase64, 'base64'),
          ),
        );
        if (process.env.LIGHTMAO_QA_ARTIFACT_DIR) {
          const artifacts = process.env.LIGHTMAO_QA_ARTIFACT_DIR;
          const name = 'native-helper-audio-' + result.captureId;
          await mkdir(artifacts, { recursive: true });
          await writeFile(join(artifacts, name + '.wav'), reopened.bytes, { flag: 'wx' });
          await writeFile(
            join(artifacts, name + '.webm'),
            Buffer.from(result.webmBase64, 'base64'),
            {
              flag: 'wx',
            },
          );
          await writeFile(
            join(artifacts, name + '.json'),
            JSON.stringify(
              {
                scope:
                  'Real native capture -> seal -> reopened read, no paid perception or game acceptance',
                source: 'Isolated local fixture with actual WebAudio440 and HTMLAudio880',
                sample,
              },
              null,
              2,
            ),
            { flag: 'wx' },
          );
        }
      } finally {
        await driver.close();
        await new Promise<void>((resolve) => server.close(() => resolve()));
      }
    }),
);
