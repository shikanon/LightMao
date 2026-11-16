import test from 'node:test';
import assert from 'node:assert/strict';
import { createHash, randomUUID } from 'node:crypto';
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { ProjectService } from '../apps/agent/projects.ts';
import { Store } from '../packages/shared/store.ts';
import { auditReferenceGameColdStart } from '../scripts/reference-game-cold-start.ts';

test('a new project alone cannot qualify as a clean independent reference-game run', async () => {
  const root = await mkdtemp(join(tmpdir(), 'lightmao-cold-reference-'));
  const apiDataDir = join(root, 'api'),
    localDataDir = join(root, 'local');
  const cloud = new Store(join(apiDataDir, 'server.sqlite')),
    local = new Store(join(localDataDir, 'local.sqlite'));
  const owner = randomUUID();
  const start = { apiDataDir, localDataDir, owner };
  const hash = (text: string) => createHash('sha256').update(text).digest('hex');
  try {
    cloud.put('user', 'system', { id: owner });
    assert.equal((await auditReferenceGameColdStart(start)).phase, 'before-project');
    const project = await new ProjectService(local, localDataDir).create(owner, {
      name: 'Cold test',
      description: '',
      engine: 'Web',
    });
    const session = {
      id: randomUUID(),
      projectId: project.id,
      messages: [],
      transcript: [],
      status: 'idle',
    };
    local.put('session', owner, session);
    const source = 'Synthetic reference identity for preflight';
    const frame = 'Synthetic frame for preflight';
    const audio = 'Synthetic audio for preflight';
    const reference = {
      id: randomUUID(),
      projectId: project.id,
      width: 320,
      height: 640,
      bytes: Buffer.byteLength(source),
      sha256: hash(source),
      status: 'ready',
      frames: [{ id: 'frame-0', bytes: Buffer.byteLength(frame), sha256: hash(frame) }],
      audios: [{ id: 'audio-0', bytes: Buffer.byteLength(audio), sha256: hash(audio) }],
    };
    local.put('reference-media', owner, reference);
    const folder = join(localDataDir, 'reference-media', hash(owner), reference.id);
    await mkdir(folder, { recursive: true });
    await writeFile(join(folder, 'original'), source);
    await writeFile(join(folder, 'preview.mp4'), 'synthetic preview');
    await writeFile(join(folder, 'frame-0.jpg'), frame);
    await writeFile(join(folder, 'audio-0.wav'), audio);
    const scoped = {
      ...start,
      inputs: {
        projectId: project.id,
        sessionId: session.id,
        referenceId: reference.id,
        sourceSha256: reference.sha256,
      },
    };
    const verified = await auditReferenceGameColdStart(scoped);
    assert.equal(verified.phase, 'before-goal');
    assert.deepEqual(verified.referenceSamples, [
      { path: 'frame-0.jpg', bytes: frame.length, sha256: hash(frame) },
      { path: 'audio-0.wav', bytes: audio.length, sha256: hash(audio) },
    ]);

    // An asset or generation in a different project still contaminates the account.
    for (const kind of ['asset', 'generation']) {
      const prior = { id: randomUUID(), projectId: randomUUID() };
      cloud.put(kind, owner, prior);
      await assert.rejects(
        auditReferenceGameColdStart(scoped),
        new RegExp('backend contains ' + kind),
      );
      cloud.remove(kind, prior.id, owner);
    }
    local.put('subagent-memory-head', owner, { id: 'previous-task' });
    await assert.rejects(
      auditReferenceGameColdStart(scoped),
      /local runtime contains subagent-memory/,
    );
    local.remove('subagent-memory-head', 'previous-task', owner);

    const cache = join(localDataDir, 'collaboration');
    await mkdir(cache);
    await writeFile(join(cache, 'MEMORY.md'), 'old child memory');
    await assert.rejects(auditReferenceGameColdStart(scoped), /unexpected contents.*collaboration/);
    await rm(join(cache, 'MEMORY.md'));
    await writeFile(join(project.root, 'old-icon.png'), 'old project asset');
    await assert.rejects(auditReferenceGameColdStart(scoped), /unexpected contents.*workspaces/);
    await rm(join(project.root, 'old-icon.png'));

    local.put('session', owner, { ...session, messages: [{ text: 'inherited context' }] });
    await assert.rejects(auditReferenceGameColdStart(scoped), /session already contains work/);
    local.put('session', owner, session);
    for (const [name, sample] of [
      ['frame-0.jpg', frame],
      ['audio-0.wav', audio],
    ]) {
      const path = join(folder, name);
      await writeFile(path, 'x'.repeat(sample.length));
      await assert.rejects(auditReferenceGameColdStart(scoped), /reference bytes changed at/);
      await writeFile(path, sample);
    }
    await writeFile(join(folder, 'original'), 'x'.repeat(reference.bytes));
    await assert.rejects(auditReferenceGameColdStart(scoped), /reference bytes changed/);
  } finally {
    local.close();
    cloud.close();
    await rm(root, { recursive: true, force: true });
  }
});
