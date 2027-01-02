import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import {
  access,
  link,
  mkdir,
  mkdtemp,
  realpath,
  rm,
  symlink,
  truncate,
  writeFile,
} from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test, { type TestContext } from 'node:test';
import {
  deliveryTarget,
  outputVersions,
  prepareOutputs,
  projectToolPaths,
  verifyDelivery,
} from '../apps/agent/delivery-files.ts';
import { projectFileDigest } from '../apps/agent/sandbox.ts';
import { missingShellOutputs } from '../apps/agent/shell-processes.ts';
import type { IsolatedExecutor } from '../apps/agent/isolation.ts';
import { validDeliveryPath, summarizeResults } from '../packages/shared/run-results.ts';
import {
  openArtifact,
  readArtifactTabs,
  emptyArtifactTabs,
} from '../apps/web/src/features/workspace-tabs.ts';

async function fixture(t: TestContext) {
  const dir = await realpath(await mkdtemp(join(tmpdir(), 'lightmao-delivery-')));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const root = join(dir, '项目 A'),
    other = join(dir, '项目 B');
  await mkdir(root);
  await mkdir(other);
  const first = join(root, '同名.md'),
    second = join(other, '同名.md');
  await writeFile(first, 'one');
  await writeFile(second, 'two');
  return { dir, root, other, first, second };
}

test('preflight resolves only declared absolute names, rejects traversal, links and unauthorized projects', async (t) => {
  const { root, first, second, other } = await fixture(t);
  for (const path of [
    '同名.md',
    '../同名.md',
    'C:ambiguous',
    'file:///tmp/x',
    'bad\u0000name',
    second,
    root,
  ])
    await assert.rejects(prepareOutputs({ root }, [path]), { code: 'OUTPUT_PATH_INVALID' });
  assert.ok(validDeliveryPath('C:\\project\\report.md'));
  assert.ok(validDeliveryPath('\\\\server\\share\\report.md'));
  assert.ok(!validDeliveryPath('C:report.md'));
  assert.ok(!validDeliveryPath('https://example.org/one.txt'));
  const copy = join(root, 'copy.md');
  await link(first, copy);
  await assert.rejects(prepareOutputs({ root }, [copy]), /普通文件|链接/);
  await rm(copy);
  const alias = join(root, 'other');
  await symlink(other, alias, 'junction');
  await assert.rejects(prepareOutputs({ root, fullDisk: true }, [join(alias, '同名.md')]), /链接/);
  await assert.rejects(prepareOutputs({ root, protectedPaths: ['同名.md'] }, [first]), /保护/);
  const pending = join(other, 'new', '待生成.csv');
  const before = await prepareOutputs({ root, fullDisk: true }, [first, second, pending]);
  assert.equal(before.get(pending), '');
  await assert.rejects(access(join(other, 'new')), { code: 'ENOENT' });
  await mkdir(join(other, 'new'));
  await writeFile(pending, 'saved');
  assert.deepEqual(await missingShellOutputs(root, [first, second, pending]), [second, pending]);
  assert.deepEqual(await missingShellOutputs(root, [first, second, pending], true), []);
  assert.equal((await deliveryTarget({ root }, '同名.md')).absolute, first);
  await rm(first);
  assert.deepEqual(await missingShellOutputs(root, [first, second], true), [first]);
  assert.ok(!(await outputVersions({ root: other }, [first])).size);
});

test('project tools retain project keys internally and result tabs keep separate absolute identities', async (t) => {
  const { root, first, second } = await fixture(t);
  const input = {
    steps: [{ target: { path: first }, expectedEvidence: [{ kind: 'file', ref: first }] }],
    text: first,
    sources: [{ path: second }],
  };
  assert.deepEqual(projectToolPaths(root, input), {
    steps: [{ target: { path: '同名.md' }, expectedEvidence: [{ kind: 'file', ref: '同名.md' }] }],
    text: first,
    sources: [{ path: second }],
  });
  assert.deepEqual(
    summarizeResults([first, second])?.files.map((file) => file.path),
    [second, first],
  );
  const tabs = openArtifact(
    openArtifact(emptyArtifactTabs(), first, true, null),
    second,
    true,
    null,
  );
  assert.deepEqual(
    readArtifactTabs(JSON.stringify(tabs)).tabs.map((tab) => tab.path),
    [first, second],
  );
});

test('verification streams large media and detects a file replaced between the digest and final receipt', async (t) => {
  const { root, other } = await fixture(t);
  const media = join(other, 'clip.mp4');
  await writeFile(media, '');
  const scope = { root, fullDisk: true };
  assert.equal((await outputVersions(scope, [media], true)).size, 0);
  await truncate(media, 65 * 1024 * 1024);
  await assert.rejects(projectFileDigest(other, 'clip.mp4'), /64MB/);
  let replace = false;
  const worker = {
    async file(
      base: string,
      writable: boolean,
      operation: string,
      args: { path: string; delivery: boolean },
    ) {
      assert.equal(base, other);
      assert.equal(writable, false);
      assert.equal(operation, 'hash_file');
      const digest = await projectFileDigest(base, args.path, args.delivery);
      if (replace) await writeFile(media, 'changed');
      return digest;
    },
  } as unknown as IsolatedExecutor;
  const signal = new AbortController().signal;
  const receipt = await verifyDelivery(worker, scope, media, signal);
  assert.equal(receipt.absolute, media);
  const sha = createHash('sha256');
  const zeros = Buffer.alloc(1024 * 1024);
  for (let i = 0; i < 65; i++) sha.update(zeros);
  assert.equal(receipt.sha256, sha.digest('hex'));
  replace = true;
  await assert.rejects(verifyDelivery(worker, scope, media, signal), /文件发生变化/);
});
