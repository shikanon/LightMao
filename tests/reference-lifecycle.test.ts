import assert from 'node:assert/strict';
import { test, type TestContext } from 'node:test';
import { createHash, randomUUID } from 'node:crypto';
import { mkdtemp, mkdir, readFile, readdir, rm, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { PassThrough } from 'node:stream';
import { Store } from '../packages/shared/store.ts';
import { ProjectService } from '../apps/agent/projects.ts';
import { ReferenceMediaService } from '../apps/agent/reference-media.ts';
import type { ReferenceMedia } from '../packages/shared/perception.ts';
import type { IsolatedExecutor } from '../apps/agent/isolation.ts';
import type { TraceService } from '../apps/agent/trace.ts';

const hash = (value: string) => createHash('sha256').update(value).digest('hex');
async function* payload(value = 'sample') {
  yield Buffer.from(value);
}
async function* interrupted() {
  yield Buffer.alloc(1024);
  throw Error('transfer interrupted');
}

async function fixture(t: TestContext) {
  const root = await mkdtemp(join(tmpdir(), 'lm-reference-lifecycle-'));
  const store = new Store(join(root, 'state.sqlite'));
  const owner = randomUUID(),
    projects = new ProjectService(store, root);
  const { id: project } = await projects.create(owner, {
    name: '测试',
    description: '',
    engine: '通用',
  });
  const folder = (id: string) => join(root, 'reference-media', hash(owner), id);
  const decoder = join(root, 'fixture-decoder');
  await writeFile(decoder, 'test-only', { mode: 0o700 });
  // Isolate only the decoder process. Exercise the real service, filesystem,
  // project authorization, Stream handling and SQLite receipts on all platforms.
  const worker = {
    fail: false,
    probes: 0,
    async spawn(_bin: string, args: string[], options: { root: string }) {
      const output = args.at(-1)!;
      if (output === '-') worker.probes++;
      if (worker.fail) throw Error('decoder unavailable');
      if (output !== '-') await writeFile(join(options.root, output), 'sample');
      const child = {
        stdin: new PassThrough(),
        stdout: new PassThrough(),
        stderr: new PassThrough(),
      };
      const done = new Promise((resolve) =>
        setImmediate(() => {
          child.stderr.end(Buffer.from('Duration: 00:00:01.0 Audio: pcm_s16le'));
          resolve({ code: 0 });
        }),
      );
      return { child, done, async close() {} };
    },
  };
  const start = () =>
    new ReferenceMediaService(
      store,
      root,
      projects,
      worker as unknown as IsolatedExecutor,
      'http://127.0.0.1:1',
      {} as TraceService,
      decoder,
    );
  let service = start();
  t.after(async () => {
    await service.close();
    store.close();
    await rm(root, { recursive: true, force: true });
  });
  const upload = (id: string, source: AsyncIterable<Uint8Array> = payload()) =>
    service.upload(owner, project, 'sample.mp4', 'video/mp4', source, id);
  const seed = (status: ReferenceMedia['status'], bytes: number) => {
    const record = {
      id: randomUUID(),
      projectId: project,
      ownerId: owner,
      createdAt: new Date().toISOString(),
      status,
      bytes,
      name: 'sample.mp4',
      mime: 'video/mp4',
      sha256: '',
      frames: [],
      audios: [],
    };
    return store.put('reference-media', owner, record).id;
  };
  return {
    get refs() {
      return service;
    },
    owner,
    project,
    upload,
    worker,
    folder,
    seed,
    async restart() {
      await service.close();
      service = start();
    },
  };
}

test('empty failed receipts free slots and bytes, and only the same missing upload can reuse its ID', async (t) => {
  const f = await fixture(t);
  const id = randomUUID();
  for (let i = 0; i < 16; i++)
    await assert.rejects(f.upload(i ? randomUUID() : id, interrupted()), /transfer interrupted/);
  assert.equal(f.refs.list(f.owner, f.project).length, 0);
  const failed = f.refs.get(f.owner, id);
  assert.equal(failed.status, 'failed');
  assert.equal(failed.bytes, 0);
  assert.match(failed.error!, /transfer interrupted/);
  assert.deepEqual(await readdir(f.folder(id)), []);
  await assert.rejects(f.refs.upload(f.owner, f.project, 'other.mp4', 'video/mp4', payload(), id), {
    statusCode: 409,
  });
  const partial = Object.assign(payload(), { truncated: true });
  await assert.rejects(f.upload(id, partial), { statusCode: 413 });
  assert.equal(f.refs.get(f.owner, id).bytes, 0);
  await f.upload(id);
  const ready = await f.refs.wait(f.owner, id);
  assert.equal(ready.status, 'ready', ready.error);
  assert.equal(ready.sha256, hash('sample'));
  await assert.rejects(f.upload(id), { statusCode: 409 });
  assert.equal(f.worker.probes, 1);
});

test('retained originals are retried without transferring or replacing the source', async (t) => {
  const f = await fixture(t),
    id = randomUUID();
  f.worker.fail = true;
  await f.upload(id);
  const failed = await f.refs.wait(f.owner, id);
  assert.equal(failed.status, 'failed');
  assert.equal(failed.bytes, 6);
  assert.equal(f.refs.list(f.owner, f.project).length, 1);
  await assert.rejects(f.upload(id), { statusCode: 409 });
  await assert.rejects(f.refs.retry(randomUUID(), id), { statusCode: 404 });
  f.worker.fail = false;
  await Promise.all([f.refs.retry(f.owner, id), f.refs.retry(f.owner, id)]);
  const ready = await f.refs.wait(f.owner, id);
  assert.equal(ready.status, 'ready', ready.error);
  assert.equal(ready.sha256, failed.sha256);
  assert.equal(ready.audios.length, 1);
  assert.equal(await readFile(join(f.folder(id), 'original'), 'utf8'), 'sample');
  assert.equal((await f.refs.retry(f.owner, id)).status, 'ready');
  assert.equal(f.worker.probes, 2);
});

test('recovery charges only retained originals, including a crash between rename and saving the receipt', async (t) => {
  const f = await fixture(t);
  const legacy = f.seed('failed', 2 * 1024 ** 3),
    pending = f.seed('preparing', 1024),
    committed = f.seed('preparing', 0);
  for (const id of [pending, committed]) await mkdir(f.folder(id), { recursive: true });
  await writeFile(join(f.folder(pending), 'upload.tmp'), 'partial');
  await writeFile(join(f.folder(committed), 'original'), 'sample');
  for (let pass = 0; pass < 2; pass++) {
    await f.restart();
    assert.equal(f.refs.get(f.owner, legacy).bytes, 0);
    assert.equal(f.refs.get(f.owner, pending).bytes, 0);
    assert.equal(f.refs.get(f.owner, committed).bytes, 6);
    assert.deepEqual(
      f.refs.list(f.owner, f.project).map((r) => r.id),
      [committed],
    );
  }
  assert.deepEqual(await readdir(f.folder(pending)), []);
  await f.refs.retry(f.owner, committed);
  const ready = await f.refs.wait(f.owner, committed);
  assert.equal(ready.status, 'ready', ready.error);
  assert.equal(ready.sha256, hash('sample'));
  await f.upload(pending);
  assert.equal((await f.refs.wait(f.owner, pending)).status, 'ready');
});

test('a missing original frees quota without allowing changed content to replace a known digest', async (t) => {
  const f = await fixture(t),
    id = randomUUID();
  f.worker.fail = true;
  await f.upload(id);
  await f.refs.wait(f.owner, id);
  await rm(join(f.folder(id), 'original'));
  assert.equal((await f.refs.retry(f.owner, id)).bytes, 0);
  await assert.rejects(f.upload(id, payload('changed')), { statusCode: 409 });
  assert.equal(f.refs.get(f.owner, id).bytes, 0);
  f.worker.fail = false;
  await f.upload(id);
  assert.equal((await f.refs.wait(f.owner, id)).status, 'ready');
});

test('receiving streams reserve their IDs, the final project slot and account bytes until completion', async (t) => {
  const f = await fixture(t),
    id = randomUUID();
  let started!: () => void, release!: () => void;
  const writing = new Promise<void>((resolve) => {
    started = resolve;
  });
  const resume = new Promise<void>((resolve) => {
    release = resolve;
  });
  async function* held() {
    yield Buffer.from('ab');
    started();
    await resume;
  }
  f.seed('ready', 2 * 1024 ** 3 - 3);
  const active = f.upload(id, held());
  await writing;
  try {
    await assert.rejects(f.upload(id), { statusCode: 409 });
    await assert.rejects(f.upload(randomUUID(), payload('ab')), { statusCode: 413 });
    for (let i = 0; i < 14; i++) f.seed('ready', 0);
    assert.equal(f.refs.list(f.owner, f.project).length, 16);
    await assert.rejects(f.upload(randomUUID(), payload('c')), { statusCode: 429 });
  } finally {
    release();
    await active;
  }
  assert.equal((await f.refs.wait(f.owner, id)).status, 'ready');
});
