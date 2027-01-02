import test, { type TestContext } from 'node:test';
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import {
  existsSync,
  linkSync,
  lstatSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { Store } from '../packages/shared/store.ts';
import { SessionWorkspace } from '../apps/agent/session-workspace.ts';
import { SessionWorkspaceTools } from '../apps/agent/session-workspace-tools.ts';
import { WorkspaceExchange, recoverExchanges } from '../apps/agent/workspace-exchange.ts';

function setup(t: TestContext) {
  const dir = mkdtempSync(join(tmpdir(), 'lm-exchange-'));
  const store = new Store(join(dir, 'local.sqlite'));
  const files = new SessionWorkspace(store, dir, {
    ownerId: 'o',
    projectId: 'p',
    sessionId: 's',
    runId: 'r',
  });
  const exchange = new WorkspaceExchange(files, dir);
  t.after(() => {
    exchange.close();
    store.close();
    rmSync(dir, { force: true, recursive: true });
  });
  return { dir, store, files, exchange };
}

test('stage pins exact versions, collect imports only listed candidates and never overwrites the original', (t) => {
  const { exchange, files, dir, store } = setup(t);
  const ref = files.capture('file', '数据/a.csv', '甲');
  const { directory, outputs } = exchange.stage([ref], ['result.csv']);
  assert.deepEqual(outputs, [join(directory, 'outputs', 'result.csv')]);
  assert.equal(exchange.stage([ref], outputs).directory, directory);
  files.capture('file', '数据/a.csv', '乙', ref);
  recoverExchanges(store, dir);
  assert.equal(readFileSync(join(directory, 'inputs/数据/a.csv'), 'utf8'), '甲');
  writeFileSync(join(directory, 'outputs/result.csv'), '丙');
  writeFileSync(join(directory, 'outputs/ignore.cache'), 'cache');
  const { items } = exchange.collect(outputs);
  assert.equal(items.length, 1);
  assert.equal(files.get(items[0]).kind, 'candidate');
  assert.equal(files.text(items[0]), '丙');
  assert.deepEqual(files.get(items[0]).sources, [{ id: ref.id, version: 1, fixed: true }]);
  assert.equal(files.head(ref.id).version, 2);
  assert(!existsSync(directory));
  assert.throws(() => exchange.collect(['result.csv']));
});

test('invalid manifests keep the batch uncommitted and allow a corrected request', (t) => {
  const { exchange, files, store, dir } = setup(t);
  const { directory } = exchange.stage([]);
  const outputs = join(directory, 'outputs');
  writeFileSync(join(outputs, 'ok.txt'), 'okay');
  writeFileSync(join(outputs, 'binary'), Buffer.from([0xff, 0]));
  writeFileSync(join(dir, 'private.txt'), 'private');
  linkSync(join(dir, 'private.txt'), join(outputs, 'link'));
  symlinkSync(dir, join(outputs, 'dir'), process.platform === 'win32' ? 'junction' : 'dir');
  for (const path of [
    'binary',
    '../private.txt',
    'link',
    'dir/private.txt',
    '/private.txt',
    'ok.txt',
    'x.cache',
  ]) {
    assert.throws(() => exchange.collect(['ok.txt', path]), path);
  }
  assert(!store.db.prepare('SELECT 1 FROM workspace_versions').get());
  assert.equal(files.text(exchange.collect(['ok.txt']).items[0]), 'okay');
  assert.equal(readFileSync(join(dir, 'private.txt'), 'utf8'), 'private');
});

test('tool only advertises exchange actions with a configured runtime, close and startup only remove owned roots', async (t) => {
  const { dir, store, exchange, files } = setup(t);
  const options = {
    runId: 'r',
    messages: () => [],
    requirements: () => ({ revision: 1, messageIds: [], constraints: [] }),
    pending: () => '',
  };
  const plain = new SessionWorkspaceTools(files, options);
  const enabled = new SessionWorkspaceTools(files, { ...options, exchange });
  assert(!JSON.stringify(plain.tool.parameters).includes('stage'));
  await assert.rejects(plain.tool.execute('1', { action: 'stage', sources: [] }), /不支持/);
  await assert.rejects(enabled.tool.execute('rel', {action:'stage',outputs:['out.txt']}), /outputNames/);
  const result = await enabled.tool.execute('2', { action: 'stage', sources: [], outputNames:['out.txt'] });
  const entry = result.content[0];
  assert(entry.type === 'text');
  const { directory, outputs } = JSON.parse(entry.text);
  assert.deepEqual(outputs,[join(directory,'outputs','out.txt')]);
  await assert.rejects(enabled.tool.execute('bad',{action:'collect',outputs:['out.txt']}), /绝对路径/);
  assert(existsSync(directory));
  const id = randomUUID(),
    orphan = join(dir, 'workspace-exchanges', id);
  mkdirSync(orphan);
  const stat = lstatSync(orphan, { bigint: true });
  store.put('workspace-exchange-v1', 'o', {
    id,
    owner: 'o',
    dev: String(stat.dev),
    ino: String(stat.ino),
  });
  recoverExchanges(store, dir);
  assert(!existsSync(orphan));
  assert(existsSync(directory));
  exchange.close();
  assert(!existsSync(directory));
  assert.throws(() => exchange.stage([]));
});

test('close collects only declared, completed outputs even when a sibling failed and collect was missed', (t) => {
  const { exchange, files, store } = setup(t);
  assert.throws(() => exchange.stage([], ['../foreign']));
  const { directory } = exchange.stage(
    [],
    ['first.txt', 'missing', 'binary', 'result.cache', 'last.txt'],
  );
  for (const path of ['first.txt', 'result.cache', 'last.txt', 'extra.txt'])
    writeFileSync(join(directory, 'outputs', path), path);
  writeFileSync(join(directory, 'outputs/binary'), Buffer.from([255]));
  exchange.close();
  exchange.close();
  assert(!existsSync(directory));
  const rows = store.db.prepare('SELECT id,version FROM workspace_heads').all();
  assert.deepEqual(
    rows.map(({ id, version }) => files.text({ id: String(id), version: Number(version) })).sort(),
    ['first.txt', 'last.txt'],
  );
});
