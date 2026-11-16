import ts from 'typescript';
import type {FunctionSource} from './module-call-source.ts';

type Position={line:number;column:number};
type Expression=Position & {expression:string};
type Read=Expression & {path:string[]};
type Reference=Position & {name:string;parameterIndex?:number;bindingIndex?:number};
type CapturedRead=Read & {functionLine:number;functionColumn:number;parameters:string[]};
type CapturedReads={
  association:'nested-function-binding-source-only';
  scope:'one lexical function boundary; literal property reads';
  reads:CapturedRead[];readsOmitted:number;
};
export interface ModuleBindingEvidence{
  association:'local-binding-source-occurrences-only';
  scope:'same-function const initializers and for-of iterables; one same-file identifier helper hop';
  bindings:(Expression & {
    name:string;kind:'initializer'|'for-of';declarationLine:number;declarationColumn:number;
    references:Reference[];referencesOmitted:number;reads:Read[];readsOmitted:number;
    capturedReads?:CapturedReads;
  })[];
  bindingsOmitted:number;
  calls:(Position & {
    requested:string;declarationLine:number;declarationColumn:number;parameters:string[];
    bindingIndex:number;sourcePath:string[];targetParameterIndex:number;argument:Expression;
    reads:(Read & {parameterIndex:number})[];readsOmitted:number;
  })[];
  callsOmitted:number;
}
type Budget={remaining:number;limited:boolean};
type Candidate={
  fn:FunctionSource;symbol:ts.Symbol;name:string;node:ts.VariableDeclaration;expression:ts.Expression;
  kind:'initializer'|'for-of';references:{node:ts.Identifier;symbol:ts.Symbol}[];
  reads:Read[];readsOmitted:number;
  captured:CapturedRead[];capturesOmitted:number;
};
const spend=(b:Budget)=>{if(--b.remaining<0){b.limited=true;return false;}return true;};
function position(node:ts.Node):Position{
  const p=node.getSourceFile().getLineAndCharacterOfPosition(node.getStart());
  return {line:p.line+1,column:p.character+1};
}
function expression(node:ts.Expression):Expression|undefined{
  const start=node.getStart();if(node.end-start>160)return;
  return {...position(node),expression:node.getSourceFile().text.slice(start,node.end)};
}
function unwrap(node:ts.Expression):ts.Expression{
  while(ts.isParenthesizedExpression(node)||ts.isAsExpression(node)||
    ts.isTypeAssertionExpression(node)||ts.isNonNullExpression(node))node=node.expression;
  return node;
}
function enclosing(node:ts.Node){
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
function pathOf(node:ts.Expression){
  const path:string[]=[];let base=unwrap(node),p:ReturnType<typeof part>;
  while((p=part(base))){if(path.length===4)return;path.unshift(p.key);base=unwrap(p.base);}
  if(ts.isIdentifier(base))return {base,path};
}
function outer(node:ts.Node):ts.Node{
  while(node.parent&&(ts.isParenthesizedExpression(node.parent)||ts.isAsExpression(node.parent)||
    ts.isTypeAssertionExpression(node.parent)||ts.isNonNullExpression(node.parent)))node=node.parent;
  return node;
}
function writing(node:ts.Node){
  const current=outer(node),p=current.parent;
  return ts.isDeleteExpression(p)||ts.isBinaryExpression(p)&&p.left===current&&
    p.operatorToken.kind>=ts.SyntaxKind.FirstAssignment&&p.operatorToken.kind<=ts.SyntaxKind.LastAssignment||
    (ts.isPrefixUnaryExpression(p)||ts.isPostfixUnaryExpression(p))&&
    (p.operator===ts.SyntaxKind.PlusPlusToken||p.operator===ts.SyntaxKind.MinusMinusToken);
}

/** Records identifier occurrences inside original initializers, never alias
 * identity, reaching values, collection elements or execution. One shared AST
 * collection; association visits only collected rows within the shared budget. */
export class ModuleBindingSourceCollector{
  private roots=new Map<ts.Expression,Candidate>();
  private candidates=new Map<ts.Node,Candidate[]>();
  private bySymbol=new Map<ts.Symbol,Candidate>();
  private capturedFunctions=new Set<ts.Node>();
  private parameterReads=new Map<ts.Node,Map<number,{reads:(Read & {parameterIndex:number})[];omitted:number}>>();
  private calls=new Map<ts.Node,ts.CallExpression[]>();
  private definitions=new Map<string,FunctionSource>();
  constructor(private checker:ts.TypeChecker,private functions:ReadonlyMap<ts.Node,FunctionSource>){}
  private symbol(node:ts.Identifier){
    const symbol=this.checker.getSymbolAtLocation(node);
    if(symbol?.declarations?.length===1)return symbol;
  }
  collect(node:ts.Node){
    if(inWith(node))return;
    const fn=this.functions.get(node);
    if(fn){const p=position(node);this.definitions.set(`${p.line}:${p.column}`,fn);}
    if(ts.isVariableDeclaration(node)&&ts.isIdentifier(node.name)&&node.name.text.length<=100&&
      ts.isVariableDeclarationList(node.parent)&&node.parent.flags&ts.NodeFlags.Const){
      const owner=this.functions.get(enclosing(node)!);
      const loop=node.parent.parent;
      const iterable=ts.isForOfStatement(loop)&&loop.initializer===node.parent&&
        node.parent.declarations.length===1?loop.expression:undefined;
      const source=node.initializer??iterable,symbol=this.symbol(node.name);
      if(owner&&source&&symbol){
        const c:Candidate={fn:owner,symbol,name:node.name.text,node,expression:source,
          kind:node.initializer?'initializer':'for-of',references:[],reads:[],readsOmitted:0,
          captured:[],capturesOmitted:0};
        this.roots.set(source,c);this.bySymbol.set(symbol,c);
        const rows=this.candidates.get(owner.node)??[];rows.push(c);this.candidates.set(owner.node,rows);
      }
    }
    if(ts.isCallExpression(node)){
      const owner=enclosing(node);if(owner&&this.functions.has(owner)){
        const rows=this.calls.get(owner)??[];rows.push(node);this.calls.set(owner,rows);
      }
    }
    if(ts.isPropertyAccessExpression(node)||ts.isElementAccessExpression(node)){
      const p=outer(node).parent;
      if(!((ts.isPropertyAccessExpression(p)||ts.isElementAccessExpression(p))&&
        p.expression===outer(node)&&part(p))&&!writing(node)){
        const path=pathOf(node);
        if(path?.path.length){
          const symbol=this.symbol(path.base),candidate=symbol&&this.bySymbol.get(symbol);
          const owner=enclosing(node),at=expression(node);
          const valid=path.path.length<=3&&path.path.every(p=>p&&p.length<=100)&&at;
          if(candidate&&candidate.fn.node===owner){
            if(candidate.reads.length===4||!valid)candidate.readsOmitted++;
            else candidate.reads.push({...at,path:path.path});
          }
          // Keep same-function reads unchanged. A distinct optional group
          // records the same symbol's source read across exactly one lexical
          // function boundary, without claiming that function is called.
          if(candidate&&owner&&enclosing(owner)===candidate.fn.node){
            this.capturedFunctions.add(candidate.fn.node);
            const nested=this.functions.get(owner);
            if(candidate.captured.length===4||!valid||!nested)candidate.capturesOmitted++;
            else{
              const atFunction=position(owner);
              candidate.captured.push({...at,path:path.path,functionLine:atFunction.line,
                functionColumn:atFunction.column,parameters:nested.parameters});
            }
          }
          const declaration=symbol?.declarations?.[0];
          if(declaration&&ts.isParameter(declaration)&&ts.isIdentifier(declaration.name)&&
            declaration.parent===owner&&this.functions.has(owner!)){
            const index=declaration.parent.parameters.indexOf(declaration);
            const rows=this.parameterReads.get(owner!)??new Map();
            const entry=rows.get(index)??{reads:[],omitted:0};
            if(entry.reads.length===4||!valid)entry.omitted++;
            else entry.reads.push({...at,path:path.path,parameterIndex:index});
            rows.set(index,entry);this.parameterReads.set(owner!,rows);
          }
        }
      }
    }
    if(!ts.isIdentifier(node)||node.text.length>100)return;
    const p=node.parent;
    if(ts.isPropertyAccessExpression(p)&&p.name===node||
      (ts.isPropertyAssignment(p)||ts.isMethodDeclaration(p)||ts.isPropertyDeclaration(p))&&p.name===node||
      (ts.isVariableDeclaration(p)||ts.isParameter(p)||ts.isFunctionDeclaration(p))&&p.name===node||
      ts.isBinaryExpression(p)&&p.left===node&&p.operatorToken.kind===ts.SyntaxKind.EqualsToken)return;
    const symbol=ts.isShorthandPropertyAssignment(p)
      ?this.checker.getShorthandAssignmentValueSymbol(p):this.symbol(node);
    const declaration=symbol?.declarations?.[0];
    if(!symbol||symbol.declarations?.length!==1||!declaration||
      !(ts.isParameter(declaration)||ts.isVariableDeclaration(declaration))||
      !ts.isIdentifier(declaration.name))return;
    // A nearest initializer/iterable owns each occurrence; closures, types
    // and deep syntax never escape their lexical boundary.
    for(let a:ts.Node|undefined=node,n=0;a&&n<32;a=a.parent,n++){
      if(ts.isTypeNode(a)||a!==node&&ts.isFunctionLike(a))return;
      const c=this.roots.get(a as ts.Expression);
      if(c){c.references.push({node,symbol});return;}
    }
  }
  private target(call:ts.CallExpression){
    const name=unwrap(call.expression);if(!ts.isIdentifier(name)||name.text.length>100)return;
    const declaration=this.symbol(name)?.declarations?.[0];let node:ts.Node|undefined;
    if(declaration&&ts.isFunctionDeclaration(declaration))node=declaration;
    else if(declaration&&ts.isVariableDeclaration(declaration)&&ts.isIdentifier(declaration.name)&&
      ts.isVariableDeclarationList(declaration.parent)&&declaration.parent.flags&ts.NodeFlags.Const&&
      declaration.initializer)node=unwrap(declaration.initializer);
    const fn=node&&this.functions.get(node);
    if(fn&&node!.getSourceFile()===call.getSourceFile())return {fn,name};
  }
  at(line:number,column:number,budget:Budget,index:number){
    const fn=this.definitions.get(`${line}:${column}`);
    if(fn)return this.evidence(fn,budget,index);
  }
  /** Reserve source-linked captures before filling legacy rows. Preserve
   * declaration order and only reserve a bounded earlier-binding chain to a
   * parameter, never infer an initializer's value or alias identity. */
  private reservedCaptures(fn:FunctionSource,budget:Budget,index?:number){
    const candidates=this.candidates.get(fn.node)??[],selected=new Set<Candidate>();
    if(!this.capturedFunctions.has(fn.node))return selected;
    const seed=(c:Candidate,pending:Set<Candidate>,depth=0):boolean=>{
      if(!spend(budget))return false;
      if(selected.has(c)||pending.has(c))return true;
      if(depth===4||selected.size+pending.size===4||!expression(c.expression))return false;
      for(const ref of c.references){
        if(!spend(budget))return false;
        const declaration=ref.symbol.declarations?.[0];
        if(declaration&&ts.isParameter(declaration)&&declaration.parent===fn.node&&
          (index===undefined||fn.node.parameters.indexOf(declaration)===index)){
          pending.add(c);return true;
        }
        const previous=this.bySymbol.get(ref.symbol);
        if(previous?.fn===fn&&previous.node.getStart()<c.node.getStart()){
          const trial=new Set(pending);trial.add(c);
          if(seed(previous,trial,depth+1)){
            for(const row of trial)pending.add(row);return true;
          }
        }
        if(budget.limited)return false;
      }
      return false;
    };
    for(const c of candidates){
      if(!spend(budget))return selected;
      if(!c.captured.length&&!c.capturesOmitted)continue;
      const pending=new Set<Candidate>();
      if(seed(c,pending))for(const row of pending)selected.add(row);
      if(budget.limited)return selected;
    }
    return selected;
  }
  evidence(fn:FunctionSource,budget:Budget,index?:number):ModuleBindingEvidence|undefined{
    const result:ModuleBindingEvidence={association:'local-binding-source-occurrences-only',
      scope:'same-function const initializers and for-of iterables; one same-file identifier helper hop',
      bindings:[],bindingsOmitted:0,calls:[],callsOmitted:0};
    const reserved=this.reservedCaptures(fn,budget,index);
    if(budget.limited)return;
    const linked=new Map<ts.Symbol,number>();
    for(const c of this.candidates.get(fn.node)??[]){
      if(!spend(budget))return;
      const keep=reserved.delete(c);
      const references:Reference[]=[];let omitted=0;
      for(const ref of c.references){
        if(!spend(budget))return;
        const declaration=ref.symbol.declarations?.[0];let source:Omit<Reference,'line'|'column'|'name'>|undefined;
        if(declaration&&ts.isParameter(declaration)&&declaration.parent===fn.node){
          const parameterIndex=fn.node.parameters.indexOf(declaration);
          if(index===undefined||index===parameterIndex)source={parameterIndex};
        }else if(linked.has(ref.symbol))source={bindingIndex:linked.get(ref.symbol)!};
        if(!source)continue;
        if(references.length===4)omitted++;
        else references.push({...position(ref.node),name:ref.node.text,...source});
      }
      if(!references.length)continue;
      const at=expression(c.expression);
      if(result.bindings.length+(keep?0:reserved.size)>=4||!at){result.bindingsOmitted++;continue;}
      for(const _ of c.captured)if(!spend(budget))return;
      const declaration=position(c.node.name);linked.set(c.symbol,result.bindings.length);
      result.bindings.push({...at,name:c.name,kind:c.kind,
        declarationLine:declaration.line,declarationColumn:declaration.column,
        references,referencesOmitted:omitted,reads:c.reads,readsOmitted:c.readsOmitted,
        ...(c.captured.length||c.capturesOmitted?{capturedReads:{
          association:'nested-function-binding-source-only',
          scope:'one lexical function boundary; literal property reads',
          reads:c.captured,readsOmitted:c.capturesOmitted,
        }}:{})});
    }
    if(linked.size)for(const call of this.calls.get(fn.node)??[]){
      if(!spend(budget))return;
      if(call.arguments.some(ts.isSpreadElement))continue;
      const target=this.target(call);if(!target)continue;
      for(const [i,arg]of call.arguments.entries()){
        if(!spend(budget))return;
        const path=pathOf(arg),symbol=path&&this.symbol(path.base),bindingIndex=symbol&&linked.get(symbol);
        if(bindingIndex===undefined||enclosing(arg)!==fn.node)continue;
        const parameter=target.fn.node.parameters[i];
        if(!parameter||!ts.isIdentifier(parameter.name)||parameter.dotDotDotToken)continue;
        const at=expression(arg);
        if(result.calls.length===4||!at||path!.path.length>3||
          path!.path.some(p=>!p||p.length>100)){result.callsOmitted++;continue;}
        const reads=this.parameterReads.get(target.fn.node)?.get(i)??{reads:[],omitted:0};
        for(const _ of reads.reads)if(!spend(budget))return;
        const declaration=position(target.fn.node);
        result.calls.push({...position(target.name),requested:target.name.text,
          declarationLine:declaration.line,declarationColumn:declaration.column,parameters:target.fn.parameters,
          bindingIndex,sourcePath:path!.path,targetParameterIndex:i,argument:at,
          reads:reads.reads,readsOmitted:reads.omitted});
      }
    }
    return result.bindings.length||result.bindingsOmitted?result:undefined;
  }
}
