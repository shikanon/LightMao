import ts from 'typescript';

function unwrapped(node: ts.Expression): ts.Expression {
  while (ts.isParenthesizedExpression(node) || ts.isAsExpression(node) ||
    ts.isTypeAssertionExpression(node) || ts.isNonNullExpression(node))
    node = node.expression;
  return node;
}
function awaitedModule(node: ts.Expression): string | undefined {
  node = unwrapped(node);
  if (!ts.isAwaitExpression(node)) return;
  const call = unwrapped(node.expression);
  if (!ts.isCallExpression(call) || call.expression.kind !== ts.SyntaxKind.ImportKeyword) return;
  const target = call.arguments[0];
  return target && (ts.isStringLiteral(target) || ts.isNoSubstitutionTemplateLiteral(target))
    ? target.text : undefined;
}

/** Lexical identity only. No aliases, mutation/dataflow, Promise evaluation or code execution. */
export function namespaceMemberAccess(node: ts.Node, checker: ts.TypeChecker):
  { specifier: string; name: string; dynamic: boolean; start: number; end: number } | undefined {
  let base: ts.Expression, name: string;
  if (ts.isPropertyAccessExpression(node)) {
    base = node.expression; name = node.name.text;
  } else if (ts.isElementAccessExpression(node) && node.argumentExpression &&
    (ts.isStringLiteral(node.argumentExpression) ||
      ts.isNoSubstitutionTemplateLiteral(node.argumentExpression))) {
    base = node.expression; name = node.argumentExpression.text;
  } else return;
  const parent = node.parent;
  if (ts.isDeleteExpression(parent) ||
    ts.isBinaryExpression(parent) && parent.left === node &&
      parent.operatorToken.kind >= ts.SyntaxKind.FirstAssignment &&
      parent.operatorToken.kind <= ts.SyntaxKind.LastAssignment ||
    (ts.isPrefixUnaryExpression(parent) || ts.isPostfixUnaryExpression(parent)) &&
      (parent.operator === ts.SyntaxKind.PlusPlusToken ||
        parent.operator === ts.SyntaxKind.MinusMinusToken)) return;
  // A with-object may shadow lexical names at runtime.
  for (let parent: ts.Node | undefined = node.parent; parent; parent = parent.parent)
    if (ts.isWithStatement(parent)) return;
  base = unwrapped(base);
  let specifier = awaitedModule(base), dynamic = specifier !== undefined;
  if (specifier === undefined && ts.isIdentifier(base)) {
    const declarations = checker.getSymbolAtLocation(base)?.declarations;
    if (declarations?.length !== 1) return;
    const declaration = declarations[0];
    if (ts.isNamespaceImport(declaration)) {
      const clause = declaration.parent, statement = clause.parent;
      if (clause.isTypeOnly || !ts.isImportDeclaration(statement) ||
        !ts.isStringLiteral(statement.moduleSpecifier)) return;
      specifier = statement.moduleSpecifier.text;
    } else if (ts.isVariableDeclaration(declaration) && ts.isIdentifier(declaration.name) &&
      ts.isVariableDeclarationList(declaration.parent) &&
      declaration.parent.flags & ts.NodeFlags.Const && declaration.initializer) {
      specifier = awaitedModule(declaration.initializer);
      dynamic = specifier !== undefined;
    }
  }
  return specifier === undefined ? undefined
    : { specifier, name, dynamic, start: node.getStart(), end: node.end };
}
