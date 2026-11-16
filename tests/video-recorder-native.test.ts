import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, readFile, writeFile } from 'node:fs/promises';
import { join, resolve } from 'node:path';
import { tmpdir } from 'node:os';
import { spawn } from 'node:child_process';
import { createRequire } from 'node:module';
import { createHash } from 'node:crypto';
import { IsolatedExecutor } from '../apps/agent/isolation.ts';
import { detectFfmpeg } from '../apps/agent/media-runtime.ts';
import { decodeCapturedVideo, prepareVideoWindow } from '../apps/agent/video-evidence.ts';

test('native thirty-second recorder decodes every retained frame and rejects resize or navigation',
  { skip: process.platform !== 'darwin', timeout: 90000 }, async () => {
    const directory = await mkdtemp(join(tmpdir(), 'lm-video-recorder-native-'));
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
    'c.fillStyle=["#ff0000","#00ff00","#0000ff"][Math.floor(t/10000)%3];c.fillRect(0,0,320,240);'+
    'c.fillStyle="#fff";c.fillRect(t/8%290,50,30,30);requestAnimationFrame(draw)}requestAnimationFrame(draw);<\\/script>';
  server=createServer((_q,r)=>r.writeHead(200,{'content-type':'text/html'}).end(page));
  await new Promise(resolve=>server.listen(0,'127.0.0.1',resolve));
  const prefix='http://127.0.0.1:'+server.address().port+'/owned/';
  game=new BrowserWindow({show:false,width:320,height:240,useContentSize:true,
    webPreferences:{sandbox:true,contextIsolation:true,nodeIntegration:false,backgroundThrottling:false}});
  await game.loadURL(prefix+'index.html');
  recorder=new PlaytestVideoRecorder(game,prefix);
  const started=await recorder.start({maxSeconds:30,fps:30});
  assert.equal(started.status,'started',JSON.stringify(started));
  // Allow the recorder's real thirty-second timer to stop itself.
  await new Promise(resolve=>setTimeout(resolve,31000));
  const result=await recorder.finish();
  assert.equal(result.status,'captured',JSON.stringify({...result,webmBase64:'omitted'}));
  assert.equal(result.stopReason,'max_seconds');
  assert.equal(result.sourceWebContentsId,started.sourceWebContentsId);
  assert.equal(result.sourceFrameProcessId,started.sourceFrameProcessId);
  assert.equal(result.sourceFrameRoutingId,started.sourceFrameRoutingId);
  writeFileSync(join(directory,'captured.webm'),Buffer.from(result.webmBase64,'base64'),{flag:'wx',mode:0o600});
  const {webmBase64,...metadata}=result;
  const again=await recorder.finish();assert.equal(again.webmSha256,result.webmSha256);
  const resizeStart=await recorder.start({maxSeconds:4});assert.equal(resizeStart.status,'started');
  game.setContentSize(321,240);
  const resize=await recorder.finish();assert.equal(resize.status,'unavailable');assert.equal(resize.reason,'VIDEO_SOURCE_CHANGED');
  game.setContentSize(320,240);
  const navigationStart=await recorder.start({maxSeconds:4});assert.equal(navigationStart.status,'started');
  await game.loadURL(prefix+'next.html');
  const navigation=await recorder.finish();assert.equal(navigation.status,'unavailable');assert.equal(navigation.reason,'VIDEO_SOURCE_CHANGED');
  writeFileSync(join(directory,'native.json'),JSON.stringify({started,result:metadata,resize,navigation}),{flag:'wx',mode:0o600});
}).catch(error=>{
  writeFileSync(join(directory,'failure.json'),JSON.stringify({message:error.message,stack:error.stack}),{flag:'wx',mode:0o600});
  process.exitCode=1;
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
      const timer = setTimeout(() => { child.kill('SIGTERM'); reject(Error('Owned native recorder timeout')); }, 70000);
      child.once('error', (error) => { clearTimeout(timer); reject(error); });
      child.once('exit', (code) => { clearTimeout(timer); resolve(code); });
    });
    assert.equal(code, 0, `Native recorder failure retained at ${directory}: ${stderr}`);
    const native = JSON.parse(await readFile(join(directory, 'native.json'), 'utf8'));
    const bytes = await readFile(join(directory, 'captured.webm'));
    assert.equal(createHash('sha256').update(bytes).digest('hex'), native.result.webmSha256);
    const executor = new IsolatedExecutor(join(directory, 'sandbox'));
    try {
      assert.equal((await executor.ready()).available, true);
      const binary = (await detectFfmpeg())!;
      const decoded = await decodeCapturedVideo({ executor, binary, folder: directory, filename: 'captured.webm' });
      assert.equal(decoded.width, 320); assert.equal(decoded.height, 240);
      assert(decoded.frameCount > 700 && decoded.frameCount <= 1000);
      assert(decoded.lastSeconds - decoded.firstSeconds > 29 &&
        decoded.lastSeconds - decoded.firstSeconds <= 30.25);
      const window = { startSeconds: Math.floor((decoded.lastSeconds - 11.9) * 1000) / 1000,
        durationSeconds: 12, fps: 5 };
      const transmitted = await prepareVideoWindow({ executor, binary, folder: join(directory, 'window'), source: bytes, window });
      assert.deepEqual(transmitted.sample.sourceFrameSeconds,
        decoded.frameSeconds.filter((pts) => pts >= window.startSeconds && pts < window.startSeconds + window.durationSeconds));
      await writeFile(join(directory, 'receipt.json'), JSON.stringify({
        protocol: 'video-recorder-thirty-seconds-native-v1', syntheticFixture: true,
        native, decoded, transmitted: transmitted.sample, providerCalls: 0,
        rootSourceWrites: 0, acceptance: false,
      }, null, 2), { flag: 'wx', mode: 0o600 });
      console.log(JSON.stringify({ receipt: join(directory, 'receipt.json'), frames: decoded.frameCount,
        seconds: decoded.lastSeconds - decoded.firstSeconds, providerCalls: 0, passed: true }));
    } finally { await executor.close(); }
  });
