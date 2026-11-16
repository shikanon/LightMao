import type { CallExpression, CompilerHost, Expression, FunctionDeclaration, Node, SourceFile, Symbol } from 'typescript';

export const motionClockScriptLimit = 128 * 1024;
export const motionClockSingleFrameMs = 500;
const clockName = /^(?:dt|delta(?:Time|Ms|Sec(?:onds)?)?|elapsed(?:Time|Ms|Sec(?:onds)?)?|frame(?:Delta|Time)(?:Ms|Sec)?|timeStep)$/iu;

export type MotionClockFinding = {
  path: string;
  fileSha256: string;
  callee: string;
  parameter: string;
  parameterPosition: number;
  suppliedArguments: number;
  declarationLine: number;
  clockUpdateLine: number;
  callLine: number;
  callColumn: number;
  caller?: string;
  forwardedTo?: { callee: string; line: number };
};

export type MotionClockReason = 'draw-unobserved' | 'single-frame';
export type MotionClockObservation = {
  reason: MotionClockReason;
  evidenceSha256: string;
  observedCalls: number;
  distinctFrames: number;
  spanMs?: number;
  byteMatchedAtlasFiles: number;
  byteMatchedFrameFiles: number;
  findings: MotionClockFinding[];
};

/** Structural evidence in one frozen JS source. Never execute the source or
 * resolve project imports. The caller pairs it with actual motion readback. */
export async function inspectMotionClockWiring(path: string, fileSha256: string, contents: string) {
  if (Buffer.byteLength(contents) > motionClockScriptLimit) return [];
  const virtualPath = '/observed-animation.js';
  try {
    const { default: ts } = await import('typescript');
    const source = ts.createSourceFile(virtualPath, contents, ts.ScriptTarget.Latest, true, ts.ScriptKind.JS);
    if ((source as SourceFile & { parseDiagnostics?: readonly unknown[] }).parseDiagnostics?.length)
      return [];
    const host: CompilerHost = {
      getSourceFile: (name) => name === virtualPath ? source : undefined,
      getDefaultLibFileName: () => 'lib.d.ts',
      writeFile: () => {},
      getCurrentDirectory: () => '/',
      getCanonicalFileName: (name) => name,
      useCaseSensitiveFileNames: () => true,
      getNewLine: () => '\n',
      fileExists: (name) => name === virtualPath,
      readFile: (name) => name === virtualPath ? contents : undefined,
    };
    const checker = ts.createProgram([virtualPath], {
      allowJs: true, noLib: true, noResolve: true, noEmit: true, types: [],
    }, host).getTypeChecker();
    const line = (node: Node) => source.getLineAndCharacterOfPosition(node.getStart(source)).line + 1;
    const walk = (root: Node, visit: (node: Node) => void, skipNestedFunctions = false) => {
      const pending = [root];
      let count = 0;
      while (pending.length) {
        const node = pending.pop()!;
        if (++count > 40000) throw Error('Motion clock AST limit');
        if (skipNestedFunctions && ts.isFunctionLike(node)) continue;
        visit(node);
        ts.forEachChild(node, (child) => { pending.push(child); });
      }
    };
    type Clock = { parameter: string; position: number; update?: Node };
    type Definition = {
      declaration: FunctionDeclaration;
      clocks: (Clock & { update: Node; forwardedTo?: MotionClockFinding['forwardedTo'] })[];
    };
    const definitions = new Map<Symbol, Definition>();
    const parameters = new Map<FunctionDeclaration, Map<Symbol, Clock>>();
    for (const fn of source.statements) {
      if (!ts.isFunctionDeclaration(fn) || !fn.name || fn.name.text.length > 120 || !fn.body) continue;
      const symbol = checker.getSymbolAtLocation(fn.name);
      if (!symbol || symbol.declarations?.length !== 1) continue;
      const clocks = new Map<Symbol, Clock>();
      fn.parameters.forEach((param, index) => {
        if (!ts.isIdentifier(param.name) || param.initializer || param.questionToken ||
            param.dotDotDotToken || !clockName.test(param.name.text)) return;
        const binding = checker.getSymbolAtLocation(param.name);
        if (binding) clocks.set(binding, { parameter: param.name.text, position: index + 1 });
      });
      if (!clocks.size) continue;
      let drawsImage = false;
      walk(fn.body, (node) => {
        if (ts.isCallExpression(node) && ts.isPropertyAccessExpression(node.expression) &&
            node.expression.name.text === 'drawImage') drawsImage = true;
        if (!ts.isBinaryExpression(node)) return;
        const operator = node.operatorToken.kind;
        if (operator >= ts.SyntaxKind.FirstAssignment && operator <= ts.SyntaxKind.LastAssignment &&
            ts.isIdentifier(node.left)) {
          const binding = checker.getSymbolAtLocation(node.left);
          if (binding) clocks.delete(binding);
        }
        if (operator === ts.SyntaxKind.PlusEqualsToken && ts.isIdentifier(node.right)) {
          const binding = checker.getSymbolAtLocation(node.right);
          const clock = binding && clocks.get(binding);
          if (clock) clock.update = node;
        }
      }, true);
      const required = [...clocks.values()].flatMap(({ parameter, position, update }) =>
        update ? [{ parameter, position, update }] : [],
      );
      if (clocks.size) parameters.set(fn, clocks);
      if (drawsImage && required.length) definitions.set(symbol, { declaration: fn, clocks: required });
    }
    if (!definitions.size) return [];

    const enclosingFunction = (node: Node) => {
      for (let parent: Node | undefined = node.parent; parent; parent = parent.parent) {
        if (ts.isFunctionDeclaration(parent)) return parent;
        if (ts.isFunctionLike(parent)) return;
      }
    };
    const calls: { node: CallExpression; symbol: Symbol; name: string }[] = [];
    walk(source, (node) => {
      if (!ts.isCallExpression(node) || node.questionDotToken ||
          !ts.isIdentifier(node.expression) || node.arguments.some(ts.isSpreadElement)) return;
      const symbol = checker.getSymbolAtLocation(node.expression);
      if (symbol) calls.push({ node, symbol, name: node.expression.text });
    });
    const bindingOf = (expr: Expression) => {
      while (ts.isParenthesizedExpression(expr)) expr = expr.expression;
      return ts.isIdentifier(expr) ? checker.getSymbolAtLocation(expr) : undefined;
    };
    const wrappers = new Map<Symbol, Definition>();
    for (const { node, symbol, name } of calls) {
      const leaf = definitions.get(symbol);
      if (!leaf) continue;
      const fn = enclosingFunction(node);
      const clocks = fn && parameters.get(fn);
      const wrapper = fn?.name && checker.getSymbolAtLocation(fn.name);
      if (!fn || !clocks || !wrapper || wrapper === symbol) continue;
      for (const clock of leaf.clocks) {
        const arg = node.arguments[clock.position - 1];
        if (!arg) continue;
        let binding = bindingOf(arg);
        if (!binding) continue;
        if (!clocks.has(binding)) {
          const alias = binding.valueDeclaration;
          if (!alias || !ts.isVariableDeclaration(alias) || !alias.initializer ||
              !ts.isVariableDeclarationList(alias.parent) || !(alias.parent.flags & ts.NodeFlags.Const) ||
              alias.getStart(source) >= node.getStart(source) || enclosingFunction(alias) !== fn) continue;
          const expr = alias.initializer;
          // A single immutable alias or a guarded time delta with a zero
          // fallback can be traced lexically without evaluating the source.
          binding = bindingOf(ts.isConditionalExpression(expr) &&
            ts.isNumericLiteral(expr.whenFalse) && Number(expr.whenFalse.text) === 0 ? expr.whenTrue : expr);
        }
        const forwarded = binding && clocks.get(binding);
        if (!forwarded) continue;
        const definition = wrappers.get(wrapper) ?? { declaration: fn, clocks: [] };
        if (definition.clocks.some(({ position }) => position === forwarded.position)) continue;
        definition.clocks.push({
          ...forwarded, update: clock.update, forwardedTo: { callee: name, line: line(node) },
        });
        wrappers.set(wrapper, definition);
      }
    }
    const findings: MotionClockFinding[] = [];
    for (const { node, symbol, name } of calls) {
      const definition = definitions.get(symbol) ?? wrappers.get(symbol);
      const clock = definition?.clocks.find(({ position }) => position > node.arguments.length);
      if (!definition || !clock) continue;
      const call = source.getLineAndCharacterOfPosition(node.expression.getStart(source));
      const caller = enclosingFunction(node)?.name?.text;
      findings.push({
        path, fileSha256, callee: name,
        parameter: clock.parameter, parameterPosition: clock.position,
        suppliedArguments: node.arguments.length, declarationLine: line(definition.declaration),
        clockUpdateLine: line(clock.update), callLine: call.line + 1, callColumn: call.character + 1,
        ...(caller && caller.length <= 120 ? { caller } : {}),
        ...(clock.forwardedTo ? { forwardedTo: clock.forwardedTo } : {}),
      });
      if (findings.length >= 12) break;
    }
    return findings.sort((a, b) => a.callLine - b.callLine || a.callColumn - b.callColumn).slice(0, 4);
  } catch {
    // Broken or out-of-budget source is outside this focused diagnostic.
    return [];
  }
}
