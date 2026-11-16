import ts from 'typescript';
import { concreteFunctionSource, importedFunctionCall, type FunctionSource,
  type ModuleCallObservation } from './module-call-source.ts';

type FactoryCall = NonNullable<ReturnType<typeof importedFunctionCall>>;
type MethodCall = { node: ts.CallExpression; requested: string;
  receiver?: ts.Symbol; direct?: FactoryCall };
type ReturnMember = { requested: string; property: ts.ObjectLiteralElementLike };
export interface ReturnedMethodObservation extends Omit<ModuleCallObservation, 'kind' | 'access'> {
  kind: 'returned_method_source';
  factory: { requested: string; line: number; column: number; returnLine: number; returnColumn: number };
  association: 'factory-assignment-source-only' | 'direct-factory-call-source-only';
}
function unwrap(node: ts.Expression): ts.Expression {
  while (ts.isParenthesizedExpression(node) || ts.isAsExpression(node) ||
    ts.isTypeAssertionExpression(node) || ts.isNonNullExpression(node)) node = node.expression;
  return node;
}
function enclosingFunction(node: ts.Node) {
  for (let p=node.parent; p; p=p.parent) if (ts.isFunctionLike(p)) return p;
}
function inWith(node: ts.Node) {
  for (let p:ts.Node|undefined=node; p; p=p.parent) if (ts.isWithStatement(p)) return true;
  return false;
}
function staticName(node: ts.PropertyName) {
  return ts.isIdentifier(node) || ts.isStringLiteral(node) || ts.isNoSubstitutionTemplateLiteral(node)
    ? node.text : undefined;
}
function syncFactory(source: FunctionSource) {
  return !('asteriskToken' in source.node && source.node.asteriskToken) &&
    !ts.getModifiers(source.node)?.some(m=>m.kind===ts.SyntaxKind.AsyncKeyword);
}

/** Collects source occurrences in the caller's existing bounded walk. It does
 * not evaluate expressions or claim a variable holds an assigned value. */
export class ModuleReturnSourceCollector {
  private assignments = new Map<ts.Symbol, FactoryCall[]>();
  private calls: MethodCall[] = [];
  private returns = new Map<ts.Node, ReturnMember[]>();
  private methods = new Map<ts.Node, Map<string,{member:ReturnMember;source:FunctionSource}[]>>();
  constructor(private checker:ts.TypeChecker, private functions:Map<ts.Node,FunctionSource>) {}

  private variable(node: ts.Expression) {
    node=unwrap(node);if(!ts.isIdentifier(node))return;
    const symbol=this.checker.getSymbolAtLocation(node),declarations=symbol?.declarations;
    if(declarations?.length===1&&ts.isVariableDeclaration(declarations[0])&&
      ts.isIdentifier(declarations[0].name))return symbol;
  }
  collect(node:ts.Node, factory?:FactoryCall) {
    if (ts.isFunctionDeclaration(node) || ts.isFunctionExpression(node) ||
      ts.isArrowFunction(node) || ts.isMethodDeclaration(node)) {
      const source=concreteFunctionSource(node,this.checker);
      if(source&&!this.functions.has(node))this.functions.set(node,source);
      if(ts.isArrowFunction(node)&&!ts.isBlock(node.body)){
        const body=unwrap(node.body);
        if(ts.isObjectLiteralExpression(body))this.returnObject(node,body);
      }
    }
    if(inWith(node))return;
    if(factory){
      let expression:ts.Node=factory.node;
      while(expression.parent&&(ts.isParenthesizedExpression(expression.parent) ||
        ts.isAsExpression(expression.parent) || ts.isTypeAssertionExpression(expression.parent) ||
        ts.isNonNullExpression(expression.parent)))expression=expression.parent;
      const parent=expression.parent;
      const target=ts.isVariableDeclaration(parent)&&parent.initializer===expression&&ts.isIdentifier(parent.name)
        ? parent.name : ts.isBinaryExpression(parent)&&parent.right===expression&&
          parent.operatorToken.kind===ts.SyntaxKind.EqualsToken ? parent.left : undefined;
      const symbol=target&&this.variable(target);
      if(symbol){
        const calls=this.assignments.get(symbol)??[];calls.push(factory);this.assignments.set(symbol,calls);
      }
    }
    if(ts.isCallExpression(node)){
      const expression=unwrap(node.expression);
      let base:ts.Expression|undefined,requested:string|undefined;
      if(ts.isPropertyAccessExpression(expression)){base=expression.expression;requested=expression.name.text;}
      else if(ts.isElementAccessExpression(expression)&&expression.argumentExpression&&
        (ts.isStringLiteral(expression.argumentExpression) ||
          ts.isNoSubstitutionTemplateLiteral(expression.argumentExpression))){
        base=expression.expression;requested=expression.argumentExpression.text;
      }
      if(base&&requested&&requested.length<=100){
        base=unwrap(base);const direct=importedFunctionCall(base,this.checker),receiver=this.variable(base);
        if(direct||receiver)this.calls.push({node,requested,...(direct?{direct}:{receiver})});
      }
    }
    if(ts.isReturnStatement(node)&&node.expression){
      const fn=enclosingFunction(node),expression=unwrap(node.expression);
      if(fn&&ts.isObjectLiteralExpression(expression))this.returnObject(fn,expression);
    }
  }
  private returnObject(fn:ts.Node,object:ts.ObjectLiteralExpression){
    if(!this.functions.has(fn)||inWith(object))return;
    const names=new Set<string>();
    for(const property of object.properties){
      if(ts.isSpreadAssignment(property)||!property.name)return;
      const name=staticName(property.name);
      if(!name||name.length>100||names.has(name))return;names.add(name);
    }
    const members=this.returns.get(fn)??[];
    for(const property of object.properties)
      if(ts.isMethodDeclaration(property)||ts.isShorthandPropertyAssignment(property)||
        ts.isPropertyAssignment(property))
        members.push({requested:staticName(property.name!)!,property});
    this.returns.set(fn,members);
  }
  private memberSource(factory:FunctionSource,member:ReturnMember){
    const p=member.property;
    if(ts.isMethodDeclaration(p))return this.functions.get(p);
    let node:ts.Node|undefined,symbol:ts.Symbol|undefined;
    if(ts.isShorthandPropertyAssignment(p)){
      if(p.objectAssignmentInitializer)return;
      symbol=this.checker.getShorthandAssignmentValueSymbol(p);
    }else if(ts.isPropertyAssignment(p)){
      const value=unwrap(p.initializer);
      if(ts.isFunctionExpression(value)||ts.isArrowFunction(value))node=value;
      else if(ts.isIdentifier(value))symbol=this.checker.getSymbolAtLocation(value);
    }
    if(symbol){
      if(symbol.declarations?.length!==1)return;
      const declaration=symbol.declarations[0];
      if(enclosingFunction(declaration)!==factory.node)return;
      if(ts.isFunctionDeclaration(declaration))node=declaration;
      else if(ts.isVariableDeclaration(declaration)&&ts.isIdentifier(declaration.name)&&
        ts.isVariableDeclarationList(declaration.parent)&&
        declaration.parent.flags&ts.NodeFlags.Const&&declaration.initializer)
        node=unwrap(declaration.initializer);
    }
    return node&&this.functions.get(node);
  }
  /** The resolver is the authenticated exact ESM export graph, not types or a
   * guessed API. Each row is one literal return/assignment source occurrence. */
  private methodSources(factory:FunctionSource,budget:{remaining:number;limited:boolean}){
    const cached=this.methods.get(factory.node);if(cached)return cached;
    const methods=new Map<string,{member:ReturnMember;source:FunctionSource}[]>();
    for(const member of this.returns.get(factory.node)??[]){
      if(--budget.remaining<0){budget.limited=true;return methods;}
      const source=this.memberSource(factory,member);if(!source)continue;
      const list=methods.get(member.requested)??[];list.push({member,source});methods.set(member.requested,list);
    }
    this.methods.set(factory.node,methods);return methods;
  }
  observations(resolve:(call:FactoryCall)=>{
    fn:FunctionSource; collector:ModuleReturnSourceCollector;
    modulePath:string; providerPath:string; providerSha256:string;
  }|undefined, path:string, fileSha256:string,budget:{remaining:number;limited:boolean},
    expression?:(row:ReturnedMethodObservation,call:ts.CallExpression,source:FunctionSource)=>void,
    accepts?:(line:number,column:number)=>boolean){
    const rows:ReturnedMethodObservation[]=[];
    let omitted=0;
    for(const call of this.calls){
      const position=call.node.getSourceFile().getLineAndCharacterOfPosition(call.node.expression.getStart());
      if(accepts&&!accepts(position.line+1,position.character+1))continue;
      for(const factory of call.direct?[call.direct]:this.assignments.get(call.receiver!)??[]){
        if(--budget.remaining<0){budget.limited=true;return {rows:[],omitted:0};}
        const resolved=resolve(factory);if(!resolved||!syncFactory(resolved.fn))continue;
        const methods=resolved.collector.methodSources(resolved.fn,budget);
        if(budget.limited)return {rows:[],omitted:0};
        for(const {member,source} of methods.get(call.requested)??[]){
          if(--budget.remaining<0){budget.limited=true;return {rows:[],omitted:0};}
          if(rows.length===8){omitted++;continue;}
          const at=factory.node.getSourceFile().getLineAndCharacterOfPosition(factory.start);
          const declaration=source.node.getSourceFile().getLineAndCharacterOfPosition(source.node.getStart());
          const returned=member.property.getSourceFile().getLineAndCharacterOfPosition(member.property.getStart());
          const row:ReturnedMethodObservation={
            kind:'returned_method_source',path,fileSha256,line:position.line+1,column:position.character+1,
            requested:call.requested,modulePath:resolved.modulePath,providerPath:resolved.providerPath,
            providerSha256:resolved.providerSha256,
            declarationLine:declaration.line+1,declarationColumn:declaration.character+1,
            factory:{requested:factory.name,line:at.line+1,column:at.character+1,
              returnLine:returned.line+1,returnColumn:returned.character+1},
            association:call.direct?'direct-factory-call-source-only':'factory-assignment-source-only',
            parameters:source.parameters,parameterReads:source.parameterReads,
            parameterReadsOmitted:source.parameterReadsOmitted,argumentExpressions:call.node.arguments.length,
            hasSpreadArgument:call.node.arguments.some(ts.isSpreadElement),executionObserved:false,acceptance:false,
          };
          rows.push(row);expression?.(row,call.node,source);
        }
      }
    }
    return {rows,omitted};
  }
}
