import { createHash } from 'node:crypto';
import { posix } from 'node:path';
import ts from 'typescript';
import { namespaceMemberAccess } from './module-namespace-access.ts';
import {
  importedFunctionCall, concreteFunctionSource, collectParameterRead,
  type ModuleCallObservation, type FunctionSource,
} from './module-call-source.ts';
import { ModuleReturnSourceCollector, type ReturnedMethodObservation } from './module-return-source.ts';
import { ModuleExpressionSourceCollector } from './module-expression-source.ts';
import { ModuleObjectSourceCollector } from './module-object-source.ts';
import { ModuleParameterSourceCollector } from './module-parameter-source.ts';
import { ModuleBindingSourceCollector } from './module-binding-source.ts';
import {
  packagedModuleSurfaceSchema, packagedModuleLimits, type VerifiedPackagedModule,
} from './frontend-module-surface.ts';

export const moduleLinkLimits = {
  fileBytes: 128000, files: 24, sourceBytes: 1024 * 1024,
  links: 256, nodes: 80000, names: 512, outputBytes: 16 * 1024,
} as const;
export const moduleSourceExtension = /\.(?:[cm]?[jt]s|[jt]sx)$/i;
const digest = (value: string) => createHash('sha256').update(value).digest('hex');
const prefix = '/__lightmao_modules__/';
export interface ModuleSnapshot {
  path: string;
  text: string;
  bytes: number;
  sha256: string;
}
export interface ModuleLinkIssue {
  path: string;
  reason: string;
  specifier?: string;
}
export interface ModuleLinkDiagnostic {
  kind: 'missing_named_export' | 'missing_default_export' | 'ambiguous_export';
  code?: number;
  path: string;
  fileSha256: string;
  line: number;
  column: number;
  requested: string;
  providerPath: string;
  providerSha256: string;
  publicNames: string[];
  publicNamesOmitted: number;
  message: string;
}
export interface ModuleNamespaceObservation {
  kind: 'absent_namespace_member';
  path: string; fileSha256: string; line: number; column: number;
  requested: string; providerPath: string; providerSha256: string;
  publicNames: string[]; publicNamesOmitted: number;
  access: 'static-namespace' | 'awaited-literal-import';
  executionObserved: false; acceptance: false;
}
export interface ModuleLinkReport {
  protocolVersion: 'module-links-v1';
  entry: string;
  scope: 'outgoing-static-relative-esm-runtime-links';
  resolution: 'exact-relative-file; no bundler or package resolution';
  compilerVersion: string;
  sourceSnapshotSha256: string;
  sourceObservationFocus?: {line:number;column:number};
  files: Omit<ModuleSnapshot, 'text'>[];
  filesOmitted: number;
  packagedModules?: (Omit<VerifiedPackagedModule, 'names'> &
    { publicNames: string[]; publicNamesOmitted: number })[];
  status: 'faults' | 'unknown' | 'no_confirmed_fault';
  complete: boolean;
  checkedBindings: number;
  staticLinks: number;
  typeOnlyBindingsIgnored: number;
  diagnostics: ModuleLinkDiagnostic[];
  diagnosticsOmitted: number;
  namespaceObservations?: ModuleNamespaceObservation[];
  namespaceObservationsOmitted?: number;
  callObservations?: ModuleCallObservation[];
  callObservationsOmitted?: number;
  returnedMethodObservations?: ReturnedMethodObservation[];
  returnedMethodObservationsOmitted?: number;
  expressionEvidenceOmitted?: number;
  objectEvidenceOmitted?: number;
  parameterEvidenceOmitted?: number;
  bindingEvidenceOmitted?: number;
  issues: ModuleLinkIssue[];
  issuesOmitted: number;
  executed: false;
  emitted: false;
  externalReads: false;
  acceptance: 'static links only; not execution, gameplay or fidelity';
}
type Request = { name: string; start: number; end: number };
type Edge = {
  specifier: string; target?: string; requests: Request[];
};
type Binding = { local: string } | { edge: Edge; name: string };
type Info = {
  file: Omit<ModuleSnapshot, 'text'>; source: ts.SourceFile; edges: Edge[];
  explicit: Map<string, Binding>; stars: Edge[];
  exports: Map<string, Set<string>>; exportUnknown: boolean; unsafe: boolean;
  namespaceReads: ReturnType<typeof namespaceMemberAccess>[];
  calls: NonNullable<ReturnType<typeof importedFunctionCall>>[];
  functions: Map<string, FunctionSource>;
  returnSources?: ModuleReturnSourceCollector;
  expressionSources?: ModuleExpressionSourceCollector;
  objectSources?: ModuleObjectSourceCollector;
  parameterSources?: ModuleParameterSourceCollector;
  bindingSources?: ModuleBindingSourceCollector;
};

/** Normalizes only relative source links. It never guesses extensions or reads files. */
export function relativeModulePath(from: string, specifier: string): string | undefined {
  if (!specifier.startsWith('./') && !specifier.startsWith('../')) return;
  if (/[\\\u0000-\u001f\u007f?#]/u.test(specifier) || specifier.length > 400) return;
  const path = posix.normalize(posix.join(posix.dirname(from), specifier));
  if (path === '..' || path.startsWith('../') || path.startsWith('/') || path.length > 400) return;
  return path;
}
function sourceOf(file: Pick<ModuleSnapshot, 'path' | 'text'>) {
  return ts.createSourceFile(prefix + file.path, file.text, ts.ScriptTarget.ESNext, true);
}
/** Only an actual import call with a literal target; no expression evaluation. */
function literalDynamicSpecifier(node: ts.Node): string | undefined {
  if (!ts.isCallExpression(node) || node.expression.kind !== ts.SyntaxKind.ImportKeyword) return;
  const target = node.arguments[0];
  return target && (ts.isStringLiteral(target) || ts.isNoSubstitutionTemplateLiteral(target))
    ? target.text : undefined;
}
export type ModuleDependencyBudget = { nodes: number; limited: boolean };
/** Static links first, then literal dynamic targets within the same AST bound.
 * Import types, comments and calculated targets never become file reads. */
export function moduleDependencies(
  file: Pick<ModuleSnapshot, 'path' | 'text'>,
  budget: ModuleDependencyBudget = { nodes: 0, limited: false },
) {
  const source = sourceOf(file);
  const specifiers = source.statements.flatMap((node) => {
    if (ts.isImportDeclaration(node) && ts.isStringLiteral(node.moduleSpecifier)) {
      const clause = node.importClause;
      if (clause?.isTypeOnly) return [];
      if (clause && !clause.name && clause.namedBindings &&
          ts.isNamedImports(clause.namedBindings) &&
          clause.namedBindings.elements.every((item) => item.isTypeOnly)) return [];
      return [node.moduleSpecifier.text];
    }
    if (ts.isExportDeclaration(node) && !node.isTypeOnly &&
        node.moduleSpecifier && ts.isStringLiteral(node.moduleSpecifier)) {
      if (node.exportClause && ts.isNamedExports(node.exportClause) &&
          node.exportClause.elements.every((item) => item.isTypeOnly)) return [];
      return [node.moduleSpecifier.text];
    }
    return [];
  });
  const visit = (node: ts.Node) => {
    if (budget.limited) return;
    if (++budget.nodes > moduleLinkLimits.nodes) { budget.limited = true; return; }
    const specifier = literalDynamicSpecifier(node);
    if (specifier !== undefined && specifiers.length <= moduleLinkLimits.links)
      specifiers.push(specifier);
    ts.forEachChild(node, visit);
  };
  visit(source);
  return specifiers;
}
function bindingNames(name: ts.BindingName): string[] {
  return ts.isIdentifier(name) ? [name.text] : name.elements.flatMap((item) =>
    ts.isOmittedExpression(item) ? [] : bindingNames(item.name));
}
function hasModifier(node: ts.Node, kind: ts.SyntaxKind) {
  return ts.canHaveModifiers(node) && !!ts.getModifiers(node)?.some((item) => item.kind === kind);
}

/** Verified memory only: the compiler host has no fallback to ts.sys or disk. */
export function analyzeModuleSnapshots(
  entry: string, files: ModuleSnapshot[], loaderIssues: ModuleLinkIssue[] = [],
  packaged: VerifiedPackagedModule[] = [],
  sourceObservationFocus?: {line:number;column:number},
): ModuleLinkReport {
  if(sourceObservationFocus&&(!Number.isInteger(sourceObservationFocus.line)||
    !Number.isInteger(sourceObservationFocus.column)||sourceObservationFocus.line<1||
    sourceObservationFocus.column<1||sourceObservationFocus.line>moduleLinkLimits.fileBytes||
    sourceObservationFocus.column>moduleLinkLimits.fileBytes))throw Error('Invalid source observation focus');
  if (!files.length && !packaged.length || files.length + packaged.length > moduleLinkLimits.files ||
      files.reduce((sum, file) => sum + file.bytes, 0) > moduleLinkLimits.sourceBytes)
    throw Error('Module snapshot exceeds source bounds');
  if (packaged.length > packagedModuleLimits.files ||
    packaged.reduce((n, f) => n + f.bytes, 0) > packagedModuleLimits.bytes)
    throw Error('Packaged module snapshot exceeds library bounds');
  const sources = new Map<string, ts.SourceFile>();
  for (const file of files) {
    if (!file.path || file.path.length > 400 || /[\\\0]/u.test(file.path) ||
        posix.normalize(file.path) !== file.path || file.path.startsWith('/') ||
        file.path.startsWith('../') || !moduleSourceExtension.test(file.path) ||
        file.bytes !== Buffer.byteLength(file.text) || file.bytes > moduleLinkLimits.fileBytes ||
        digest(file.text) !== file.sha256 || sources.has(prefix + file.path))
      throw Error('Module snapshot identity is invalid');
    sources.set(prefix + file.path, sourceOf(file));
  }
  const packagedPaths = new Set<string>();
  for (const { path, ...surface } of packaged) {
    packagedModuleSurfaceSchema.parse(surface);
    if (!path || path.length > 400 || /[\\\0]/u.test(path) ||
      posix.normalize(path) !== path || path.startsWith('/') || path.startsWith('../') ||
      !moduleSourceExtension.test(path) || sources.has(prefix + path) || packagedPaths.has(path))
      throw Error('Packaged module identity is invalid');
    packagedPaths.add(path);
  }
  if (!sources.has(prefix + entry) && !packagedPaths.has(entry))
    throw Error('Entry is not in the verified snapshot');
  const host: ts.CompilerHost = {
    getSourceFile: (path) => sources.get(path),
    getDefaultLibFileName: () => prefix + 'forbidden-lib',
    writeFile: () => { throw Error('Module inspection must never emit'); },
    getCurrentDirectory: () => prefix,
    getDirectories: () => [],
    fileExists: (path) => sources.has(path),
    readFile: (path) => sources.get(path)?.text,
    getCanonicalFileName: (path) => path,
    useCaseSensitiveFileNames: () => true,
    getNewLine: () => '\n',
    resolveModuleNames: (names, containingFile) => names.map((name) => {
      const path = relativeModulePath(containingFile.slice(prefix.length), name);
      return path && sources.has(prefix + path)
        ? { resolvedFileName: prefix + path }
        : undefined;
    }),
  };
  const program = ts.createProgram([...sources.keys()], {
    allowJs: true, checkJs: true, noLib: true, noEmit: true, types: [],
    target: ts.ScriptTarget.ESNext, module: ts.ModuleKind.ESNext,
  }, host);
  const checker = program.getTypeChecker();
  const issues = [...loaderIssues];
  const infos = new Map<string, Info>();
  // No synthetic implementation or compiler stub is supplied. Only the
  // actual library identity and authenticated emitted public bindings enter
  // this graph; the index does not check method signatures or execution.
  for (const surface of packaged) {
    const { path, sha256, bytes, names } = surface;
    infos.set(path, {
      file: { path, sha256, bytes }, source: sourceOf({ path, text: '' }), edges: [], stars: [],
      explicit: new Map(names.map(name => [name, { local: path + '#' + name }])),
      exports: new Map(), exportUnknown: false, unsafe: false, namespaceReads: [],
      calls: [], functions: new Map(),
    });
  }
  let nodes = 0, links = 0, dynamicLinks = 0, ignored = 0, nodeLimited = false;
  const issue = (path: string, reason: string, specifier?: string) => {
    issues.push({ path, reason, ...(specifier === undefined ? {} : { specifier }) });
  };
  for (const file of files) {
    const source = sources.get(prefix + file.path)!;
    const info: Info = {
      file, source, edges: [], explicit: new Map(), stars: [],
      exports: new Map(), exportUnknown: false, unsafe: false, namespaceReads: [],
      calls: [], functions: new Map(),
    };
    infos.set(file.path, info);
    if (program.getSyntacticDiagnostics(source).length) {
      info.exportUnknown = true;
      info.unsafe = true;
      issue(file.path, 'parse_errors');
    }
    const locals = new Map<string, Binding>();
    const functionNodes = new Map<ts.Node, FunctionSource>();
    info.returnSources = new ModuleReturnSourceCollector(checker, functionNodes);
    info.expressionSources = new ModuleExpressionSourceCollector(checker, functionNodes);
    info.objectSources = new ModuleObjectSourceCollector(checker, functionNodes);
    info.parameterSources = new ModuleParameterSourceCollector(checker, functionNodes);
    info.bindingSources = new ModuleBindingSourceCollector(checker, functionNodes);
    const registerFunction = (name: string, node: ts.Node) => {
      const value = concreteFunctionSource(node, checker);
      if (value) {
        info.functions.set(file.path + '#' + name, value);
        functionNodes.set(value.node, value);
      }
    };
    const addLocal = (name: string) => locals.set(name, { local: file.path + '#' + name });
    const request = (name: string, node: ts.Node): Request => ({
      name, start: node.getStart(source), end: node.end,
    });
    const edge = (specifier: string): Edge => {
      links++;
      const target = relativeModulePath(file.path, specifier);
      const value: Edge = { specifier, requests: [], ...(target ? { target } : {}) };
      info.edges.push(value);
      if (links + dynamicLinks > moduleLinkLimits.links) {
        info.exportUnknown = true;
        issue(file.path, 'link_budget');
      }
      if (!target) issue(file.path, 'non_relative_or_invalid_resolution', specifier);
      else if (!sources.has(prefix + target) && !packagedPaths.has(target))
        issue(file.path, 'unresolved_relative_file', specifier);
      return value;
    };
    // Local value declarations and imports are collected before export aliases.
    for (const node of source.statements) {
      if (hasModifier(node, ts.SyntaxKind.DeclareKeyword)) continue;
      if (ts.isVariableStatement(node)) {
        for (const declaration of node.declarationList.declarations) {
          for (const name of bindingNames(declaration.name)) addLocal(name);
          if (node.declarationList.flags & ts.NodeFlags.Const &&
            ts.isIdentifier(declaration.name) && declaration.initializer &&
            checker.getSymbolAtLocation(declaration.name)?.declarations?.length === 1)
            registerFunction(declaration.name.text, declaration.initializer);
        }
      } else if ((ts.isFunctionDeclaration(node) || ts.isClassDeclaration(node) ||
                  ts.isEnumDeclaration(node) || ts.isModuleDeclaration(node)) && node.name) {
        addLocal(node.name.text);
        if (ts.isFunctionDeclaration(node)) registerFunction(node.name.text, node);
      } else if (ts.isFunctionDeclaration(node) && !node.name &&
        hasModifier(node, ts.SyntaxKind.DefaultKeyword)) registerFunction('default', node);
      else if (ts.isExportAssignment(node) && !node.isExportEquals)
        registerFunction('default', node.expression);
      else if (ts.isImportDeclaration(node) && ts.isStringLiteral(node.moduleSpecifier)) {
        const clause = node.importClause;
        if (clause?.isTypeOnly) { ignored++; continue; }
        if (clause && !clause.name && clause.namedBindings &&
            ts.isNamedImports(clause.namedBindings) &&
            clause.namedBindings.elements.every((item) => item.isTypeOnly)) {
          ignored += clause.namedBindings.elements.length;
          continue;
        }
        const dep = edge(node.moduleSpecifier.text);
        if (clause?.name) {
          dep.requests.push(request('default', clause.name));
          locals.set(clause.name.text, { edge: dep, name: 'default' });
        }
        if (clause?.namedBindings && ts.isNamedImports(clause.namedBindings)) {
          for (const item of clause.namedBindings.elements) {
            if (item.isTypeOnly) { ignored++; continue; }
            const name = (item.propertyName || item.name).text;
            dep.requests.push(request(name, item));
            locals.set(item.name.text, { edge: dep, name });
          }
        } else if (clause?.namedBindings && ts.isNamespaceImport(clause.namedBindings))
          locals.set(clause.namedBindings.name.text, { edge: dep, name: '*' });
      } else if (ts.isImportEqualsDeclaration(node)) {
        info.exportUnknown = true;
        info.unsafe = true;
        issue(file.path, 'commonjs_or_import_equals');
      }
    }
    for (const node of source.statements) {
      if (ts.isExportDeclaration(node)) {
        if (node.isTypeOnly) { ignored++; continue; }
        const clause = node.exportClause;
        if (clause && ts.isNamedExports(clause) &&
            clause.elements.every((item) => item.isTypeOnly)) {
          ignored += clause.elements.length;
          continue;
        }
        const dep = node.moduleSpecifier && ts.isStringLiteral(node.moduleSpecifier)
          ? edge(node.moduleSpecifier.text) : undefined;
        if (!clause && dep) info.stars.push(dep);
        else if (clause && ts.isNamespaceExport(clause) && dep)
          info.explicit.set(clause.name.text, { edge: dep, name: '*' });
        else if (clause && ts.isNamedExports(clause)) for (const item of clause.elements) {
          if (item.isTypeOnly) { ignored++; continue; }
          const local = (item.propertyName || item.name).text;
          const binding = dep ? { edge: dep, name: local } : locals.get(local);
          if (binding) info.explicit.set(item.name.text, binding);
          // A local type alias/interface contributes no runtime export.
          else if (!source.statements.some((s) =>
            (ts.isTypeAliasDeclaration(s) || ts.isInterfaceDeclaration(s)) && s.name.text === local)) {
            info.exportUnknown = true;
            issue(file.path, 'unresolved_local_export', local);
          }
          if (dep) dep.requests.push(request(local, item));
        }
      } else if (ts.isExportAssignment(node)) {
        if (node.isExportEquals) {
          info.exportUnknown = true;
          info.unsafe = true;
          issue(file.path, 'commonjs_export_assignment');
        } else info.explicit.set('default', { local: file.path + '#default' });
      } else if (hasModifier(node, ts.SyntaxKind.ExportKeyword)) {
        if (hasModifier(node, ts.SyntaxKind.DeclareKeyword) ||
            ts.isInterfaceDeclaration(node) || ts.isTypeAliasDeclaration(node)) continue;
        if (hasModifier(node, ts.SyntaxKind.DefaultKeyword))
          info.explicit.set('default',
            (ts.isFunctionDeclaration(node) || ts.isClassDeclaration(node)) && node.name
              ? locals.get(node.name.text)! : { local: file.path + '#default' });
        else if (ts.isVariableStatement(node)) {
          for (const declaration of node.declarationList.declarations)
            for (const name of bindingNames(declaration.name))
              info.explicit.set(name, locals.get(name)!);
        } else if ((ts.isFunctionDeclaration(node) || ts.isClassDeclaration(node) ||
                    ts.isEnumDeclaration(node) || ts.isModuleDeclaration(node)) && node.name)
          info.explicit.set(node.name.text, locals.get(node.name.text)!);
      }
    }
    const visit = (node: ts.Node) => {
      if (++nodes > moduleLinkLimits.nodes) {
        if (!nodeLimited) issue(file.path, 'ast_node_budget');
        nodeLimited = true;
        return;
      }
      const namespace = namespaceMemberAccess(node, checker);
      if (namespace) info.namespaceReads.push(namespace);
      const call = importedFunctionCall(node, checker);
      if (call) info.calls.push(call);
      info.returnSources!.collect(node, call);
      collectParameterRead(node, checker, functionNodes);
      info.expressionSources!.collect(node);
      info.objectSources!.collect(node);
      info.parameterSources!.collect(node);
      info.bindingSources!.collect(node);
      if (ts.isCallExpression(node) &&
          (node.expression.kind === ts.SyntaxKind.ImportKeyword ||
            ts.isIdentifier(node.expression) && node.expression.text === 'require')) {
        const dynamic = node.expression.kind === ts.SyntaxKind.ImportKeyword;
        issue(file.path, dynamic ? 'dynamic_import_not_checked' : 'commonjs_require',
          dynamic ? literalDynamicSpecifier(node) : undefined);
        if (dynamic && ++dynamicLinks + links > moduleLinkLimits.links)
          issue(file.path, 'link_budget');
        if (!dynamic) { info.exportUnknown = true; info.unsafe = true; }
      }
      if (ts.isCallExpression(node) && node.arguments.some((arg) =>
          ts.isIdentifier(arg) && !locals.has(arg.text) &&
          (arg.text === 'exports' || arg.text === 'module'))) {
        info.exportUnknown = true;
        info.unsafe = true;
        issue(file.path, 'commonjs_object_mutation_or_wrapper');
      }
      if (ts.isPropertyAccessExpression(node) &&
          ts.isIdentifier(node.expression) &&
          (node.expression.text === 'exports' ||
            node.expression.text === 'module' && node.name.text === 'exports')) {
        info.exportUnknown = true;
        info.unsafe = true;
        issue(file.path, 'commonjs_exports');
      }
      if (ts.isElementAccessExpression(node) && ts.isIdentifier(node.expression) &&
          (node.expression.text === 'exports' ||
            node.expression.text === 'module' && node.argumentExpression &&
            ts.isStringLiteral(node.argumentExpression) && node.argumentExpression.text === 'exports')) {
        info.exportUnknown = true;
        info.unsafe = true;
        issue(file.path, 'commonjs_exports');
      }
      if (!nodeLimited) ts.forEachChild(node, visit);
    };
    visit(source);
    if (/\.[cm]?[jt]s$/i.test(file.path) && /\.[c][jt]s$/i.test(file.path)) {
      info.exportUnknown = true;
      info.unsafe = true;
      issue(file.path, 'commonjs_file');
    }
    if (nodeLimited) info.exportUnknown = true;
  }
  const targetInfo = (dep: Edge) => dep.target ? infos.get(dep.target) : undefined;
  // Unknown public surfaces propagate through reexports, not unrelated bare imports.
  for (let round = 0; round < infos.size; round++)
    for (const info of infos.values()) {
      const exportedEdges = [...info.stars, ...[...info.explicit.values()]
        .flatMap((binding) => 'edge' in binding ? [binding.edge] : [])];
      if (exportedEdges.some((dep) => !targetInfo(dep) || targetInfo(dep)!.exportUnknown))
        info.exportUnknown = true;
    }
  // Fixed point handles cycles and wildcard diamonds. Binding identity detects
  // ambiguous stars; identical bindings reached twice remain one export.
  let changed = true;
  for (let round = 0; changed && round <= infos.size * 2; round++) {
    changed = false;
    for (const info of infos.values()) {
      const next = new Map<string, Set<string>>();
      const add = (name: string, values: Iterable<string>) => {
        if (next.size >= moduleLinkLimits.names && !next.has(name)) {
          info.exportUnknown = true;
          issue(info.file.path, 'export_name_budget');
          return;
        }
        const set = next.get(name) || new Set<string>();
        for (const value of values) set.add(value);
        next.set(name, set);
      };
      for (const [name, binding] of info.explicit) {
        if ('local' in binding) add(name, [binding.local]);
        else if (binding.name === '*') {
          if (targetInfo(binding.edge)) add(name, ['namespace:' + binding.edge.target]);
        } else add(name, targetInfo(binding.edge)?.exports.get(binding.name) || []);
      }
      for (const dep of info.stars)
        for (const [name, values] of targetInfo(dep)?.exports || [])
          if (name !== 'default' && !info.explicit.has(name)) add(name, values);
      if (JSON.stringify([...next].map(([name, set]) => [name, [...set].sort()]).sort()) !==
          JSON.stringify([...info.exports].map(([name, set]) => [name, [...set].sort()]).sort()))
        changed = true;
      info.exports = next;
    }
  }
  if (changed) for (const info of infos.values()) {
    info.exportUnknown = true;
    issue(info.file.path, 'export_resolution_unsettled');
  }
  // A cyclic named reexport with no concrete binding is unresolved, not a
  // fabricated proof that its declared public name simply does not exist.
  for (const info of infos.values())
    if ([...info.explicit].some(([name, binding]) =>
      'edge' in binding && !info.exports.get(name)?.size)) {
      info.exportUnknown = true;
      issue(info.file.path, 'unresolved_named_reexport');
    }
  for (let round = 0; round < infos.size; round++)
    for (const info of infos.values())
      if (info.stars.some((dep) => !targetInfo(dep) || targetInfo(dep)!.exportUnknown) ||
          [...info.explicit.values()].some((binding) =>
            'edge' in binding && (!targetInfo(binding.edge) || targetInfo(binding.edge)!.exportUnknown)))
        info.exportUnknown = true;
  const diagnostics: ModuleLinkDiagnostic[] = [];
  const namespaceObservations: ModuleNamespaceObservation[] = [];
  const callObservations: ModuleCallObservation[] = [];
  let returnedMethodObservations: ReturnedMethodObservation[] = [], returnedMethodsOmitted = 0;
  const returnBudget = { remaining: Math.max(0, moduleLinkLimits.nodes - nodes), limited: false };
  const expressionJobs:{row:ModuleCallObservation|ReturnedMethodObservation;call:ts.CallExpression;
    consumer:ModuleExpressionSourceCollector;provider:ModuleExpressionSourceCollector;fn:FunctionSource}[]=[];
  let checkedBindings = 0;
  const acceptsSource=(path:string,line:number,column:number)=>!sourceObservationFocus||
    path===entry&&line===sourceObservationFocus.line&&column===sourceObservationFocus.column;
  for (const info of infos.values()) {
    const resolveFunction = (call: NonNullable<ReturnType<typeof importedFunctionCall>>) => {
      if (info.unsafe || nodeLimited || links + dynamicLinks > moduleLinkLimits.links) return;
      const target = relativeModulePath(info.file.path, call.specifier);
      const module = target ? infos.get(target) : undefined;
      if (!module || module.exportUnknown || call.dynamic && module.exports.has('then')) return;
      const bindings = module.exports.get(call.name);
      if (bindings?.size !== 1) return;
      const binding = [...bindings][0];
      // The defining source can differ from the requested module after a reexport.
      const definition = [...infos.values()].find(i => !i.unsafe && !i.exportUnknown && i.functions.has(binding));
      const fn = definition?.functions.get(binding);
      if (!definition || !fn) return;
      return { module, definition, fn };
    };
    for (const call of info.calls) {
      const resolved = resolveFunction(call);
      if (!resolved) continue;
      const { module, definition, fn } = resolved;
      const position = info.source.getLineAndCharacterOfPosition(call.start);
      const declaration = definition.source.getLineAndCharacterOfPosition(fn.node.getStart());
      if(!acceptsSource(info.file.path,position.line+1,position.character+1))continue;
      const row:ModuleCallObservation={
        kind: 'imported_function_source', path: info.file.path, fileSha256: info.file.sha256,
        line: position.line + 1, column: position.character + 1, requested: call.name,
        modulePath: module.file.path, providerPath: definition.file.path, providerSha256: definition.file.sha256,
        declarationLine: declaration.line + 1, declarationColumn: declaration.character + 1,
        parameters: fn.parameters, parameterReads: fn.parameterReads,
        parameterReadsOmitted: fn.parameterReadsOmitted,
        argumentExpressions: call.node.arguments.length,
        hasSpreadArgument: call.node.arguments.some(ts.isSpreadElement), access: call.access,
        executionObserved: false, acceptance: false,
      };
      callObservations.push(row);
      if(callObservations.length<=8&&info.expressionSources&&definition.expressionSources)
        expressionJobs.push({row,call:call.node,consumer:info.expressionSources,
          provider:definition.expressionSources,fn});
    }
    if (!returnBudget.limited && !nodeLimited && info.returnSources) {
      const observed = info.returnSources.observations(call => {
        const resolved = resolveFunction(call);
        if (!resolved?.definition.returnSources) return;
        return { fn: resolved.fn, collector: resolved.definition.returnSources,
          modulePath: resolved.module.file.path, providerPath: resolved.definition.file.path,
          providerSha256: resolved.definition.file.sha256 };
      }, info.file.path, info.file.sha256, returnBudget, (row,call,fn)=>{
        const provider=infos.get(row.providerPath)?.expressionSources;
        if(info.expressionSources&&provider)
          expressionJobs.push({row,call,consumer:info.expressionSources,provider,fn});
      },(line,column)=>acceptsSource(info.file.path,line,column));
      for (const row of observed.rows) {
        if (returnedMethodObservations.length === 8) returnedMethodsOmitted++;
        else returnedMethodObservations.push(row);
      }
      returnedMethodsOmitted += observed.omitted;
    }
    for (const read of info.namespaceReads) {
      if (!read || info.unsafe || nodeLimited || links + dynamicLinks > moduleLinkLimits.links) continue;
      const target = relativeModulePath(info.file.path, read.specifier);
      const provider = target ? infos.get(target) : undefined;
      if (!provider || provider.exportUnknown ||
        read.dynamic && provider.exports.has('then')) continue;
      if (provider.exports.get(read.name)?.size === 1) continue;
      const position = info.source.getLineAndCharacterOfPosition(read.start);
      const names = [...provider.exports].filter(([, values]) => values.size === 1)
        .map(([name]) => name).sort();
      namespaceObservations.push({
        kind: 'absent_namespace_member', path: info.file.path, fileSha256: info.file.sha256,
        line: position.line + 1, column: position.character + 1, requested: read.name,
        providerPath: provider.file.path, providerSha256: provider.file.sha256,
        publicNames: names.slice(0, 16), publicNamesOmitted: Math.max(0, names.length - 16),
        access: read.dynamic ? 'awaited-literal-import' : 'static-namespace',
        executionObserved: false, acceptance: false,
      });
    }
    let compilerDiagnostics: readonly ts.Diagnostic[] | undefined;
    for (const dep of info.edges) {
      const provider = targetInfo(dep);
      for (const request of dep.requests) {
        if (!provider || provider.exportUnknown || info.unsafe ||
            links + dynamicLinks > moduleLinkLimits.links || nodeLimited) continue;
        checkedBindings++;
        const bindings = provider.exports.get(request.name);
        if (bindings?.size === 1) continue;
        compilerDiagnostics ||= program.getSemanticDiagnostics(info.source);
        const code = compilerDiagnostics.find((diagnostic) =>
          [2305, 2614, 1192, 2459].includes(diagnostic.code) &&
          diagnostic.start !== undefined && diagnostic.start >= request.start &&
          diagnostic.start < request.end)?.code;
        const position = info.source.getLineAndCharacterOfPosition(request.start);
        const names = [...provider.exports].filter(([, values]) => values.size === 1)
          .map(([name]) => name).sort();
        const kind = bindings && bindings.size > 1 ? 'ambiguous_export'
          : request.name === 'default' ? 'missing_default_export' : 'missing_named_export';
        diagnostics.push({
          kind, ...(code ? { code } : {}),
          path: info.file.path, fileSha256: info.file.sha256,
          line: position.line + 1, column: position.character + 1,
          requested: request.name,
          providerPath: provider.file.path, providerSha256: provider.file.sha256,
          publicNames: names.slice(0, 16), publicNamesOmitted: Math.max(0, names.length - 16),
          message: kind === 'ambiguous_export'
            ? 'Multiple wildcard exports resolve this name to different runtime bindings.'
            : 'The exact relative module has no public runtime export with this name.',
        });
      }
    }
  }
  if (returnBudget.limited) {
    issue(entry, 'returned_method_source_budget');
    returnedMethodObservations = []; returnedMethodsOmitted = 0;
  }
  if(sourceObservationFocus&&!callObservations.length&&!returnedMethodObservations.length)
    issue(entry,'source_observation_focus_not_matched');
  const expressionBudget={remaining:returnBudget.remaining,limited:false};
  const retained=new Set<ModuleCallObservation|ReturnedMethodObservation>([
    ...callObservations.slice(0,8),...returnedMethodObservations]);
  for(const job of expressionJobs){
    if(!retained.has(job.row))continue;
    const evidence=job.consumer.evidence(job.call,job.provider,job.fn,expressionBudget);
    if(expressionBudget.limited)break;
    if(evidence)job.row.expressionEvidence=evidence;
  }
  if(expressionBudget.limited){
    for(const row of retained)delete row.expressionEvidence;
    issue(entry,'expression_source_budget');
  }
  const objectBudget={remaining:expressionBudget.remaining,limited:false};
  for(const job of expressionJobs){
    if(!retained.has(job.row))continue;
    const evidence=infos.get(job.row.providerPath)?.objectSources?.evidence(job.fn,objectBudget);
    if(objectBudget.limited)break;
    if(evidence)job.row.objectEvidence=evidence;
  }
  if(objectBudget.limited){
    for(const row of retained)delete row.objectEvidence;
    issue(entry,'module_object_source_budget');
  }
  const parameterBudget={remaining:objectBudget.remaining,limited:false};
  for(const job of expressionJobs){
    if(!retained.has(job.row))continue;
    const evidence=infos.get(job.row.providerPath)?.parameterSources?.evidence(job.fn,parameterBudget);
    if(parameterBudget.limited)break;
    if(evidence)job.row.parameterEvidence=evidence;
  }
  if(parameterBudget.limited){
    for(const row of retained)delete row.parameterEvidence;
    issue(entry,'module_parameter_source_budget');
  }
  const bindingBudget={remaining:parameterBudget.remaining,limited:false};
  for(const job of expressionJobs){
    if(!retained.has(job.row))continue;
    const collector=infos.get(job.row.providerPath)?.bindingSources;
    const evidence=collector?.evidence(job.fn,bindingBudget);
    if(bindingBudget.limited)break;
    if(evidence)job.row.bindingEvidence=evidence;
    for(const call of job.row.parameterEvidence?.calls??[]){
      const local=collector?.at(call.declarationLine,call.declarationColumn,bindingBudget,call.targetParameterIndex);
      if(bindingBudget.limited)break;
      if(local)call.bindingEvidence=local;
    }
    if(bindingBudget.limited)break;
  }
  if(bindingBudget.limited){
    for(const row of retained){
      delete row.bindingEvidence;
      for(const call of row.parameterEvidence?.calls??[])delete call.bindingEvidence;
    }
    issue(entry,'module_binding_source_budget');
  }
  const uniqueIssues = [...new Map(issues.map((row) => [JSON.stringify(row), row])).values()];
  const identities = [...files, ...packaged].map(({ path, sha256, bytes }) => ({ path, sha256, bytes }))
    .sort((a, b) => a.path.localeCompare(b.path));
  const report: ModuleLinkReport = {
    protocolVersion: 'module-links-v1', entry,
    scope: 'outgoing-static-relative-esm-runtime-links',
    resolution: 'exact-relative-file; no bundler or package resolution',
    compilerVersion: ts.version, sourceSnapshotSha256: digest(JSON.stringify(identities)),
    files: identities, filesOmitted: 0,
    ...(sourceObservationFocus?{sourceObservationFocus:{...sourceObservationFocus}}:{}),
    ...(packaged.length ? { packagedModules: packaged.map(({ names, ...surface }) =>
      ({ ...surface, publicNames: [...names], publicNamesOmitted: 0 })) } : {}),
    status: diagnostics.length ? 'faults' : uniqueIssues.length ? 'unknown' : 'no_confirmed_fault',
    complete: !uniqueIssues.length, checkedBindings, staticLinks: links,
    typeOnlyBindingsIgnored: ignored,
    diagnostics: diagnostics.slice(0, 8), diagnosticsOmitted: Math.max(0, diagnostics.length - 8),
    ...(namespaceObservations.length ? {
      namespaceObservations: namespaceObservations.slice(0, 8),
      namespaceObservationsOmitted: Math.max(0, namespaceObservations.length - 8),
    } : {}),
    ...(callObservations.length ? {
      callObservations: callObservations.slice(0, 8),
      callObservationsOmitted: Math.max(0, callObservations.length - 8),
    } : {}),
    ...(returnedMethodObservations.length ? {
      returnedMethodObservations,
      returnedMethodObservationsOmitted: returnedMethodsOmitted,
    } : {}),
    issues: uniqueIssues.slice(0, 12), issuesOmitted: Math.max(0, uniqueIssues.length - 12),
    executed: false, emitted: false, externalReads: false,
    acceptance: 'static links only; not execution, gameplay or fidelity',
  };
  while (Buffer.byteLength(JSON.stringify(report)) > moduleLinkLimits.outputBytes) {
    report.complete = false;
    const objectRow=[...report.callObservations??[],...report.returnedMethodObservations??[]]
      .findLast(row=>row.objectEvidence);
    const expressionRow=[...report.callObservations??[],...report.returnedMethodObservations??[]]
      .findLast(row=>row.expressionEvidence);
    const parameterRow=[...report.callObservations??[],...report.returnedMethodObservations??[]]
      .findLast(row=>row.parameterEvidence);
    const bindingRow=[...report.callObservations??[],...report.returnedMethodObservations??[]]
      .flatMap(row=>[row,...row.parameterEvidence?.calls??[]]).findLast(row=>row.bindingEvidence);
    if(bindingRow){
      delete bindingRow.bindingEvidence;
      report.bindingEvidenceOmitted=(report.bindingEvidenceOmitted??0)+1;
    }
    else if(parameterRow){
      delete parameterRow.parameterEvidence;
      report.parameterEvidenceOmitted=(report.parameterEvidenceOmitted??0)+1;
    }
    else if(objectRow){
      delete objectRow.objectEvidence;
      report.objectEvidenceOmitted=(report.objectEvidenceOmitted??0)+1;
    }
    else if(expressionRow){
      delete expressionRow.expressionEvidence;
      report.expressionEvidenceOmitted=(report.expressionEvidenceOmitted??0)+1;
    }
    else if (report.packagedModules?.some(m => m.publicNames.length)) {
      const module = report.packagedModules.findLast(m => m.publicNames.length)!;
      module.publicNames.pop(); module.publicNamesOmitted++;
    }
    else if (report.issues.length) { report.issues.pop(); report.issuesOmitted++; }
    else if (report.namespaceObservations?.length) {
      report.namespaceObservations.pop(); report.namespaceObservationsOmitted!++;
    }
    else if (report.callObservations?.length) {
      report.callObservations.pop(); report.callObservationsOmitted!++;
    }
    else if (report.returnedMethodObservations?.length) {
      report.returnedMethodObservations.pop(); report.returnedMethodObservationsOmitted!++;
    }
    else if (report.diagnostics.length > 1) { report.diagnostics.pop(); report.diagnosticsOmitted++; }
    else if (report.files.length > 1) {
      const bound = new Set([report.entry, ...report.diagnostics.flatMap((row) => [row.path, row.providerPath])]);
      const index = report.files.findLastIndex((file) => !bound.has(file.path));
      if (index < 0) throw Error('Bound module diagnostic metadata exceeds output bounds');
      report.files.splice(index, 1);
      report.filesOmitted++;
    }
    else throw Error('Module diagnostic metadata exceeds output bounds');
  }
  if (report.diagnosticsOmitted || report.issuesOmitted || report.filesOmitted ||
    report.namespaceObservationsOmitted || report.callObservationsOmitted ||
    report.returnedMethodObservationsOmitted || report.expressionEvidenceOmitted ||
    report.objectEvidenceOmitted || report.parameterEvidenceOmitted || report.bindingEvidenceOmitted) report.complete = false;
  if (!report.complete && report.status === 'no_confirmed_fault') report.status = 'unknown';
  return report;
}
