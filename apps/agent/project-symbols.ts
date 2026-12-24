import ts from 'typescript';

// Syntax-only navigation. No tsconfig, filesystem host, plugins or evaluation.
// Same-spelled names across scopes may refer to different symbols.
export function locateProjectSymbols(
  path: string,
  text: string,
  from: number,
  query: string,
  limit: number,
) {
  const source = ts.createSourceFile(path, text, ts.ScriptTarget.ESNext, true);
  const hits: {
    index: number;
    length: number;
    line: number;
    role: 'declaration' | 'call' | 'reference';
    caller?: string;
  }[] = [];
  function visit(node: ts.Node, owner?: string) {
    if (node.end <= from || hits.length >= limit) return;
    if (ts.isIdentifier(node) && node.text === query) {
      const parent = node.parent;
      const target = ts.isPropertyAccessExpression(parent) && parent.name === node ? parent : node;
      const call = target.parent;
      const index = node.getStart(source);
      if (index >= from) {
        const invokes =
          (ts.isCallExpression(call) || ts.isNewExpression(call)) && call.expression === target;
        const declares =
          (ts.isFunctionDeclaration(parent) ||
            ts.isClassDeclaration(parent) ||
            ts.isMethodDeclaration(parent) ||
            ts.isVariableDeclaration(parent) ||
            ts.isInterfaceDeclaration(parent) ||
            ts.isTypeAliasDeclaration(parent) ||
            ts.isParameter(parent) ||
            ts.isPropertyDeclaration(parent) ||
            ts.isEnumDeclaration(parent) ||
            ts.isBindingElement(parent)) &&
          parent.name === node;
        hits.push({
          index,
          length: node.end - index,
          line: source.getLineAndCharacterOfPosition(index).line + 1,
          role: invokes ? 'call' : declares ? 'declaration' : 'reference',
          ...(invokes && owner && { caller: owner }),
        });
      }
    }
    if (ts.isFunctionLike(node)) {
      const name =
        node.name ?? (ts.isVariableDeclaration(node.parent) ? node.parent.name : undefined);
      owner = name && ts.isIdentifier(name) ? name.text.slice(0, 100) : undefined;
    }
    ts.forEachChild(node, (child) => visit(child, owner));
  }
  visit(source);
  return { hits, count: hits.length, lowerBound: false };
}
