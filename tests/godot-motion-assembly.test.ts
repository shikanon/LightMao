import test from 'node:test';
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { mkdtempSync, rmSync } from 'node:fs';
import { join } from 'node:path';
import { Store } from '../packages/shared/store.ts';
import type { EngineJob, PlaytestJob, Run, ToolDetail } from '../packages/shared/types.ts';
import type { EngineSnapshot } from '../apps/agent/engine-snapshot.ts';
import { analyzeGodotIntegration } from '../apps/agent/godot-integration.ts';
import { readCurrentGodotMotionEntry, godotMotionAssemblyEntry } from '../apps/agent/game-godot-motion-assembly.ts';
import { gameAssetMotionRuntimeFocus } from '../apps/agent/game-asset-handoff-focus.ts';

const hash = (v: string) => createHash('sha256').update(v).digest('hex');
const digest = (v: unknown) => hash(JSON.stringify(v));
function fixture() {
  const directory = mkdtempSync('/tmp/lm-godot-motion-entry-');
  const store = new Store(join(directory, 'native.sqlite'));
  const scope = { goalId: 'goal', contractHash: hash('contract'), projectId: 'project', sessionId: 'session' };
  const owner = 'owner', runId = 'run';
  const texts = {
    'project.godot': '[application]\nrun/main_scene="res://main.tscn"\n',
    'main.tscn': '[gd_scene format=3]\n[ext_resource type="Script" path="res://main.gd" id="1"]\n',
    'main.gd': 'extends Node2D\nfunc _input(event):\n\tpass\n',
    'assets/motion/godot-import.gd': 'extends Node\nfunc load_animation(path):\n\treturn load(path)\n',
    'assets/motion/manifest.json': '{}',
  };
  const files = Object.entries(texts).map(([path, text]) => ({ path, sha256: hash(text), bytes: Buffer.byteLength(text) }))
    .sort((a, b) => a.path < b.path ? -1 : 1);
  const source: EngineSnapshot = { files, sha256: digest(files),
    totalBytes: files.reduce((n, f) => n + f.bytes, 0), excluded: [], excludedCount: 0 };
  const report = analyzeGodotIntegration('project.godot', source, Object.entries(texts)
    .filter(([path]) => path !== 'assets/motion/manifest.json').map(([path, text]) => ({ path, text, sha256: hash(text) })));
  const run = { id: runId, ...scope } as unknown as Run;
  store.put('run', owner, run);
  const playtest = { id: 'play', projectId: scope.projectId, sessionId: scope.sessionId,
    runId, sourceSha256: source.sha256, engineJobId: 'engine', status: 'passed', rendering: 'native-window',
    endedAt: '2026-11-14T00:00:00.000Z', inputActions: 1,
    assertions: [{ field: 'starts', op: 'eq', value: 1, passed: true }], requestId: 'native-play',
  } as PlaytestJob;
  const engine = { id: 'engine', projectId: scope.projectId, runId, action: 'playtest', stage: 'finished',
    requestId: 'playtest:' + playtest.id, status: 'completed', endedAt: playtest.endedAt,
    snapshot: { sha256: source.sha256, totalBytes: source.totalBytes, fileCount: files.length, excludedCount: 0 },
    phases: [{ name: 'import', code: 0, signal: null, errorCount: 0, warningCount: 0, durationMs: 1 },
      { name: 'playtest', code: 0, signal: null, errorCount: 0, warningCount: 0, durationMs: 1 }],
  } as EngineJob;
  store.put('engine-job', owner, engine);
  store.put('engine-input', owner, { id: engine.id, ...source });
  const id = hash(`${scope.projectId}\0${runId}\0inspect`);
  const result = { content: [{ type: 'text', text: JSON.stringify(report) }] };
  const text = JSON.stringify({ arguments: {}, result, isError: false });
  const detail = { id, runId, projectId: scope.projectId, sessionId: scope.sessionId, ownerId: owner,
    toolCallId: 'inspect', name: 'inspect_godot_integration', state: 'completed', isError: false,
    sha256: hash(text), at: playtest.endedAt } as ToolDetail;
  store.put('tool-detail', owner, detail); store.put('tool-payload', owner, { id, text });
  const input = { store, owner, source, scope, runIds: new Set([runId]), playtest,
    manifestPath: 'assets/motion/manifest.json', helperPath: 'assets/motion/godot-import.gd' };
  return { ...input, engine, report, detail, texts,
    close: () => { store.close(); rmSync(directory, { recursive: true, force: true }); } };
}

test('native motion entry uses original current inspection and actual engine input; unconnected helper remains dynamic', t => {
  const f = fixture(); t.after(f.close);
  assert.equal(f.report.complete, false);
  const inspected = readCurrentGodotMotionEntry(f);
  assert.equal(inspected?.ref, f.detail.id);
  const anchor = godotMotionAssemblyEntry({ ...f, inspected });
  assert.deepEqual(anchor?.targets, ['main.gd']);
  assert.equal(anchor?.sameSource, true);
  assert.equal(anchor?.runtimeConsumption, 'unknown');
  assert.equal(anchor?.engineJobId, f.engine.id);
  assert.equal(anchor?.preferredTarget, 'main.gd');
});

test('Godot cannot fall through to a Canvas runtime installer', () => {
  assert.equal(gameAssetMotionRuntimeFocus({ engine: 'Godot' } as Parameters<typeof gameAssetMotionRuntimeFocus>[0]),
    undefined);
});

for (const boundary of ['foreign-run', 'foreign-session', 'wrong-action', 'failed-engine', 'missing-input',
  'input-digest', 'input-size', 'changed-source', 'zero-input', 'failed-assertion', 'browser',
  'archive-sha', 'archive-scope', 'archive-arguments', 'report-files-digest',
  'truncated-report', 'dynamic-entry', 'reachable-manifest', 'reachable-helper', 'ambiguous-class'] as const) {
  test('native motion entry refuses ' + boundary, t => {
    const f = fixture(); t.after(f.close);
    if (boundary === 'foreign-run') f.store.put('run', f.owner, { id: 'run', ...f.scope, goalId: 'other' });
    if (boundary === 'foreign-session') f.playtest.sessionId = 'other';
    if (boundary === 'wrong-action') f.engine.action = 'run';
    if (boundary === 'failed-engine') f.engine.status = 'failed';
    if (boundary === 'missing-input') f.playtest.engineJobId = 'absent';
    if (boundary === 'input-digest') f.store.put('engine-input', f.owner, { id: 'engine', ...f.source, files: [] });
    if (boundary === 'input-size') f.store.put('engine-input', f.owner, { id: 'engine', ...f.source, totalBytes: 1 });
    if (boundary === 'changed-source') f.source = { ...f.source, sha256: hash('new version') };
    if (boundary === 'zero-input') f.playtest.inputActions = 0;
    if (boundary === 'failed-assertion') f.playtest.assertions[0].passed = false;
    if (boundary === 'browser') f.playtest.rendering = 'browser-window';
    if (boundary === 'archive-sha') f.detail.sha256 = hash('changed archive');
    if (boundary === 'archive-scope') f.detail.sessionId = 'other';
    if (boundary === 'report-files-digest') f.report.sourceFilesDigest = hash('other');
    if (boundary === 'truncated-report') f.report.omittedResources = 1;
    if (boundary === 'dynamic-entry') f.report.issues.push({ path: 'main.gd', reason: 'dynamic_resource_load' });
    if (boundary === 'ambiguous-class') f.report.issues.push({ path: 'assets/motion/godot-import.gd',
      reason: 'ambiguous_global_class:Animation' });
    if (['reachable-manifest', 'reachable-helper'].includes(boundary)) f.report.resources.push({
      path: 'main.gd', fileSha256: f.source.files.find(v => v.path === 'main.gd')!.sha256,
      line: 1, kind: 'resource_literal', target: boundary === 'reachable-manifest' ? f.manifestPath : f.helperPath,
      exists: true, targetSha256: f.source.files.find(v =>
        v.path === (boundary === 'reachable-manifest' ? f.manifestPath : f.helperPath))!.sha256,
      consumerStaticEntryReachable: true,
    });
    f.store.put('engine-job', f.owner, f.engine);
    f.store.put('tool-detail', f.owner, f.detail);
    if (!['archive-sha', 'archive-scope'].includes(boundary)) {
      const text = JSON.stringify({ arguments: boundary === 'archive-arguments' ? { path: 'main.gd' } : {},
        result: { content: [{ type: 'text', text: JSON.stringify(f.report) }] }, isError: false });
      f.store.put('tool-payload', f.owner, { id: f.detail.id, text });
      f.store.put('tool-detail', f.owner, { ...f.detail, sha256: hash(text) });
    }
    assert.equal(godotMotionAssemblyEntry({ ...f, inspected: readCurrentGodotMotionEntry(f) }), undefined);
  });
}
