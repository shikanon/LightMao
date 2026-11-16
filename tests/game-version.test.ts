import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createHash, randomUUID } from 'node:crypto';
import {
  cp,
  link,
  mkdir,
  mkdtemp,
  readdir,
  readFile,
  realpath,
  rename,
  rm,
  symlink,
  writeFile,
} from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { unzipSync } from 'fflate';
import { Store } from '../packages/shared/store.ts';
import type { GamePreview, PlaytestJob, Project } from '../packages/shared/types.ts';
import { ProjectService } from '../apps/agent/projects.ts';
import { PlaytestService, type GameVersionSource } from '../apps/agent/playtests.ts';
import { snapshotEngineProject, type EngineSnapshot } from '../apps/agent/engine-snapshot.ts';
import type { IsolatedExecutor } from '../apps/agent/isolation.ts';
import { createGameVersionTools } from '../apps/agent/game-version-tools.ts';

const digest = (bytes: Buffer | string) => createHash('sha256').update(bytes).digest('hex');
type PrivatePreview = GamePreview & {
  ownerId: string;
  folder: string;
  snapshot: EngineSnapshot;
};

async function fixture() {
  const temp = await mkdtemp(join(tmpdir(), 'lightmao-game-version-'));
  const dataDir = await realpath(temp);
  const owner = randomUUID();
  const store = new Store(join(dataDir, 'local.sqlite'));
  const projects = new ProjectService(store, dataDir);
  let project = await projects.create(owner, {
    name: 'historical source fixture',
    description: 'private disposable read-only evidence',
    engine: 'browser',
  });
  project = store.put<Project>('project', owner, { ...project, access: 'read' });
  const text = '\ufeff// exact historical UTF-8 源码\nconst hero = "角色🐉";\n'.repeat(155);
  const binary = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0, 0xff, 0, 0x7f]);
  await mkdir(join(project.root, 'src'));
  await mkdir(join(project.root, 'assets'));
  await writeFile(join(project.root, 'index.html'), '<!doctype html><canvas></canvas>');
  await writeFile(join(project.root, 'src/game.js'), text);
  await writeFile(join(project.root, 'assets/hero.png'), binary);
  // fingerprint_project does not copy or write scratch; production always supplies TMPDIR.
  const oldTmp = process.env.TMPDIR;
  process.env.TMPDIR ||= tmpdir();
  const snapshot = await snapshotEngineProject(project.root, false, false);
  if (oldTmp === undefined) delete process.env.TMPDIR;
  else process.env.TMPDIR = oldTmp;
  const calls: { root: string; writable: boolean; operation: string }[] = [];
  let fingerprintError = false;
  let afterFingerprint: (() => void) | undefined;
  const executor = {
    file: async (root: string, writable: boolean, operation: string) => {
      calls.push({ root, writable, operation });
      assert.equal(writable, false);
      assert.equal(operation, 'fingerprint_project');
      if (fingerprintError) throw Error('fixture current-source unavailable');
      const saved = process.env.TMPDIR;
      process.env.TMPDIR ||= tmpdir();
      try {
        const value = await snapshotEngineProject(root, false, false);
        afterFingerprint?.();
        return value;
      } finally {
        if (saved === undefined) delete process.env.TMPDIR;
        else process.env.TMPDIR = saved;
      }
    },
  } as unknown as IsolatedExecutor;
  const service = new PlaytestService(
    store,
    dataDir,
    executor,
    projects,
    'http://unreachable.invalid',
  );
  const previewId = randomUUID();
  const session = randomUUID();
  const run = randomUUID();
  const id = randomUUID();
  const folder = join(dataDir, 'playtests', owner, previewId);
  await mkdir(folder, { recursive: true });
  await cp(project.root, join(folder, 'project'), { recursive: true });
  const preview: PrivatePreview = {
    id: previewId,
    ownerId: owner,
    projectId: project.id,
    sessionId: session,
    runId: run,
    entry: 'index.html',
    url: 'http://127.0.0.1:1/expired-fixture',
    sourceSha256: snapshot.sha256,
    expiresAt: '2025-01-01T00:00:00.000Z',
    active: false,
    folder,
    snapshot,
  };
  const job: PlaytestJob = {
    id,
    projectId: project.id,
    sessionId: session,
    runId: run,
    requestId: randomUUID(),
    status: 'passed',
    goal: 'historical fixture only',
    startedAt: '2025-01-01T00:00:00.000Z',
    endedAt: '2025-01-01T00:00:01.000Z',
    previewId,
    sourceSha256: snapshot.sha256,
    steps: 3,
    inputActions: 1,
    requestIds: [],
    assertions: [{ field: 'phase', op: 'eq', value: 'won', passed: true, observed: 'won' }],
  };
  store.put('game-preview', owner, preview);
  store.put('playtest', owner, job);
  const scope = { projectId: project.id, sessionId: session, eligibleRunIds: new Set<string>() };
  const records = () => store.db.prepare('SELECT * FROM records ORDER BY rowid').all();
  return {
    dataDir,
    owner,
    project,
    store,
    projects,
    service,
    job,
    preview,
    snapshot,
    scope,
    text,
    binary,
    calls,
    records,
    currentUnavailable: () => (fingerprintError = true),
    afterFingerprint: (callback: () => void) => (afterFingerprint = callback),
    read: (input: { path?: string; offset?: number; limit?: number } = {}) =>
      service.readHistoricalSource(owner, job.id, scope, input),
    close: async () => {
      await service.close();
      store.close();
      await rm(dataDir, { recursive: true, force: true });
    },
  };
}

test('replays the verified archive and copies its code and art into a new project', async (t) => {
  const f = await fixture();
  t.after(f.close);
  const verified = { ...f.job, rendering: 'browser-window' as const };
  f.store.put('playtest', f.owner, verified);
  f.store.put('playtest', f.owner, { ...verified, id: randomUUID(), inputActions: 0 });
  const current = 'let newEdit = true;';
  await writeFile(join(f.project.root, 'src/game.js'), current);
  assert.deepEqual(
    f.service.browserVersions(f.owner, f.project.id).map((v) => v.playtestId),
    [f.job.id],
  );
  const replay = await f.service.createPreview(
    f.owner,
    f.project.id,
    'ignored.html',
    async () => {},
    undefined,
    undefined,
    undefined,
    { playtestId: f.job.id },
  );
  assert.notEqual(replay.id, f.preview.id);
  assert.equal(replay.historicalPlaytestId, f.job.id);
  assert.equal(replay.sourceSha256, f.snapshot.sha256);
  assert.equal(replay.entry, 'index.html');
  assert.equal(
    digest(Buffer.from(await (await fetch(new URL('src/game.js', replay.url))).arrayBuffer())),
    digest(f.text),
  );
  assert.deepEqual(
    Buffer.from(await (await fetch(new URL('assets/hero.png', replay.url))).arrayBuffer()),
    f.binary,
  );
  await f.service.closePreview(f.owner, replay.id);
  assert.equal((await f.read({ path: 'src/game.js' })).status, 'available');

  const copy = await f.service.copyBrowserVersion(f.owner, f.project.id, f.job.id);
  assert.notEqual(copy.id, f.project.id);
  assert.notEqual(copy.root, f.project.root);
  assert.equal(copy.access, 'write');
  assert.deepEqual(copy.restoredFrom, {
    projectId: f.project.id,
    playtestId: f.job.id,
    sourceSha256: f.snapshot.sha256,
    entry: 'index.html',
  });
  for (const file of f.snapshot.files)
    assert.equal(digest(await readFile(join(copy.root, file.path))), file.sha256);
  assert.equal(await readFile(join(f.project.root, 'src/game.js'), 'utf8'), current);
  await assert.rejects(f.service.copyBrowserVersion(f.owner, copy.id, f.job.id), {
    statusCode: 404,
  });
  await assert.rejects(f.service.copyBrowserVersion(randomUUID(), f.project.id, f.job.id), {
    statusCode: 404,
  });
});

test('a corrupt archived asset prevents publishing a partial restored project', async (t) => {
  const f = await fixture();
  t.after(f.close);
  f.store.put('playtest', f.owner, { ...f.job, rendering: 'browser-window' });
  const roots = join(f.dataDir, 'workspaces', f.owner);
  const before = await readdir(roots);
  await writeFile(join(f.preview.folder, 'project/src/game.js'), 'corrupted snapshot');
  await assert.rejects(f.service.copyBrowserVersion(f.owner, f.project.id, f.job.id), {
    statusCode: 409,
  });
  assert.deepEqual(await readdir(roots), before);
  assert.deepEqual(
    f.projects.list(f.owner).map((p) => p.id),
    [f.project.id],
  );
});

test('the game shelf and ZIP use the verified snapshot after the working files change', async (t) => {
  const f = await fixture();
  t.after(f.close);
  const verified = { ...f.job, rendering: 'browser-window' as const };
  f.store.put('playtest', f.owner, verified);
  f.store.put('playtest', f.owner, {
    ...verified,
    id: randomUUID(),
    status: 'failed',
    endedAt: '2025-01-01T00:02:00.000Z',
  });
  await writeFile(join(f.project.root, 'src/game.js'), 'later unverified version');
  const [card, duplicate] = f.service.recentBrowserGames(f.owner);
  assert.equal(duplicate, undefined);
  assert.equal(card.playtestId, f.job.id);
  assert.equal(card.sourceSha256, f.snapshot.sha256);
  assert.equal(card.name, f.project.name);
  assert.deepEqual(f.service.recentBrowserGames(randomUUID()), []);
  const authorize = async () => {};
  const signal = new AbortController().signal;
  await assert.rejects(
    f.service.exportBrowserVersion(
      randomUUID(),
      card.projectId,
      card.playtestId,
      authorize,
      signal,
    ),
    { statusCode: 404 },
  );
  const build = await f.service.exportBrowserVersion(
    f.owner,
    card.projectId,
    card.playtestId,
    authorize,
    signal,
  );
  const chunks: Buffer[] = [];
  for await (const chunk of build.stream) chunks.push(chunk);
  const zip = Buffer.concat(chunks);
  assert.equal(zip.length, build.bytes);
  assert.equal(build.name, `lightmao-${card.sourceSha256.slice(0, 12)}.zip`);
  const files = unzipSync(zip);
  assert.deepEqual(Object.keys(files).sort(), ['assets/hero.png', 'index.html', 'src/game.js']);
  for (const [path, bytes] of Object.entries(files))
    assert.equal(
      digest(Buffer.from(bytes)),
      f.snapshot.files.find((file) => file.path === path)?.sha256,
    );
});

test('ZIP export fails before streaming if an archived browser file changed', async (t) => {
  const f = await fixture();
  t.after(f.close);
  f.store.put('playtest', f.owner, { ...f.job, rendering: 'browser-window' });
  const exportBuild = () =>
    f.service.exportBrowserVersion(
      f.owner,
      f.project.id,
      f.job.id,
      async () => {},
      new AbortController().signal,
    );
  const path = join(f.preview.folder, 'project/src/game.js');
  await writeFile(path, 'corrupted snapshot');
  await assert.rejects(exportBuild(), { statusCode: 409, message: /校验失败/ });
  await writeFile(path, f.text);
  const healthy = await exportBuild();
  await assert.doesNotReject(async () => {
    for await (const _ of healthy.stream) {
      /* drain */
    }
  });
});

test('historical manifest is bounded metadata; exact UTF-8 pages retain byte SHA and read-only grants', async () => {
  const f = await fixture();
  try {
    const originalRows = f.records();
    const originalCurrent = await readFile(join(f.project.root, 'src/game.js'));
    const originalSnapshot = await readFile(join(f.preview.folder, 'project/src/game.js'));
    let manifest = '';
    let offset: number | null = 0;
    do {
      const page = await f.read({ offset, limit: 113 });
      assert.equal(page.status, 'available');
      assert.equal(page.mode, 'manifest');
      assert.equal(page.verification, 'manifest-and-directory');
      assert.equal(page.fileCount, f.snapshot.files.length);
      assert.equal(page.sourceSha256, f.snapshot.sha256);
      assert.equal(page.sourceRelation, 'matches_current');
      assert.equal(page.currentSourceSha256, f.snapshot.sha256);
      assert.equal(page.referenceOnly, true);
      assert.equal(page.acceptance, false);
      assert.equal(page.text!.length <= 113, true);
      assert.equal('passed' in page, false);
      assert.equal('url' in page, false);
      assert.equal(JSON.stringify(page).includes(f.dataDir), false);
      manifest += page.text;
      offset = page.nextOffset!;
    } while (offset !== null);
    assert.deepEqual(JSON.parse(manifest), {
      files: f.snapshot.files,
      totalBytes: f.snapshot.totalBytes,
    });
    let actual = '';
    offset = 0;
    do {
      const page = await f.read({ path: 'src/game.js', offset, limit: 337 });
      assert.equal(page.verification, 'file-bytes');
      assert.equal(page.mode, 'text');
      assert.equal(page.offsetEncoding, 'utf16-code-units');
      assert.equal(page.file!.sha256, digest(Buffer.from(f.text)));
      assert.equal(page.file!.bytes, Buffer.byteLength(f.text));
      assert.equal(page.totalChars, f.text.length);
      assert.equal(page.text!.length <= 337, true);
      actual += page.text;
      offset = page.nextOffset!;
    } while (offset !== null);
    assert.equal(actual, f.text);
    assert.equal((await f.read({ path: 'src/game.js', offset: f.text.length })).text, '');
    assert.deepEqual(f.records(), originalRows);
    assert.deepEqual(await readFile(join(f.project.root, 'src/game.js')), originalCurrent);
    assert.deepEqual(
      await readFile(join(f.preview.folder, 'project/src/game.js')),
      originalSnapshot,
    );
    assert.equal(f.projects.get(f.project.id, f.owner).access, 'read');
    assert.ok(f.calls.length > 1);
  } finally {
    await f.close();
  }
});

test('binary is verified metadata only; changed source and failed current fingerprint never claim current pass', async () => {
  const f = await fixture();
  try {
    await writeFile(join(f.project.root, 'src/game.js'), f.text + '\n// new current source');
    const file = await f.read({ path: 'assets/hero.png' });
    assert.equal(file.mode, 'binary');
    assert.equal(file.verification, 'file-bytes');
    assert.equal(file.file!.sha256, digest(f.binary));
    assert.equal(file.file!.bytes, f.binary.length);
    assert.equal(file.text, undefined);
    assert.equal(JSON.stringify(file).includes('base64'), false);
    assert.equal(file.sourceRelation, 'different_source');
    assert.notEqual(file.currentSourceSha256, f.snapshot.sha256);
    assert.equal(file.acceptance, false);
    f.currentUnavailable();
    const page = await f.read({ path: 'src/game.js', limit: 20 });
    assert.equal(page.status, 'available');
    assert.equal(page.sourceRelation, 'current_unknown');
    assert.equal(page.currentSourceSha256, undefined);
    assert.equal(page.file!.sha256, digest(f.text));
  } finally {
    await f.close();
  }
});

test('owned scope follows Perception: same project and same session OR an explicitly inherited eligible run', async () => {
  const f = await fixture();
  try {
    const before = f.records();
    for (const [owner, scope] of [
      [randomUUID(), f.scope],
      [f.owner, { ...f.scope, projectId: randomUUID() }],
      [f.owner, { ...f.scope, sessionId: randomUUID() }],
      [f.owner, { ...f.scope, sessionId: randomUUID(), eligibleRunIds: new Set([randomUUID()]) }],
    ] as const) {
      await assert.rejects(
        f.service.readHistoricalSource(owner, f.job.id, scope, { path: 'src/game.js' }),
        (error: { statusCode?: number }) => error.statusCode === 404,
      );
    }
    const fork = await f.service.readHistoricalSource(
      f.owner,
      f.job.id,
      { ...f.scope, sessionId: randomUUID(), eligibleRunIds: new Set([f.job.runId!]) },
      { path: 'src/game.js', limit: 41 },
    );
    assert.equal(fork.status, 'available');
    assert.equal(fork.sessionId, f.job.sessionId);
    assert.equal(fork.text, f.text.slice(0, 41));
    assert.deepEqual(f.records(), before);
  } finally {
    await f.close();
  }
});

test('revoked, archived, replaced and unbound legacy project grants cannot read or self-migrate', async () => {
  const f = await fixture();
  try {
    for (const changed of [
      { ...f.project, access: 'revoked' as const },
      { ...f.project, status: 'archived' as const },
      { ...f.project, rootIdentity: undefined },
      { ...f.project, rootIdentity: { dev: 'wrong', ino: 'wrong' } },
    ]) {
      f.store.put('project', f.owner, changed);
      const before = f.records();
      await assert.rejects(f.read({ path: 'src/game.js' }));
      assert.deepEqual(f.records(), before);
    }
    f.store.put('project', f.owner, f.project);
    f.afterFingerprint(() =>
      f.store.put('project', f.owner, { ...f.project, access: 'revoked' as const }),
    );
    await assert.rejects(f.read({ path: 'src/game.js' }), /断开/);
  } finally {
    await f.close();
  }
});

test('a project root switch during the current-source fingerprint cannot produce a false current-source binding', async () => {
  const f = await fixture();
  try {
    const alternate = join(f.dataDir, 'alternate-authorized-root');
    await cp(f.project.root, alternate, { recursive: true });
    const identity = await f.projects.identity(alternate);
    f.afterFingerprint(() =>
      f.store.put('project', f.owner, { ...f.project, ...identity, revision: 2 }),
    );
    await assert.rejects(f.read({ path: 'src/game.js' }), /替换或移动/);
  } finally {
    await f.close();
  }
});

test('page and path arguments are strict, bounded and cannot guess roots or private names', async () => {
  const f = await fixture();
  try {
    for (const input of [
      { path: '/etc/passwd' },
      { path: '../src/game.js' },
      { path: 'src/../game.js' },
      { path: 'src//game.js' },
      { path: 'C:/src/game.js' },
      { path: 'src\\game.js' },
      { path: '.env' },
      { path: 'src/secrets.json' },
      { path: 'src/password.txt' },
      { path: 'credentials/secret' },
      { path: 'src/\0game.js' },
      { path: '' },
      { offset: -1 },
      { offset: 1.1 },
      { offset: Number.MAX_SAFE_INTEGER + 1 },
      { limit: 0 },
      { limit: 4001 },
      { limit: 2.5 },
      { path: 'src/game.js', offset: f.text.length + 1 },
    ])
      await assert.rejects(f.read(input));
    const unknown = await f.read({ path: 'src/not-in-manifest.js' });
    assert.equal(unknown.status, 'unavailable');
    assert.equal(unknown.reason, 'PATH_NOT_IN_SNAPSHOT_MANIFEST');
    assert.equal(unknown.text, undefined);
  } finally {
    await f.close();
  }
});

for (const failure of [
  'missing-preview',
  'wrong-owner-inline',
  'wrong-project',
  'wrong-session',
  'forged-folder',
  'wrong-preview-source',
  'missing-snapshot',
  'wrong-manifest-sha',
  'wrong-total-bytes',
  'unknown-file-field',
  'duplicate-path',
  'unsafe-manifest-path',
  'missing-root',
  'missing-file',
  'changed-file',
  'file-symlink',
  'directory-symlink',
  'preview-symlink',
  'file-hardlink',
] as const)
  test(`historical source remains unavailable for ${failure}, with no path leak or writes`, async () => {
    const f = await fixture();
    try {
      const target = join(f.preview.folder, 'project/src/game.js');
      let preview = structuredClone(f.preview);
      switch (failure) {
        case 'missing-preview':
          f.store.remove('game-preview', f.preview.id, f.owner);
          break;
        case 'wrong-owner-inline':
          preview.ownerId = randomUUID();
          break;
        case 'wrong-project':
          preview.projectId = randomUUID();
          break;
        case 'wrong-session':
          preview.sessionId = randomUUID();
          break;
        case 'forged-folder':
          preview.folder = f.project.root;
          break;
        case 'wrong-preview-source':
          preview.sourceSha256 = 'a'.repeat(64);
          break;
        case 'missing-snapshot':
          Reflect.deleteProperty(preview, 'snapshot');
          break;
        case 'wrong-manifest-sha':
          preview.snapshot.sha256 = 'a'.repeat(64);
          break;
        case 'wrong-total-bytes':
          preview.snapshot.totalBytes++;
          break;
        case 'unknown-file-field':
          Object.assign(preview.snapshot.files[0], { url: 'file:///etc/passwd' });
          break;
        case 'duplicate-path':
          preview.snapshot.files.push(preview.snapshot.files[0]);
          preview.snapshot.sha256 = digest(JSON.stringify(preview.snapshot.files));
          break;
        case 'unsafe-manifest-path':
          preview.snapshot.files[0].path = '../outside';
          preview.snapshot.sha256 = digest(JSON.stringify(preview.snapshot.files));
          break;
        case 'missing-root':
          await rm(join(f.preview.folder, 'project'), { recursive: true });
          break;
        case 'missing-file':
          await rm(target);
          break;
        case 'changed-file':
          // Preserve the exact byte length: hash validation, not just a size check.
          await writeFile(target, Buffer.from(f.text).fill(0x41));
          break;
        case 'file-symlink':
          await rm(target);
          await symlink(join(f.project.root, 'src/game.js'), target);
          break;
        case 'directory-symlink':
          await rm(join(f.preview.folder, 'project/src'), { recursive: true });
          await symlink(join(f.project.root, 'src'), join(f.preview.folder, 'project/src'));
          break;
        case 'preview-symlink':
          await rename(f.preview.folder, f.preview.folder + '-original');
          await symlink(f.preview.folder + '-original', f.preview.folder);
          break;
        case 'file-hardlink':
          await rm(target);
          await link(join(f.project.root, 'src/game.js'), target);
          break;
      }
      if (failure !== 'missing-preview') f.store.put('game-preview', f.owner, preview);
      const before = f.records();
      const result = await f.read({ path: 'src/game.js' });
      assert.equal(result.status, 'unavailable');
      assert.equal(result.verification, 'unavailable');
      assert.equal(result.text, undefined);
      assert.equal(result.file, undefined);
      assert.ok(result.reason);
      assert.equal(result.acceptance, false);
      assert.equal(JSON.stringify(result).includes(f.dataDir), false);
      assert.deepEqual(f.records(), before);
      assert.equal(f.calls.length, 0);
    } finally {
      await f.close();
    }
  });

test('even a self-consistent source SHA cannot authorize duplicate, unsorted or unsafe manifest members', async () => {
  const f = await fixture();
  try {
    for (const mode of ['duplicate', 'unsorted', 'unsafe', 'wrong-byte-total'] as const) {
      const preview = structuredClone(f.preview);
      if (mode === 'duplicate') preview.snapshot.files.push(preview.snapshot.files[0]);
      if (mode === 'unsorted') preview.snapshot.files.reverse();
      if (mode === 'unsafe') preview.snapshot.files[0].path = '../outside';
      preview.snapshot.totalBytes = preview.snapshot.files.reduce(
        (sum, file) => sum + file.bytes,
        0,
      );
      if (mode === 'wrong-byte-total') preview.snapshot.totalBytes++;
      const sha = digest(JSON.stringify(preview.snapshot.files));
      preview.snapshot.sha256 = sha;
      preview.sourceSha256 = sha;
      f.store.put('game-preview', f.owner, preview);
      f.store.put('playtest', f.owner, { ...f.job, sourceSha256: sha });
      const before = f.records();
      assert.equal((await f.read()).status, 'unavailable');
      assert.deepEqual(f.records(), before);
    }
    assert.equal(f.calls.length, 0);
  } finally {
    await f.close();
  }
});

test('contradicted owner metadata and a native job without a retained browser preview do not gain source access', async () => {
  const f = await fixture();
  try {
    f.store.put('playtest', f.owner, { ...f.job, ownerId: randomUUID() });
    await assert.rejects(f.read({ path: 'src/game.js' }), { statusCode: 404 });
    f.store.put('playtest', f.owner, { ...f.job, previewId: '', engineJobId: randomUUID() });
    const result = await f.read({ path: 'src/game.js' });
    assert.equal(result.status, 'unavailable');
    assert.equal(result.reason, 'HISTORICAL_PREVIEW_UNAVAILABLE');
    assert.equal(f.calls.length, 0);
  } finally {
    await f.close();
  }
});

test('expired previews remain usable, reused preview run does not break original binding, missing legacy session is conservative', async () => {
  const f = await fixture();
  try {
    f.store.put('game-preview', f.owner, {
      ...f.preview,
      runId: randomUUID(),
      sessionId: undefined,
    });
    assert.equal((await f.read({ path: 'src/game.js' })).status, 'available');
    const manifest = await f.read();
    assert.equal(manifest.verification, 'manifest-and-directory');
    // A manifest is not a claim the member file survived retention.
    await rm(join(f.preview.folder, 'project/src/game.js'));
    assert.equal((await f.read()).status, 'available');
    assert.equal((await f.read({ path: 'src/game.js' })).status, 'unavailable');
  } finally {
    await f.close();
  }
});

test('tool schema, allowed-list, dynamic inherited-run scope and abort all preserve no-write behavior', async () => {
  const f = await fixture();
  try {
    let runs = new Set<string>();
    const options = {
      playtests: f.service,
      owner: f.owner,
      project: f.project.id,
      session: randomUUID(),
      runs: () => runs,
    };
    assert.deepEqual(createGameVersionTools({ ...options, allowed: [] }), []);
    const tool = createGameVersionTools({ ...options, allowed: ['read_game_version'] })[0];
    assert.equal(tool.executionMode, 'parallel');
    assert.match(tool.description, /Plan mode/);
    const before = f.records();
    await assert.rejects(tool.execute('call', { playtestId: f.job.id, path: 'src/game.js' }));
    runs = new Set([f.job.runId!]);
    const response = await tool.execute('call', {
      playtestId: f.job.id,
      path: 'src/game.js',
      limit: 4000,
    });
    const parsed = JSON.parse(
      (response.content[0] as { type: 'text'; text: string }).text,
    ) as GameVersionSource;
    assert.equal(parsed.status, 'available');
    assert.equal(parsed.text, f.text.slice(0, 4000));
    assert.equal(response.details.historicalReferenceOnly, true);
    await assert.rejects(tool.execute('call', { playtestId: f.job.id, limit: 4001 }));
    await assert.rejects(tool.execute('call', { playtestId: f.job.id, arbitraryRoot: f.dataDir }));
    await assert.rejects(
      tool.execute('call', { playtestId: f.job.id, path: 'src/game.js' }, AbortSignal.abort()),
      { name: 'AbortError' },
    );
    assert.deepEqual(f.records(), before);
  } finally {
    await f.close();
  }
});

test('historical text inspections bind stable archive identity and exact UTF-16 page coverage', async () => {
  const f = await fixture();
  try {
    const tool = createGameVersionTools({
      playtests: f.service,
      owner: f.owner,
      project: f.project.id,
      session: f.scope.sessionId,
      runs: new Set(),
    })[0];
    const first = await tool.execute('first-page', {
      playtestId: f.job.id,
      path: 'src/game.js',
      offset: 0,
      limit: 173,
    });
    const second = await tool.execute('second-page', {
      playtestId: f.job.id,
      path: 'src/game.js',
      offset: 173,
      limit: 271,
    });
    const ref = digest(
      JSON.stringify({
        owner: f.owner,
        project: f.project.id,
        session: f.job.sessionId,
        playtestId: f.job.id,
        sourceSha256: f.snapshot.sha256,
        path: 'src/game.js',
        fileSha256: digest(f.text),
      }),
    );
    assert.deepEqual(first.details.inspection, {
      origin: 'tool-archive',
      path: 'archive/' + ref,
      archiveRef: ref,
      fileSha256: digest(f.text),
      offset: 0,
      end: 173,
      totalChars: f.text.length,
    });
    assert.deepEqual(second.details.inspection, {
      ...first.details.inspection,
      offset: 173,
      end: 444,
    });
    await writeFile(join(f.project.root, 'src/game.js'), '// changed current source');
    const last = await tool.execute('last-page', {
      playtestId: f.job.id,
      path: 'src/game.js',
      offset: f.text.length - 3,
      limit: 4000,
    });
    assert.equal(last.details.sourceRelation, 'different_source');
    assert.deepEqual(last.details.inspection, {
      ...first.details.inspection,
      offset: f.text.length - 3,
      end: f.text.length,
    });
    assert.equal(last.details.acceptance, false);
  } finally {
    await f.close();
  }
});

test('manifest, binary and unavailable reads never emit text inspection coverage, foreign reads stay denied', async () => {
  const f = await fixture();
  try {
    const options = {
      playtests: f.service,
      owner: f.owner,
      project: f.project.id,
      session: f.scope.sessionId,
      runs: new Set<string>(),
    };
    const tool = createGameVersionTools(options)[0];
    const before = f.records();
    for (const page of [{}, { path: 'assets/hero.png' }, { path: 'src/missing.js' }]) {
      const result = await tool.execute('not-text', { playtestId: f.job.id, ...page });
      assert.equal(Object.hasOwn(result.details, 'inspection'), false);
    }
    const foreign = createGameVersionTools({ ...options, owner: randomUUID() })[0];
    await assert.rejects(
      foreign.execute('foreign', { playtestId: f.job.id, path: 'src/game.js' }),
      { statusCode: 404 },
    );
    assert.deepEqual(f.records(), before);
  } finally {
    await f.close();
  }
});
