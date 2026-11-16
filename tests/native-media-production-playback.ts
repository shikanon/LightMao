import assert from 'node:assert/strict';
import { createHash, randomBytes } from 'node:crypto';
import { readFile, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { createServer } from 'node:http';
import { BrowserDriver } from '../apps/agent/browser-driver.ts';
import { snapshotEngineProject } from '../apps/agent/engine-snapshot.ts';

const hash = (value: string | Uint8Array) => createHash('sha256').update(value).digest('hex');

// Authored Main response for the protocol fixture. This is never written into
// an evaluated game: the real Main tools must read and edit their declared entry.
export const productionPlaybackMain = `import { createGameAudio } from '../assets/runtime/audio/web-audio.mjs';
export const realMainOwnedModule = true;
const audio = createGameAudio({ effects: {
  combat: { url: new URL('../assets/combat.wav', import.meta.url).href, gain: 0.8, maxVoices: 1 },
}});
let phase = 'ready', played = null, error = '', firstReport = null;
function publish() {
  document.querySelector('[data-lightmao-playtest]').textContent = JSON.stringify({
    state: { phase, played, error, firstReport, audio: audio.report() }, actions: [],
  });
}
document.querySelector('button').onclick = async () => {
  phase = 'loading'; publish();
  try {
    await audio.unlock();
    played = audio.play('combat'); firstReport = audio.report(); phase = 'playing';
  } catch (failure) { error = String(failure); phase = 'failed'; }
  publish();
  setTimeout(() => {
    phase = error ? 'failed' : 'settled'; publish();
    fetch('./fixture-production-playback-done');
  }, 1000);
};
publish();
`;
export const productionPlaybackEntry = '<!doctype html><meta charset="utf-8"><title>Authored media consumption protocol fixture</title>' +
  '<button>Play imported audio</button><script type="application/json" data-lightmao-playtest></script>' +
  '<script type="module" src="./src/main.js"></script>\n';

/** Serve only actual Main bytes and operate its observed native button.
 * No DOM injection, replacement audio implementation or project write. */
export async function captureNativeProductionPlayback(root: string, evidenceRoot: string,
  visualPaths: [string, string] = ['assets/hero.png', 'assets/enemy.png']) {
  const sourceAtStart = await snapshotEngineProject(root, false, false);
  const files = await Promise.all(['index.html', 'src/main.js', 'assets/runtime/audio/web-audio.mjs',
    ...visualPaths, 'assets/combat.wav'].map(async path => ({
    path, bytes: await readFile(join(root, path)),
  })));
  const responses: { path: string; status: number; bytes: number; sha256: string }[] = [];
  const prefix = '/' + randomBytes(24).toString('hex') + '/';
  let playbackDone!: () => void;
  const completed = new Promise<void>(resolve => { playbackDone = resolve; });
  const server = createServer((req, res) => {
    const pathname = new URL(req.url!, 'http://fixture.local').pathname;
    if (!pathname.startsWith(prefix)) { res.writeHead(404).end(); return; }
    const path = pathname.slice(prefix.length);
    if (path === 'fixture-production-playback-done') {
      res.writeHead(204).end(); playbackDone(); return;
    }
    const file = files.find(f => f.path === path);
    if (!file) { res.writeHead(404).end(); return; }
    responses.push({ path, status: 200, bytes: file.bytes.length, sha256: hash(file.bytes) });
    res.writeHead(200, { 'content-type': path.endsWith('.html') ? 'text/html' :
      /\.(mjs|js)$/u.test(path) ? 'text/javascript' : path.endsWith('.wav') ? 'audio/wav' : 'image/png' }).end(file.bytes);
  });
  const driver = new BrowserDriver(join(evidenceRoot, 'production-playback-profile'));
  try {
    await new Promise<void>(resolve => server.listen(0, '127.0.0.1', resolve));
    const url = `http://127.0.0.1:${(server.address() as { port: number }).port}${prefix}index.html`;
    await driver.init(url, false, { width: 640, height: 480 });
    const started = await driver.startAudioCapture({ maxSeconds: 5 }); assert.equal(started.status, 'started');
    const before = await driver.observe();
    assert.equal(before.gameState?.phase, 'ready');
    const action = before.actions.find(a => a.label === 'Play imported audio'); assert(action);
    await driver.act(before.id, action.id);
    await new Promise<void>((resolve, reject) => {
      const timer = setTimeout(() => reject(Error('Actual Main playback did not settle')), 5000);
      completed.then(() => { clearTimeout(timer); resolve(); }, reject);
    });
    const after = await driver.observe(), rawCapture = await driver.finishAudioCapture();
    assert.equal(after.gameState?.phase, 'settled'); assert.equal(after.gameState?.played, true);
    assert.equal(after.gameState?.error, '');
    assert.equal((after.gameState?.audio as any).effects.combat.ready, true);
    assert.equal((after.gameState?.audio as any).effects.combat.voices, 0);
    assert.equal((after.gameState?.firstReport as any).effects.combat.voices, 1);
    assert.equal(rawCapture.status, 'captured', JSON.stringify(rawCapture));
    if (rawCapture.status !== 'captured') throw Error('Actual Main audio capture unavailable');
    const wav = Buffer.from(rawCapture.wavBase64, 'base64'), webm = Buffer.from(rawCapture.webmBase64, 'base64');
    assert.equal(hash(wav), rawCapture.wavSha256); assert.equal(hash(webm), rawCapture.webmSha256);
    assert.equal(rawCapture.sourceURL, url); assert.equal(rawCapture.hostAudioMuted, true);
    assert.equal(rawCapture.enableLocalEcho, false); assert.equal(rawCapture.silent, false);
    assert(rawCapture.rms > 0.001, 'Actual native PCM must contain the imported event');
    assert.deepEqual(await snapshotEngineProject(root, false, false), sourceAtStart);
    assert(responses.some(r => r.path === 'assets/combat.wav'));
    assert(responses.some(r => r.path === 'assets/runtime/audio/web-audio.mjs'));
    const { wavBase64: _, webmBase64: __, ...capture } = rawCapture;
    await writeFile(join(evidenceRoot, 'production-playback.wav'), wav, { flag: 'wx', mode: 0o600 });
    await writeFile(join(evidenceRoot, 'production-playback.webm'), webm, { flag: 'wx', mode: 0o600 });
    const receipt = { protocol: 'native-production-playback-v1', source: sourceAtStart, before, after,
      action: { observationId: before.id, actionId: action.id, label: action.label },
      capture, responses, originalProjectWrites: 0, fixtureAuthored: true, grantsAcceptance: false };
    await writeFile(join(evidenceRoot, 'production-playback.private.json'),
      JSON.stringify(receipt, null, 2) + '\n', { flag: 'wx', mode: 0o600 });
    return { path: 'production-playback.private.json',
      sha256: hash(await readFile(join(evidenceRoot, 'production-playback.private.json'))),
      sourceSha256: sourceAtStart.sha256, wavSha256: capture.wavSha256, webmSha256: capture.webmSha256 };
  } finally {
    await driver.close(); server.closeAllConnections();
    if (server.listening) await new Promise<void>(resolve => server.close(() => resolve()));
  }
}
