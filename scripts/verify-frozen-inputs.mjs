import assert from 'node:assert/strict';
import { mkdir, readFile, writeFile } from 'node:fs/promises';
import { join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { randomUUID, createHash } from 'node:crypto';
import { parseArgs } from 'node:util';
import { loadReferenceRuntime, authenticateReferenceRuntime } from './reference-game-runtime.mjs';
import { BrowserDriver } from '../apps/agent/browser-driver.ts';

// Authored input diagnostics only. Never use these sources in an evaluated
// recording project or count their successful input as game fidelity.
const { values } = parseArgs({ options: {
  'runtime-root': { type: 'string' }, 'runtime-sha256': { type: 'string' },
  output: { type: 'string' }, engine: { type: 'string' }, godot: { type: 'string' },
} });
assert(values.output && ['Three.js', 'Godot'].includes(values.engine));
const dir = resolve(values.output);
await mkdir(dir, { mode: 0o700 });
const runtime = await loadReferenceRuntime(values['runtime-root'], values['runtime-sha256']);
assert.equal(runtime.identity.mode, 'frozen-release');
const workspace = fileURLToPath(new URL('../', import.meta.url));
const api = await runtime.createApi({ dataDir: join(dir, 'api'), demo: true });
await api.app.listen({ host: '127.0.0.1', port: 0 });
const local = await runtime.createLocalAgent({ dataDir: join(dir, 'agent'),
  apiUrl: api.app.listeningOrigin, tickMs: 3600000,
  godotPath: values.godot ?? join(workspace, '.lightmao/tools/godot/4.7.2/Godot.app') });
let driver;
try {
  const auth = (await api.app.inject({ method: 'POST', url: '/api/auth/demo', payload: {} })).json();
  const owner = auth.user.id, headers = { authorization: 'Bearer ' + auth.token };
  const response = await local.app.inject({ method: 'POST', url: '/local/projects', headers,
    payload: { name: 'Frozen native input diagnostic', engine: values.engine, description: '' } });
  assert.equal(response.statusCode, 200, response.body);
  const project = response.json();
  let receipt;
  if (values.engine === 'Three.js') {
    await writeFile(join(project.root, 'index.html'),
      `<!doctype html><button>Probe</button><script type="application/json" data-lightmao-playtest></script>
<script>let n=0;const report=()=>document.querySelector("[data-lightmao-playtest]").textContent=JSON.stringify({state:{n},actions:[]});
document.querySelector("button").onclick=()=>{n++;report()};report()</script>`);
    const preview = await local.playtests.createPreview(owner, project.id, 'index.html', async () => {});
    driver = new BrowserDriver(join(dir, 'profile'), undefined, join(runtime.identity.root, 'dist/agent'));
    let observation = (await driver.init(preview.url)).observation;
    assert.equal(observation.gameState.n, 0);
    const action = observation.actions.find(a => a.label === 'Probe');
    assert(action);
    observation = (await driver.act(observation.id, action.id)).observation;
    assert.equal(observation.gameState.n, 1);
    const screenshot = await driver.screenshot();
    assert.deepEqual(screenshot.errors, []);
    await writeFile(join(dir, 'screenshot.png'), Buffer.from(screenshot.base64, 'base64'));
    receipt = { runtime: runtime.identity, nativeInput: true, providerRequests: 0, passed: true,
      authoredDiagnosticOnly: true, fidelityAcceptance: false };
  } else {
    await writeFile(join(project.root, 'project.godot'),
      '[application]\nconfig/name="Frozen wait"\nrun/main_scene="res://main.tscn"\n[rendering]\nrenderer/rendering_method="gl_compatibility"\n');
    await writeFile(join(project.root, 'main.tscn'),
      '[gd_scene load_steps=2 format=3]\n[ext_resource type="Script" path="res://main.gd" id="1"]\n[node name="WaitSmoke" type="Node2D"]\nscript = ExtResource("1")\n');
    const source = `extends Node2D
var started := false
var elapsed := 0.0
var inputs := 0
func _input(event):
\tif event is InputEventKey and event.pressed and not event.echo:
\t\tstarted = true
\t\tinputs += 1
func _process(delta):
\tif started:
\t\telapsed += delta
func lightmao_actions():
\treturn [] if started else [{"id":"start","label":"Start timer","key":"SPACE","frames":1}]
func lightmao_observe():
\treturn {"elapsed":elapsed,"inputs":inputs}
`;
    await writeFile(join(project.root, 'main.gd'), source);
    const grant = await local.engines.prepare(owner, project.id);
    await local.engines.confirm(owner, project.id, grant.grantId);
    const job = await local.engines.start(owner, project.id, {
      action: 'playtest', requestId: randomUUID(), frames: 3600, timeoutSeconds: 20,
    }, async () => {});
    const initial = await local.engines.godotObservation(owner, job.id);
    await local.engines.godotInput(owner, job.id, initial.id, 'start');
    const started = await local.engines.godotObservation(owner, job.id, initial.id);
    assert.deepEqual(started.actions, []);
    assert.equal(started.waitFrames, 60);
    await local.engines.godotWait(owner, job.id, started.id);
    const waited = await local.engines.godotObservation(owner, job.id, started.id);
    assert(waited.state.elapsed > started.state.elapsed + 0.9);
    assert.equal(waited.state.inputs, 1);
    assert.equal(waited.state.driver_inputs, 1);
    assert.equal(waited.state.driver_waits, 1);
    await assert.rejects(local.engines.godotWait(owner, job.id, started.id));
    await local.engines.godotInput(owner, job.id, waited.id, undefined, true);
    const final = await local.engines.wait(owner, job.id);
    assert.equal(final.status, 'completed', JSON.stringify(final));
    assert.equal(await readFile(join(project.root, 'main.gd'), 'utf8'), source);
    receipt = { protocol: 'lightmao-frozen-native-wait-smoke-v1', runtime: runtime.identity,
      authoredDiagnosticOnly: true, fidelityAcceptance: false, providerRequests: 0,
      sourceSha256: createHash('sha256').update(source).digest('hex'), snapshotSha256: final.snapshot.sha256,
      observations: [initial, started, waited], physicalInputs: 1, waits: 1, staleRejected: true, passed: true };
  }
  assert.equal(api.store.list('usage').length, 0);
  receipt.exitAuthentication = await authenticateReferenceRuntime(runtime.identity.root, runtime.identity.sha256);
  await writeFile(join(dir, 'receipt.json'), JSON.stringify(receipt, null, 2) + '\n', { flag: 'wx', mode: 0o600 });
  console.log(JSON.stringify({ receipt: join(dir, 'receipt.json'), passed: true,
    runtimeSha256: runtime.identity.sha256, providerRequests: 0 }));
} finally {
  await driver?.close();
  await local.app.close();
  await api.app.close();
}
