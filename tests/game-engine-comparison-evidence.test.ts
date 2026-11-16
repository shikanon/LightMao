import test from 'node:test';
import assert from 'node:assert/strict';
import { createHash, randomUUID } from 'node:crypto';
import { mkdtemp, mkdir, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { snapshotEngineProject } from '../apps/agent/engine-snapshot.ts';
import {
  authenticateComparisonSource, authenticateCapabilityRenderers,
} from '../scripts/game-engine-comparison-evidence.ts';

process.env.TMPDIR ||= tmpdir();
const hash = (text: string) => createHash('sha256').update(text).digest('hex');

test('terminal source evidence refuses changes and unlisted additions to the evaluated project', async () => {
  const directory = await mkdtemp(join(tmpdir(), 'lightmao-comparison-source-'));
  const owner = randomUUID(), projectId = randomUUID();
  const root = join(directory, 'agent/workspaces', owner, projectId);
  try {
    await mkdir(root, { recursive: true });
    await writeFile(join(root, 'main.js'), 'export const phase = "battle";\n');
    const finalSource = await snapshotEngineProject(root, false, false);
    const receipt = { owner, project: { id: projectId, root }, finalSource,
      endedAt: '2026-11-13T14:42:51.916Z' };
    assert.equal((await authenticateComparisonSource(directory, receipt))?.sha256, finalSource.sha256);
    await writeFile(join(root, 'main.js'), 'export const phase = "victory";\n');
    await assert.rejects(authenticateComparisonSource(directory, receipt), /Final source files changed/);
    await writeFile(join(root, 'main.js'), 'export const phase = "battle";\n');
    await writeFile(join(root, 'new-stage.js'), 'export const nextLevel = 2;\n');
    await assert.rejects(authenticateComparisonSource(directory, receipt), /Final source files changed/);
    await rm(join(root, 'new-stage.js'));
    await assert.rejects(authenticateComparisonSource(directory, {
      ...receipt, project: { id: projectId, root: directory },
    }), /Evaluated project root changed/);
    await assert.rejects(authenticateComparisonSource(directory, {
      ...receipt, finalSource: undefined,
    }), /Terminal case lacks/);
  } finally { await rm(directory, { recursive: true, force: true }); }
});

test('device reporting binds original logs and preserves missing historical observations', async () => {
  const directory = await mkdtemp(join(tmpdir(), 'lightmao-comparison-renderer-'));
  const device = 'OpenGL API 4.1 Metal - Compatibility - Using Device: Apple - Apple M5 Pro';
  const text = device + '\nDiagnostic fixture only.\n';
  try {
    await writeFile(join(directory, 'camera.log'), text);
    const stage = { stage: 'camera', rendererDevice: device,
      fullLog: { path: 'camera.log', sha256: hash(text), chars: text.length } };
    const result = await authenticateCapabilityRenderers(directory, {
      engines: { godot: { stages: [stage, { stage: 'initial', rendererDevice: 'unverified' }] } },
    });
    assert.equal(result[0].rendererDevice, device);
    assert.deepEqual(result[1], {
      stage: 'initial', status: 'not-recorded', rendererDevice: null,
    });
    await assert.rejects(authenticateCapabilityRenderers(directory, {
      engines: { godot: { stages: [{ ...stage, rendererDevice: 'Apple Software Renderer' }] } },
    }), /Diagnostic device metadata changed/);
    await writeFile(join(directory, 'camera.log'), text.replace('M5 Pro', 'Software Renderer'));
    await assert.rejects(authenticateCapabilityRenderers(directory, {
      engines: { godot: { stages: [stage] } },
    }), /Diagnostic engine log bytes changed/);
  } finally { await rm(directory, { recursive: true, force: true }); }
});
