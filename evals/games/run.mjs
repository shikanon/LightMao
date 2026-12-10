import assert from 'node:assert/strict';
import { createHash, randomUUID } from 'node:crypto';
import { cp, mkdir, readFile, writeFile, rename, rm } from 'node:fs/promises';
import { join, resolve } from 'node:path';
import { parseArgs } from 'node:util';
import { setTimeout as delay } from 'node:timers/promises';
import { createApi } from '../../apps/api/server.ts';
import { createLocalAgent } from '../../apps/agent/server.ts';
import { actLoopCheckInterval } from '../../apps/agent/act-loop-watchdog.ts';
import { gameProductionTeamForEngine } from '../../packages/shared/expert-teams.ts';
import { captureBenchmarkInputs, fingerprint } from './support.mjs';
import { createReferenceGameRelay } from '../../scripts/reference-game-relay.ts';

const catalog = JSON.parse(await readFile(new URL('./cases.json', import.meta.url)));
const { values, positionals } = parseArgs({
  allowPositionals: true,
  options: {
    case: { type: 'string' },
    prepared: { type: 'string' },
    output: { type: 'string' },
    godot: { type: 'string' },
    seconds: { type: 'string', default: '300' },
    chat: { type: 'string', default: '48' },
  },
});
if (positionals[0] === 'list') {
  console.table(catalog.cases);
  process.exit(0);
}
const selected = catalog.cases.find((c) => c.id === values.case);
const seconds = Number(values.seconds),
  chat = Number(values.chat);
if (
  positionals[0] !== 'run' ||
  !selected ||
  !values.prepared ||
  !values.output ||
  !values.godot ||
  !Number.isInteger(seconds) ||
  seconds < 30 ||
  seconds > 1800 ||
  !Number.isInteger(chat) ||
  chat < 1 ||
  chat > 100
) {
  throw Error(
    'Use list or run --case ID --prepared DIR --output NEW_DIR --godot APP [--seconds 300 --chat 48]',
  );
}
try {
  process.loadEnvFile();
} catch (error) {
  if (error.code !== 'ENOENT') throw error;
}
assert(process.env.ARK_API_KEY, 'An Ark API key is required for a real run');
const prepared = resolve(values.prepared),
  out = resolve(values.output),
  godot = resolve(values.godot);
const preparedCase = JSON.parse(await readFile(join(prepared, 'input.json'), 'utf8'));
assert.equal(preparedCase.id, selected.id);
assert.equal(preparedCase.revision, catalog.sources[selected.suite].revision);
const { prompt, images = [] } = preparedCase;
for (const image of images) assert.match(image, /^references\/[A-Za-z0-9_-]+\.jpg$/);
await mkdir(out, { mode: 0o700 });
const receipt = {
  schema: 2,
  case: selected,
  source: catalog.sources[selected.suite],
  startedAt: new Date().toISOString(),
  seconds,
  chat,
  loopCheckInterval: actLoopCheckInterval(process.env.LIGHTMAO_ACT_LOOP_CHECK_INTERVAL),
  team: gameProductionTeamForEngine('Godot').id,
  caps: {
    chat,
    decision: 3,
    vision: 6,
    audio: 0,
    audioGeneration: 0,
    image: 0,
    video: 0,
    videoPoll: 0,
  },
  counts: {
    chat: 0,
    decision: 0,
    vision: 0,
    audio: 0,
    audioGeneration: 0,
    image: 0,
    video: 0,
    videoPoll: 0,
  },
  requests: [],
  status: 'initializing',
};
let write = Promise.resolve();
const save = () =>
  (write = write
    .catch(() => {})
    .then(async () => {
      const file = join(out, 'receipt.tmp');
      await writeFile(file, JSON.stringify(receipt, null, 2) + '\n', { mode: 0o600 });
      await rename(file, join(out, 'receipt.json'));
    }));
const sha = (value) => createHash('sha256').update(value).digest('hex');
let deadline = 0,
  api,
  local,
  owner,
  project,
  session,
  run;
const relay = createReferenceGameRelay({
  state: receipt,
  save,
  allowProvider: () => deadline > 0,
  deadline: () => deadline,
  arkBase: new URL(process.env.ARK_BASE_URL || 'https://ark.cn-beijing.volces.com/api/v3'),
  arkKey: process.env.ARK_API_KEY,
});
try {
  await new Promise((done) => relay.listen(0, '127.0.0.1', done));
  api = await createApi({
    dataDir: join(out, 'api'),
    arkKey: 'host-only-public-game-benchmark-relay',
    arkBase: `http://127.0.0.1:${relay.address().port}/api/v3`,
    modelId: process.env.ARK_MODEL_ID,
    visionModelId: process.env.ARK_VISION_MODEL_ID,
  });
  await api.app.listen({ host: '127.0.0.1', port: 0 });
  local = await createLocalAgent({
    dataDir: join(out, 'agent'),
    apiUrl: api.app.listeningOrigin,
    godotPath: godot,
    actLoopCheckInterval: receipt.loopCheckInterval,
    tickMs: 60_000,
  });
  let headers = {};
  const request = async (app, method, url, payload) => {
    const response = await app.inject({
      method,
      url,
      headers,
      ...(payload === undefined ? {} : { payload }),
    });
    assert(
      response.statusCode < 300,
      `${method} ${url}: ${response.statusCode} ${response.body.slice(0, 420)}`,
    );
    return response.json();
  };
  const login = await request(api.app, 'POST', '/api/auth/register', {
    name: 'Public Game Benchmark',
    email: `game-${randomUUID()}@example.test`,
    password: randomUUID() + '-Trial1',
  });
  owner = login.user.id;
  headers = { authorization: `Bearer ${login.token}` };
  for (const id of ['workspace', 'writer', 'godot', 'playtest', 'perception'])
    await request(api.app, 'PATCH', `/api/plugins/${id}`, { installed: true, enabled: true });
  project = await request(local.app, 'POST', '/local/projects', {
    name: selected.id,
    description: selected.purpose,
    engine: 'Godot',
    expertTeamId: receipt.team,
  });
  await rm(join(project.root, 'README.md'), { force: true });
  await cp(join(prepared, 'project'), project.root, { recursive: true });
  const initial = await fingerprint(project.root);
  receipt.starterSha256 = initial.sha256;
  assert.equal(initial.sha256, preparedCase.starterSha256, 'Prepared task files changed');
  session = await request(local.app, 'POST', '/local/sessions', { projectId: project.id });
  const grant = await local.engines.prepare(owner, project.id, godot);
  const engine = await local.engines.confirm(owner, project.id, grant.grantId);
  receipt.engine = { version: engine.version, sha256: engine.sha256 };
  deadline = Date.now() + seconds * 1000;
  const input = await captureBenchmarkInputs({
    project,
    prompt,
    images,
    deadline,
    endpoint: `http://127.0.0.1:${relay.address().port}/api/v3`,
  });
  receipt.promptSha256 = sha(input.prompt);
  receipt.visualInput = input.visualInput;
  const actualStart = Date.now();
  run = await request(local.app, 'POST', `/local/sessions/${session.id}/runs`, {
    prompt: input.prompt,
    workMode: 'act',
    mode: 'ark',
  });
  assert.equal(run.expertTeamId, receipt.team);
  receipt.runId = run.id;
  receipt.status = 'running';
  await save();
  while (Date.now() < deadline) {
    run = local.store.get('run', run.id, owner);
    if (run.status !== 'running') break;
    await delay(600);
  }
  if (run.status === 'running') {
    receipt.stopCause = 'wall-time';
    await request(local.app, 'POST', `/local/runs/${run.id}/stop`, {});
    for (let j = 0; j < 30; j++) {
      run = local.store.get('run', run.id, owner);
      if (run.status !== 'running') break;
      await delay(200);
    }
  }
  assert.notEqual(run.status, 'running', 'Run did not settle; cannot freeze a changing workspace');
  receipt.elapsedMs = Date.now() - actualStart;
  receipt.status = run.status;
  receipt.error = run.error;
  receipt.stopReason = run.stopReason;
  receipt.agentFinal = run.text?.slice(-5000);
  const final = await fingerprint(project.root);
  receipt.candidateSha256 = final.sha256;
  receipt.changes = [...new Set([...Object.keys(initial.files), ...Object.keys(final.files)])]
    .sort()
    .filter((path) => initial.files[path] !== final.files[path])
    .map((path) => ({
      path,
      kind: !initial.files[path] ? 'added' : !final.files[path] ? 'deleted' : 'changed',
    }));
  const nativeJobs = local.engines
    .list(owner, project.id)
    .map(({ id }) => local.engines.get(owner, id));
  receipt.engineJobs = nativeJobs.map((job) => ({
    id: job.id,
    action: job.action,
    status: job.status,
    error: job.error,
    sourceSha256: job.snapshot?.sha256,
  }));
  receipt.playtests = local.playtests.list(owner, project.id).map((job) => ({
    id: job.id,
    status: job.status,
    inputActions: job.inputActions,
    sourceSha256: job.sourceSha256,
    error: job.error,
    assertions: job.assertions,
  }));
  await mkdir(join(out, 'captures'));
  for (const job of nativeJobs) {
    const shot = job.artifacts?.find((file) => file.path === 'native-playtest.png');
    if (!shot) continue;
    try {
      const image = await local.engines.artifact(owner, job.id, shot.id);
      await writeFile(join(out, 'captures', `${job.id}.png`), image.bytes);
    } catch (error) {
      (receipt.captureErrors ||= []).push({
        jobId: job.id,
        message: String(error.message).slice(0, 300),
      });
    }
  }
  const trace = local.store
    .list('trace-event', owner)
    .filter((e) => e.traceId === run.id)
    .sort((a, b) => a.sequence - b.sequence);
  receipt.loopCheckpoints = trace
    .filter((e) => e.kind === 'act.loop.checkpoint')
    .map((e) => {
      const stored = local.store.get('trace-payload', e.payloadRef, owner);
      assert.equal(sha(stored.text), e.payloadSha256);
      return { ...JSON.parse(stored.text), at: e.at, traceSequence: e.sequence };
    });
  receipt.trace = trace.map(
    ({ traceId, sequence, kind, name, status, at, spanId, parentSpanId }) => ({
      traceId,
      sequence,
      kind,
      name,
      status,
      at,
      spanId,
      parentSpanId,
    }),
  );
  await writeFile(join(out, 'trace.private.json'), JSON.stringify(trace, null, 2), { mode: 0o600 });
  // Snapshot only ordinary files already fingerprinted; the grader never reads
  // a changing working directory or follows a link created by the candidate.
  await mkdir(join(out, 'candidate'));
  for (const path of Object.keys(final.files)) {
    const dest = join(out, 'candidate', path);
    await mkdir(resolve(dest, '..'), { recursive: true });
    await cp(join(project.root, path), dest, { errorOnExist: true, force: false });
  }
  assert.equal((await fingerprint(join(out, 'candidate'))).sha256, final.sha256);
} catch (error) {
  receipt.status = 'harness-error';
  receipt.error = String(error.message).slice(0, 700);
  process.exitCode = 1;
} finally {
  receipt.endedAt = new Date().toISOString();
  if (api && owner)
    receipt.usage = api.store.list('usage', owner).map((u) => ({
      model: u.model,
      capability: u.capability,
      status: u.status,
      promptTokens: u.promptTokens,
      completionTokens: u.completionTokens,
      durationMs: u.durationMs,
      upstreamStatus: u.upstreamStatus,
    }));
  await local?.app.close();
  await api?.app.close();
  relay.closeAllConnections();
  await new Promise((done) => relay.close(done));
  await save();
  console.log(
    JSON.stringify({
      case: selected.id,
      status: receipt.status,
      elapsedMs: receipt.elapsedMs,
      receipt: join(out, 'receipt.json'),
      error: receipt.error,
    }),
  );
}
