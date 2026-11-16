import { createHash } from 'node:crypto';
import { posix } from 'node:path';
import ts from 'typescript';
import type { EngineSnapshot } from './engine-snapshot.ts';
import type { IsolatedExecutor } from './isolation.ts';
import { resourcePath } from './resource-leases.ts';
import { inspectContractResourceDependencies } from './game-contract-resource-dependencies.ts';

export const contractSourceLimits = { files: 128, fileBytes: 256000, totalBytes: 2048000, nodes: 100000 };
const sha = (text: string) => createHash('sha256').update(text).digest('hex');
const digest = (value: unknown) => sha(JSON.stringify(value));
const js = /\.(?:[cm]?[jt]s|[jt]sx)$/iu;
// These may contain executable references. Unimplemented readers must not turn
// their absence from a JS graph into a proof of independence.
const executable = /\.(?:[cm]?[jt]s|[jt]sx|html?|css|gd|cs|tscn|tres|scn|res|godot|glsl|wgsl|gdshader|gdshaderinc|wasm|svg)$/iu;
export interface ContractSourcePacket {
  protocol: 'game-contract-source-packet-v1';
  snapshot: EngineSnapshot;
  files: Array<{ path: string; bytes: number; sha256: string; text: string }>;
}
export interface ContractSourceEdge {
  producerPath: string;
  consumerPath: string;
  kind: 'static-import' | 'dynamic-import' | 'html-script' | 'html-resource' |
    'css-resource' | 'godot-resource' | 'godot-class';
}
export interface ContractSourceDependencies {
  protocol: 'game-contract-source-links-v1';
  scope: 'enumerated-js-ts-imports-and-local-html-css-godot-references';
  snapshotSha256: string;
  edges: ContractSourceEdge[];
  unknowns: Array<{ path: string; reason: string; line?: number }>;
  complete: boolean;
  grantsAcceptance: false;
}
function must(value: unknown, reason: string): asserts value {
  if (!value) throw Object.assign(Error(reason), { code: 'GAME_CONTRACT_SOURCE_UNKNOWN', statusCode: 409 });
}
export function contractSourceInventory(snapshot: EngineSnapshot) {
  must(snapshot && Array.isArray(snapshot.files) && digest(snapshot.files) === snapshot.sha256 &&
    snapshot.totalBytes === snapshot.files.reduce((n, f) => n + f.bytes, 0) &&
    snapshot.files.every((f, i) => resourcePath(f.path) === f.path &&
      /^[a-f0-9]{64}$/u.test(f.sha256) && Number.isSafeInteger(f.bytes) && f.bytes >= 0 &&
      (!i || snapshot.files[i - 1].path < f.path)), '源码依赖快照索引无法认证');
  const files = snapshot.files.filter(f => executable.test(f.path));
  must(files.length <= contractSourceLimits.files &&
    files.every(f => f.bytes <= contractSourceLimits.fileBytes) &&
    files.reduce((n, f) => n + f.bytes, 0) <= contractSourceLimits.totalBytes,
    '源码依赖采集超限，未省略文件或推断无关');
  return files;
}
/** Reads only a caller-authenticated actual project root. No imported path is
 * used as a filesystem read, no module is evaluated, and no external fetch occurs. */
export async function collectContractSourcePacket(executor: IsolatedExecutor, root: string,
  snapshot: EngineSnapshot, signal?: AbortSignal): Promise<ContractSourcePacket> {
  contractSourceInventory(snapshot);
  signal?.throwIfAborted();
  const packet = await executor.file<ContractSourcePacket>(root, false,
    'read_contract_source_packet', { expectedSourceSha256: snapshot.sha256 }, signal);
  must(digest(packet.snapshot) === digest(snapshot), '源码依赖工程在采集期间变化');
  // Reauthenticate the worker's bytes; an unknown syntax report is separately
  // refused by the migration analyzer, never silently upgraded here.
  inspectContractSourceDependencies(packet);
  return packet;
}
/** Inventory completeness is checked separately from syntax/link coverage.
 * "complete" covers enumerated imports and literal HTML/CSS/Godot references,
 * never arbitrary runtime dataflow, injected callbacks, complete GDScript
 * syntax, gameplay semantics or reference fidelity. */
export function inspectContractSourceDependencies(packet: ContractSourcePacket): ContractSourceDependencies {
  must(packet?.protocol === 'game-contract-source-packet-v1' && Array.isArray(packet.files),
    '缺少实际源码依赖原文');
  const inventory = contractSourceInventory(packet.snapshot);
  must(packet.files.length === inventory.length && packet.files.every((f, i) =>
    f.path === inventory[i].path && f.bytes === inventory[i].bytes && f.sha256 === inventory[i].sha256 &&
    typeof f.text === 'string' && Buffer.byteLength(f.text) === f.bytes && sha(f.text) === f.sha256),
    '源码依赖原文与完整执行文件索引不符');
  const edges: ContractSourceEdge[] = [], unknowns: ContractSourceDependencies['unknowns'] = [];
  const paths = new Set(packet.snapshot.files.map(f => f.path));
  const resources = inspectContractResourceDependencies(packet.files, paths, contractSourceLimits.nodes);
  edges.push(...resources.edges); unknowns.push(...resources.unknowns);
  let nodes = 0;
  const unknown = (path: string, reason: string, line?: number) => {
    if (!unknowns.some(v => v.path === path && v.reason === reason && v.line === line))
      unknowns.push({ path, reason, ...(line === undefined ? {} : { line }) });
  };
  for (const file of [...packet.files, ...resources.inlineScripts]) {
    if (!js.test(file.path) && !('lineOffset' in file)) {
      if (/\.(?:html?|css|gd|tscn|tres|godot)$/iu.test(file.path)) continue;
      unknown(file.path, 'unsupported-executable-reference-format'); continue;
    }
    const source = ts.createSourceFile(file.path + ('lineOffset' in file ? '.js' : ''),
      file.text, ts.ScriptTarget.ESNext, true);
    const diagnostics = (source as ts.SourceFile & { parseDiagnostics: readonly ts.Diagnostic[] }).parseDiagnostics;
    if (diagnostics.length) { unknown(file.path, 'source-syntax-unresolved'); continue; }
    const line = (node: ts.Node) => source.getLineAndCharacterOfPosition(node.getStart(source)).line + 1 +
      ('lineOffset' in file ? file.lineOffset : 0);
    const edge = (specifier: string, node: ts.Node, kind: ContractSourceEdge['kind']) => {
      if (!specifier.startsWith('./') && !specifier.startsWith('../') ||
        /[\\\u0000-\u001f\u007f?#]/u.test(specifier)) {
        unknown(file.path, 'unresolved-or-external-import', line(node)); return;
      }
      const target = posix.normalize(posix.join(posix.dirname(file.path), specifier));
      if (target.startsWith('../') || target === '..' || !paths.has(target)) {
        unknown(file.path, 'missing-exact-import-target', line(node)); return;
      }
      if (!edges.some(e => e.producerPath === target && e.consumerPath === file.path && e.kind === kind))
        edges.push({ producerPath: target, consumerPath: file.path, kind });
    };
    const visit = (node: ts.Node) => {
      if (++nodes > contractSourceLimits.nodes) return;
      if (ts.isImportDeclaration(node) || ts.isExportDeclaration(node)) {
        if (ts.isExportDeclaration(node) && node.isTypeOnly ||
          ts.isImportDeclaration(node) && node.importClause?.isTypeOnly) return;
        const clause = ts.isImportDeclaration(node) ? node.importClause : undefined;
        if (clause && !clause.name && clause.namedBindings && ts.isNamedImports(clause.namedBindings) &&
          clause.namedBindings.elements.length && clause.namedBindings.elements.every(v => v.isTypeOnly)) return;
        if (ts.isExportDeclaration(node) && node.exportClause && ts.isNamedExports(node.exportClause) &&
          node.exportClause.elements.length && node.exportClause.elements.every(v => v.isTypeOnly)) return;
        if (node.moduleSpecifier && ts.isStringLiteral(node.moduleSpecifier))
          edge(node.moduleSpecifier.text, node, 'static-import');
      }
      if (ts.isImportEqualsDeclaration(node) || ts.isExportAssignment(node) && node.isExportEquals)
        unknown(file.path, 'commonjs-module-form', line(node));
      if (ts.isCallExpression(node) && node.expression.kind === ts.SyntaxKind.ImportKeyword) {
        const target = node.arguments[0];
        if (node.arguments.length === 1 && target &&
          (ts.isStringLiteral(target) || ts.isNoSubstitutionTemplateLiteral(target)))
          edge(target.text, node, 'dynamic-import');
        else unknown(file.path, 'calculated-or-optioned-dynamic-import', line(node));
      }
      // Aliases are unsafe too: observing `const load = fetch` is already a
      // reason not to assert independence. Comments and strings are AST data.
      if (ts.isIdentifier(node) &&
        ['require', 'eval', 'Function', 'Worker', 'SharedWorker', 'fetch', 'XMLHttpRequest',
          'importScripts', 'System', 'globalThis', 'window'].includes(node.text))
        unknown(file.path, 'unclassified-runtime-loader-or-global:' + node.text, line(node));
      if (ts.isIdentifier(node) && ['document', 'module', 'exports'].includes(node.text))
        unknown(file.path, 'unclassified-runtime-module-or-dom:' + node.text, line(node));
      ts.forEachChild(node, visit);
    };
    visit(source);
    if (nodes > contractSourceLimits.nodes) { unknown(file.path, 'source-ast-budget-exceeded'); break; }
  }
  edges.sort((a, b) => JSON.stringify(a).localeCompare(JSON.stringify(b)));
  return { protocol: 'game-contract-source-links-v1',
    scope: 'enumerated-js-ts-imports-and-local-html-css-godot-references',
    snapshotSha256: packet.snapshot.sha256, edges, unknowns, complete: !unknowns.length,
    grantsAcceptance: false };
}
