import test from 'node:test';
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { inspectContractSourceDependencies, type ContractSourcePacket } from '../apps/agent/game-contract-source-dependencies.ts';
import { inspectContractResourceDependencies } from '../apps/agent/game-contract-resource-dependencies.ts';
import { analyzeGameContractImpact } from '../apps/agent/game-contract-migration.ts';
import type { SubAgentTask } from '../packages/shared/collaboration.ts';
const sha = (v: string) => createHash('sha256').update(v).digest('hex');
function packet(files: Record<string, string>): ContractSourcePacket {
  const rows = Object.entries(files).sort(([a], [b]) => a < b ? -1 : a > b ? 1 : 0)
    .map(([path, text]) => ({ path, text, bytes: Buffer.byteLength(text), sha256: sha(text) }));
  const index = rows.map(({ text: _, ...f }) => f);
  return { protocol: 'game-contract-source-packet-v1', files: rows,
    snapshot: { files: index, sha256: sha(JSON.stringify(index)),
      totalBytes: index.reduce((n, f) => n + f.bytes, 0), excluded: [], excludedCount: 0 } };
}
test('HTML parser observes entity-decoded exact module URLs, inline imports/styles and dormant template content', () => {
  const report = inspectContractSourceDependencies(packet({
    'index.html': '<!doctype html><html><head><link rel="stylesheet" href="style.css"></head><body>' +
      '<!-- <script src="ghost.js"></script> --><template><script type="module" src="r&#117;les.js"></script></template>' +
      '<script type="module">\nimport "./rules.js";\n</script><style>@import "more.css";</style></body></html>',
    'rules.js': 'export const x=1;', 'style.css': 'a{color:red}', 'more.css': 'a{color:blue}',
  }));
  assert.equal(report.complete, true, JSON.stringify(report.unknowns));
  for (const [producer, kind] of [['rules.js', 'html-script'], ['rules.js', 'static-import'],
    ['style.css', 'html-resource'], ['more.css', 'css-resource']])
    assert(report.edges.some(e => e.producerPath === producer && e.consumerPath === 'index.html' && e.kind === kind));
  assert.equal(report.edges.some(e => e.producerPath === 'ghost.js'), false);
});
test('CSS parser follows imports, nested URL values and image-set strings without matching comments or quoted fake code', () => {
  const files = [
    { path: 'style.css', text: '@import "base.css" screen; /* url(ghost.png) */' +
      'a{--x:"url(ghost.png)";background: image-set("art.png" 1x, url("art2.png") 2x)}' +
      '@supports (background: url("art.png")){a{background:url(#local)}}' },
    { path: 'base.css', text: 'a{color:red}' },
  ];
  const report = inspectContractResourceDependencies(files,
    new Set(['style.css', 'base.css', 'art.png', 'art2.png']), 100000);
  assert.deepEqual(report.unknowns, []);
  assert.deepEqual(report.edges.map(e => e.producerPath).sort(), ['art.png', 'art2.png', 'base.css']);
});
test('Godot references retain configuration/autoload, external IDs, literal loads and global class inheritance', () => {
  const report = inspectContractSourceDependencies(packet({
    'project.godot': '[application]\nrun/main_scene="res://main.tscn"\n[autoload]\nRules="*res://rules.gd"\n',
    'main.tscn': '[gd_scene load_steps=2 format=3]\n[ext_resource type="Script" path="res://view.gd" id="1"]\n' +
      '[node name="Main" type="Node"]\nscript=ExtResource("1")\n',
    'rules.gd': 'extends Node\nclass_name Rules\nconst DAMAGE=2\n',
    'view.gd': 'extends Rules\nconst Art=preload("res://art.tres")\n',
    'art.tres': '[gd_resource type="Resource" format=3]\n[resource]\n',
  }));
  assert.equal(report.complete, true, JSON.stringify(report.unknowns));
  for (const [producer, consumer, kind] of [['main.tscn', 'project.godot', 'godot-resource'],
    ['rules.gd', 'project.godot', 'godot-resource'], ['view.gd', 'main.tscn', 'godot-resource'],
    ['rules.gd', 'view.gd', 'godot-class'], ['art.tres', 'view.gd', 'godot-resource']])
    assert(report.edges.some(e => e.producerPath === producer && e.consumerPath === consumer && e.kind === kind));
});
for (const [path, text, reason] of [
  ['index.html', '<base href="./elsewhere/"><script type="module" src="rules.js"></script>', 'active-container'],
  ['index.html', '<script type="importmap">{"imports":{"rules":"rules.js"}}</script>', 'script-type'],
  ['index.html', '<script src="rules.js"></script>', 'script-type'],
  ['index.html', '<script type="module">import(name);</script>', 'calculated-or-optioned'],
  ['index.html', '<script type="module" src="rules.js" src="ghost.js"></script>', 'duplicate-attribute'],
  ['index.html', '<img srcset="rules.js 1x">', 'resource-list'],
  ['index.html', '<div onclick="load()">hi</div>', 'inline-execution'],
  ['index.html', '<script type="module" src="https://external.test/a.js"></script>', 'external-resource'],
  ['index.html', '<svg><script href="rules.js"></script></svg>', 'active-container'],
  ['style.css', '@import "\\72ules.js";', 'escaped-css'],
  ['style.css', 'a{background:url(var(--path))}', 'css-url'],
  ['style.css', 'a{background:url("missing.png")}', 'missing-exact-resource'],
  ['style.css', 'a{background:paint(foo)}', 'css-runtime'],
  ['style.css', 'a{background:URL("rules.js")', 'css-syntax'],
  ['view.gd', 'extends Node\nconst loader=load\n', 'godot-loader'],
  ['VIEW.GD', 'extends Node\nvar x=load(selected_path)\n', 'godot-loader'],
  ['view.gd', 'extends Node\nvar x=load("res://"+name)\n', 'godot-loader'],
  ['view.gd', 'extends Node\nvar x=ResourceLoader.load_threaded_request("res://rules.js")\n', 'runtime-loader'],
  ['view.gd', 'extends Node\nvar x=load("uid://resource")\n', 'external-resource'],
  ['view.gd', 'extends Node\nvar x=load("res:\\/\\/rules.js")\n', 'godot-loader'],
  ['art.tres', '[ext_resource type="Script" path="http://external/a.gd" id="1"]', 'external-resource'],
  ['art.tres', '[ext_resource type="Script" path="res://rules.js" uid="uid://1" id="1"]', 'identity-unresolved'],
  ['art.tres', '[resource]\nscript=ExtResource("missing")', 'id-unresolved'],
  ['art.tres', '[resource', 'delimiters-unresolved'],
  ['shader.gdshader', 'shader_type canvas_item;', 'unsupported-executable'],
  ['binary.res', 'binary', 'unsupported-executable'],
  ['script.cs', 'class Example {}', 'unsupported-executable'],
  ['icon.svg', '<svg/>', 'unsupported-executable'],
] as const)
  test('uncertain HTML/CSS/Godot reference refuses independence: ' + text, () => {
    const report = inspectContractSourceDependencies(packet({ [path]: text, 'rules.js': 'export const x=1;' }));
    assert.equal(report.complete, false);
    assert(report.unknowns.some(v => v.reason.includes(reason)), JSON.stringify(report.unknowns));
  });
test('Godot aliases/duplicate classes, complete inventory and parser exhaustion remain explicit unknowns', () => {
  const p = packet({ 'a.gd': 'extends Node\nclass_name Rules', 'b.gd': 'extends Node\nclass_name Rules',
    'index.html': '<div>'.repeat(50) + '</div>'.repeat(50) });
  assert(inspectContractSourceDependencies(p).unknowns.some(v => v.reason.includes('ambiguous-godot')));
  const report = inspectContractResourceDependencies(p.files, new Set(p.files.map(v => v.path)), 10);
  assert(report.unknowns.some(v => v.reason.includes('budget')));
  const omitted = structuredClone(p); omitted.files.pop();
  assert.throws(() => inspectContractSourceDependencies(omitted), /索引/);
});
test('Godot configuration consumers and embedded scripts cannot hide behind resource aliases or plain relative paths', () => {
  const report = inspectContractSourceDependencies(packet({
    'PROJECT.GODOT': '[application]\nrun/main_scene="main.tscn"\n[autoload]\nRules="*res://rules.gd";comment\n',
    'main.tscn': '[gd_scene format=3]\n[node name="Main" type="Node"]\n',
    'rules.gd': 'extends Node\n',
  }));
  assert.equal(report.complete, true, JSON.stringify(report.unknowns));
  assert(report.edges.some(v => v.producerPath === 'main.tscn' && v.consumerPath === 'PROJECT.GODOT'));
  assert(report.edges.some(v => v.producerPath === 'rules.gd' && v.consumerPath === 'PROJECT.GODOT'));
  const uncertain: Record<string, string>[] = [
    { 'project.godot': '[application]\nrun/main_scene=chosen_scene\n' },
    { 'script.tres': '[gd_resource type="GDScript" format=3]\n[resource]\ncode="extends Node"\n' },
  ];
  for (const source of uncertain) assert.equal(inspectContractSourceDependencies(packet(source)).complete, false);
});
test('CSS and Godot transitive source edges invalidate undeclared consumers while independent resources continue', () => {
  const before = { entry: 'index.html', observedFacts: ['Reference scope fixture'],
    modules: { rules: { path: 'rules.css', owner: 'gameplay', damage: 2 },
      view: { path: 'view.css', owner: 'framework' },
      palette: { path: 'assets/palette.css', owner: 'assets' },
      independent: { path: 'assets/independent.tres', owner: 'assets' } } };
  const after = structuredClone(before); after.modules.rules.damage = 3;
  const source = packet({ 'rules.css': 'a{color:red}', 'view.css': '@import "rules.css";',
    'assets/palette.css': '@import "../view.css";', 'assets/independent.tres': '[resource]\n' });
  const impact = (path: string) => analyzeGameContractImpact(JSON.stringify(before), JSON.stringify(after),
    { role: { id: 'assets' }, writePaths: [path] } as SubAgentTask, { baseline: source, main: source, branch: source });
  assert.equal(impact('assets/palette.css').compatible, false);
  assert.deepEqual(impact('assets/palette.css').affectedModules, ['palette', 'rules', 'view']);
  assert.equal(impact('assets/independent.tres').compatible, true);
});
