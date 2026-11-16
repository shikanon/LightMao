import { createHash } from 'node:crypto';
import { z } from 'zod';
import type { ModuleLinkReport } from './module-link-analysis.ts';

const sha = z.string().regex(/^[a-f0-9]{64}$/);
const path = z.string().min(1).max(400).refine((value) =>
  !value.startsWith('/') && !/[\\\u0000-\u001f\u007f]/u.test(value) &&
  value.split('/').every((part) => part && part !== '.' && part !== '..'));
const count = z.number().int().nonnegative();
const expressionPosition = {
  line:z.number().int().positive(),column:z.number().int().positive(),expression:z.string().min(1).max(160),
};
const expressionEvidence = z.object({
  association:z.literal('lexical-source-occurrences-only'),
  arguments:z.array(z.object({
    ...expressionPosition,index:count,
    bindings:z.array(z.object({
      ...expressionPosition,name:z.string().min(1).max(100),
      kind:z.enum(['initializer','assignment','update']),
    }).strict()).max(4),bindingsOmitted:count,referencesOmitted:count,
  }).strict()).max(4),argumentsOmitted:count,
  parameterExpressions:z.array(z.object({
    ...expressionPosition,parameterIndex:count.max(7),
  }).strict()).max(4),parameterExpressionsOmitted:count,
}).strict();
const sourcePosition={line:z.number().int().positive(),column:z.number().int().positive()};
const objectEvidence=z.object({
  association:z.literal('literal-return-source-occurrences-only'),
  scope:z.literal('return literals and local const initializers; nested object literals to depth 3'),
  returns:z.array(z.object({
    ...sourcePosition,
    binding:z.object({...sourcePosition,name:z.string().min(1).max(100)}).strict().optional(),
    objects:z.array(z.object({
      ...sourcePosition,path:z.array(z.string().min(1).max(100)).max(2),
      parent:z.object({objectIndex:count.max(3),memberIndex:count.max(31)}).strict().optional(),
      members:z.array(z.object({
        ...sourcePosition,name:z.string().min(1).max(100),
        kind:z.enum(['property','shorthand','method','getter','setter']),
        value:z.object(expressionPosition).strict().optional(),valueOmitted:z.literal(true).optional(),
      }).strict()).max(32),membersOmitted:count,
    }).strict()).min(1).max(4),objectsOmitted:count,
  }).strict()).min(1).max(4),returnsOmitted:count,
}).strict();
const parameterPathRead=z.object({
  ...expressionPosition,parameterIndex:count.max(7),path:z.array(z.string().min(1).max(100)).min(1).max(3),
}).strict();
const bindingEvidence=z.object({
  association:z.literal('local-binding-source-occurrences-only'),
  scope:z.literal('same-function const initializers and for-of iterables; one same-file identifier helper hop'),
  bindings:z.array(z.object({
    ...expressionPosition,name:z.string().min(1).max(100),kind:z.enum(['initializer','for-of']),
    declarationLine:z.number().int().positive(),declarationColumn:z.number().int().positive(),
    references:z.array(z.object({
      ...sourcePosition,name:z.string().min(1).max(100),
      parameterIndex:count.max(7).optional(),bindingIndex:count.max(3).optional(),
    }).strict()).min(1).max(4),referencesOmitted:count,
    reads:z.array(z.object({
      ...expressionPosition,path:z.array(z.string().min(1).max(100)).min(1).max(3),
    }).strict()).max(4),readsOmitted:count,
    capturedReads:z.object({
      association:z.literal('nested-function-binding-source-only'),
      scope:z.literal('one lexical function boundary; literal property reads'),
      reads:z.array(z.object({
        ...expressionPosition,path:z.array(z.string().min(1).max(100)).min(1).max(3),
        functionLine:z.number().int().positive(),functionColumn:z.number().int().positive(),
        parameters:z.array(z.string().max(200)).max(8),
      }).strict()).max(4),readsOmitted:count,
    }).strict().optional(),
  }).strict()).max(4),bindingsOmitted:count,
  calls:z.array(z.object({
    ...sourcePosition,requested:z.string().min(1).max(100),
    declarationLine:z.number().int().positive(),declarationColumn:z.number().int().positive(),
    parameters:z.array(z.string().max(200)).max(8),bindingIndex:count.max(3),
    sourcePath:z.array(z.string().min(1).max(100)).max(3),targetParameterIndex:count.max(7),
    argument:z.object(expressionPosition).strict(),reads:z.array(parameterPathRead).max(4),readsOmitted:count,
  }).strict()).max(4),callsOmitted:count,
}).strict();
const parameterEvidence=z.object({
  association:z.literal('local-parameter-source-occurrences-only'),
  scope:z.literal('same-file identifier calls; literal property paths; at most 3 call hops'),
  reads:z.array(parameterPathRead).max(8),readsOmitted:count,
  calls:z.array(z.object({
    ...sourcePosition,requested:z.string().min(1).max(100),
    declarationLine:z.number().int().positive(),declarationColumn:z.number().int().positive(),
    parameters:z.array(z.string().max(200)).max(8),parentCallIndex:count.max(7).optional(),
    sourceParameterIndex:count.max(7),sourcePath:z.array(z.string().min(1).max(100)).max(3),
    targetParameterIndex:count.max(7),argument:z.object(expressionPosition).strict(),
    reads:z.array(parameterPathRead).max(8),readsOmitted:count,
    bindingEvidence:bindingEvidence.optional(),
  }).strict()).max(8),callsOmitted:count,
}).strict();
const schema = z.object({
  protocolVersion: z.literal('module-links-v1'),
  entry: path,
  scope: z.literal('outgoing-static-relative-esm-runtime-links'),
  resolution: z.literal('exact-relative-file; no bundler or package resolution'),
  compilerVersion: z.string().max(40),
  sourceSnapshotSha256: sha,
  sourceObservationFocus:z.object({
    line:z.number().int().positive().max(128000),column:z.number().int().positive().max(128000),
  }).strict().optional(),
  files: z.array(z.object({ path, sha256: sha, bytes: count }).strict()).max(24),
  filesOmitted: count,
  packagedModules: z.array(z.object({
    path, protocol: z.literal('packaged-esm-surface-v1'),
    engine: z.literal('threejs'), version: z.literal('0.187.0'),
    sha256: sha, bytes: count.max(4 * 1024 * 1024),
    namesSha256: sha,
    publicNames: z.array(z.string().min(1).max(100).regex(/^[a-z_$][a-z0-9_$]*$/iu)).max(512),
    publicNamesOmitted: count.max(512),
  }).strict()).max(4).optional(),
  status: z.enum(['faults', 'unknown', 'no_confirmed_fault']),
  complete: z.boolean(),
  checkedBindings: count, staticLinks: count, typeOnlyBindingsIgnored: count,
  diagnostics: z.array(z.object({
    kind: z.enum(['missing_named_export', 'missing_default_export', 'ambiguous_export']),
    code: count.optional(), path, fileSha256: sha,
    line: z.number().int().positive(), column: z.number().int().positive(),
    requested: z.string().min(1).max(128000), providerPath: path, providerSha256: sha,
    publicNames: z.array(z.string().max(128000)).max(16), publicNamesOmitted: count,
    message: z.string().max(400),
  }).strict()).max(8),
  diagnosticsOmitted: count,
  namespaceObservations: z.array(z.object({
    kind: z.literal('absent_namespace_member'), path, fileSha256: sha,
    line: z.number().int().positive(), column: z.number().int().positive(),
    requested: z.string().max(128000), providerPath: path, providerSha256: sha,
    publicNames: z.array(z.string().max(128000)).max(16), publicNamesOmitted: count,
    access: z.enum(['static-namespace', 'awaited-literal-import']),
    executionObserved: z.literal(false), acceptance: z.literal(false),
  }).strict()).max(8).optional(),
  namespaceObservationsOmitted: count.optional(),
  callObservations: z.array(z.object({
    kind: z.literal('imported_function_source'), path, fileSha256: sha,
    line: z.number().int().positive(), column: z.number().int().positive(),
    requested: z.string().max(128000), modulePath: path, providerPath: path, providerSha256: sha,
    declarationLine: z.number().int().positive(), declarationColumn: z.number().int().positive(),
    parameters: z.array(z.string().max(200)).max(8),
    parameterReads: z.array(z.object({
      parameterIndex: count.max(7), property: z.string().max(100),
      line: z.number().int().positive(), column: z.number().int().positive(),
    }).strict()).max(4),
    parameterReadsOmitted: count, argumentExpressions: count, hasSpreadArgument: z.boolean(),
    access: z.enum(['named-import', 'static-namespace', 'awaited-literal-import']),
    expressionEvidence:expressionEvidence.optional(),
    objectEvidence:objectEvidence.optional(),
    parameterEvidence:parameterEvidence.optional(),
    bindingEvidence:bindingEvidence.optional(),
    executionObserved: z.literal(false), acceptance: z.literal(false),
  }).strict()).max(8).optional(),
  callObservationsOmitted: count.optional(),
  returnedMethodObservations: z.array(z.object({
    kind: z.literal('returned_method_source'), path, fileSha256: sha,
    line: z.number().int().positive(), column: z.number().int().positive(),
    requested: z.string().min(1).max(100), modulePath: path, providerPath: path, providerSha256: sha,
    declarationLine: z.number().int().positive(), declarationColumn: z.number().int().positive(),
    factory: z.object({
      requested: z.string().min(1).max(128000),
      line: z.number().int().positive(), column: z.number().int().positive(),
      returnLine: z.number().int().positive(), returnColumn: z.number().int().positive(),
    }).strict(),
    association: z.enum(['factory-assignment-source-only', 'direct-factory-call-source-only']),
    parameters: z.array(z.string().max(200)).max(8),
    parameterReads: z.array(z.object({
      parameterIndex: count.max(7), property: z.string().min(1).max(100),
      line: z.number().int().positive(), column: z.number().int().positive(),
    }).strict()).max(4),
    parameterReadsOmitted: count, argumentExpressions: count, hasSpreadArgument: z.boolean(),
    expressionEvidence:expressionEvidence.optional(),
    objectEvidence:objectEvidence.optional(),
    parameterEvidence:parameterEvidence.optional(),
    bindingEvidence:bindingEvidence.optional(),
    executionObserved: z.literal(false), acceptance: z.literal(false),
  }).strict()).max(8).optional(),
  returnedMethodObservationsOmitted: count.optional(),
  expressionEvidenceOmitted:count.max(16).optional(),
  objectEvidenceOmitted:count.max(16).optional(),
  parameterEvidenceOmitted:count.max(16).optional(),
  bindingEvidenceOmitted:count.max(144).optional(),
  issues: z.array(z.object({
    path, reason: z.string().min(1).max(100), specifier: z.string().max(128000).optional(),
  }).strict()).max(12),
  issuesOmitted: count,
  executed: z.literal(false), emitted: z.literal(false), externalReads: z.literal(false),
  acceptance: z.literal('static links only; not execution, gameplay or fidelity'),
}).strict();
export function moduleLinksFromToolValue(name: string, value: unknown) {
  if (name === 'inspect_module_links') return value;
  if (['write_file', 'edit_file'].includes(name) && value && typeof value === 'object' &&
      !Array.isArray(value)) return (value as Record<string, unknown>).moduleLinks;
}
export function verifiedModuleLinkReport(value: unknown): ModuleLinkReport | undefined {
  const parsed = schema.safeParse(value);
  if (!parsed.success) return;
  const report = parsed.data;
  if (Object.hasOwn(report, 'namespaceObservations') !==
    Object.hasOwn(report, 'namespaceObservationsOmitted')) return;
  if (Object.hasOwn(report, 'callObservations') !== Object.hasOwn(report, 'callObservationsOmitted')) return;
  if (Object.hasOwn(report, 'returnedMethodObservations') !==
    Object.hasOwn(report, 'returnedMethodObservationsOmitted')) return;
  if (report.complete && (report.filesOmitted || report.diagnosticsOmitted ||
      report.issuesOmitted || report.issues.length || report.namespaceObservationsOmitted ||
      report.callObservationsOmitted || report.returnedMethodObservationsOmitted ||
      report.expressionEvidenceOmitted || report.objectEvidenceOmitted || report.parameterEvidenceOmitted ||
      report.bindingEvidenceOmitted) ||
      (report.diagnostics.length + report.diagnosticsOmitted > 0) !== (report.status === 'faults') ||
      report.status === 'no_confirmed_fault' && (!report.complete || report.issues.length))
    return;
  const versions = new Map(report.files.map((file) => [file.path, file.sha256]));
  if (versions.size !== report.files.length ||
      !report.filesOmitted && (!versions.has(report.entry) ||
        createHash('sha256').update(JSON.stringify(report.files)).digest('hex') !== report.sourceSnapshotSha256))
    return;
  for (const row of report.diagnostics)
    if (versions.get(row.path) !== row.fileSha256 ||
        versions.get(row.providerPath) !== row.providerSha256) return;
  for (const row of report.namespaceObservations ?? [])
    if (versions.get(row.path) !== row.fileSha256 ||
      versions.get(row.providerPath) !== row.providerSha256 ||
      row.publicNames.includes(row.requested) ||
      JSON.stringify([...new Set(row.publicNames)].sort()) !== JSON.stringify(row.publicNames)) return;
  const validBindings=(e:z.infer<typeof bindingEvidence>|undefined,parameters:string[],index?:number)=>{
    if(!e)return true;
    if(!e.bindings.length&&!e.bindingsOmitted||!e.bindings.length&&e.calls.length)return false;
    const declarations=new Set<string>();
    for(const [i,b]of e.bindings.entries()){
      const key=`${b.declarationLine}:${b.declarationColumn}`;
      if(declarations.has(key))return false;declarations.add(key);
      const occurrences=new Set<string>();
      for(const r of b.references){
        if((r.parameterIndex===undefined)===(r.bindingIndex===undefined))return false;
        if(r.parameterIndex!==undefined&&(r.parameterIndex>=parameters.length||
          index!==undefined&&r.parameterIndex!==index))return false;
        if(r.bindingIndex!==undefined&&(r.bindingIndex>=i||
          r.name!==e.bindings[r.bindingIndex].name))return false;
        const key=`${r.line}:${r.column}`;if(occurrences.has(key))return false;occurrences.add(key);
      }
      if(new Set(b.reads.map(r=>`${r.line}:${r.column}`)).size!==b.reads.length)return false;
      const c=b.capturedReads;
      if(c){
        if(!c.reads.length&&!c.readsOmitted||
          new Set(c.reads.map(r=>`${r.line}:${r.column}`)).size!==c.reads.length)return false;
        const functions=new Map<string,string>(),positions=new Set(b.reads.map(r=>`${r.line}:${r.column}`));
        for(const read of c.reads){
          if(read.parameters.join('').length>512||positions.has(`${read.line}:${read.column}`))return false;
          const key=`${read.functionLine}:${read.functionColumn}`,parameters=JSON.stringify(read.parameters);
          if(functions.has(key)&&functions.get(key)!==parameters)return false;
          functions.set(key,parameters);
        }
      }
    }
    const calls=new Set<string>();
    for(const c of e.calls){
      if(c.bindingIndex>=e.bindings.length||c.parameters.join('').length>512||
        c.targetParameterIndex>=c.parameters.length||
        c.reads.some(r=>r.parameterIndex!==c.targetParameterIndex)||
        new Set(c.reads.map(r=>`${r.line}:${r.column}`)).size!==c.reads.length)return false;
      const key=`${c.line}:${c.column}:${c.targetParameterIndex}`;
      if(calls.has(key))return false;calls.add(key);
    }
    return true;
  };
  for (const row of [...report.callObservations ?? [], ...report.returnedMethodObservations ?? []]){
    if (versions.get(row.path) !== row.fileSha256 ||
      versions.get(row.providerPath) !== row.providerSha256 || !versions.has(row.modulePath) ||
      row.parameters.join('').length > 512 ||
      row.parameterReads.some(r => r.parameterIndex >= row.parameters.length)) return;
    if(!validBindings(row.bindingEvidence,row.parameters))return;
    if(report.sourceObservationFocus&&(row.path!==report.entry||row.line!==report.sourceObservationFocus.line||
      row.column!==report.sourceObservationFocus.column))return;
    const e=row.expressionEvidence;
    if(e&&(e.arguments.length+e.argumentsOmitted!==row.argumentExpressions||
      e.arguments.some((a,i)=>a.index>=row.argumentExpressions||i>0&&a.index<=e.arguments[i-1].index)||
      e.parameterExpressions.some(p=>p.parameterIndex>=row.parameters.length)||
      new Set(e.parameterExpressions.map(p=>`${p.parameterIndex}:${p.line}:${p.column}`)).size!==
        e.parameterExpressions.length))return;
    for(const returned of row.objectEvidence?.returns??[]){
      const seen=new Set<string>();
      for(const [i,object]of returned.objects.entries()){
        const key=`${object.line}:${object.column}`;if(seen.has(key))return;seen.add(key);
        if(i===0){if(object.path.length||object.parent)return;}
        else{
          const parent=object.parent;if(!parent||parent.objectIndex>=i)return;
          const source=returned.objects[parent.objectIndex],member=source.members[parent.memberIndex];
          if(!member||member.kind!=='property'||
            JSON.stringify(object.path)!==JSON.stringify([...source.path,member.name]))return;
        }
        for(const member of object.members){
          const valueKind=member.kind==='property'||member.kind==='shorthand';
          if(valueKind?(!!member.value===!!member.valueOmitted):!!member.value||!!member.valueOmitted)return;
        }
      }
    }
    const parameters=row.parameterEvidence;
    if(parameters){
      const validReads=(reads:typeof parameters.reads,length:number,index?:number)=>
        reads.every(r=>r.parameterIndex<length&&(index===undefined||r.parameterIndex===index))&&
        new Set(reads.map(r=>`${r.parameterIndex}:${r.line}:${r.column}`)).size===reads.length;
      if(!validReads(parameters.reads,row.parameters.length))return;
      const depths:number[]=[],seen=new Set<string>();
      for(const [i,call]of parameters.calls.entries()){
        const parent=call.parentCallIndex;
        if(parent!==undefined&&parent>=i)return;
        const source=parent===undefined?row.parameters:parameters.calls[parent].parameters;
        const depth=parent===undefined?1:depths[parent]+1;depths.push(depth);
        if(depth>3||call.parameters.join('').length>512||call.sourceParameterIndex>=source.length||
          call.targetParameterIndex>=call.parameters.length||
          parent!==undefined&&call.sourceParameterIndex!==parameters.calls[parent].targetParameterIndex||
          !validReads(call.reads,call.parameters.length,call.targetParameterIndex)||
          !validBindings(call.bindingEvidence,call.parameters,call.targetParameterIndex))return;
        const key=`${parent??'root'}:${call.line}:${call.column}:${call.targetParameterIndex}`;
        if(seen.has(key))return;seen.add(key);
      }
    }
  }
  const packagedPaths = new Set<string>();
  for (const row of report.packagedModules ?? []) {
    if (packagedPaths.has(row.path) || versions.get(row.path) !== row.sha256 ||
      report.files.find(f => f.path === row.path)?.bytes !== row.bytes ||
      !row.bytes || row.publicNames.length + row.publicNamesOmitted > 512 ||
      !row.publicNames.length && !row.publicNamesOmitted ||
      JSON.stringify([...new Set(row.publicNames)].sort()) !== JSON.stringify(row.publicNames) ||
      !row.publicNamesOmitted &&
        createHash('sha256').update(JSON.stringify(row.publicNames)).digest('hex') !== row.namesSha256)
      return;
    packagedPaths.add(row.path);
  }
  return report;
}

/** Compact complete JSON rows, never a clipped export name or fabricated fix. */
export function moduleLinkContext(name: string, value: unknown, limit: number): string | undefined {
  const raw = moduleLinksFromToolValue(name, value);
  const report = verifiedModuleLinkReport(raw);
  if (!report) {
    const unknown = raw as Record<string, unknown> | undefined;
    if (unknown?.protocolVersion !== 'module-links-v1' || unknown.status !== 'unknown' ||
        typeof unknown.reason !== 'string' || unknown.reason.length > 100) return;
    const text = JSON.stringify({
      ...(name === 'inspect_module_links' ? {} : { writeApplied: true }),
      moduleLinks: { status: 'unknown', reason: unknown.reason },
      note: '模块检查未得到确定结果；写入回执独立保留。静态检查不能代替运行与还原验收。',
    });
    return text.length <= limit ? text : undefined;
  }
  const write = name !== 'inspect_module_links' && value && typeof value === 'object'
    ? value as Record<string, unknown> : undefined;
  const rows: ModuleLinkReport['diagnostics'] = [];
  const namespaceRows: NonNullable<ModuleLinkReport['namespaceObservations']> = [];
  const callRows: Omit<NonNullable<ModuleLinkReport['callObservations']>[number],'expressionEvidence'|'objectEvidence'|'parameterEvidence'|'bindingEvidence'>[] = [];
  const methodRows: Omit<NonNullable<ModuleLinkReport['returnedMethodObservations']>[number],'expressionEvidence'|'objectEvidence'|'parameterEvidence'|'bindingEvidence'>[] = [];
  const bindingGroups=[...report.callObservations??[],...report.returnedMethodObservations??[]]
    .flatMap(row=>[row,...row.parameterEvidence?.calls??[]]).filter(row=>row.bindingEvidence).length;
  const capturedGroups=[...report.callObservations??[],...report.returnedMethodObservations??[]]
    .flatMap(row=>[row,...row.parameterEvidence?.calls??[]])
    .flatMap(row=>row.bindingEvidence?.bindings??[]).filter(b=>b.capturedReads).length;
  const issues: ModuleLinkReport['issues'] = [];
  const format = () => JSON.stringify({
    ...(write ? { writeApplied: true, path: write.path, bytes: write.bytes } : {}),
    moduleLinks: {
      protocolVersion: report.protocolVersion, entry: report.entry,
      status: report.status, complete: report.complete,
      sourceSnapshotSha256: report.sourceSnapshotSha256,
      ...(report.sourceObservationFocus?{sourceObservationFocus:report.sourceObservationFocus}:{}),
      checkedBindings: report.checkedBindings, staticLinks: report.staticLinks,
      diagnostics: rows,
      diagnosticsInArchive: report.diagnostics.length - rows.length + report.diagnosticsOmitted,
      ...(report.namespaceObservations ? {
        namespaceObservations: namespaceRows,
        namespaceObservationsInArchive: report.namespaceObservations.length - namespaceRows.length +
          (report.namespaceObservationsOmitted ?? 0),
      } : {}),
      ...(report.callObservations ? {
        callObservations: callRows,
        callObservationsInArchive: report.callObservations.length - callRows.length +
          (report.callObservationsOmitted ?? 0),
      } : {}),
      ...(report.returnedMethodObservations ? {
        returnedMethodObservations: methodRows,
        returnedMethodObservationsInArchive: report.returnedMethodObservations.length - methodRows.length +
          (report.returnedMethodObservationsOmitted ?? 0),
      } : {}),
      ...([...report.callObservations??[],...report.returnedMethodObservations??[]]
        .some(row=>row.expressionEvidence)||report.expressionEvidenceOmitted ? {
          expressionEvidenceInArchive:[...report.callObservations??[],...report.returnedMethodObservations??[]]
            .filter(row=>row.expressionEvidence).length,
          ...(report.expressionEvidenceOmitted?{expressionEvidenceOmitted:report.expressionEvidenceOmitted}:{}),
        }:{}),
      ...(bindingGroups||report.bindingEvidenceOmitted?{
        bindingEvidenceInArchive:bindingGroups,
        ...(report.bindingEvidenceOmitted?{bindingEvidenceOmitted:report.bindingEvidenceOmitted}:{}),
      }:{}),
      ...(capturedGroups?{capturedBindingGroupsInArchive:capturedGroups}:{}),
      ...([...report.callObservations??[],...report.returnedMethodObservations??[]]
        .some(row=>row.objectEvidence)||report.objectEvidenceOmitted?{
          objectEvidenceInArchive:[...report.callObservations??[],...report.returnedMethodObservations??[]]
            .filter(row=>row.objectEvidence).length,
          ...(report.objectEvidenceOmitted?{objectEvidenceOmitted:report.objectEvidenceOmitted}:{}),
        }:{}),
      ...([...report.callObservations??[],...report.returnedMethodObservations??[]]
        .some(row=>row.parameterEvidence)||report.parameterEvidenceOmitted?{
          parameterEvidenceInArchive:[...report.callObservations??[],...report.returnedMethodObservations??[]]
            .filter(row=>row.parameterEvidence).length,
          ...(report.parameterEvidenceOmitted?{parameterEvidenceOmitted:report.parameterEvidenceOmitted}:{}),
        }:{}),
      scopeIssues: issues,
      scopeIssuesInArchive: report.issues.length - issues.length + report.issuesOmitted,
      unknownScopeReasons: [...new Set(report.issues.map((row) => row.reason))].slice(0, 4),
      omittedScopeIssues: report.issuesOmitted,
      ...(report.packagedModules?.length ? {
        packagedModules: report.packagedModules.map(({ publicNames, ...surface }) => ({
          ...surface, publicNamesInArchive: publicNames.length,
          scope: 'authenticated emitted names only; method/API behavior and execution untested',
        })),
      } : {}),
    },
    note: '源码关联仅为原文；保护条件可不执行，不证明当前值、必填、类型、执行、失败或验收。改后读原文重查并真实复验；省略见归档。',
  });
  if (format().length > limit) return;
  for (const row of report.diagnostics) {
    const compact: ModuleLinkReport['diagnostics'][number] = {
      ...row, publicNames: [], publicNamesOmitted: row.publicNamesOmitted + row.publicNames.length,
    };
    rows.push(compact);
    if (format().length > limit) { rows.pop(); break; }
  }
  for (const row of report.namespaceObservations ?? []) {
    namespaceRows.push({ ...row, publicNames: [],
      publicNamesOmitted: row.publicNamesOmitted + row.publicNames.length });
    if (format().length > limit) { namespaceRows.pop(); break; }
  }
  for (const row of report.returnedMethodObservations ?? []) {
    const {expressionEvidence:_,objectEvidence:__,parameterEvidence:___,bindingEvidence:____,...header}=row;
    methodRows.push(header);
    if (format().length > limit) { methodRows.pop(); break; }
  }
  for (const row of report.callObservations ?? []) {
    const {expressionEvidence:_,objectEvidence:__,parameterEvidence:___,bindingEvidence:____,...header}=row;
    callRows.push(header);
    if (format().length > limit) { callRows.pop(); break; }
  }
  // An unresolved import's actual path/specifier is useful even while its
  // coverage verdict remains unknown. Whole archive rows precede optional
  // public-name suggestions; the existing result budget is unchanged.
  for (const row of report.issues) {
    issues.push(row);
    if (format().length > limit) issues.pop();
  }
  for (const [index, compact] of rows.entries()) {
    const row = report.diagnostics[index];
    // Retain complete public names only if they fit alongside the bound faults
    // and original scope issues.
    for (const publicName of row.publicNames) {
      compact.publicNames.push(publicName);
      compact.publicNamesOmitted--;
      if (format().length > limit) {
        compact.publicNames.pop();
        compact.publicNamesOmitted++;
        break;
      }
    }
  }
  for (const [index, compact] of namespaceRows.entries()) {
    for (const name of report.namespaceObservations![index].publicNames) {
      compact.publicNames.push(name); compact.publicNamesOmitted--;
      if (format().length > limit) {
        compact.publicNames.pop(); compact.publicNamesOmitted++; break;
      }
    }
  }
  return format();
}
