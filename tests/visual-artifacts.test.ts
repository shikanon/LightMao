import assert from 'node:assert/strict';
import test from 'node:test';
import { randomUUID, createHash } from 'node:crypto';
import { join } from 'node:path';
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { zipSync } from 'fflate';
import { encodePng } from '../packages/shared/rgba-png.ts';
import {
  visualCaptureInputSchema,
  visualExperimentChangeSchema,
  VisualArtifacts,
} from '../apps/agent/visual-artifacts.ts';
import { verifyVisualFormat } from '../apps/agent/visual-artifacts-format.ts';
import { importProjectAsset } from '../apps/agent/sandbox.ts';
import { Store } from '../packages/shared/store.ts';
import { IsolatedExecutor } from '../apps/agent/isolation.ts';

const hash = (bytes: Buffer | string) => createHash('sha256').update(bytes).digest('hex');

test('visual capture does not grant network, selector or hidden project access', () => {
  const parse = (input: unknown) => visualCaptureInputSchema.safeParse(input).success;
  for (const path of [
    '../x.html',
    '/index.html',
    'https://localhost/x.html',
    '.hidden/p.html',
    'p/.env/a.png',
    'Secrets.html',
    'api-key.pdf',
    'service_account.json/index.html',
    'refresh_token.svg',
    'credentials/slide.pptx',
    'tokens.json/poster.png',
    'x/s\\s.pdf',
    '../on.png',
    'node_modules/x/index.html',
    'x//note.svg',
    'public/a.pem',
    'foo.json',
    'a#b.html',
  ])
    assert.equal(parse({ path }), false, path);
  assert(!parse({ path: 'index.html', script: 'alert(0)' }));
  assert(!parse({ path: 'index.html', actionIds: ['a[role]'] }));
  assert(!parse({ path: 'deck.pptx', actionIds: ['wait'] }));
  assert(!parse({ path: 'index.html', page: 1 }));
  assert(!parse({ path: 'poster.svg', viewports: [{ width: 1930, height: 970 }] }));
  assert(!parse({ path: 'index.html', settleMs: 30000 }));
  assert(parse({ path: 'work/最终稿.pptx', page: 3 }));
  assert(
    parse({
      path: 'index.html',
      actionIds: ['node-3:click', 'scroll-down', 'wait'],
      viewports: [
        { width: 390, height: 844 },
        { width: 1366, height: 768 },
        { width: 1024, height: 768 },
      ],
    }),
  );
});

test('experiments are bounded single source edits or same-format independent versions', () => {
  const parse = (input: unknown) => visualExperimentChangeSchema.safeParse(input).success;
  assert(parse({ path: 'logo.svg', edits: [{ oldText: 'teal', newText: 'blue' }] }));
  assert(parse({ path: 'deck.pptx', replacementPath: 'versions/B.pptx' }));
  assert(parse({ path: 'photo.jpg', replacementPath: 'photo.jpeg' }));
  for (const replacementPath of [
    'deck.pptx',
    'deck.pdf',
    '../B.pptx',
    'credentials/B.pptx',
    '/tmp/B.pptx',
    'https://file/B.pptx',
  ])
    assert(!parse({ path: 'deck.pptx', replacementPath }), replacementPath);
  assert(!parse({ path: 'app.ts', edits: [{ oldText: 'x', newText: 'y' }] }));
  assert(!parse({ path: 'presentation.html', edits: [{ oldText: '', newText: 'y' }] }));
  assert(
    !parse({ path: 'a.css', edits: [{ oldText: 'x', newText: 'y' }], replacementPath: 'b.css' }),
  );
});

test('binary CAS validates both declared type and bytes, blocked paths never change', async () => {
  const root = await mkdtemp(join(tmpdir(), 'lm-visual-cas-'));
  try {
    const old = encodePng({ width: 1, height: 1, data: Uint8Array.from([10, 30, 40, 255]) });
    const other = encodePng({ width: 1, height: 1, data: Uint8Array.from([150, 230, 220, 255]) });
    const run = (path: string, bytes: Buffer, expected = hash(old)) =>
      importProjectAsset(
        root,
        {
          path,
          sha256: hash(bytes),
          base64: bytes.toString('base64'),
          mime: 'image/png',
        },
        undefined,
        expected,
        true,
      );
    const target = join(root, 'cover.png');
    await writeFile(target, old);
    await assert.rejects(run('cover.png', other, '0'.repeat(64)), /变化/);
    await assert.rejects(run('cover.png', Buffer.from('not a PNG')), /格式/);
    await assert.rejects(run('cover.pdf', other));
    await writeFile(join(root, '.hidden.png'), old);
    await assert.rejects(run('.hidden.png', other));
    await writeFile(join(root, 'credentials.png'), old);
    await assert.rejects(run('credentials.png', other));
    assert.deepEqual(await readFile(join(root, 'credentials.png')), old);
    assert.deepEqual(await readFile(target), old);
    await run('cover.png', other);
    assert.deepEqual(await readFile(target), other);
    await assert.rejects(run('cover.png', other));
    await run('cover.png', old, hash(other));
    assert.deepEqual(await readFile(target), old);
    const pptx = Buffer.from(
      zipSync({
        '[Content_Types].xml': new Uint8Array(),
        'ppt/presentation.xml': new Uint8Array(),
        'ppt/slides/slide1.xml': new Uint8Array(),
        'ppt/vbaProject.bin': new Uint8Array(),
      }),
    );
    assert.throws(() => verifyVisualFormat('deck.pptx', pptx), /活动对象/);
    assert.throws(() => verifyVisualFormat('cover.pdf', old));
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test('stored visual IDs do not authorize other sessions, projects, accounts, roots or revoked reads', async () => {
  const dataDir = await mkdtemp(join(tmpdir(), 'lm-visual-scope-'));
  const store = new Store(join(dataDir, 'store.db')),
    executor = new IsolatedExecutor(dataDir);
  try {
    const id = randomUUID(),
      ownerId = 'owner',
      projectId = 'project',
      sessionId = 'session',
      root = join(dataDir, 'work');
    const options = {
      dataDir,
      store,
      executor,
      ownerId,
      projectId,
      sessionId,
      root,
      authorize: async () => {},
    };
    store.put('visual-artifact', ownerId, {
      id,
      projectId,
      sessionId,
      rootSha: hash(root),
      artifact: { id },
    });
    assert.equal(new VisualArtifacts(options).get(id).id, id);
    for (const other of [
      { ownerId: 'other' },
      { sessionId: 'other' },
      { projectId: 'other' },
      { root: join(root, 'same') },
    ])
      assert.throws(
        () => new VisualArtifacts({ ...options, ...other }).get(id),
        /当前会话无此视觉作品/,
      );
    const revoked = new VisualArtifacts({
      ...options,
      authorize: async () => {
        throw Error('revoked');
      },
    });
    await assert.rejects(revoked.readFrame(id, 'frame-1'), /revoked/);
    await assert.rejects(revoked.capture({ path: 'index.html' }, AbortSignal.abort()), /aborted/);
  } finally {
    await executor.close();
    store.close();
    await rm(dataDir, { recursive: true, force: true });
  }
});
