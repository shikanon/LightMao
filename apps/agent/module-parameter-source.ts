import ts from 'typescript';
import type {FunctionSource} from './module-call-source.ts';
import type {ModuleBindingEvidence} from './module-binding-source.ts';

type Position={line:number;column:number};
type PathRead=Position & {parameterIndex:number;path:string[];expression:string};
type LocalCall=Position & {
  requested:string;declarationLine:number;declarationColumn:number;parameters:string[];
  parentCallIndex?:number;
  sourceParameterIndex:number;sourcePath:string[];targetParameterIndex:number;
  argument:Position & {expression:string};
  reads:PathRead[];readsOmitted:number;
  bindingEvidence?:ModuleBindingEvidence;
};
export interface ModuleParameterEvidence{
  association:'local-parameter-source-occurrences-only';
  scope:'same-file identifier calls; literal property paths; at most 3 call hops';
  reads:PathRead[];readsOmitted:number;
  calls:LocalCall[];callsOmitted:number;
}
type Budget={remaining:number;limited:boolean};
function unwrap(node:ts.Expression):ts.Expression{
  while(ts.isParenthesizedExpression(node)||ts.isAsExpression(node)||
    ts.isTypeAssertionExpression(node)||ts.isNonNullExpression(node))node=node.expression;
  return node;
}
function position(node:ts.Node):Position{
  const p=node.getSourceFile().getLineAndCharacterOfPosition(node.getStart());
  return {line:p.line+1,column:p.character+1};
}
function enclosingFunction(node:ts.Node){
  for(let p=node.parent;p;p=p.parent)if(ts.isFunctionLike(p))return p;
}
function inWith(node:ts.Node){
  for(let p:ts.Node|undefined=node;p;p=p.parent)if(ts.isWithStatement(p))return true;
  return false;
}
function part(node:ts.Expression):{base:ts.Expression;key:string}|undefined{
  if(ts.isPropertyAccessExpression(node))return {base:node.expression,key:node.name.text};
  if(ts.isElementAccessExpression(node)&&node.argumentExpression&&
    (ts.isStringLiteral(node.argumentExpression)||ts.isNoSubstitutionTemplateLiteral(node.argumentExpression)))
    return {base:node.expression,key:node.argumentExpression.text};
}
function outer(node:ts.Expression):ts.Node{
  let current:ts.Node=node;
  while(current.parent&&(ts.isParenthesizedExpression(current.parent)||ts.isAsExpression(current.parent)||
    ts.isTypeAssertionExpression(current.parent)||ts.isNonNullExpression(current.parent)))current=current.parent;
  return current;
}
function writeTarget(node:ts.Expression){
  const current=outer(node),parent=current.parent;
  return ts.isDeleteExpression(parent)||ts.isBinaryExpression(parent)&&parent.left===current&&
    parent.operatorToken.kind>=ts.SyntaxKind.FirstAssignment&&
    parent.operatorToken.kind<=ts.SyntaxKind.LastAssignment||
    (ts.isPrefixUnaryExpression(parent)||ts.isPostfixUnaryExpression(parent))&&
    (parent.operator===ts.SyntaxKind.PlusPlusToken||parent.operator===ts.SyntaxKind.MinusMinusToken);
}
const spend=(budget:Budget)=>{
  if(--budget.remaining<0){budget.limited=true;return false;}return true;
};

/** Records a lexical parameter/argument chain, never reaching values or
 * executed calls. Collection uses the existing shared AST walk. Association
 * follows only indexed same-file declarations; no second function-body walk,
 * import/alias resolution, method dispatch, callback or expression evaluation. */
export class ModuleParameterSourceCollector{
  private reads=new Map<ts.Node,Map<number,{rows:PathRead[];omitted:number}>>();
  private calls=new Map<ts.Node,ts.CallExpression[]>();
  constructor(private checker:ts.TypeChecker,private functions:ReadonlyMap<ts.Node,FunctionSource>){}
  private parameterPath(expression:ts.Expression){
    const path:string[]=[];let base=unwrap(expression),item:ReturnType<typeof part>;
    // The path parse itself is bounded, including unsupported deep chains.
    while((item=part(base))){
      if(path.length===4)return;
      path.unshift(item.key);base=unwrap(item.base);
    }
    if(!ts.isIdentifier(base))return;
    const declarations=this.checker.getSymbolAtLocation(base)?.declarations;
    if(declarations?.length!==1||!ts.isParameter(declarations[0])||
      !ts.isIdentifier(declarations[0].name))return;
    const parameter=declarations[0],fn=this.functions.get(parameter.parent);
    if(!fn||enclosingFunction(expression)!==fn.node)return;
    return {fn,path,index:fn.node.parameters.indexOf(parameter)};
  }
  collect(node:ts.Node){
    if(!ts.isCallExpression(node)&&!ts.isPropertyAccessExpression(node)&&!ts.isElementAccessExpression(node))return;
    if(inWith(node))return;
    if(ts.isCallExpression(node)){
      const fn=enclosingFunction(node);
      if(fn&&this.functions.has(fn)){
        const calls=this.calls.get(fn)??[];calls.push(node);this.calls.set(fn,calls);
      }
      return;
    }
    // Keep maximal supported literal chains. A dynamic index does not erase
    // the independently visible prefix (e.g. state.enemies in state.enemies[i]).
    const current=outer(node),parent=current.parent;
    if((ts.isPropertyAccessExpression(parent)||ts.isElementAccessExpression(parent))&&
      parent.expression===current&&part(parent))return;
    if(writeTarget(node))return;
    const source=this.parameterPath(node);if(!source||!source.path.length)return;
    const byParameter=this.reads.get(source.fn.node)??new Map();
    const entry=byParameter.get(source.index)??{rows:[],omitted:0};
    const start=node.getStart(),length=node.end-start;
    if(entry.rows.length===8||source.path.length>3||source.path.some(p=>!p||p.length>100)||length>160)
      entry.omitted++;
    else entry.rows.push({...position(node),parameterIndex:source.index,path:source.path,
      expression:node.getSourceFile().text.slice(start,node.end)});
    byParameter.set(source.index,entry);this.reads.set(source.fn.node,byParameter);
  }
  private localTarget(call:ts.CallExpression){
    const expression=unwrap(call.expression);if(!ts.isIdentifier(expression))return;
    const declarations=this.checker.getSymbolAtLocation(expression)?.declarations;
    if(declarations?.length!==1)return;
    const declaration=declarations[0];let node:ts.Node|undefined;
    if(ts.isFunctionDeclaration(declaration))node=declaration;
    else if(ts.isVariableDeclaration(declaration)&&ts.isIdentifier(declaration.name)&&
      ts.isVariableDeclarationList(declaration.parent)&&declaration.parent.flags&ts.NodeFlags.Const&&
      declaration.initializer)node=unwrap(declaration.initializer);
    if(!node||node.getSourceFile()!==call.getSourceFile())return;
    const fn=this.functions.get(node);if(!fn||expression.text.length>100)return;
    return {fn,name:expression.text,expression};
  }
  private readRows(fn:FunctionSource,budget:Budget,index?:number){
    const rows:PathRead[]=[];let omitted=0;
    for(const [parameterIndex,entry]of this.reads.get(fn.node)??[]){
      if(index!==undefined&&index!==parameterIndex)continue;
      omitted+=entry.omitted;
      for(const row of entry.rows){
        if(!spend(budget))return {rows:[],omitted:0};
        if(rows.length===8)omitted++;else rows.push(row);
      }
    }
    return {rows,omitted};
  }
  evidence(root:FunctionSource,budget:Budget):ModuleParameterEvidence|undefined{
    const direct=this.readRows(root,budget);if(budget.limited)return;
    const result:ModuleParameterEvidence={
      association:'local-parameter-source-occurrences-only',
      scope:'same-file identifier calls; literal property paths; at most 3 call hops',
      reads:direct.rows,readsOmitted:direct.omitted,calls:[],callsOmitted:0,
    };
    const queue:{fn:FunctionSource;index?:number;parentCallIndex?:number;ancestors:ts.Node[];depth:number}[]=[
      {fn:root,ancestors:[root.node],depth:0},
    ];
    while(queue.length){
      const job=queue.shift()!;
      for(const call of this.calls.get(job.fn.node)??[]){
        if(!spend(budget))return;
        if(call.arguments.some(ts.isSpreadElement))continue;
        const target=this.localTarget(call);if(!target)continue;
        for(const [index,arg]of call.arguments.entries()){
          if(!spend(budget))return;
          const source=this.parameterPath(arg);
          if(!source||source.fn!==job.fn||job.index!==undefined&&source.index!==job.index)continue;
          const parameter=target.fn.node.parameters[index];
          if(!parameter||!ts.isIdentifier(parameter.name)||parameter.dotDotDotToken)continue;
          const start=arg.getStart(),length=arg.end-start;
          if(result.calls.length===8||job.depth===3||job.ancestors.includes(target.fn.node)||
            source.path.length>3||source.path.some(p=>!p||p.length>100)||length>160){
            result.callsOmitted++;continue;
          }
          const reads=this.readRows(target.fn,budget,index);if(budget.limited)return;
          const declaration=position(target.fn.node),parentCallIndex=result.calls.length;
          result.calls.push({
            ...position(target.expression),requested:target.name,
            declarationLine:declaration.line,declarationColumn:declaration.column,parameters:target.fn.parameters,
            ...(job.parentCallIndex===undefined?{}:{parentCallIndex:job.parentCallIndex}),
            sourceParameterIndex:source.index,sourcePath:source.path,targetParameterIndex:index,
            argument:{...position(arg),expression:arg.getSourceFile().text.slice(start,arg.end)},
            reads:reads.rows,readsOmitted:reads.omitted,
          });
          queue.push({fn:target.fn,index,parentCallIndex,ancestors:[...job.ancestors,target.fn.node],depth:job.depth+1});
        }
      }
    }
    return result.reads.length||result.calls.length||result.readsOmitted||result.callsOmitted?result:undefined;
  }
}
