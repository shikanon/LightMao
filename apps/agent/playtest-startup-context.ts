import { z } from 'zod';
import type { PlaytestJob } from '../../packages/shared/types.ts';
import { isBoundedDiagnosticJson } from '../../packages/shared/system-one.ts';
import { playtestResourcePath } from './playtest-resources.ts';

const sourceSha = z.string().regex(/^[a-f0-9]{64}$/u);
const declaredStartup = z.object({
  sourceSha256: sourceSha,
  observationId: z.string().min(1).max(200),
  observedAt: z.iso.datetime(),
  provenance: z.literal('game-declared-untrusted'),
  acceptance: z.literal(false),
  bootError: z.string().min(1).max(300).refine(value => !!value.trim()),
}).strict();

/** Extract an existing declaration; never turn it into a host exception or verdict. */
export function playtestDeclaredStartup(job: Pick<PlaytestJob, 'sourceSha256' | 'runtimeDiagnostics'>) {
  const diagnostic = job.runtimeDiagnostics, declaration = diagnostic?.gameDeclared;
  if (!diagnostic || diagnostic.sourceSha256 !== job.sourceSha256 ||
      declaration?.provenance !== 'game-declared-untrusted' || declaration.status !== 'available' ||
      !declaration.data || !isBoundedDiagnosticJson(declaration.data)) return;
  const result = declaredStartup.safeParse({
    sourceSha256: job.sourceSha256, observationId: diagnostic.observationId,
    observedAt: diagnostic.observedAt, provenance: declaration.provenance,
    acceptance: false, bootError: declaration.data.bootError,
  });
  return result.success ? result.data : undefined;
}

const failure = z.object({
  path: z.string().refine(playtestResourcePath),
  httpStatus: z.union([z.number().int().min(100).max(599), z.null()])
    .refine(status => status !== 200),
  requests: z.number().int().min(1).max(Number.MAX_SAFE_INTEGER),
});
const resourceSummary = z.object({
  sourceSha256: sourceSha,
  coverage: z.enum(['observed', 'partial', 'unavailable']),
  failedPaths: z.number().int().min(0).max(128),
  failures: z.array(failure).max(6),
}).refine(value => new Set(value.failures.map(row => row.path)).size <= value.failedPaths);

/** Whole JSON rows only. The caller charges this to its original summary allowance. */
export function playtestStartupContext(runtime: Record<string, any>, limit: number): string[] {
  if (!sourceSha.safeParse(runtime.sourceSha256).success || !Number.isSafeInteger(limit) || limit <= 0)
    return [];
  const supplied = Object.hasOwn(runtime, 'declaredStartup');
  const parsed = declaredStartup.safeParse(supplied
    ? runtime.declaredStartup : playtestDeclaredStartup(runtime as PlaytestJob));
  const boot = parsed.success && parsed.data.sourceSha256 === runtime.sourceSha256 ? parsed.data : undefined;
  const loads = resourceSummary.safeParse(runtime.resourceLoads);
  const resources = loads.success && loads.data.sourceSha256 === runtime.sourceSha256 ? loads.data : undefined;
  const failures = resources?.failures || [];
  if (!failures.length && !boot && !resources?.failedPaths) return [];
  const bootLine = boot ? '启动自报 ' + JSON.stringify({
    provenance: boot.provenance, acceptance: boot.acceptance, bootError: boot.bootError,
  }) : undefined;
  const lines: string[] = [];
  let shown = 0, bootShown = false;
  const footer = () => [
    ...(resources?.failedPaths ? [
      `HTTP ${resources.coverage}；显示${shown}/${failures.length}条摘要失败响应，失败路径共${resources.failedPaths}个；完整记录用read_playtest_log的resources视图。响应不证明解码、显示或播放。`,
    ] : []),
    ...(boot ? [bootShown
      ? '启动自报仅为原游戏诊断数据；不证明失败原因或验收。'
      : '启动自报未在预算内完整显示；按详情引用回读bootError，不能把截断字符串当路径。'] : []),
  ].join('\n');
  const fits = (line: string) => [...lines, line, footer()].join('\n').length <= limit;
  // Reserve room for the first exact HTTP target, then its independent declared clue.
  if (failures.length) {
    const row = '资源失败 ' + JSON.stringify(failures[0]);
    shown = 1;
    if (fits(row)) lines.push(row); else shown = 0;
  }
  if (bootLine) {
    bootShown = true;
    if (fits(bootLine)) lines.push(bootLine); else bootShown = false;
  }
  for (const row of failures.slice(shown ? 1 : 0)) {
    const line = '资源失败 ' + JSON.stringify(row);
    shown++;
    if (fits(line)) lines.push(line); else { shown--; break; }
  }
  const note = footer();
  if ([...lines, note].join('\n').length <= limit) return [...lines, note];
  const fallback = '启动/HTTP详情未在预算内完整显示；按详情引用回读。';
  return fallback.length <= limit ? [fallback] : [];
}
