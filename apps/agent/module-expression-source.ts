import ts from 'typescript';
import type {FunctionSource} from './module-call-source.ts';

type Position = {line:number;column:number;expression:string};
type BindingOccurrence = Position & {name:string;kind:'initializer'|'assignment'|'update'};
export interface ModuleExpressionEvidence {
  association:'lexical-source-occurrences-only';
  arguments:(Position & {index:number;bindings:BindingOccurrence[];bindingsOmitted:number;referencesOmitted:number})[];
  argumentsOmitted:number;
  parameterExpressions:(Position & {parameterIndex:number})[];
  parameterExpressionsOmitted:number;
}
export type ExpressionSourceBudget = {remaining:number;limited:boolean};
type Root = {references:Set<ts.Symbol>;referencesOmitted:number;parameterRoot:boolean};
const assignment = (node:ts.Node):node is ts.BinaryExpression => ts.isBinaryExpression(node) &&
  node.operatorToken.kind>=ts.SyntaxKind.FirstAssignment&&node.operatorToken.kind<=ts.SyntaxKind.LastAssignment;
function position(node:ts.Node):Position|undefined {
  // Check length before copying source text; never clip an expression.
  const start=node.getStart(),end=node.end;
  if(end-start>160)return;
  const expression=node.getSourceFile().text.slice(start,end);
  if(!expression)return;
  const at=node.getSourceFile().getLineAndCharacterOfPosition(start);
  return {line:at.line+1,column:at.character+1,expression};
}
function inWith(node:ts.Node){
  for(let p:ts.Node|undefined=node;p;p=p.parent)if(ts.isWithStatement(p))return true;
  return false;
}

/** One bounded AST collection, no interpretation or reaching-write analysis.
 * A binding and all recorded assignments are lexical source occurrences.
 * Roots can contain calls with side effects; nothing here executes them. */
export class ModuleExpressionSourceCollector {
  private roots=new Map<ts.Expression,Root>();
  private bindings=new Map<ts.Symbol,{rows:BindingOccurrence[];omitted:number;roots:ts.Expression[]}>();
  private parameters=new Map<ts.Node,{rows:ModuleExpressionEvidence['parameterExpressions'];omitted:number;
    seen:Set<string>}>();
  constructor(private checker:ts.TypeChecker,private functions:ReadonlyMap<ts.Node,FunctionSource>){}
  private root(expression:ts.Expression,parameterRoot=false){
    let root=this.roots.get(expression);
    if(!root){root={references:new Set(),referencesOmitted:0,parameterRoot};this.roots.set(expression,root);}
    if(parameterRoot)root.parameterRoot=true;
  }
  private variable(node:ts.Node){
    if(!ts.isIdentifier(node)||node.text.length>100)return;
    const symbol=this.checker.getSymbolAtLocation(node),decl=symbol?.declarations;
    if(decl?.length===1&&ts.isVariableDeclaration(decl[0])&&ts.isIdentifier(decl[0].name))return symbol;
  }
  private binding(target:ts.Node,expression:ts.Expression,kind:BindingOccurrence['kind']){
    const symbol=this.variable(target);if(!symbol)return;
    const entry=this.bindings.get(symbol)??{rows:[],omitted:0,roots:[]};
    const at=position(expression);
    if(entry.rows.length===4||!at)entry.omitted++;
    else{entry.rows.push({...at,name:target.getText(),kind});entry.roots.push(expression);}
    this.bindings.set(symbol,entry);
  }
  collect(node:ts.Node){
    if(inWith(node))return;
    if(ts.isCallExpression(node))for(const arg of node.arguments)this.root(arg);
    if(ts.isVariableDeclaration(node)&&node.initializer){
      this.root(node.initializer,true);this.binding(node.name,node.initializer,'initializer');
    }
    if(assignment(node)){this.root(node,true);this.binding(node.left,node,'assignment');}
    if((ts.isPrefixUnaryExpression(node)||ts.isPostfixUnaryExpression(node))&&
      (node.operator===ts.SyntaxKind.PlusPlusToken||node.operator===ts.SyntaxKind.MinusMinusToken)){
      this.root(node,true);this.binding(node.operand,node,'update');
    }
    if((ts.isReturnStatement(node)||ts.isExpressionStatement(node))&&node.expression)this.root(node.expression,true);
    if(ts.isArrowFunction(node)&&!ts.isBlock(node.body))this.root(node.body,true);
    if(!ts.isIdentifier(node))return;
    const p=node.parent;
    if(ts.isPropertyAccessExpression(p)&&p.name===node||
      (ts.isPropertyAssignment(p)||ts.isMethodDeclaration(p)||ts.isPropertyDeclaration(p))&&p.name===node||
      (ts.isVariableDeclaration(p)||ts.isParameter(p)||ts.isFunctionDeclaration(p))&&p.name===node||
      assignment(p)&&p.left===node&&p.operatorToken.kind===ts.SyntaxKind.EqualsToken)return;
    const symbol=ts.isShorthandPropertyAssignment(p)
      ?this.checker.getShorthandAssignmentValueSymbol(p):this.checker.getSymbolAtLocation(node);
    const declarations=symbol?.declarations;
    if(!symbol||declarations?.length!==1)return;
    const declaration=declarations[0];
    if(!((ts.isVariableDeclaration(declaration)||ts.isParameter(declaration))&&
      ts.isIdentifier(declaration.name)))return;
    const ancestors:ts.Node[]=[];
    // Constant work per AST node; deeply nested/type syntax stays opaque.
    for(let a:ts.Node|undefined=node,n=0;a&&n<32;a=a.parent,n++){
      if(ts.isTypeNode(a))return;
      if(a!==node&&ts.isFunctionLike(a))break;
      ancestors.push(a);
    }
    const variable=ts.isVariableDeclaration(declaration);
    const memberBase=ts.isPropertyAccessExpression(p)&&p.expression===node||
      ts.isElementAccessExpression(p)&&p.expression===node;
    let parameterRoot:ts.Expression|undefined;
    for(const a of ancestors){
      const root=this.roots.get(a as ts.Expression);if(!root)continue;
      if(variable&&!memberBase){
        if(root.references.size<8||root.references.has(symbol))root.references.add(symbol);
        else root.referencesOmitted++;
      }
      if(!variable&&root.parameterRoot&&!parameterRoot)parameterRoot=a as ts.Expression;
    }
    if(variable||!parameterRoot||!ts.isParameter(declaration)||!this.functions.has(declaration.parent))return;
    const parameterIndex=declaration.parent.parameters.indexOf(declaration);
    const entry=this.parameters.get(declaration.parent)??{rows:[],omitted:0,seen:new Set<string>()};
    const key=parameterIndex+':'+parameterRoot.pos;
    if(entry.seen.has(key))return;entry.seen.add(key);
    const at=position(parameterRoot);
    if(entry.rows.length===4||!at)entry.omitted++;
    else entry.rows.push({...at,parameterIndex});
    this.parameters.set(declaration.parent,entry);
  }
  evidence(call:ts.CallExpression,provider:ModuleExpressionSourceCollector,fn:FunctionSource,
    budget:ExpressionSourceBudget):ModuleExpressionEvidence|undefined{
    const result:ModuleExpressionEvidence={association:'lexical-source-occurrences-only',
      arguments:[],argumentsOmitted:Math.max(0,call.arguments.length-4),
      parameterExpressions:provider.parameters.get(fn.node)?.rows??[],
      parameterExpressionsOmitted:provider.parameters.get(fn.node)?.omitted??0};
    for(const [index,arg]of [...call.arguments].slice(0,4).entries()){
      if(--budget.remaining<0){budget.limited=true;return;}
      const at=position(arg);
      if(!at){result.argumentsOmitted++;continue;}
      const bindings:BindingOccurrence[]=[],seen=new Set<ts.Symbol>(),queue:{symbol:ts.Symbol;depth:number}[]=[];
      const root=this.roots.get(arg);
      let bindingsOmitted=0,referencesOmitted=root?.referencesOmitted??0;
      for(const symbol of root?.references??[])queue.push({symbol,depth:0});
      while(queue.length){
        if(--budget.remaining<0){budget.limited=true;return;}
        const {symbol,depth}=queue.shift()!;if(seen.has(symbol))continue;seen.add(symbol);
        const entry=this.bindings.get(symbol);if(!entry)continue;
        bindingsOmitted+=entry.omitted;
        for(const [i,row]of entry.rows.entries()){
          if(--budget.remaining<0){budget.limited=true;return;}
          if(bindings.length===4){bindingsOmitted++;continue;}bindings.push(row);
          if(depth<1){
            const related=this.roots.get(entry.roots[i]);
            referencesOmitted+=related?.referencesOmitted??0;
            for(const dependency of related?.references??[])queue.push({symbol:dependency,depth:depth+1});
          }
        }
      }
      result.arguments.push({...at,index,bindings,bindingsOmitted,referencesOmitted});
    }
    return result;
  }
}
