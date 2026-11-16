import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, readFile, writeFile } from 'node:fs/promises';
import { join, resolve } from 'node:path';
import { tmpdir } from 'node:os';
import { spawn } from 'node:child_process';
import { createRequire } from 'node:module';
import { authenticateReferenceRuntime } from '../scripts/reference-game-runtime.mjs';

test('joint native recorder keeps unavailable boundaries and never returns partial audiovisual bytes',
  { skip: process.platform !== 'darwin', timeout: 60000 }, async () => {
    const directory = await mkdtemp(join(tmpdir(), 'lm-audiovisual-boundaries-'));
    const root = process.env.LIGHTMAO_AV_RUNTIME_ROOT;
    const runtime = root ? await authenticateReferenceRuntime(root,
      process.env.LIGHTMAO_AV_RUNTIME_SHA256) : { mode: 'working-tree' };
    const recorderPath = resolve(root || resolve(import.meta.dirname, '..'),
      'apps/desktop/playtest-video-recorder.cjs');
    const script = join(directory, 'native.cjs');
    await writeFile(script, `
const {app,BrowserWindow}=require('electron'),{createServer}=require('node:http');
const {writeFileSync}=require('node:fs'),{join}=require('node:path'),assert=require('node:assert/strict');
const {PlaytestVideoRecorder}=require(${JSON.stringify(recorderPath)});
const {PlaytestAudioRecorder}=require(${JSON.stringify(recorderPath.replace('video-recorder.cjs', 'audio-recorder.cjs'))});
const directory=${JSON.stringify(directory)},cases=[];
let server,game,recorder;
app.commandLine.appendSwitch('autoplay-policy','no-user-gesture-required');
app.on('window-all-closed',()=>{});
const delay=ms=>new Promise(done=>setTimeout(done,ms));
async function start(limits={}){
  game=new BrowserWindow({show:false,width:320,height:240,useContentSize:true,
    webPreferences:{sandbox:true,contextIsolation:true,nodeIntegration:false,backgroundThrottling:false}});
  await game.loadURL('http://127.0.0.1:'+server.address().port+'/owned/index.html');
  recorder=new PlaytestVideoRecorder(game,'http://127.0.0.1:'+server.address().port+'/owned/');
  const started=await recorder.start({maxSeconds:30,includeAudio:true,...limits});
  assert.equal(started.status,'started',JSON.stringify(started));assert.equal(started.includeAudio,true);
  return started;
}
function keep(name,started,result,extra={}){
  assert.equal(result.status,'unavailable',JSON.stringify(result));
  assert.equal(result.captureId,started.captureId);
  assert(!('webmBase64' in result)&&!('webmSha256' in result)&&!('audioCaptured' in result));
  cases.push({name,started,result,...extra});
  writeFileSync(join(directory,'cases.json'),JSON.stringify(cases,null,2));
}
function close(){recorder?.dispose();if(game&&!game.isDestroyed())game.destroy();}
app.whenReady().then(async()=>{
  const page='<style>html,body{margin:0}</style><canvas width="320" height="240"></canvas><script>'+
    'const ac=new AudioContext(),o=ac.createOscillator(),g=ac.createGain();g.gain.value=.05;'+
    'o.connect(g).connect(ac.destination);o.start();ac.resume();const c=document.querySelector("canvas").getContext("2d");'+
    'function draw(t){c.fillStyle=t%1000<500?"red":"blue";c.fillRect(0,0,320,240);requestAnimationFrame(draw)}'+
    'requestAnimationFrame(draw);<\\/script>';
  server=createServer((_q,r)=>r.writeHead(200,{'content-type':'text/html'}).end(page));
  await new Promise(done=>server.listen(0,'127.0.0.1',done));
  let s=await start({maxSeconds:1});await delay(1250);
  let result=await recorder.finish();assert.equal(result.status,'captured',JSON.stringify({...result,webmBase64:'omitted'}));
  assert.equal(result.stopReason,'max_seconds');assert.equal(result.audioCaptured,true);assert.equal(result.acceptance,false);
  const {webmBase64,...metadata}=result;
  writeFileSync(join(directory,'timer.webm'),Buffer.from(webmBase64,'base64'),{flag:'wx',mode:0o600});
  cases.push({name:'actual-joint-max-seconds',started:s,result:metadata});close();
  s=await start({maxBytes:1});await delay(500);result=await recorder.finish();
  assert.equal(result.reason,'VIDEO_CAPTURE_TOO_LARGE');keep('actual-byte-overflow',s,result);close();
  s=await start();game.setContentSize(321,240);result=await recorder.finish();
  assert.equal(result.reason,'VIDEO_SOURCE_CHANGED');keep('actual-resize',s,result);close();
  s=await start();await game.loadURL('http://127.0.0.1:'+server.address().port+'/owned/next.html');
  result=await recorder.finish();assert.equal(result.reason,'VIDEO_SOURCE_CHANGED');keep('actual-navigation',s,result);close();
  s=await start();game.destroy();result=await recorder.finish();
  assert.equal(result.reason,'VIDEO_SOURCE_CHANGED');keep('actual-source-destroyed',s,result);close();
  s=await start();recorder.dispose();result=await recorder.finish();
  assert.equal(result.reason,'VIDEO_CAPTURE_ABORTED');keep('host-cancel',s,result);close();
  s=await start();await recorder.run.recorder.webContents.executeJavaScript('__lightmaoVideoRecorder.abort()');
  result=await recorder.finish();assert.equal(result.reason,'VIDEO_CAPTURE_ABORTED');keep('renderer-cancel',s,result);close();
  // Observe the real renderer MediaStream, then inject only the ended event.
  // MediaStreamTrack.stop() does not emit ended by specification. These two
  // probes validate the production classifier, not actual track revocation.
  for(const kind of ['audio','video','native-source-revocation']){
    game=new BrowserWindow({show:false,width:320,height:240,useContentSize:true,
      webPreferences:{sandbox:true,contextIsolation:true,nodeIntegration:false,backgroundThrottling:false}});
    await game.loadURL('http://127.0.0.1:'+server.address().port+'/owned/index.html');
    recorder=new PlaytestVideoRecorder(game,'http://127.0.0.1:'+server.address().port+'/owned/');
    // Wrap getDisplayMedia before the production renderer start invocation.
    const {BrowserWindow:BW}=require('electron'),originalLoad=BW.prototype.loadURL;
    BW.prototype.loadURL=async function(...args){
      const loaded=await originalLoad.apply(this,args);
      if(String(args[0]).endsWith('playtest-video-recorder.html')) {
        try { await this.webContents.executeJavaScript(
          '(()=>{const nativeDisplay=navigator.mediaDevices.getDisplayMedia.bind(navigator.mediaDevices);'+
          'navigator.mediaDevices.getDisplayMedia=async(...args)=>{const s=await nativeDisplay(...args);'+
          'globalThis.fixtureRealTracks=s.getTracks();return s;};})()'); }
        catch(error){writeFileSync(join(directory,kind+'-probe-failure.json'),JSON.stringify({message:error.message,stack:error.stack}));throw error;}
      }
      return loaded;
    };
    try{s=await recorder.start({maxSeconds:30,includeAudio:true});}finally{BW.prototype.loadURL=originalLoad;}
    assert.equal(s.status,'started',JSON.stringify(s));
    if(kind==='native-source-revocation'){
      // Isolate the real renderer's ended handler. The earlier source-destroyed
      // case already covers ordinary host guards; this probe suppresses only
      // host abort/collection so its live renderer survives long enough to read.
      const contents=recorder.run.recorder.webContents;
      const dispose=recorder.dispose.bind(recorder),finishRun=recorder.finishRun.bind(recorder);
      let hostInvalidations=0;
      recorder.dispose=failure=>{if(failure==='VIDEO_SOURCE_CHANGED'){hostInvalidations++;return;}dispose(failure);};
      recorder.finishRun=async()=>{};
      const eventResult=contents.executeJavaScript('new Promise((resolve,reject)=>{'+
        'const events=[];let settled=false;const timer=setTimeout(()=>reject(Error("Native tracks did not end")),3000);'+
        'for(const t of fixtureRealTracks)t.addEventListener("ended",async e=>{events.push({kind:t.kind,isTrusted:e.isTrusted,readyState:t.readyState});'+
        'if(settled)return;settled=true;clearTimeout(timer);'+
        'setTimeout(async()=>resolve({events,result:await __lightmaoVideoRecorder.finish()}),30);},{once:true});})');
      game.destroy();const observed=await eventResult;
      assert(observed.events.length&&observed.events.every(e=>e.isTrusted&&e.readyState==='ended'));
      assert.equal(observed.result.status,'unavailable');assert.equal(observed.result.reason,'VIDEO_TRACK_ENDED');
      assert(!('webmBase64' in observed.result));assert(hostInvalidations>0);
      cases.push({name:kind,started:s,result:observed.result,events:observed.events,
        hostSourceGuardsSuppressedForRendererProbe:true,hostInvalidations});
      recorder.dispose=dispose;recorder.finishRun=finishRun;close();continue;
    }
    await recorder.run.recorder.webContents.executeJavaScript(
      'fixtureRealTracks.find(t=>t.kind==='+JSON.stringify(kind)+').dispatchEvent(new Event("ended"))');
    result=await recorder.finish();assert.equal(result.reason,'VIDEO_TRACK_ENDED');
    keep(kind+'-ended-classifier',s,result,{injectedEvent:true,nativeTrackRevocationProven:false});close();
  }
  s=await start();
  const contents=recorder.run.recorder.webContents,originalExecute=contents.executeJavaScript.bind(contents);
  contents.executeJavaScript=(code,...args)=>String(code).includes('__lightmaoVideoRecorder.finish(')
    ?new Promise(()=>{}):originalExecute(code,...args);
  const before=Date.now();result=await recorder.finish();
  assert.equal(result.reason,'VIDEO_CAPTURE_TIMEOUT');assert(Date.now()-before>=9900&&Date.now()-before<13000);
  keep('stalled-collection-timeout',s,result,{injectedTransportStall:true,elapsedMs:Date.now()-before});close();
  game=new BrowserWindow({show:false,width:320,height:240,useContentSize:true,
    webPreferences:{sandbox:true,contextIsolation:true,nodeIntegration:false,backgroundThrottling:false}});
  const prefix='http://127.0.0.1:'+server.address().port+'/owned/';
  await game.loadURL(prefix+'index.html');recorder=new PlaytestAudioRecorder(game,prefix);
  s=await recorder.start({maxSeconds:30});assert.equal(s.status,'started',JSON.stringify(s));
  game.destroy();result=await recorder.finish();assert.equal(result.reason,'AUDIO_SOURCE_CHANGED');
  keep('independent-audio-source-destroyed',s,result);close();
  writeFileSync(join(directory,'native.json'),JSON.stringify({cases,paidCalls:0,acceptance:false},null,2),{flag:'wx',mode:0o600});
}).catch(error=>{
  writeFileSync(join(directory,'failure.json'),JSON.stringify({message:error.message,stack:error.stack,cases},null,2));
  process.exitCode=1;
}).finally(async()=>{close();if(server)await new Promise(done=>server.close(done));app.exit(process.exitCode||0);});
`, { flag: 'wx', mode: 0o600 });
    const executable = createRequire(import.meta.url)('electron') as string;
    const child = spawn(executable, [script], { env: {
      PATH: '/usr/bin:/bin', HOME: process.env.HOME, TMPDIR: process.env.TMPDIR, LANG: 'en_US.UTF-8',
    }, stdio: ['ignore', 'ignore', 'pipe'] });
    let stderr = '';
    child.stderr.on('data', (b: Buffer) => { stderr = (stderr + b.toString()).slice(-8000); });
    const code = await new Promise<number | null>((done, reject) => {
      const timer = setTimeout(() => { child.kill('SIGTERM'); reject(Error('Boundary harness timeout: ' + directory)); }, 50000);
      child.once('error', error => { clearTimeout(timer); reject(error); });
      child.once('exit', code => { clearTimeout(timer); done(code); });
    });
    assert.equal(code, 0, 'Native boundary failure retained at ' + directory + ': ' + stderr);
    const native = JSON.parse(await readFile(join(directory, 'native.json'), 'utf8'));
    assert.equal(native.cases.length, 12);
    if (root) await authenticateReferenceRuntime(root, process.env.LIGHTMAO_AV_RUNTIME_SHA256);
    await writeFile(join(directory, 'receipt.json'), JSON.stringify({
      version: 'browser-audiovisual-native-boundaries-v1', directory, runtime, recorderPath,
      harness: { bytes: (await readFile(script)).length }, native,
      limitsUnchanged: true, gameFidelityAcceptance: false,
      nativeIndividualTrackRevocation: 'audio/video events separately injected; actual source revocation also observed in an isolated renderer',
    }, null, 2), { flag: 'wx', mode: 0o600 });
    console.log(JSON.stringify({ receipt: join(directory, 'receipt.json'), cases: native.cases.length, runtime }));
  });
