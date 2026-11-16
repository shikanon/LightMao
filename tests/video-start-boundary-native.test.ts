import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, readFile, writeFile } from 'node:fs/promises';
import { join, resolve } from 'node:path';
import { tmpdir } from 'node:os';
import { spawn } from 'node:child_process';
import { createRequire } from 'node:module';
import { createHash, randomUUID } from 'node:crypto';
import { IsolatedExecutor } from '../apps/agent/isolation.ts';
import { detectFfmpeg } from '../apps/agent/media-runtime.ts';
import { sealPlaytestVideo } from '../apps/agent/playtest-video.ts';
import type { PlaytestJob } from '../packages/shared/types.ts';

test('native recording start clock includes pixels encoded while the start response is delayed',
  { skip: process.platform !== 'darwin', timeout: 45000 }, async () => {
    const directory = await mkdtemp(join(tmpdir(), 'lm-video-start-boundary-native-'));
    const script = join(directory, 'native.cjs');
    const recorderPath = resolve(import.meta.dirname, '../apps/desktop/playtest-video-recorder.cjs');
    await writeFile(script, `
const {app,BrowserWindow}=require('electron');
const {createServer}=require('node:http');
const {writeFileSync}=require('node:fs');
const {join}=require('node:path');
const {PlaytestVideoRecorder}=require(${JSON.stringify(recorderPath)});
const assert=require('node:assert/strict');
const directory=${JSON.stringify(directory)};
app.commandLine.appendSwitch('autoplay-policy','no-user-gesture-required');
let server,game,recorder;
app.whenReady().then(async()=>{
  const page='<style>html,body{margin:0}</style><canvas width="320" height="240"></canvas><script>'+
    'const c=document.querySelector("canvas").getContext("2d");function draw(t){'+
    'c.fillStyle="#184530";c.fillRect(0,0,320,240);c.fillStyle="#fff";'+
    'c.fillRect(t/8%290,50,30,30);requestAnimationFrame(draw)}requestAnimationFrame(draw);<\\/script>';
  server=createServer((_q,r)=>r.writeHead(200,{'content-type':'text/html'}).end(page));
  await new Promise(resolve=>server.listen(0,'127.0.0.1',resolve));
  const prefix='http://127.0.0.1:'+server.address().port+'/owned/';
  game=new BrowserWindow({show:false,width:320,height:240,useContentSize:true,
    webPreferences:{sandbox:true,contextIsolation:true,nodeIntegration:false,backgroundThrottling:false}});
  await game.loadURL(prefix+'index.html');
  recorder=new PlaytestVideoRecorder(game,prefix);
  // Delay only the native start response. The real recorder and its pixels
  // continue running, just as when a renderer/host bridge returns under load.
  const bounded=recorder.bounded.bind(recorder);
  recorder.bounded=async(run,promise)=>{
    const result=await bounded(run,promise);
    if(result?.started===true) await new Promise(resolve=>setTimeout(resolve,800));
    return result;
  };
  const started=await recorder.start({maxSeconds:4,fps:30});
  assert.equal(started.status,'started',JSON.stringify(started));
  const responseMonotonicNs=process.hrtime.bigint().toString();
  await new Promise(resolve=>setTimeout(resolve,1000));
  const result=await recorder.finish();
  assert.equal(result.status,'captured',JSON.stringify({...result,webmBase64:'omitted'}));
  writeFileSync(join(directory,'native.json'),JSON.stringify({
    started,result,responseMonotonicNs,startResponseDelayMs:800,providerCalls:0,acceptance:false,
  }),{flag:'wx',mode:0o600});
}).catch(error=>{
  writeFileSync(join(directory,'failure.json'),JSON.stringify({message:error.message,stack:error.stack}),
    {flag:'wx',mode:0o600});process.exitCode=1;
}).finally(async()=>{
  recorder?.dispose();if(game&&!game.isDestroyed())game.destroy();
  if(server)await new Promise(resolve=>server.close(resolve));app.exit(process.exitCode||0);
});
`, { flag: 'wx', mode: 0o600 });
    const executable = createRequire(import.meta.url)('electron') as string;
    const child = spawn(executable, [script], { env: {
      PATH: '/usr/bin:/bin', HOME: process.env.HOME, TMPDIR: process.env.TMPDIR, LANG: 'en_US.UTF-8',
    }, stdio: ['ignore', 'ignore', 'pipe'] });
    let stderr = '';
    child.stderr.on('data', (chunk: Buffer) => { stderr = (stderr + chunk.toString()).slice(-8000); });
    const code = await new Promise<number | null>((resolve, reject) => {
      const timer = setTimeout(() => { child.kill('SIGTERM'); reject(Error('Owned native capture timeout')); }, 25000);
      child.once('error', (error) => { clearTimeout(timer); reject(error); });
      child.once('exit', (code) => { clearTimeout(timer); resolve(code); });
    });
    assert.equal(code, 0, `Native failure retained at ${directory}: ${stderr}`);
    const native = JSON.parse(await readFile(join(directory, 'native.json'), 'utf8'));
    assert.equal(native.started.captureClockBoundary, 'host-ack-before-recorder-start');
    assert.equal(native.result.captureClockBoundary, native.started.captureClockBoundary);
    const executor = new IsolatedExecutor(join(directory, 'sandbox'));
    try {
      assert.equal((await executor.ready()).available, true);
      const binary = (await detectFfmpeg())!;
      const sample = await sealPlaytestVideo({
        directory, slot: 0, started: native.started, result: native.result, executor, binary,
        job: { id: randomUUID(), projectId: randomUUID(), sessionId: randomUUID(), steps: 0,
          sourceSha256: createHash('sha256').update('native-response-delay-fixture').digest('hex'),
          startedAt: native.started.startedAt } as PlaytestJob,
        startObservation: { observationId: randomUUID(), observedAt: native.started.startedAt,
          step: 0, phaseProvenance: 'game-declared-untrusted' },
      }).catch((error) => { throw Error(`${error.message}; diagnostics: ${directory}`); });
      const span = sample.timeline.lastSeconds - sample.timeline.firstSeconds;
      const elapsed = Number(BigInt(native.result.endedMonotonicNs) -
        BigInt(native.started.captureReadyMonotonicNs)) / 1e9;
      assert(span > 1.5 && span <= elapsed + 0.25);
      assert(Number(BigInt(native.responseMonotonicNs) -
        BigInt(native.started.captureReadyMonotonicNs)) / 1e6 >= 750);
      await writeFile(join(directory, 'receipt.json'), JSON.stringify({
        protocol: 'native-video-start-boundary-v1', startResponseDelayMs: 800,
        sample, elapsedSeconds: elapsed, providerCalls: 0, acceptance: false,
      }, null, 2), { flag: 'wx', mode: 0o600 });
      console.log(JSON.stringify({ receipt: join(directory, 'receipt.json'), span,
        elapsed, providerCalls: 0, verified: true }));
    } finally { await executor.close(); }
  });
