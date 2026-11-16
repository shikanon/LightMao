import test from 'node:test';
import assert from 'node:assert/strict';
import { createHash, randomBytes } from 'node:crypto';
import { mkdtemp, readFile, writeFile } from 'node:fs/promises';
import { createServer } from 'node:http';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { BrowserDriver } from '../apps/agent/browser-driver.ts';
import { IsolatedExecutor } from '../apps/agent/isolation.ts';
import { detectFfmpeg, runMediaProcess } from '../apps/agent/media-runtime.ts';
import { decodeCapturedVideo } from '../apps/agent/video-evidence.ts';

const hash = (bytes: Buffer) => createHash('sha256').update(bytes).digest('hex');
for (const order of ['audio-first', 'video-first'] as const) {
  test(`native ${order} capture retains changing pixels and the owned PCM source`,
    { skip: process.platform !== 'darwin', timeout: 45000 }, async () => {
      const directory = await mkdtemp(join(tmpdir(), 'lm-concurrent-native-capture-'));
      const driver = new BrowserDriver(join(directory, 'profile'), undefined,
        process.env.LIGHTMAO_CAPTURE_TEST_RUNTIME_DIRECTORY);
      const executor = new IsolatedExecutor(join(directory, 'sandbox'));
      const server = createServer((_request, response) => response.writeHead(200,
        { 'content-type': 'text/html' }).end(`<!doctype html><style>html,body{margin:0}</style>
<canvas width="540" height="1168"></canvas><script>
const c=document.querySelector('canvas').getContext('2d');
const ac=new AudioContext(),o=ac.createOscillator(),g=ac.createGain();
o.frequency.value=440;g.gain.value=.03;o.connect(g).connect(ac.destination);o.start();ac.resume();
function draw(t){c.fillStyle=['#34598c','#c56445','#478561'][Math.floor(t/300)%3];
c.fillRect(0,0,540,1168);c.fillStyle='#ffecac';c.fillRect((t/5)%505,550,35,80);
requestAnimationFrame(draw)}requestAnimationFrame(draw);</script>`));
      try {
        assert.equal((await executor.ready()).available, true);
        await new Promise<void>(resolve => server.listen(0, '127.0.0.1', resolve));
        const url = `http://127.0.0.1:${(server.address() as { port: number }).port}/${randomBytes(24).toString('hex')}/index.html`;
        await driver.init(url, false, { width: 540, height: 1168 });
        const startAudio = async () => assert.equal((await driver.startAudioCapture({ maxSeconds: 8 })).status, 'started');
        const startVideo = async () => assert.equal((await driver.startVideoCapture({ maxSeconds: 3 })).status, 'started');
        if (order === 'audio-first') { await startAudio(); await startVideo(); }
        else { await startVideo(); await startAudio(); }
        // Only this short fixture waits; the recorder's own fixed timer ends it.
        await new Promise(resolve => setTimeout(resolve, 3300));
        const video = await driver.finishVideoCapture();
        const audio = await driver.finishAudioCapture();
        assert(video.status === 'captured', JSON.stringify(video).slice(0, 1000));
        assert(audio.status === 'captured', JSON.stringify(audio).slice(0, 1000));
        for (const key of ['sourceURL', 'sourceWebContentsId', 'sourceFrameProcessId', 'sourceFrameRoutingId'] as const)
          assert.equal(audio[key], video[key], key);
        assert.equal(audio.sourceURL, url);
        assert.equal(audio.hostAudioMuted, true);
        assert.equal(audio.enableLocalEcho, false);
        assert.equal(audio.silent, false);
        assert(audio.rms > .005 && audio.peak > .01);
        assert(audio.durationSeconds >= 3 && audio.durationSeconds <= 8.5);
        const webm = Buffer.from(video.webmBase64, 'base64'), wav = Buffer.from(audio.wavBase64, 'base64');
        assert.equal(hash(webm), video.webmSha256);
        assert.equal(hash(wav), audio.wavSha256);
        assert.equal(wav.readUInt32LE(24), 24000);
        assert.equal(wav.length, 44 + audio.frameCount * 2);
        // Confirm the real PCM contains the generated 440Hz tone.
        let real = 0, imag = 0;
        const count = Math.min(audio.frameCount, 8192);
        for (let i = 0; i < count; i++) {
          const sample = wav.readInt16LE(44 + i * 2) / 32768;
          real += sample * Math.cos(2 * Math.PI * 440 * i / 24000);
          imag += sample * Math.sin(2 * Math.PI * 440 * i / 24000);
        }
        assert(2 * Math.hypot(real, imag) / count > .015);
        await writeFile(join(directory, 'captured.webm'), webm, { flag: 'wx', mode: 0o600 });
        await writeFile(join(directory, 'captured.wav'), wav, { flag: 'wx', mode: 0o600 });
        const binary = (await detectFfmpeg())!;
        assert(binary);
        const decoded = await decodeCapturedVideo({ executor, binary, folder: directory, filename: 'captured.webm' });
        assert.equal(decoded.width, 540); assert.equal(decoded.height, 1168);
        assert(decoded.frameCount >= 65 && decoded.frameCount <= 110, `Actual frame count: ${decoded.frameCount}`);
        assert(decoded.lastSeconds - decoded.firstSeconds > 2.5);
        assert(decoded.maximumObservedGapSeconds < .15);
        await runMediaProcess(executor, binary, directory, [
          '-i', 'captured.webm', '-map', '0:v:0', '-an', '-vsync', '0',
          '-f', 'framehash', '-hash', 'sha256', 'pixels.sha256',
        ], undefined, 30000);
        const pixelHashes = (await readFile(join(directory, 'pixels.sha256'), 'utf8')).split('\n')
          .filter(line => /^\d+,/.test(line)).map(line => line.split(',').at(-1)!.trim());
        assert.equal(pixelHashes.length, decoded.frameCount);
        assert(pixelHashes.every(value => /^[a-f0-9]{64}$/.test(value)));
        assert(new Set(pixelHashes).size >= 65);
        const repeated = await driver.finishAudioCapture();
        assert(repeated.status === 'captured');
        assert.equal(repeated.wavSha256, audio.wavSha256);
        const { webmBase64: _video, ...videoMetadata } = video;
        const { webmBase64: _audio, wavBase64: _wav, ...audioMetadata } = audio;
        await writeFile(join(directory, 'receipt.json'), JSON.stringify({
          protocol: 'concurrent-native-capture-regression-v1', syntheticFixture: true, order,
          video: videoMetadata, audio: audioMetadata, decoded, pixelHashes,
          providerCalls: 0, grantsAcceptance: false,
        }, null, 2), { flag: 'wx', mode: 0o600 });
        console.log(JSON.stringify({ receipt: join(directory, 'receipt.json'), frames: decoded.frameCount,
          uniquePixels: new Set(pixelHashes).size, pcmSeconds: audio.durationSeconds }));
      } finally {
        await driver.close();
        await executor.close();
        server.closeAllConnections();
        await new Promise<void>(resolve => server.close(() => resolve()));
      }
    });
}
