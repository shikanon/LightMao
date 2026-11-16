import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createServer } from 'node:http';
import { mkdtemp, mkdir, readFile, writeFile, rm } from 'node:fs/promises';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { createHash, randomUUID } from 'node:crypto';
import { setTimeout as delay } from 'node:timers/promises';
import { Store } from '../packages/shared/store.ts';
import { encodePng } from '../packages/shared/rgba-png.ts';
import { catalog } from '../packages/shared/catalog.ts';
import type { Project } from '../packages/shared/types.ts';
import { PermissionService } from '../apps/api/permissions.ts';
import { ProjectService } from '../apps/agent/projects.ts';
import { IsolatedExecutor } from '../apps/agent/isolation.ts';
import {
  PlaytestService,
  PlaytestNotStarted,
  playtestStartFailure,
} from '../apps/agent/playtests.ts';
import { createPlaytestTools } from '../apps/agent/playtest-tools.ts';
import { playtestResourceHeader } from '../apps/agent/playtest-resources.ts';
import { capabilityLoader } from '../apps/agent/capability-loader.ts';

const sha = (bytes: string | Buffer) => createHash('sha256').update(bytes).digest('hex');
const html = (
  version = 1,
) => `<!doctype html><meta charset="utf-8"><title>Preview lifecycle v${version}</title>
<canvas width="240" height="240"></canvas><script type="application/json" data-lightmao-playtest></script>
<script>let inputs=0;const c=document.querySelector('canvas').getContext('2d');
function publish(){c.fillStyle=inputs?'#31634b':'#293c5f';c.fillRect(0,0,240,240);c.fillStyle='#ffe190';c.fillRect(20,80,inputs?170:30,30);document.querySelector('[data-lightmao-playtest]').textContent=JSON.stringify({state:{phase:inputs?'won':'menu',inputs,version:${version}},actions:inputs?[]:[{id:'advance',label:'Press space to advance',key:'SPACE',holdMs:20}]});}
addEventListener('keydown',e=>{if(e.key===' '&&!e.repeat){inputs++;publish();}});publish();</script>`;
const noAuth = async () => {};
const darwin = { skip: process.platform !== 'darwin' };

async function fixture(holdDecisions = false) {
  const root = await mkdtemp(join(tmpdir(), 'lm-preview-lifecycle-')),
    store = new Store(join(root, 'local.db')),
    projects = new ProjectService(store, root),
    executor = new IsolatedExecutor(root),
    owner: string = randomUUID();
  let decisions = 0,
    release!: () => void;
  const gate = new Promise<void>((done) => (release = done));
  const backend = createServer(async (req, res) => {
    const chunks: Buffer[] = [];
    for await (const chunk of req) chunks.push(Buffer.from(chunk));
    const input = JSON.parse(Buffer.concat(chunks).toString());
    decisions++;
    if (holdDecisions) await gate;
    if (res.destroyed) return;
    const evidence = Array.isArray(input.state) ? input.state[0].text : input.state;
    const operation = evidence.game_state?.inputs >= 1 ? 'DONE' : 'PRESS_KEY',
      answers = Object.fromEntries(
        Object.entries(input.questions).map(([id, question]: [string, any]) => {
          const keys = Object.keys(question.criteria),
            selected = id === 'operation' ? operation : keys[0];
          return [
            id,
            {
              type: 'choice',
              choice: selected,
              confidence: 1,
              probabilities: Object.fromEntries(keys.map((key) => [key, key === selected ? 1 : 0])),
            },
          ];
        }),
      );
    res
      .writeHead(200, { 'content-type': 'application/json' })
      .end(JSON.stringify({ model: 'local-unbilled-resource-fixture', answers }));
  });
  await new Promise<void>((done) => backend.listen(0, '127.0.0.1', done));
  const url = `http://127.0.0.1:${(backend.address() as { port: number }).port}`;
  let service = new PlaytestService(store, root, executor, projects, url);
  async function project(whose = owner) {
    const created = await projects.create(whose, {
      name: 'Private preview lifecycle',
      description: 'No external APIs',
      engine: 'Web',
    });
    await writeFile(join(created.root, 'index.html'), html());
    return created;
  }
  return {
    root,
    store,
    owner,
    project,
    decisions: () => decisions,
    release,
    get service() {
      return service;
    },
    preview: (p: Project, sessionId: string = randomUUID(), whose = owner, entry = 'index.html') =>
      service.createPreview(whose, p.id, entry, noAuth, undefined, { sessionId, purpose: 'agent' }),
    start: (p: Project, sessionId: string, requestId: string = randomUUID()) =>
      service.start(
        owner,
        p.id,
        sessionId,
        {
          requestId,
          entry: 'index.html',
          goal: 'Use the actual space input to reach won',
          maxSteps: 4,
          assertions: [{ field: 'inputs', op: 'eq', value: 1 }],
          viewport: { width: 240, height: 240 },
        },
        'local-fixture-token',
        noAuth,
      ),
    async restart() {
      await service.close();
      service = new PlaytestService(store, root, executor, projects, url);
    },
    async close() {
      release();
      await service.close();
      await executor.close();
      backend.closeAllConnections();
      await new Promise<void>((done) => backend.close(() => done()));
      store.close();
      await rm(root, { recursive: true, force: true });
    },
  };
}

test('a new manual preview must bind the exact requested asset without closing the old build on failure', async (t) => {
  const f = await fixture();
  t.after(f.close);
  const p = await f.project();
  await writeFile(join(p.root, 'art.json'), '{"color":"blue"}');
  const initial = await f.service.createPreview(f.owner, p.id, 'index.html', noAuth);
  const occupied = await Promise.all([f.preview(p), f.preview(p), f.preview(p)]);
  const requested = '{"color":"gold"}';
  const open = () => f.service.createPreview(
    f.owner, p.id, 'index.html', noAuth, undefined, undefined, undefined,
    {
      expectedAsset: { path: 'art.json', sha256: sha(requested) },
      replacePreviewId: initial.id,
    },
  );
  await assert.rejects(open(), { statusCode: 409 });
  assert.equal(f.service.preview(f.owner, initial.id).active, true);
  assert.equal(await (await fetch(new URL('art.json', initial.url))).text(), '{"color":"blue"}');

  await writeFile(join(p.root, 'art.json'), requested);
  const changed = await open();
  assert.notEqual(changed.sourceSha256, initial.sourceSha256);
  assert.equal(sha(await (await fetch(new URL('art.json', changed.url))).text()), sha(requested));
  assert.equal(f.service.preview(f.owner, initial.id).active, false);
  for (const other of occupied) assert.equal(f.service.preview(f.owner, other.id).active, true);
});

test('same scoped source reuses one real preview; changed source replaces only its idle server and retains old immutable bytes', async () => {
  const f = await fixture();
  try {
    const p = await f.project(),
      session = randomUUID(),
      copies = await Promise.all([
        f.preview(p, session),
        f.preview(p, session),
        f.preview(p, session),
      ]),
      first = copies[0];
    assert(copies.every((copy) => copy.id === first.id && copy.url === first.url));
    assert.equal(f.store.list('game-preview').length, 1);
    assert.equal(await (await fetch(first.url)).text(), html());
    await writeFile(join(p.root, 'index.html'), html(2));
    const second = await f.preview(p, session);
    assert.notEqual(second.id, first.id);
    assert.notEqual(second.sourceSha256, first.sourceSha256);
    assert.equal(f.service.preview(f.owner, first.id).active, false);
    assert.equal(f.service.previewResources(f.owner, p.id, session).activePreviews, 1);
    assert.equal(await (await fetch(second.url)).text(), html(2));
    assert.equal(
      await readFile(join(f.root, 'playtests', f.owner, first.id, 'project/index.html'), 'utf8'),
      html(),
    );
    await assert.rejects(fetch(first.url));
    await f.service.closePreview(f.owner, second.id, { projectId: p.id, sessionId: session });
    const reopened = await f.preview(p, session);
    assert.equal(reopened.id, second.id);
    assert.notEqual(reopened.url, second.url);
    assert.equal(reopened.sourceSha256, second.sourceSha256);
    assert.equal(f.store.list('game-preview').length, 2);
  } finally {
    await f.close();
  }
});

test('four-slot cap recovers only the same owner/project/session/entry idle preview; other owners, sessions, entries and legacy previews remain untouched', async () => {
  const f = await fixture();
  try {
    const p = await f.project(),
      session = randomUUID(),
      otherSession = randomUUID(),
      otherOwner = randomUUID(),
      foreign = await f.project(otherOwner);
    await writeFile(join(p.root, 'other.html'), html());
    const own = await f.preview(p, session),
      other = await f.preview(p, otherSession),
      foreignPreview = await f.preview(foreign, randomUUID(), otherOwner),
      otherEntry = await f.preview(p, session, f.owner, 'other.html');
    assert.equal(f.service.previewResources(f.owner, p.id, session).activePreviews, 4);
    await writeFile(join(p.root, 'index.html'), html(2));
    const replacement = await f.preview(p, session);
    assert.equal(f.service.preview(f.owner, own.id).active, false);
    for (const [owner, preview] of [
      [f.owner, other],
      [otherOwner, foreignPreview],
      [f.owner, otherEntry],
    ] as const)
      assert.equal(f.service.preview(owner, preview.id).active, true);
    assert.equal(f.service.preview(f.owner, replacement.id).active, true);
    await assert.rejects(
      f.preview(p, randomUUID()),
      (error: any) => error.code === 'PREVIEW_CAPACITY' && error.outcome === 'not_started',
    );
    await assert.rejects(
      f.service.closePreview(f.owner, other.id, { projectId: p.id, sessionId: session }),
      { code: 'PREVIEW_SCOPE_MISMATCH' },
    );
    await assert.rejects(f.service.closePreview(f.owner, foreignPreview.id), { statusCode: 404 });
    await assert.rejects(
      f.service.closePreview(f.owner, replacement.id, {
        projectId: foreign.id,
        sessionId: session,
      }),
      { code: 'PREVIEW_SCOPE_MISMATCH' },
    );
    const resources = f.service.previewResources(f.owner, p.id, session);
    assert.deepEqual(resources, {
      previewLimit: 4,
      activePreviews: 4,
      ownIdle: 2,
      ownBusy: 0,
      otherActive: 2,
      playtestLimit: 2,
      activePlaytests: 0,
    });
    assert.deepEqual(
      f.service
        .listPreviews(f.owner, p.id, session)
        .map((v) => v.id)
        .sort(),
      [replacement.id, otherEntry.id].sort(),
    );
    assert.equal(f.decisions(), 0);
    assert.equal(f.store.list('playtest').length, 0);
    await f.service.closePreview(f.owner, replacement.id);
    const legacy = await f.service.createPreview(f.owner, p.id, 'index.html', noAuth);
    await assert.rejects(f.preview(p, randomUUID()), { code: 'PREVIEW_CAPACITY' });
    assert.equal(
      f.service.preview(f.owner, legacy.id).active,
      true,
      'unscoped legacy ownership must not be inferred',
    );
  } finally {
    await f.close();
  }
});

test('model preview tools expose scoped resource receipts, never close foreign sessions, and retain not_started without creating jobs or decisions', async () => {
  const f = await fixture();
  try {
    const p = await f.project(),
      session = randomUUID();
    const previews = await Promise.all(Array.from({ length: 4 }, () => f.preview(p)));
    const tools = createPlaytestTools({
      service: f.service,
      owner: f.owner,
      project: p.id,
      session,
      run: randomUUID(),
      token: 'not-used',
      allowed: catalog.find((v) => v.id === 'playtest')!.tools,
      runs: new Set(),
      authorize: noAuth,
      authorizeGodot: noAuth,
    });
    async function call(name: string, args: any) {
      const result = await tools
        .find((tool) => tool.name === name)!
        .execute(randomUUID(), args, new AbortController().signal);
      return {
        value: JSON.parse((result.content[0] as { text: string }).text),
        details: result.details as any,
      };
    }
    const listed = await call('list_game_previews', {});
    assert.deepEqual(listed.value.previews, []);
    assert.equal(listed.value.resource.otherActive, 4);
    assert(!JSON.stringify(listed.value).includes(previews[0].id));
    const close = await call('close_game_preview', { previewId: previews[0].id });
    assert.equal(close.value.code, 'PREVIEW_SCOPE_MISMATCH');
    assert.equal(f.service.preview(f.owner, previews[0].id).active, true);
    const blocked = await call('run_browser_playtest', {
      goal: 'Actually play',
      maxSteps: 4,
      assertions: [{ field: 'inputs', op: 'eq', value: 1 }],
    });
    assert.equal(blocked.value.code, 'PREVIEW_CAPACITY');
    assert.equal(blocked.value.outcome, 'not_started');
    assert.equal(blocked.value.notStarted, true);
    assert.equal(blocked.value.jobId, undefined);
    assert.equal(blocked.details.failed, true);
    assert.equal(f.store.list('playtest').length, 0);
    assert.equal(f.decisions(), 0);
    const scoped = await f.preview(p, previews[0].sessionId!);
    const ownTools = createPlaytestTools({
      service: f.service,
      owner: f.owner,
      project: p.id,
      session: scoped.sessionId!,
      run: randomUUID(),
      token: 'unused',
      allowed: ['close_game_preview'],
      runs: new Set(),
      authorize: noAuth,
      authorizeGodot: noAuth,
    });
    const released = await ownTools[0].execute(
      'close-own',
      { previewId: scoped.id },
      new AbortController().signal,
    );
    assert.deepEqual(JSON.parse((released.content[0] as { text: string }).text), {
      closed: true,
      closedNow: true,
      previewId: scoped.id,
      evidencePreserved: true,
    });
    const again = await ownTools[0].execute(
      'close-again',
      { previewId: scoped.id },
      new AbortController().signal,
    );
    assert.deepEqual(JSON.parse((again.content[0] as { text: string }).text), {
      closed: true,
      closedNow: false,
      previewId: scoped.id,
      evidencePreserved: true,
    });
    assert.equal(
      await readFile(join(f.root, 'playtests', f.owner, scoped.id, 'project/index.html'), 'utf8'),
      html(),
    );
  } finally {
    await f.close();
  }
});

test(
  'same-stage replay uses real input on the pinned candidate build and rejects workspace drift',
  { ...darwin, timeout: 30000 },
  async (t) => {
    const f = await fixture();
    t.after(f.close);
    const p = await f.project();
    const image = (red: number) =>
      encodePng({ width: 1, height: 1, data: Uint8Array.of(red, 30, 50, 255) });
    await writeFile(join(p.root, 'hero.png'), image(20));
    await writeFile(join(p.root, 'index.html'), html().replace('!e.repeat', 'e.isTrusted&&!e.repeat') +
      '<img src="hero.png" style="position:absolute;top:12px;left:12px;width:48px;height:48px">');
    const reached = { field: 'inputs', op: 'eq' as const, value: 1 };
    const first = await f.service.start(f.owner, p.id, randomUUID(), {
      requestId: randomUUID(),
      goal: 'Advance once through real keyboard input',
      assertions: [reached],
      stopWhen: { all: [reached] },
      actionRules: [{ when: [{ ...reached, value: 0 }], actionId: 'game:advance' }],
      viewport: { width: 240, height: 240 },
      audioSampleSeconds: 0,
    }, 'local-fixture', noAuth);
    const baseline = await f.service.wait(f.owner, first.id);
    assert.equal(baseline.status, 'passed', baseline.error);
    assert.equal(f.service.browserVersions(f.owner, p.id)[0].replayPlaytestId, baseline.id);

    const candidate = image(220);
    await writeFile(join(p.root, 'hero.png'), candidate);
    const expectedAsset = { path: 'hero.png', sha256: sha(candidate) };
    const preview = await f.service.createPreview(
      f.owner, p.id, 'index.html', noAuth, undefined, undefined, undefined, { expectedAsset },
    );
    const replay = (requestId: string, previewId = preview.id) =>
      f.service.replayBrowserVersion(f.owner, p.id, baseline.id, previewId, requestId, 'local-fixture', noAuth);
    const requestId = randomUUID();
    const { job } = await replay(requestId);
    const final = await f.service.wait(f.owner, job.id);
    assert.equal(final.status, 'passed', final.error);
    assert.equal(final.inputActions, 1);
    assert.equal(final.sourceSha256, preview.sourceSha256);
    assert.deepEqual(final.replay, {
      baselinePlaytestId: baseline.id,
      baselineSourceSha256: baseline.sourceSha256,
      change: 'asset-only',
      expectedAsset,
    });
    assert(final.resourceLoads?.entries.some(
      (entry) => entry.path === expectedAsset.path && entry.sha256 === expectedAsset.sha256,
    ));
    const [before, after] = await Promise.all([
      f.service.stageCapture(f.owner, baseline.id),
      f.service.stageCapture(f.owner, final.id),
    ]);
    assert.notEqual(sha(before.bytes), sha(after.bytes));
    await writeFile(join(p.root, 'hero.png'), image(127));
    await assert.rejects(replay(randomUUID()), { code: 'PREVIEW_SOURCE_CHANGED' });
    assert.equal((await replay(requestId)).job.id, final.id, 'retry returns the recorded job');
    assert.equal(f.service.list(f.owner, p.id).length, 2);
    assert.equal(f.service.preview(f.owner, preview.id).active, true);
    assert.equal(f.decisions(), 0);
  },
);

test(
  'real Electron repeated playtests reuse the immutable source, release automatic servers, preserve old screenshot/log evidence and survive service restart',
  { ...darwin, timeout: 30000 },
  async () => {
    const f = await fixture();
    try {
      const p = await f.project(),
        session = randomUUID();
      const completed = [];
      for (let index = 0; index < 3; index++) {
        const started = await f.start(p, session),
          final = await f.service.wait(f.owner, started.id);
        assert.equal(final.status, 'passed', final.error);
        assert.equal(final.inputActions, 1);
        assert.equal(final.lastObservedState!.inputs, 1);
        assert.equal(f.service.preview(f.owner, final.previewId).active, false);
        completed.push(final);
      }
      assert.equal(new Set(completed.map((job) => job.previewId)).size, 1);
      assert.equal(new Set(completed.map((job) => job.sourceSha256)).size, 1);
      assert.equal(f.store.list('game-preview').length, 1);
      const old = completed[0],
        screenshot = await f.service.screenshot(f.owner, old.id),
        log = await readFile(join(f.root, 'playtests', f.owner, old.id, 'trace.json'));
      assert.equal((await f.start(p, session, old.requestId)).id, old.id);
      await assert.rejects(f.start(p, randomUUID(), old.requestId), {
        code: 'PLAYTEST_SCOPE_MISMATCH',
      });
      assert.equal(sha(screenshot), old.screenshotSha256);
      await f.service.verifyVersion(f.owner, old.id, p.root);
      await writeFile(join(p.root, 'index.html'), html(2));
      const newStarted = await f.start(p, session),
        updated = await f.service.wait(f.owner, newStarted.id);
      assert.equal(updated.status, 'passed', updated.error);
      assert.notEqual(updated.previewId, old.previewId);
      assert.notEqual(updated.sourceSha256, old.sourceSha256);
      await assert.rejects(f.service.verifyVersion(f.owner, old.id, p.root), /资源在试玩后变化/);
      assert.equal(sha(await f.service.screenshot(f.owner, old.id)), sha(screenshot));
      assert.equal(
        sha(await readFile(join(f.root, 'playtests', f.owner, old.id, 'trace.json'))),
        sha(log),
      );
      assert.equal(
        await readFile(
          join(f.root, 'playtests', f.owner, old.previewId, 'project/index.html'),
          'utf8',
        ),
        html(),
      );
      await f.restart();
      const afterRestart = await f.start(p, session),
        final = await f.service.wait(f.owner, afterRestart.id);
      assert.equal(final.status, 'passed', final.error);
      assert.equal(final.previewId, updated.previewId);
      assert.equal(f.store.list('game-preview').length, 2);
      assert.equal(
        f.decisions(),
        10,
        'five actual single-input runs, two local decisions each; no unknown replay',
      );
      if (process.env.LIGHTMAO_PREVIEW_QA_DIR) {
        const directory = process.env.LIGHTMAO_PREVIEW_QA_DIR;
        await mkdir(directory, { recursive: true });
        await writeFile(join(directory, 'actual-electron-playtest.png'), screenshot);
        await writeFile(
          join(directory, 'actual-playtest-receipt.json'),
          JSON.stringify(
            {
              fixture: 'private real Electron + local unbilled System One protocol responder',
              assessment:
                'resource lifecycle and actual input correctness only; not creative/game acceptance',
              modelRequests: f.decisions(),
              previewSnapshots: f.store.list('game-preview').length,
              sameSourceJobs: completed,
              changedSourceJob: updated,
              restartedServiceJob: final,
              retainedScreenshotSha256: sha(screenshot),
              retainedTraceSha256: sha(log),
              oldSourceStillReadable: true,
              oldSourceCurrentVersionRejected: true,
            },
            null,
            2,
          ),
        );
      }
    } finally {
      await f.close();
    }
  },
);

test(
  'native resource evidence binds the served bytes to the playtest and excludes another viewer of the same preview',
  { ...darwin, timeout: 25000 },
  async () => {
    const f = await fixture(true);
    try {
      const p = await f.project(),
        session = randomUUID(),
        run = randomUUID();
      const svg =
        '<svg xmlns="http://www.w3.org/2000/svg" width="16" height="16"><rect width="16" height="16" fill="#f90"/></svg>';
      for (const file of ['loaded.svg', 'fetched.svg', 'unused.svg'])
        await writeFile(join(p.root, file), svg);
      await writeFile(
        join(p.root, 'index.html'),
        html() +
          '<img src="loaded.svg?fixture=page-query-sentinel"><script>fetch("fetched.svg",{headers:{"X-LightMao-Playtest-Resource-Scope":"spoof-from-page"}}).catch(()=>{});</script>',
      );
      const preview = await f.preview(p, session);
      const request = {
        requestId: randomUUID(),
        goal: 'Use real input once',
        maxSteps: 3,
        assertions: [{ field: 'inputs', op: 'eq', value: 1 }],
        audioSampleSeconds: 0,
      };
      const started = await f.service.start(
        f.owner,
        p.id,
        session,
        request,
        'local-fixture',
        noAuth,
        run,
      );
      const deadline = Date.now() + 5000;
      while (!f.decisions() && Date.now() < deadline) await delay(20);
      assert.equal(f.decisions(), 1);
      const outsider = await fetch(new URL('unused.svg?fixture=viewer-sentinel', preview.url), {
        headers: { [playtestResourceHeader]: 'f'.repeat(48) },
      });
      assert.equal(outsider.status, 200);
      assert.equal(await outsider.text(), svg);
      f.release();
      const final = await f.service.wait(f.owner, started.id);
      assert.equal(final.status, 'passed', final.error);
      const loads = final.resourceLoads!;
      assert.equal(loads.sourceSha256, final.sourceSha256);
      assert.equal(loads.coverage, 'observed');
      assert(loads.entries.some((row) => row.path === 'index.html' && row.httpStatus === 200));
      for (const path of ['loaded.svg', 'fetched.svg'])
        assert.deepEqual(
          loads.entries.find((row) => row.path === path),
          {
            path,
            httpStatus: 200,
            requests: 1,
            sha256: sha(svg),
            bytes: Buffer.byteLength(svg),
          },
        );
      assert.deepEqual(loads.mediaWithoutObservedRequest, { count: 1, examples: ['unused.svg'] });
      assert.equal(
        loads.entries.some((row) => row.path === 'unused.svg'),
        false,
      );
      assert(!/sentinel|spoof-from-page/.test(JSON.stringify(loads)));
      await f.restart();
      const log = createPlaytestTools({
        service: f.service,
        owner: f.owner,
        project: p.id,
        session,
        run,
        token: 'unused',
        allowed: ['read_playtest_log'],
        runs: new Set([run]),
        authorize: noAuth,
        authorizeGodot: noAuth,
      })[0];
      const tool = await log.execute('resource', {
        jobId: final.id,
        view: 'resources',
        assetPath: 'unused.svg',
      });
      const evidence = JSON.parse((tool.content[0] as { text: string }).text);
      assert.equal(evidence.snapshotFile.sha256, sha(svg));
      assert.deepEqual(evidence.responses, []);
      assert.equal(evidence.sourceSha256, final.sourceSha256);
      assert.throws(() => f.service.resourceEvidence(f.owner, final.id, '../unused.svg'));

      const bad = await f.project();
      await writeFile(
        join(bad.root, 'index.html'),
        html() + '<img src="wrong.svg?fixture=error-query-sentinel">',
      );
      const failed = await f.start(bad, randomUUID());
      const result = await f.service.wait(f.owner, failed.id);
      assert.deepEqual(
        result.resourceLoads?.entries.find((row) => row.path === 'wrong.svg'),
        {
          path: 'wrong.svg',
          httpStatus: 404,
          requests: 1,
        },
      );
      assert(!JSON.stringify(result.resourceLoads).includes('error-query-sentinel'));
    } finally {
      await f.close();
    }
  },
);

test('cancelling snapshot preparation creates no job, performs no decisions and leaves existing idle previews available', async () => {
  const f = await fixture();
  try {
    const p = await f.project(),
      session = randomUUID(),
      old = await f.preview(p, session);
    await writeFile(join(p.root, 'index.html'), html(2));
    let authorizationCalls = 0,
      enter!: () => void,
      release!: () => void;
    const entered = new Promise<void>((done) => (enter = done)),
      gate = new Promise<void>((done) => (release = done)),
      controller = new AbortController();
    const preparing = f.service.start(
      f.owner,
      p.id,
      session,
      {
        requestId: randomUUID(),
        goal: 'Cancelled before any game run',
        assertions: [{ field: 'inputs', op: 'eq', value: 1 }],
      },
      'local-unused',
      async () => {
        if (++authorizationCalls === 2) {
          enter();
          await gate;
        }
      },
      undefined,
      controller.signal,
    );
    await entered;
    controller.abort();
    release();
    await assert.rejects(preparing, { name: 'AbortError' });
    assert.equal(f.store.list('playtest').length, 0);
    assert.equal(f.decisions(), 0);
    assert.equal(f.service.preview(f.owner, old.id).active, true);
    assert.equal(f.service.previewResources(f.owner, p.id, session).activePreviews, 1);
  } finally {
    await f.close();
  }
});

test(
  'concurrent real browser starts reserve at most two playtests; busy previews cannot be closed, expired, or reclaimed by a source change',
  { ...darwin, timeout: 20000 },
  async () => {
    const f = await fixture(true);
    try {
      const projects = await Promise.all([f.project(), f.project(), f.project()]),
        sessions = projects.map(() => randomUUID());
      const starts = await Promise.allSettled(
          projects.map((p, index) => f.start(p, sessions[index])),
        ),
        accepted = starts.flatMap((result, index) =>
          result.status === 'fulfilled'
            ? [{ job: result.value, project: projects[index], session: sessions[index] }]
            : [],
        ),
        refused = starts.filter(
          (result) => result.status === 'rejected',
        ) as PromiseRejectedResult[];
      assert.equal(accepted.length, 2);
      assert.equal(refused.length, 1);
      assert.equal(refused[0].reason.code, 'PLAYTEST_BUSY');
      assert.equal(f.store.list('playtest').length, 2);
      assert.equal(
        f.service.previewResources(f.owner, projects[0].id, sessions[0]).activePlaytests,
        2,
      );
      const busy = accepted[0];
      await assert.rejects(
        f.service.closePreview(f.owner, busy.job.previewId, {
          projectId: busy.project.id,
          sessionId: busy.session,
        }),
        { code: 'PREVIEW_IN_USE' },
      );
      await (f.service as any).expirePreview(f.owner, busy.job.previewId);
      assert.equal(
        f.service.preview(f.owner, busy.job.previewId).active,
        true,
        'TTL handler defers actual busy previews',
      );
      const foreign = await f.preview(projects[2]),
        foreign2 = await f.preview(projects[2]);
      await writeFile(join(busy.project.root, 'index.html'), html(2));
      await assert.rejects(f.preview(busy.project, busy.session), { code: 'PREVIEW_CAPACITY' });
      assert.equal(f.service.preview(f.owner, busy.job.previewId).active, true);
      assert.equal(f.service.preview(f.owner, foreign.id).active, true);
      assert.equal(f.service.preview(f.owner, foreign2.id).active, true);
      const deadline = Date.now() + 7000;
      while (f.decisions() < 2 && Date.now() < deadline) await delay(20);
      assert.equal(f.decisions(), 2);
      f.release();
      const final = await Promise.all(accepted.map(({ job }) => f.service.wait(f.owner, job.id)));
      assert(
        final.every((job) => job.status === 'passed'),
        JSON.stringify(final.map((job) => job.error)),
      );
      assert.equal(f.decisions(), 4);
      assert.equal(
        f.service.previewResources(f.owner, projects[0].id, sessions[0]).activePreviews,
        2,
      );
    } finally {
      await f.close();
    }
  },
);

test('new preview management declarations respect saved custom/disabled selections, Plan filtering and current capability authorization', async () => {
  const f = await fixture();
  try {
    const permissions = new PermissionService(
        f.store,
        () => true,
        () => {},
      ),
      before = permissions.patchPlugin(f.owner, 'playtest', { installed: true, enabled: false });
    assert.equal(before.enabled, false);
    assert.equal(permissions.info(f.owner).mode, 'custom');
    const saved = f.store
      .list<any>('plugin', f.owner)
      .find((plugin) => plugin.catalogId === 'playtest');
    f.store.put('plugin', f.owner, { ...saved, tools: ['start_game_preview'] });
    const current = permissions.plugins(f.owner).find((plugin) => plugin.id === 'playtest')!;
    assert.equal(current.enabled, false);
    assert(
      current.tools.includes('list_game_previews') && current.tools.includes('close_game_preview'),
    );
    const p = await f.project(),
      tools = createPlaytestTools({
        service: f.service,
        owner: f.owner,
        project: p.id,
        session: randomUUID(),
        run: randomUUID(),
        token: 'unused',
        allowed: current.tools,
        runs: new Set(),
        authorize: noAuth,
        authorizeGodot: noAuth,
      });
    for (const name of ['list_game_previews', 'close_game_preview']) {
      assert(
        capabilityLoader(tools, '复验游戏', false)
          .select()
          .some((tool) => tool.name === name),
      );
      assert(
        !capabilityLoader(tools, '复验游戏', true)
          .select()
          .some((tool) => tool.name === name),
      );
      assert(
        !capabilityLoader([], '复验游戏', false, undefined, { loadedGroups: ['game'] })
          .select()
          .some((tool) => tool.name === name),
      );
    }
    const code = playtestStartFailure(new PlaytestNotStarted('PLAYTEST_BUSY', 'busy'));
    assert.equal((code as any).notStarted, true);
  } finally {
    await f.close();
  }
});
