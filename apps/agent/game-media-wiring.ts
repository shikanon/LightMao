import { posix } from 'node:path';
import type { Expression, FunctionDeclaration, Node, SourceFile } from 'typescript';

type Compiler = typeof import('typescript');
type Script = { path: string; sha256: string; contents: string };

export type GameMediaWiring = {
  path: string;
  expectedSha256: string;
  offset: number;
  oldText: string;
  newText: string;
  registryPath: string;
  mediaPaths: string[];
  consumers: { path: string; name: string; option: string; line: number }[];
};

function nodes(ts: Compiler, root: Node, skipFunctions = false) {
  const pending = [root];
  const result: Node[] = [];
  while (pending.length) {
    const node = pending.pop()!;
    if (skipFunctions && ts.isFunctionLike(node)) continue;
    if (result.length === 25000) throw Error('Media wiring syntax limit');
    result.push(node);
    ts.forEachChild(node, (child) => { pending.push(child); });
  }
  return result;
}

const localImport = (from: string, specifier: string) =>
  /^\.\.?\//u.test(specifier) ? posix.normalize(posix.join(posix.dirname(from), specifier)) : undefined;

function firstValue(ts: Compiler, expression: Expression): Expression {
  while (ts.isParenthesizedExpression(expression) || (ts.isBinaryExpression(expression) &&
    (expression.operatorToken.kind === ts.SyntaxKind.BarBarToken ||
      expression.operatorToken.kind === ts.SyntaxKind.QuestionQuestionToken))) {
    expression = ts.isParenthesizedExpression(expression) ? expression.expression : expression.left;
  }
  return expression;
}

/** Accept only direct parameters and simple, immutable aliases of them. */
function optionAliases(ts: Compiler, fn: FunctionDeclaration) {
  const parameters = new Map<string, number>();
  fn.parameters.forEach(({ name, dotDotDotToken }, index) => {
    if (ts.isIdentifier(name) && !dotDotDotToken) parameters.set(name.text, index);
  });
  const aliases = new Map(parameters);
  for (const statement of fn.body?.statements ?? []) {
    if (!ts.isVariableStatement(statement) || !(statement.declarationList.flags & ts.NodeFlags.Const)) continue;
    for (const { name, initializer } of statement.declarationList.declarations) {
      if (!initializer || !ts.isIdentifier(name)) continue;
      const value = firstValue(ts, initializer);
      const index = ts.isIdentifier(value) ? parameters.get(value.text) : undefined;
      if (index !== undefined) aliases.set(name.text, index);
    }
  }
  const declared = nodes(ts, fn.body!, true);
  for (const name of aliases.keys()) {
    const bindings = declared.filter((node) => definesName(ts, node, name)).length;
    if (bindings > (parameters.has(name) ? 0 : 1)) aliases.delete(name);
  }
  return aliases;
}

function functionsByName(ts: Compiler, all: Node[]) {
  const functions = new Map<string, FunctionDeclaration | undefined>();
  for (const node of all) {
    if (!ts.isFunctionDeclaration(node) || !node.name || !node.body) continue;
    const { text } = node.name;
    functions.set(text, functions.has(text) || all.some((other) => other !== node && definesName(ts, other, text))
      ? undefined : node);
  }
  return functions;
}

function consumedKeys(ts: Compiler, fn: FunctionDeclaration, local: ReturnType<typeof functionsByName>, depth: number): Set<string> {
  const keys = new Set<string>();
  const aliases = optionAliases(ts, fn);
  for (const node of nodes(ts, fn.body!, true)) {
    if (ts.isPropertyAccessExpression(node) && ts.isIdentifier(node.expression) &&
        aliases.get(node.expression.text) === 0) keys.add(node.name.text);
    if (!depth || !ts.isCallExpression(node) || !ts.isIdentifier(node.expression) ||
        !node.arguments.length || !ts.isIdentifier(node.arguments[0]) || aliases.get(node.arguments[0].text) !== 0) continue;
    const helper = local.get(node.expression.text);
    if (helper && helper !== fn && (ts.isSourceFile(helper.parent) || helper.parent === fn.body))
      for (const key of consumedKeys(ts, helper, local, depth - 1)) keys.add(key);
  }
  return keys;
}

function factoryOption(
  ts: Compiler, factory: FunctionDeclaration, local: ReturnType<typeof functionsByName>, exports: Map<string, string[]>,
) {
  const aliases = optionAliases(ts, factory);
  const matches = new Map<string, { index: number; option: string; media: Set<string> }>();
  for (const node of nodes(ts, factory.body!, true)) {
    if (!ts.isCallExpression(node) || !ts.isIdentifier(node.expression) || !node.arguments.length) continue;
    const receiver = local.get(node.expression.text);
    if (!receiver || receiver === factory ||
        (receiver.parent !== factory.parent && receiver.parent !== factory.body)) continue;
    const argument = firstValue(ts, node.arguments[0]);
    if (!ts.isPropertyAccessExpression(argument) || !ts.isIdentifier(argument.expression)) continue;
    const index = aliases.get(argument.expression.text);
    if (index === undefined || index !== factory.parameters.length - 1) continue;
    const media = [...consumedKeys(ts, receiver, local, 1)].flatMap((key) => exports.get(key) ?? []);
    if (!media.length) continue;
    const option = argument.name.text;
    const key = `${index}:${option}`;
    const match = matches.get(key) ?? { index, option, media: new Set<string>() };
    for (const path of media) match.media.add(path);
    matches.set(key, match);
  }
  // A leading option in a fallback chain is the consumer's public input.
  return matches.size === 1 ? matches.values().next().value : undefined;
}

function definesName(ts: Compiler, node: Node, name: string) {
  if (ts.isImportSpecifier(node) || ts.isImportClause(node) || ts.isNamespaceImport(node) ||
      ts.isVariableDeclaration(node) || ts.isBindingElement(node) || ts.isParameter(node) ||
      ts.isFunctionDeclaration(node) || ts.isFunctionExpression(node) || ts.isClassDeclaration(node) ||
      ts.isClassExpression(node)) {
    return !!node.name && ts.isIdentifier(node.name) && node.name.text === name;
  }
  return false;
}

/** Derive one bounded edit from verified JS bytes, using only declared media paths.
 * Dynamic imports, ambiguous bindings and existing options fall back to manual assembly. */
export async function planGameMediaWiring(registry: Script, served: Script[], mediaPaths: ReadonlySet<string>) {
  const { default: ts } = await import('typescript');
  const parse = (file: Script) => {
    const tree = ts.createSourceFile(file.path, file.contents, ts.ScriptTarget.Latest, true, ts.ScriptKind.JS);
    if ((tree as SourceFile & { parseDiagnostics?: readonly unknown[] }).parseDiagnostics?.length)
      throw Error('Media wiring needs parseable JavaScript');
    return { ...file, tree, all: nodes(ts, tree) };
  };
  const manifest = parse(registry);
  const exported = (node: FunctionDeclaration | import('typescript').VariableStatement) =>
    node.modifiers?.some(({ kind }) => kind === ts.SyntaxKind.ExportKeyword);
  const exports = new Map<string, string[]>();
  for (const statement of manifest.tree.statements) {
    if (!ts.isVariableStatement(statement) || !exported(statement) ||
        !(statement.declarationList.flags & ts.NodeFlags.Const)) continue;
    for (const { name, initializer } of statement.declarationList.declarations) {
      if (!ts.isIdentifier(name) || !initializer) continue;
      const literals = nodes(ts, initializer, true).flatMap((node) =>
        ts.isStringLiteralLike(node) && mediaPaths.has(node.text) ? [node.text] : [],
      );
      if (literals.length) exports.set(name.text, [...new Set(literals)]);
    }
  }
  if (!exports.size) return;
  const scripts = new Map(served.map((file) => [file.path, parse(file)]));
  const plans: GameMediaWiring[] = [];
  for (const entry of scripts.values()) {
    const imports = entry.tree.statements.filter(ts.isImportDeclaration);
    const lastImport = imports.at(-1);
    if (!lastImport || entry.all.some((node) => ts.isIdentifier(node) && node.text === 'gameMedia')) continue;
    if (imports.some((declaration) => ts.isStringLiteral(declaration.moduleSpecifier) &&
      localImport(entry.path, declaration.moduleSpecifier.text) === registry.path)) continue;
    const calls = [];
    for (const declaration of imports) {
      if (!ts.isStringLiteral(declaration.moduleSpecifier) || declaration.importClause?.isTypeOnly) continue;
      const specifiers = declaration.importClause?.namedBindings;
      const path = localImport(entry.path, declaration.moduleSpecifier.text);
      const consumer = path && scripts.get(path);
      if (!consumer || !specifiers || !ts.isNamedImports(specifiers)) continue;
      const local = functionsByName(ts, consumer.all);
      for (const binding of specifiers.elements) {
        if (binding.isTypeOnly || entry.all.some((node) => node !== binding && definesName(ts, node, binding.name.text))) continue;
        const factory = local.get((binding.propertyName ?? binding.name).text);
        if (!factory || factory.parent !== consumer.tree || !exported(factory)) continue;
        const option = factoryOption(ts, factory, local, exports);
        if (!option) continue;
        const callSites = entry.all.filter((node) => ts.isCallExpression(node) &&
          ts.isIdentifier(node.expression) && node.expression.text === binding.name.text);
        const call = callSites[0];
        if (callSites.length !== 1 || !ts.isCallExpression(call) || call.arguments.length !== option.index ||
            call.arguments.hasTrailingComma || call.getStart(entry.tree) <= lastImport.end) continue;
        calls.push({ call, consumer, factory, ...option });
      }
    }
    if (!calls.length) continue;
    const offset = lastImport.getStart(entry.tree);
    const end = Math.max(...calls.map(({ call }) => call.end));
    if (end - offset > 4000) continue;
    const oldText = entry.contents.slice(offset, end);
    if (entry.contents.indexOf(oldText) !== entry.contents.lastIndexOf(oldText)) continue;
    const relative = posix.relative(posix.dirname(entry.path), registry.path);
    const specifier = relative.startsWith('.') ? relative : './' + relative;
    let newText = oldText;
    for (const { call, index, option } of calls.sort((a, b) => b.call.arguments.end - a.call.arguments.end)) {
      const at = call.arguments.end - offset;
      newText = newText.slice(0, at) + (index ? ', ' : '') + `{ ${option}: gameMedia }` + newText.slice(at);
    }
    const at = lastImport.end - offset;
    const newline = entry.contents.includes('\r\n') ? '\r\n' : '\n';
    newText = newText.slice(0, at) + `${newline}import * as gameMedia from ${JSON.stringify(specifier)};` + newText.slice(at);
    parse({ ...entry, contents: entry.contents.slice(0, offset) + newText + entry.contents.slice(end) });
    plans.push({
      path: entry.path, expectedSha256: entry.sha256, offset, oldText, newText, registryPath: registry.path,
      mediaPaths: [...new Set(calls.flatMap(({ media }) => [...media]))],
      consumers: calls.map(({ call, consumer, factory, option }) => ({
        path: consumer.path, name: factory.name!.text, option,
        line: entry.tree.getLineAndCharacterOfPosition(call.getStart(entry.tree)).line + 1,
      })),
    });
  }
  if (plans.length === 1) return plans[0];
}
