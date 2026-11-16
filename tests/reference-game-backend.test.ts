import test from 'node:test';
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Store } from '../packages/shared/store.ts';
import { referenceResumeBackend } from '../scripts/reference-game-backend.ts';

test('resume reuses the authenticated original local backend and never migrates prompt receipts to a new port', (t) => {
  const directory = mkdtempSync(join(tmpdir(), 'lm-benchmark-backend-'));
  const path = join(directory, 'local.sqlite'), store = new Store(path);
  t.after(() => { store.close(); rmSync(directory, { recursive: true, force: true }); });
  const receipt = { owner: 'owner', project: { id: 'project' } };
  const backend = 'http://127.0.0.1:41827';
  store.put('backend-credential', 'owner', {
    id: 'owner', backend, encrypted: 'SYNTHETIC_PRIVATE_VALUE_NOT_RETURNED',
  });
  const value = { projectId: 'project', ownerId: 'owner', backend };
  const sealed = {
    id: 'intent', value,
    sha256: createHash('sha256').update(JSON.stringify(value)).digest('hex'),
  };
  store.put('generation-prompt-review-intent', 'owner', sealed);
  const original = store.db.prepare('SELECT kind,id,data FROM records ORDER BY kind,id').all();
  for (const input of [receipt, { ...receipt, backendUrl: backend }])
    assert.deepEqual(referenceResumeBackend(input, path), {
      backendUrl: backend, host: '127.0.0.1', port: 41827,
    });
  assert.deepEqual(store.db.prepare('SELECT kind,id,data FROM records ORDER BY kind,id').all(), original);
  assert.throws(() => referenceResumeBackend({ ...receipt, owner: 'foreign' }, path), /unavailable/);
  for (const backendUrl of [
    'http://127.0.0.1:41828', 'https://unrelated.invalid',
    'http://127.0.0.1:41827/private', 'http://user:secret@127.0.0.1:41827',
  ]) assert.throws(() => referenceResumeBackend({ ...receipt, backendUrl }, path));
  store.put('backend-credential', 'owner', { id: 'owner', backend: 'http://127.0.0.1:41828' });
  assert.throws(() => referenceResumeBackend(receipt, path), /cannot be verified/);
  store.put('backend-credential', 'owner', { id: 'owner', backend });
  store.put('generation-prompt-review-intent', 'owner', { ...sealed, sha256: '0'.repeat(64) });
  assert.throws(() => referenceResumeBackend(receipt, path), /cannot be verified/);
});
