import ts from 'typescript';
import { namespaceMemberAccess } from './module-namespace-access.ts';
import type { ModuleExpressionEvidence } from './module-expression-source.ts';
import type { ModuleObjectEvidence } from './module-object-source.ts';
import type { ModuleParameterEvidence } from './module-parameter-source.ts';
import type { ModuleBindingEvidence } from './module-binding-source.ts';

export interface ModuleCallObservation {
  kind: 'imported_function_source';
  path: string; fileSha256: string; line: number; column: number;
  requested: string; modulePath: string; providerPath: string; providerSha256: string;
  declarationLine: number; declarationColumn: number;
  parameters: string[];
  parameterReads: { parameterIndex: number; property: string; line: number; column: number }[];
  parameterReadsOmitted: number;
  argumentExpressions: number; hasSpreadArgument: boolean;
  access: 'named-import' | 'static-namespace' | 'awaited-literal-import';
  expressionEvidence?: ModuleExpressionEvidence;
  objectEvidence?: ModuleObjectEvidence;
  parameterEvidence?: ModuleParameterEvidence;
  bindingEvidence?: ModuleBindingEvidence;
  executionObserved: false; acceptance: false;
}
export interface FunctionSource {
  node: ts.FunctionDeclaration | ts.FunctionExpression | ts.ArrowFunction | ts.MethodDeclaration;
  parameters: string[];
  parameterReads: ModuleCallObservation['parameterReads'];
  parameterReadsOmitted: number;
}
function unwrap(node: ts.Expression): ts.Expression {
  while (ts.isParenthesizedExpression(node) || ts.isAsExpression(node) ||
    ts.isTypeAssertionExpression(node) || ts.isNonNullExpression(node)) node = node.expression;
  return node;
}

/** Symbol identity only; never follows aliases, methods, returned objects or mutable imports. */
export function importedFunctionCall(node: ts.Node, checker: ts.TypeChecker) {
  if (!ts.isCallExpression(node)) return;
  for (let parent: ts.Node | undefined = node.parent; parent; parent = parent.parent)
    if (ts.isWithStatement(parent)) return;
  const expression = unwrap(node.expression);
  const ns = namespaceMemberAccess(expression, checker);
  if (ns) return { ...ns, node,
    access: ns.dynamic ? 'awaited-literal-import' as const : 'static-namespace' as const };
  if (!ts.isIdentifier(expression)) return;
  const declarations = checker.getSymbolAtLocation(expression)?.declarations;
  if (declarations?.length !== 1) return;
  const declaration = declarations[0];
  let statement: ts.ImportDeclaration, name: string;
  if (ts.isImportSpecifier(declaration)) {
    const clause = declaration.parent.parent;
    if (declaration.isTypeOnly || clause.isTypeOnly || !ts.isImportDeclaration(clause.parent)) return;
    statement = clause.parent; name = (declaration.propertyName ?? declaration.name).text;
  } else if (ts.isImportClause(declaration) && declaration.name && !declaration.isTypeOnly &&
    ts.isImportDeclaration(declaration.parent)) {
    statement = declaration.parent; name = 'default';
  } else return;
  if (!ts.isStringLiteral(statement.moduleSpecifier)) return;
  return { specifier: statement.moduleSpecifier.text, name, dynamic: false, node,
    start: expression.getStart(), end: expression.end, access: 'named-import' as const };
}

/** Header text is original source, not a synthesized signature or type contract. */
export function concreteFunctionSource(node: ts.Node, checker: ts.TypeChecker): FunctionSource | undefined {
  if (ts.isParenthesizedExpression(node) || ts.isAsExpression(node) ||
    ts.isTypeAssertionExpression(node) || ts.isNonNullExpression(node)) node = unwrap(node);
  if (!ts.isFunctionDeclaration(node) && !ts.isFunctionExpression(node) &&
    !ts.isArrowFunction(node) && !ts.isMethodDeclaration(node)) return;
  if (!node.body || node.parameters.length > 8 ||
    node.name && checker.getSymbolAtLocation(node.name)?.declarations?.length !== 1) return;
  const parameters = node.parameters.map(p => p.getText());
  if (parameters.some(p => p.length > 200) || parameters.join('').length > 512) return;
  return { node, parameters, parameterReads: [], parameterReadsOmitted: 0 };
}

/** Runs inside the existing bounded traversal. No second body walk per call. */
export function collectParameterRead(
  node: ts.Node, checker: ts.TypeChecker, functions: ReadonlyMap<ts.Node, FunctionSource>,
) {
  let base: ts.Expression, property: string;
  if (ts.isPropertyAccessExpression(node)) {
    base = node.expression; property = node.name.text;
  } else if (ts.isElementAccessExpression(node) && node.argumentExpression &&
    (ts.isStringLiteral(node.argumentExpression) || ts.isNoSubstitutionTemplateLiteral(node.argumentExpression))) {
    base = node.expression; property = node.argumentExpression.text;
  } else return;
  const parent = node.parent;
  if (ts.isDeleteExpression(parent) || ts.isBinaryExpression(parent) && parent.left === node &&
    parent.operatorToken.kind >= ts.SyntaxKind.FirstAssignment &&
    parent.operatorToken.kind <= ts.SyntaxKind.LastAssignment ||
    (ts.isPrefixUnaryExpression(parent) || ts.isPostfixUnaryExpression(parent)) &&
    (parent.operator === ts.SyntaxKind.PlusPlusToken || parent.operator === ts.SyntaxKind.MinusMinusToken))
    return;
  for (let p: ts.Node | undefined = node.parent; p; p = p.parent) if (ts.isWithStatement(p)) return;
  base = unwrap(base);
  if (!ts.isIdentifier(base)) return;
  const declarations = checker.getSymbolAtLocation(base)?.declarations;
  if (declarations?.length !== 1 || !ts.isParameter(declarations[0])) return;
  const parameter = declarations[0], source = functions.get(parameter.parent);
  if (!source || !ts.isIdentifier(parameter.name)) return;
  if (source.parameterReads.length === 4 || property.length > 100) {
    source.parameterReadsOmitted++; return;
  }
  const position = node.getSourceFile().getLineAndCharacterOfPosition(node.getStart());
  source.parameterReads.push({ parameterIndex: source.node.parameters.indexOf(parameter),
    property, line: position.line + 1, column: position.character + 1 });
}
