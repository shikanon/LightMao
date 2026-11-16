import ts from 'typescript';
import type {FunctionSource} from './module-call-source.ts';

type Position={line:number;column:number};
type Member=Position & {
  name:string;kind:'property'|'shorthand'|'method'|'getter'|'setter';
  value?:(Position & {expression:string});valueOmitted?:true;
};
export interface ModuleObjectEvidence {
  association:'literal-return-source-occurrences-only';
  scope:'return literals and local const initializers; nested object literals to depth 3';
  returns:(Position & {
    binding?:(Position & {name:string});
    objects:(Position & {path:string[];parent?:{objectIndex:number;memberIndex:number};
      members:Member[];membersOmitted:number})[];
    objectsOmitted:number;
  })[];
  returnsOmitted:number;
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
  for(let p=node.parent,n=0;p&&n<32;p=p.parent,n++)if(ts.isFunctionLike(p))return p;
}
function inWith(node:ts.Node){
  for(let p:ts.Node|undefined=node;p;p=p.parent)if(ts.isWithStatement(p))return true;
  return false;
}
function staticName(node:ts.PropertyName){
  return ts.isIdentifier(node)||ts.isStringLiteral(node)||ts.isNoSubstitutionTemplateLiteral(node)
    ?node.text:undefined;
}
const spend=(budget:Budget)=>{
  if(--budget.remaining<0){budget.limited=true;return false;}return true;
};

/** Bounded lexical source occurrences, not an object shape or returned value.
 * A literal can be mutated, overridden by a spread, or never be returned.
 * Collection shares the caller's AST walk; association never scans a body. */
export class ModuleObjectSourceCollector{
  private returns=new Map<ts.Node,{expressions:ts.Expression[];omitted:number}>();
  private objects=new Map<ts.ObjectLiteralExpression,{
    members:{row:Member;child?:ts.ObjectLiteralExpression}[];omitted:number;
  }>();
  constructor(private checker:ts.TypeChecker,private functions:ReadonlyMap<ts.Node,FunctionSource>){}
  private returned(fn:ts.Node,expression:ts.Expression){
    if(!this.functions.has(fn))return;
    const entry=this.returns.get(fn)??{expressions:[],omitted:0};
    if(entry.expressions.length===4)entry.omitted++;else entry.expressions.push(unwrap(expression));
    this.returns.set(fn,entry);
  }
  collect(node:ts.Node){
    if(inWith(node))return;
    if(ts.isArrowFunction(node)&&!ts.isBlock(node.body))this.returned(node,node.body);
    if(ts.isReturnStatement(node)&&node.expression){
      const fn=enclosingFunction(node);if(fn)this.returned(fn,node.expression);
    }
    if(ts.isObjectLiteralExpression(node))this.objects.set(node,{members:[],omitted:0});
    if(!node.parent||!ts.isObjectLiteralExpression(node.parent))return;
    const entry=this.objects.get(node.parent);if(!entry)return;
    const property=ts.isPropertyAssignment(node)||ts.isShorthandPropertyAssignment(node)||
      ts.isMethodDeclaration(node)||ts.isGetAccessorDeclaration(node)||ts.isSetAccessorDeclaration(node)
      ?node:undefined;
    const name=property&&staticName(property.name);
    if(!property||!name||name.length>100||entry.members.length===32){entry.omitted++;return;}
    const kind:Member['kind']=ts.isPropertyAssignment(property)?'property':
      ts.isShorthandPropertyAssignment(property)?'shorthand':ts.isMethodDeclaration(property)?'method':
        ts.isGetAccessorDeclaration(property)?'getter':'setter';
    const row:Member={...position(property),name,kind};
    const value=ts.isPropertyAssignment(property)?property.initializer:
      ts.isShorthandPropertyAssignment(property)?property.name:undefined;
    if(value){
      const start=value.getStart(),length=value.end-start;
      if(length<=160)row.value={...position(value),expression:value.getSourceFile().text.slice(start,value.end)};
      else row.valueOmitted=true;
    }
    const child=value&&unwrap(value);
    entry.members.push({row,...(child&&ts.isObjectLiteralExpression(child)?{child}:{})});
  }
  evidence(fn:FunctionSource,budget:Budget):ModuleObjectEvidence|undefined{
    if('asteriskToken'in fn.node&&fn.node.asteriskToken||
      ts.getModifiers(fn.node)?.some(m=>m.kind===ts.SyntaxKind.AsyncKeyword))return;
    const entry=this.returns.get(fn.node);if(!entry)return;
    const result:ModuleObjectEvidence={
      association:'literal-return-source-occurrences-only',
      scope:'return literals and local const initializers; nested object literals to depth 3',
      returns:[],returnsOmitted:entry.omitted,
    };
    for(const expression of entry.expressions){
      if(!spend(budget))return;
      let object:ts.Expression=expression,binding:NonNullable<ModuleObjectEvidence['returns'][number]['binding']>|undefined;
      if(ts.isIdentifier(expression)){
        const declarations=this.checker.getSymbolAtLocation(expression)?.declarations;
        const declaration=declarations?.length===1?declarations[0]:undefined;
        if(declaration&&ts.isVariableDeclaration(declaration)&&ts.isIdentifier(declaration.name)&&
          ts.isVariableDeclarationList(declaration.parent)&&declaration.parent.flags&ts.NodeFlags.Const&&
          enclosingFunction(declaration)===fn.node&&declaration.initializer){
          object=unwrap(declaration.initializer);binding={...position(declaration.name),name:declaration.name.text};
        }
      }
      if(!ts.isObjectLiteralExpression(object)||!this.objects.has(object)||
        binding&&binding.name.length>100){result.returnsOmitted++;continue;}
      const returned:ModuleObjectEvidence['returns'][number]={
        ...position(expression),...(binding?{binding}:{}),objects:[],objectsOmitted:0,
      };
      const queue:{object:ts.ObjectLiteralExpression;path:string[];
        parent?:{objectIndex:number;memberIndex:number}}[]=[{object,path:[]}];
      while(queue.length){
        if(!spend(budget))return;
        const current=queue.shift()!;
        if(returned.objects.length===4){returned.objectsOmitted++;continue;}
        const source=this.objects.get(current.object);if(!source)continue;
        const objectIndex=returned.objects.length;
        const output:ModuleObjectEvidence['returns'][number]['objects'][number]={
          ...position(current.object),path:current.path,...(current.parent?{parent:current.parent}:{}),
          members:[],membersOmitted:source.omitted,
        };
        returned.objects.push(output);
        for(const [memberIndex,{row,child}]of source.members.entries()){
          if(!spend(budget))return;
          output.members.push(row);
          if(child){
            if(current.path.length===2)returned.objectsOmitted++;
            else queue.push({object:child,path:[...current.path,row.name],parent:{objectIndex,memberIndex}});
          }
        }
      }
      result.returns.push(returned);
    }
    return result.returns.length?result:undefined;
  }
}
