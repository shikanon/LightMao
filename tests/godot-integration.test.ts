import test from 'node:test';
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { mkdir, mkdtemp, readFile, rm, symlink, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import {
  analyzeGodotIntegration, godotIntegrationLimits, godotSourceFilesDigest,
  inspectGodotIntegrationProject,
} from '../apps/agent/godot-integration.ts';
import { godotIntegrationContext } from '../apps/agent/godot-integration-context.ts';
import { inspectGodotIntegration, projectPath, readProjectFile } from '../apps/agent/sandbox.ts';
import { snapshotEngineProject, type EngineSnapshot } from '../apps/agent/engine-snapshot.ts';

const sha = (v: string) => createHash('sha256').update(v).digest('hex');
const base = {
  'project.godot': '[application]\nrun/main_scene="res://Main.tscn"\n[autoload]\nAudio="*res://audio.gd"\n',
  'Main.tscn': '[gd_scene format=3]\n[ext_resource type="Script" path="res://main.gd" id="1"]\n',
  'main.gd': 'extends Node2D\nvar sim = preload("res://sim.gd").new()\n',
  'sim.gd': 'extends RefCounted\n',
  'audio.gd': 'extends Node\n',
  'view.gd': 'extends Node2D\nclass_name BattleView\nvar tex = load("res://assets/hero.png")\n',
};
function input(contents: Record<string, string>) {
  const files = Object.entries(contents).sort(([a], [b]) => a < b ? -1 : a > b ? 1 : 0)
    .map(([path, text]) => ({ path, bytes: Buffer.byteLength(text), sha256: sha(text) }));
  const source: EngineSnapshot = { files, sha256: sha(JSON.stringify(files)),
    totalBytes: files.reduce((n, f) => n + f.bytes, 0), excluded: [], excludedCount: 0 };
  return { source, texts: Object.entries(contents).filter(([path]) =>
    path === 'project.godot' || /\.(gd|tscn|tres)$/u.test(path))
    .map(([path, text]) => ({ path, text, sha256: sha(text) })) };
}
function analyze(contents: Record<string, string>, entry = 'project.godot') {
  const { source, texts } = input(contents);
  return analyzeGodotIntegration(entry, source, texts);
}
test('static entry chain and autoload expose an orphan view without accepting runtime integration', () => {
  const r = analyze(base);
  assert.equal(r.modules.find(m => m.path === 'view.gd')!.staticEntryReachable, false);
  assert.equal(r.modules.find(m => m.path === 'sim.gd')!.staticEntryReachable, true);
  assert.equal(r.modules.find(m => m.path === 'audio.gd')!.staticEntryReachable, true);
  assert.equal(r.resources.find(r => r.target === 'assets/hero.png')!.exists, false);
  assert.equal(r.resources.find(r => r.target === 'assets/hero.png')!.consumerStaticEntryReachable, false);
  assert.equal(r.executed, false); assert.equal(r.grantsAcceptance, false);
  assert.equal(r.sourceFilesDigest, godotSourceFilesDigest(input(base).source.files.map(f => [f.path, f.sha256])));
  const linked = analyze({ ...base, 'main.gd': base['main.gd'] + 'var view = BattleView.new()\n' });
  assert.equal(linked.modules.find(m => m.path === 'view.gd')!.staticEntryReachable, true);
  assert.equal(linked.resources.find(r => r.target === 'assets/hero.png')!.exists, false);
});
test('comments, fake quoted code, member properties and resource strings cannot manufacture a class/loader edge', () => {
  const r = analyze({ ...base, 'main.gd': base['main.gd'] +
    '# var view = BattleView.new()\n' +
    'var note = """BattleView.new()\nload("res://view.gd")"""\n' +
    'var value = obj.BattleView\nvar path = "res://view.gd"\n' });
  assert.equal(r.modules.find(m => m.path === 'view.gd')!.staticEntryReachable, false);
  assert.equal(r.resources.find(r => r.path === 'main.gd' && r.target === 'view.gd')!.kind, 'resource_literal');
  assert(!r.resources.some(r => r.path === 'main.gd' && r.target === 'view.gd' && r.kind === 'load'));
});
test('dynamic load, UID entry, shadowed loader and ambiguous global classes stay unknown', () => {
  const r = analyze({ ...base,
    'project.godot': '[application]\nrun/main_scene="uid://unknown"\n',
    'main.gd': 'extends Node2D\nvar x = load(path)\nvar prefix = "res://"\n',
    'other.gd': 'class_name BattleView\nextends Node2D\n',
    'custom.gd': 'extends Node\nfunc load(path):\n\treturn path\nvar x = load("res://view.gd")\n',
  });
  assert.equal(r.complete, false);
  for (const reason of ['dynamic_resource_load', 'non_res_resource_path',
    'shadowed_resource_loader', 'ambiguous_global_class:BattleView', 'main_scene_not_resolved',
    'dynamic_or_directory_resource_literal'])
    assert(r.issues.some(i => i.reason === reason), reason);
  assert.equal(r.resources.find(r => r.path === 'custom.gd')!.kind, 'resource_literal');
});
test('embedded multiline scene text cannot manufacture an external resource header', () => {
  const r = analyze({ ...base, 'Main.tscn': '[gd_scene format=3]\nsource_code="quoted code\n' +
    '[ext_resource type=\\"Script\\" path=\\"res://view.gd\\" id=\\"2\\"]\nend"\n' });
  assert.equal(r.modules.find(m => m.path === 'view.gd')!.staticEntryReachable, false);
  assert(r.issues.some(i => i.reason === 'embedded_or_multiline_resource'));
});
test('resource traversal, sensitive targets and forged source SHA are refused before a diagnostic is returned', () => {
  for (const p of ['../view.gd', 'docs/password.md', '.env', 'credentials/key', '/view.gd']) {
    assert.throws(() => analyze({ ...base, 'main.gd': 'var x=load("res://' + p + '")\n' }),
      { code: 'PROJECT_PATH_FORBIDDEN' });
  }
  const { source, texts } = input(base);
  assert.throws(() => analyzeGodotIntegration('project.godot', { ...source, sha256: sha('forged') }, texts),
    /完整工程指纹/u);
  assert.throws(() => analyzeGodotIntegration('project.godot', source,
    texts.map(f => f.path === 'main.gd' ? { ...f, text: f.text + '#' } : f)), /字节不符/u);
});
test('large diagnostics and context projections retain whole rows, honest omissions and original static scope', () => {
  const many = { ...base, 'view.gd': base['view.gd'] +
    Array.from({ length: 255 }, (_, i) => 'var p' + i + ' = "res://assets/missing-' + i + '.png"\n').join('') };
  const r = analyze(many);
  assert.equal(r.complete, false);
  assert(Buffer.byteLength(JSON.stringify(r)) <= godotIntegrationLimits.outputBytes);
  assert(r.omittedResources + r.omittedIssues > 0);
  const short = godotIntegrationContext(r, 4800)!;
  assert(short.length <= 4800);
  const parsed = JSON.parse(short);
  assert.equal(parsed.grantsAcceptance, false);
  assert.equal(parsed.complete, false);
  assert.equal(parsed.resources.length + parsed.omittedResources, r.resources.length + r.omittedResources);
  assert.equal(parsed.modules.find((m: any) => m.path === 'view.gd').staticEntryReachable, false);
  assert.equal(godotIntegrationContext({ ...r, executed: true }, 4800), undefined);
});
async function fixture(fn: (dir: string) => Promise<void>) {
  const dir = await mkdtemp('/tmp/lm-godot-integration-policy-');
  try {
    for (const [path, text] of Object.entries(base)) await writeFile(join(dir, path), text);
    await fn(dir);
  } finally { await rm(dir, { recursive: true, force: true }); }
}
test('actual readonly project inspector preserves bytes and rejects unsupported args, cancellation and links', async () => {
  await fixture(async dir => {
    const before = await snapshotEngineProject(dir, false, false);
    const r = await inspectGodotIntegration(dir, {});
    assert.equal(r.sourceSnapshotSha256, before.sha256);
    assert.equal((await snapshotEngineProject(dir, false, false)).sha256, before.sha256);
    await assert.rejects(inspectGodotIntegration(dir, { path: '../main.gd' }), { code: 'PROJECT_PATH_FORBIDDEN' });
    await assert.rejects(inspectGodotIntegration(dir, { arbitrary: 'ignored' }));
    await assert.rejects(inspectGodotIntegration(dir, {}, AbortSignal.abort()));
    await symlink(join(dir, 'sim.gd'), join(dir, 'link.gd'));
    await assert.rejects(inspectGodotIntegration(dir, {}), { code: 'ENGINE_SNAPSHOT_REJECTED' });
  });
});
test('actual source change and appearance of a missing resource invalidate the entire read result', async () => {
  for (const race of ['source', 'missing-resource'] as const) await fixture(async dir => {
    let changed = false;
    await assert.rejects(inspectGodotIntegrationProject(dir, {}, {
      path: p => projectPath(dir, p), snapshot: () => snapshotEngineProject(dir, false, false),
      read: async p => {
        const current = await readProjectFile(dir, p);
        if (!changed && p === 'view.gd') {
          changed = true;
          if (race === 'source') await writeFile(join(dir, 'main.gd'), base['main.gd'] + '# race\n');
          else {
            await mkdir(join(dir, 'assets'));
            await writeFile(join(dir, 'assets/hero.png'), 'actual concurrent resource');
          }
        }
        return current;
      },
    }), { code: 'PROJECT_GODOT_SOURCE_CHANGED' });
    assert(changed);
    assert.equal(await readFile(join(dir, 'view.gd'), 'utf8'), base['view.gd']);
  });
});
test('files over the native text budget remain unread and cannot turn the static report complete', async () => {
  await fixture(async dir => {
    await writeFile(join(dir, 'large.gd'), '#'.repeat(godotIntegrationLimits.fileBytes + 1));
    const r = await inspectGodotIntegration(dir, {});
    assert.equal(r.complete, false);
    assert(r.issues.some(i => i.path === 'large.gd' && i.reason === 'source_budget'));
    assert(!r.modules.some(m => m.path === 'large.gd'));
  });
});
