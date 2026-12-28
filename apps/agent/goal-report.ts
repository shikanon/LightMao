import { createHash } from 'node:crypto';
import { lstat, mkdir, realpath, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { z } from 'zod';
import type { GoalEvidence } from '../../packages/shared/types.ts';
import { createProjectContextDirectory } from './project-context-directory.ts';
import { readProjectFile } from './project-file-access.ts';

const section = (max: number) => z.string().trim().min(1).max(max).regex(/\S/);
export const goalReport = z.object({
  findings: section(16000).describe('按目标和验收项详细说明结论、分析过程与依据'),
  verification: section(8000).describe('实际检查方法、观察结果和可复核的证据位置'),
  limitations: section(4000).describe('未验证项、例外和风险，确实没有时说明无'),
}).strict();
export type GoalReport = z.infer<typeof goalReport>;

type Location = { root: string; dataDir: string; goalId: string };
const digest = (text: string) => createHash('sha256').update(text).digest('hex');
function address(goalId: string, sha: string, project: boolean) {
  const name = 'goal-' + z.uuid().parse(goalId) + '-' + z.string().regex(/^[0-9a-f]{64}$/).parse(sha) + '.md';
  return { name, ref: (project ? '.lightmao/reports/' : 'goal-reports/') + name };
}

// These directories are outside the source snapshot. No caller-supplied
// path or link may redirect a report, and old reports are never overwritten.
async function directory(o: Location, project: boolean, create: boolean) {
  const base = await realpath(project ? o.root : o.dataDir);
  let path = base;
  for (const part of project ? ['.lightmao', 'reports'] : ['goal-reports']) {
    path = join(path, part);
    if (create) {
      if (part === '.lightmao') createProjectContextDirectory(base);
      else await mkdir(path, { mode: 0o700 }).catch((err) => {
        if (err.code !== 'EEXIST') throw err;
      });
    }
    if (!(await lstat(path)).isDirectory() || await realpath(path) !== path)
      throw Error('报告目录无效或路径已变化。');
  }
  return path;
}

export async function readGoalReport(o: Location, evidence: GoalEvidence, signal?: AbortSignal) {
  const project = evidence.goalReport === 'project';
  const { name, ref } = address(o.goalId, evidence.sha256!, project);
  if (!evidence.goalReport || evidence.kind !== 'file' || evidence.ref !== ref)
    throw Error('报告与当前目标不匹配。');
  const text = await readProjectFile(await directory(o, project, false), name, signal, 128000, true);
  if (digest(text) !== evidence.sha256) throw Error('审计报告已变化，请重新核对。');
  return text;
}

export async function saveGoalReport(o: Location & {
  report: GoalReport; contractHash: string; files: GoalEvidence[]; projectWritable: boolean;
  authorize: () => Promise<void>; signal: AbortSignal;
}): Promise<GoalEvidence> {
  const report = goalReport.parse(o.report);
  const text = [
    '# Goal 审计报告', '目标 ID ' + o.goalId, '目标契约 ' + o.contractHash,
    '## 分析与结论', report.findings, '## 验证与依据', report.verification,
    '## 局限与风险', report.limitations,
    ...(o.files.length ? ['## 已核对文件', ...o.files.map(f => '- ' + f.ref + '  SHA-256 ' + f.sha256)] : []),
    '',
  ].join('\n\n');
  if (text.includes('\0')) throw Error('审计报告必须是有效文本。');
  const sha256 = digest(text);
  await o.authorize();
  o.signal.throwIfAborted();
  // A read-only task still produces a host receipt, without touching the checkout.
  let project = o.projectWritable;
  let folder = project ? await directory(o, true, true).catch(() => undefined) : undefined;
  if (!folder) {
    project = false;
    folder = await directory(o, false, true);
  }
  const { name, ref } = address(o.goalId, sha256, project);
  await o.authorize();
  o.signal.throwIfAborted();
  if (await directory(o, project, false) !== folder) throw Error('报告目录已变化。');
  await writeFile(join(folder, name), text, { flag: 'wx', mode: 0o600 }).catch(err => {
    if (err.code !== 'EEXIST') throw err;
  });
  const evidence: GoalEvidence = {
    kind: 'file', ref, sha256, goalReport: project ? 'project' : 'local',
    summary: project ? '目标审计报告，已回读项目内文件。' : '目标审计报告，保存在轻喵本地数据目录。',
  };
  await readGoalReport(o, evidence, o.signal);
  return evidence;
}
