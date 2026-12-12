import { createHash } from 'node:crypto';
import { Type } from 'typebox';
import { z } from 'zod';
import type { AgentTool } from '@earendil-works/pi-agent-core';
import type { Store } from '../../packages/shared/store.ts';
import type { SubAgentTask } from '../../packages/shared/collaboration.ts';
import type { IsolatedExecutor } from './isolation.ts';
import type { EngineSnapshot } from './engine-snapshot.ts';
import type { ModuleLinkReport } from './module-link-analysis.ts';
import { moduleSourceExtension } from './module-link-analysis.ts';
import { hasObservedSourceImplementationScope } from './subagent-source-contract.ts';
import { resourcePath } from './resource-leases.ts';
import {
  readSubagentGodotSourceCheck, type SubagentGodotSourceCheck,
  type SubagentGodotSourceChecks,
} from './subagent-godot-source-check.ts';

export const subagentSourceSubmissionToolName = 'submit_subagent_source';
export const subagentSourceSubmissionPrerequisites = ['read_file', 'inspect_module_links', 'write_file'] as const;
export const subagentSourceSubmissionKind = 'subagent-source-submission';
const hash = (v: string) => createHash('sha256').update(v).digest('hex');
const digest = (v: unknown) => hash(JSON.stringify(v));
const sha = z.string().regex(/^[a-f0-9]{64}$/u);
const input = z.object({
  summary: z.string().trim().min(1).max(800),
  remaining: z.array(z.string().trim().min(1).max(240)).max(8),
}).strict();
const covers = (scope: string, path: string) =>
  scope === path || scope.endsWith('/') && path.startsWith(scope);
function must(v: unknown, message: string): asserts v { if (!v) throw Error(message); }
type Receipt = NonNullable<SubAgentTask['sourceSubmission']>;
export type CommitSubagentSourceSubmission = (
  record: SubagentSourceSubmissionRecord, receipt: Receipt, source: EngineSnapshot,
) => void;
export interface SubagentSourceSubmissionRecord {
  id: string;
  sha256: string;
  version: 'subagent-source-submission-v1';
  ownerId: string;
  projectId: string;
  branchProjectId: string;
  sessionId: string;
  taskId: string;
  attemptId: string;
  goalBinding?: SubAgentTask['goalBinding'];
  baseSha256: string;
  contractSha256: string;
  acceptanceSha256: string;
  taskBindingSha256: string;
  sourceSha256: string;
  writePaths: string[];
  files: EngineSnapshot['files'];
  /** Net deletions within writePaths, certified at submission time. */
  deletedFiles?: { path: string; beforeSha256: string; bytes: number }[];
  checks: { path: string; report: ModuleLinkReport }[];
  nativeChecks?: SubagentGodotSourceCheck[];
  summary: string;
  remaining: string[];
  status: Receipt['status'];
  requiredMainWork: readonly string[];
  grantsAcceptance: false;
}
const requiredMainWork = [
  '按冻结契约逐项审阅真实源码、导出/API/事件/状态与未完事项，再走verify_subagent_result和apply_subagent_changes。',
  '主Agent接入唯一入口、实际素材和相邻模块，执行真实输入、玩法、视觉、动作及完整音频同步核验。',
] as const;
function assertScope(task: SubAgentTask, tools: readonly string[]) {
  must(subagentSourceSubmissionPrerequisites.every(name => tools.includes(name)),
    '源码提交需要当前授权的读文件、写文件和模块检查能力');
  must(hasObservedSourceImplementationScope(task, tools), '缺少宿主冻结的源码实现范围');
  must(task.status === 'running' && task.runtimeAttempt?.id, '源码提交仅允许当前运行的子任务');
  task.writePaths.forEach(resourcePath);
  const entry = /主入口([^\n]{1,400}?)归主Agent/u.exec(task.acceptance)?.[1];
  must(entry && !task.writePaths.some(p => covers(p, entry)), '子任务不得交付主入口');
}
function bodyOf(record: SubagentSourceSubmissionRecord) {
  const { id: _, sha256: __, ...body } = record;
  return body;
}
const taskBinding = (task: SubAgentTask) => digest({
  role: task.role, objective: task.objective, acceptance: task.acceptance,
  writePaths: task.writePaths, dependsOn: task.dependsOn,
  goalBinding: task.goalBinding, sourceBinding: task.sourceBinding, baseSha256: task.baseSha256,
});
/** Authenticate a host record, including the exact frozen acceptance and attempt.
 * This function certifies provenance only. It does not inspect behavior or fidelity. */
export function readSubagentSourceSubmission(
  store: Pick<Store, 'get'>, owner: string, task: SubAgentTask, receipt = task.sourceSubmission,
) {
  must(receipt && sha.safeParse(receipt.ref).success, '缺少源码提交回执');
  const record = store.get<SubagentSourceSubmissionRecord>(subagentSourceSubmissionKind, receipt.ref, owner);
  must(record && record.id === receipt.ref && record.sha256 === receipt.sha256 &&
    digest(bodyOf(record)) === record.sha256 &&
    record.id === digest(['subagent-source-submission-v1', owner, record.sha256]),
    '源码提交归档无法认证');
  must(record.version === 'subagent-source-submission-v1' && record.ownerId === owner &&
    record.projectId === task.projectId && record.branchProjectId === task.id &&
    record.sessionId === task.sessionId && record.taskId === task.id &&
    record.attemptId === task.runtimeAttempt?.id &&
    digest(record.goalBinding ?? null) === digest(task.goalBinding ?? null) &&
    record.baseSha256 === task.baseSha256 &&
    record.contractSha256 === task.sourceBinding?.contractSha256 &&
    record.acceptanceSha256 === hash(task.acceptance) &&
    record.taskBindingSha256 === taskBinding(task) &&
    digest(record.writePaths) === digest(task.writePaths) &&
    record.sourceSha256 === receipt.sourceSha256 &&
    record.status === receipt.status && digest(record.remaining) === digest(receipt.remaining) &&
    receipt.grantsAcceptance === false && record.grantsAcceptance === false &&
    digest(record.requiredMainWork) === digest(requiredMainWork), '源码提交不属于当前任务或冻结契约');
  if (record.nativeChecks !== undefined) {
    must(Array.isArray(record.nativeChecks) && record.nativeChecks.length > 0 &&
      record.nativeChecks.length <= 16 &&
      new Set(record.nativeChecks.map(c => c.path)).size === record.nativeChecks.length &&
      record.nativeChecks.every(check =>
        record.files.some(f => f.path === check.path) &&
        digest(readSubagentGodotSourceCheck(store, owner, task, check.toolDetailRef, record.sourceSha256)) ===
          digest(check)), '源码提交的原生编译回执无法认证');
  }
  return record;
}
/** Recheck the submitted source at a host transition. A metadata-only call
 * validates the receipt and exact recorded delta; a native snapshot additionally
 * validates the current whole private tree. Neither form accepts semantics. */
export function assertSubagentSubmittedSource(
  store: Pick<Store, 'get'>, owner: string, task: SubAgentTask, current?: EngineSnapshot,
) {
  if (!task.sourceSubmission) return;
  const record = readSubagentSourceSubmission(store, owner, task);
  const base = store.get<{ id: string; snapshot: EngineSnapshot }>('subagent-base', task.id, owner);
  must(base?.id === task.id && base.snapshot.sha256 === task.baseSha256 &&
    digest(base.snapshot.files) === base.snapshot.sha256 &&
    record.sourceSha256 === task.branchSha256, '源码提交与原始基线或封存工程不一致');
  const before = new Map(base.snapshot.files.map(f => [f.path, f.sha256]));
  const deletedFiles = record.deletedFiles ?? [];
  const changes = [
    ...record.files
      .filter(f => before.get(f.path) !== f.sha256)
      .map(f => ({ path: f.path, before: before.get(f.path) ?? null, after: f.sha256 as string | null })),
    ...deletedFiles.map(f => ({ path: f.path, before: f.beforeSha256, after: null as string | null })),
  ].sort((a, b) => (a.path < b.path ? -1 : a.path > b.path ? 1 : 0));
  must(digest(changes) === digest(task.changes), '源码提交与实际交付变更清单不一致');
  if (current)
    must(digest(current.files) === current.sha256 && current.sha256 === record.sourceSha256 &&
      digest(current.files.filter(f => task.writePaths.some(p => covers(p, f.path)))) ===
        digest(record.files), '提交后的私有源码已变化，未核验或合并旧回执');
  return record;
}
export function createSubagentSourceSubmissionTool(options: {
  owner: string;
  task: SubAgentTask;
  root: string;
  tools: readonly string[];
  store: Pick<Store, 'get' | 'put'>;
  executor: Pick<IsolatedExecutor, 'file'>;
  baseline: EngineSnapshot;
  assertLive: () => Promise<void>;
  godotChecks?: SubagentGodotSourceChecks;
  /** Native host only: atomically persist the archive and task receipt before
   * returning success. This neither ends the worker nor accepts its work. */
  commit?: CommitSubagentSourceSubmission;
}): AgentTool {
  assertScope(options.task, options.tools);
  const { task, baseline } = options;
  must(baseline.sha256 === task.baseSha256 &&
    baseline.files.find(f => f.path === task.sourceBinding?.contractPath)?.sha256 ===
      task.sourceBinding?.contractSha256, '源码提交缺少原始冻结基线');
  return {
    name: subagentSourceSubmissionToolName,
    label: '提交当前私有源码',
    executionMode: 'sequential',
    description: '交付已写好的本角色模块，宿主封存当前文件/SHA、冻结契约和静态链接检查，然后交回主Agent审阅。summary说明实际改动；remaining列出未实现、待接线、待运行或未知事项，不能声称完成整款游戏。没有未完源码项可传[]；主工程集成、语义/API、真实输入及还原度始终待主Agent核验。缺文件或已确认静态错误不能作为完整提交；需主Agent协助时在remaining明确说明。',
    parameters: Type.Object({
      summary: Type.String({ minLength: 1, maxLength: 800 }),
      remaining: Type.Array(Type.String({ minLength: 1, maxLength: 240 }), { maxItems: 8 }),
    }, { additionalProperties: false }),
    execute: async (_id, raw, signal) => {
      try {
        const declared = input.parse(raw);
        signal?.throwIfAborted();
        await options.assertLive();
        const current = await options.executor.file<EngineSnapshot>(
          options.root, false, 'fingerprint_project', {}, signal);
        const base = new Map(baseline.files.map(f => [f.path, f.sha256]));
        must(current.files.find(f => f.path === task.sourceBinding?.contractPath)?.sha256 ===
          task.sourceBinding?.contractSha256, '私有冻结契约已变化');
        // Net deletions are allowed only inside the frozen writePaths; deleting a
        // base file outside the scope is rejected (the contract above is protected).
        const deletedFiles = baseline.files
          .filter(f => !current.files.some(v => v.path === f.path))
          .map(f => ({ path: f.path, beforeSha256: f.sha256, bytes: f.bytes }));
        must(deletedFiles.every(f => task.writePaths.some(p => covers(p, f.path))),
          '源码提交包含超出本角色范围的删除');
        const changed = current.files.filter(f => base.get(f.path) !== f.sha256);
        must(changed.length + deletedFiles.length > 0 && changed.length + deletedFiles.length <= 16 &&
          changed.every(f => task.writePaths.some(p => covers(p, f.path))),
          '没有实际源码交付/删除或变更超出本角色范围');
        const files = current.files.filter(f => task.writePaths.some(p => covers(p, f.path)));
        must(files.length <= 16 && (files.length > 0 || deletedFiles.length > 0), '源码交付超过16文件预算');
        const missing = task.writePaths.filter(p => !p.endsWith('/') && !files.some(f => f.path === p));
        const defects: string[] = missing.map(p => '尚缺分派文件：' + p);
        const checks: SubagentSourceSubmissionRecord['checks'] = [];
        const nativeChecks: SubagentGodotSourceCheck[] = [];
        for (const file of files) {
          signal?.throwIfAborted();
          // Native read_file rejects binary/oversize text; its exact bytes must match the snapshot.
          const text = await options.executor.file<string>(options.root, false, 'read_file', { path: file.path }, signal);
          must(Buffer.byteLength(text) === file.bytes && hash(text) === file.sha256, '提交期间私有文件已变化');
          if (!moduleSourceExtension.test(file.path)) {
            const native = /\.gd$/u.test(file.path) ? options.godotChecks?.current(file.path, current) : undefined;
            if (native) nativeChecks.push(native);
            if (native?.status === 'faults') defects.push('Godot原生编译仍有错误：' + file.path);
            else if (!native) defects.push('尚未进行该文件类型的静态源码检查：' + file.path);
            continue;
          }
          const report = await options.executor.file<ModuleLinkReport>(
            options.root, false, 'inspect_module_links', { path: file.path }, signal);
          must(report.protocolVersion === 'module-links-v1' &&
            report.files.some(f => f.path === file.path && f.sha256 === file.sha256 &&
              f.bytes === file.bytes), '静态检查不是当前源码');
          checks.push({ path: file.path, report });
          if (report.status !== 'no_confirmed_fault' || !report.complete)
            defects.push('静态链接/语法仍需处理：' + file.path);
        }
        // A failed complete submission leaves the child running, with current diagnostics.
        must(!defects.length || declared.remaining.length > 0,
          '完整源码提交未通过：' + defects.join('；') + '。修复后提交，或在remaining说明需主Agent协助的具体事项');
        const remaining = [...declared.remaining, ...defects];
        const after = await options.executor.file<EngineSnapshot>(
          options.root, false, 'fingerprint_project', {}, signal);
        must(digest(after) === digest(current), '源码提交期间工程变化，未封存回执');
        must(nativeChecks.every(check => digest(options.godotChecks?.current(check.path, after)) ===
          digest(check)), '源码提交期间原生编译回执变化，未封存回执');
        await options.assertLive();
        signal?.throwIfAborted();
        const body = {
          version: 'subagent-source-submission-v1' as const,
          ownerId: options.owner, projectId: task.projectId, branchProjectId: task.id,
          sessionId: task.sessionId, taskId: task.id, attemptId: task.runtimeAttempt!.id,
          ...(task.goalBinding ? { goalBinding: task.goalBinding } : {}),
          baseSha256: task.baseSha256!, contractSha256: task.sourceBinding!.contractSha256,
          acceptanceSha256: hash(task.acceptance), sourceSha256: current.sha256,
          taskBindingSha256: taskBinding(task),
          writePaths: task.writePaths, files,
          ...(deletedFiles.length ? { deletedFiles } : {}),
          checks,
          ...(nativeChecks.length ? { nativeChecks } : {}),
          summary: declared.summary, remaining,
          status: remaining.length ? 'needs_parent' as const : 'for_review' as const,
          requiredMainWork, grantsAcceptance: false as const,
        };
        const sha256 = digest(body);
        const id = digest(['subagent-source-submission-v1', options.owner, sha256]);
        const record: SubagentSourceSubmissionRecord = { id, sha256, ...body };
        const receipt: Receipt = { ref: id, sha256, sourceSha256: current.sha256,
          status: body.status, remaining, grantsAcceptance: false };
        if (options.commit) options.commit(record, receipt, current);
        else {
          const previous = options.store.get<SubagentSourceSubmissionRecord>(subagentSourceSubmissionKind, id, options.owner);
          must(!previous || digest(previous) === digest(record), '源码提交归档已变化，未覆盖');
          if (!previous) options.store.put(subagentSourceSubmissionKind, options.owner, record);
        }
        readSubagentSourceSubmission(options.store, options.owner, task, receipt);
        return { content: [{ type: 'text', text: JSON.stringify({
          submitted: true, ...receipt, files,
          ...(deletedFiles.length ? { deletedFiles } : {}),
          requiredMainWork, readyToYield: true,
          ...(nativeChecks.length ? { nativeChecks } : {}),
        }) }], details: { sourceSubmission: receipt } };
      } catch (error) {
        signal?.throwIfAborted();
        return { content: [{ type: 'text', text: JSON.stringify({
          error: error instanceof Error ? error.message : '源码提交失败',
          submitted: false, grantsAcceptance: false,
        }) }], details: { failed: true } };
      }
    },
  };
}
