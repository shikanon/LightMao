import test from 'node:test';
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { inspectContractSourceDependencies, contractSourceLimits,
  type ContractSourcePacket } from '../apps/agent/game-contract-source-dependencies.ts';
import { analyzeGameContractImpact } from '../apps/agent/game-contract-migration.ts';
import type { SubAgentTask } from '../packages/shared/collaboration.ts';

const hash = (value: string) => createHash('sha256').update(value).digest('hex');
function packet(files: Record<string, string>): ContractSourcePacket {
  const rows = Object.entries(files).sort(([a], [b]) => a < b ? -1 : a > b ? 1 : 0)
    .map(([path, text]) => ({ path, text, bytes: Buffer.byteLength(text), sha256: hash(text) }));
  const index = rows.map(({ text: _, ...f }) => f);
  return { protocol: 'game-contract-source-packet-v1', files: rows,
    snapshot: { files: index, sha256: hash(JSON.stringify(index)), excluded: [], excludedCount: 0,
      totalBytes: index.reduce((n, f) => n + f.bytes, 0) } };
}
test('AST imports include reexports, side effects and literal dynamic targets; comments/types never create edges', () => {
  const source = packet({
    'src/a.ts': 'export const x=1;',
    'src/b.ts': '/* import("../ghost.ts") */\nimport type {Missing} from "../types.ts";\n' +
      'export type {Missing} from "../types.ts"; import "./a.ts"; export {x} from "./a.ts";\n' +
      'export async function load(){return import(`./a.ts`);}\nconst text="require(\\"ghost\\")";',
  });
  const report = inspectContractSourceDependencies(source);
  assert.equal(report.complete, true);
  assert.deepEqual(report.edges, [
    { producerPath: 'src/a.ts', consumerPath: 'src/b.ts', kind: 'dynamic-import' },
    { producerPath: 'src/a.ts', consumerPath: 'src/b.ts', kind: 'static-import' },
  ]);
  assert.equal(report.grantsAcceptance, false);
});
for (const code of ['import(name)', 'import("./a.js", {with:{type:"json"}})',
  'require("./a.js")', 'const loader=fetch;', 'new Worker("./a.js")',
  'const loader=globalThis.fetch;', 'module.exports={};', 'eval("code")',
  'export {x} from "remote-package";', 'export {x} from "./missing.js";',
  'export {x} from "./a.js?version=2";', 'export {']) {
  test('unclassified loader/link/syntax refuses source compatibility: ' + code, () => {
    assert.equal(inspectContractSourceDependencies(packet({ 'a.js': 'export const x=1;', 'b.js': code })).complete, false);
  });
}
test('incomplete inventory, altered original bytes and exceeded budgets cannot be positive evidence', () => {
  const source = packet({ 'a.js': 'export const x=1;', 'b.js': 'export const x=2;' });
  const omitted = structuredClone(source); omitted.files.pop();
  assert.throws(() => inspectContractSourceDependencies(omitted), /索引/);
  const tampered = structuredClone(source); tampered.files[0].text = 'export const x=3;';
  assert.throws(() => inspectContractSourceDependencies(tampered), /索引/);
  assert.throws(() => inspectContractSourceDependencies(packet({
    'huge.js': ' '.repeat(contractSourceLimits.fileBytes + 1),
  })), /超限/);
  for (const [path, text] of [['index.html', '<iframe srcdoc="&lt;script&gt;alert(1)&lt;/script&gt;">'],
    ['style.css', '@import "rules.css";'], ['gameplay.gd', 'extends ExternalUnknownClass']])
    assert.equal(inspectContractSourceDependencies(packet({ [path]: text })).complete, false);
});
test('source-only transitive consumers and upstream source conflicts are included in D08 impact', () => {
  const before = { entry: 'index.html', observedFacts: ['Fixture source only.'], timeUnit: 'seconds',
    modules: {
      rules: { path: 'rules.js', owner: 'gameplay', damage: 2 },
      view: { path: 'view.js', owner: 'framework' },
      palette: { path: 'assets/palette.js', owner: 'assets' },
    } };
  const after = structuredClone(before); after.modules.rules.damage = 3;
  const source = packet({ 'rules.js': 'export const damage=2;',
    'view.js': 'export {damage} from "./rules.js";',
    'assets/palette.js': 'export {damage} from "../view.js";' });
  const task = { role: { id: 'assets' }, writePaths: ['assets/palette.js'] } as SubAgentTask;
  const impact = analyzeGameContractImpact(JSON.stringify(before), JSON.stringify(after), task,
    { baseline: source, main: source, branch: source });
  assert.equal(impact.compatible, false);
  assert.deepEqual(impact.affectedModules, ['palette', 'rules', 'view']);
  assert.deepEqual(impact.consumedPaths, ['assets/palette.js', 'rules.js', 'view.js']);
  assert.equal(analyzeGameContractImpact(JSON.stringify(before), JSON.stringify(after), task).compatible, false);
});
