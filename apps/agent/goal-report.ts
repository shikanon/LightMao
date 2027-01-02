import { createHash } from 'node:crypto';
import { lstat, mkdir, realpath, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { z } from 'zod';
import type { GoalEvidence, Run } from '../../packages/shared/types.ts';
import type { WorkspaceReview } from '../../packages/shared/session-workspace.ts';
import { createProjectContextDirectory } from './project-context-directory.ts';
import { readProjectFile } from './project-file-access.ts';
import type { SessionWorkspace } from './session-workspace.ts';
import { atomic } from './workspace-storage.ts';

const section = (max: number) => z.string().trim().min(1).max(max).regex(/\S/);
export const goalReport = z
  .object({
    findings: section(16000).describe('按目标和验收项详细说明结论、分析过程与依据'),
    verification: section(8000).describe('实际检查方法、观察结果和可复核的证据位置'),
    limitations: section(4000).describe('未验证项、例外和风险，确实没有时说明无'),
  })
  .strict();
export type GoalReport = z.infer<typeof goalReport>;

type Location = {
  root: string;
  workspace: SessionWorkspace;
  goalId: string;
  contractHash?: string;
};
const digest = (text: string) => createHash('sha256').update(text).digest('hex');
const filename = (goalId: string) => 'goal-' + z.uuid().parse(goalId);
const sessionPath = (goalId: string) => '目标审计/' + filename(goalId) + '.md';
const header = (o: Location) =>
  ['# Goal 审计报告', '目标 ID ' + o.goalId, '目标契约 ' + o.contractHash].join('\n\n');
const address = (goalId: string, sha: string) =>
  filename(goalId) +
  '-' +
  z
    .string()
    .regex(/^[0-9a-f]{64}$/)
    .parse(sha) +
  '.md';

// A project copy stays outside the source snapshot. No caller-supplied
// path or link may redirect a report, and old reports are never overwritten.
async function directory(root: string, create: boolean) {
  const base = await realpath(root);
  let path = base;
  for (const part of ['.lightmao', 'reports']) {
    path = join(path, part);
    if (create) {
      if (part === '.lightmao') createProjectContextDirectory(base);
      else
        await mkdir(path, { mode: 0o700 }).catch((err) => {
          if (err.code !== 'EEXIST') throw err;
        });
    }
    if (!(await lstat(path)).isDirectory() || (await realpath(path)) !== path)
      throw Error('报告目录无效或路径已变化。');
  }
  return path;
}

export async function readGoalReport(
  o: Location & { requireCurrent?: boolean },
  evidence: GoalEvidence,
  signal?: AbortSignal,
) {
  signal?.throwIfAborted();
  const { reportVersion: version, sha256, goalReport } = evidence;
  if (
    !version ||
    !o.contractHash ||
    !sha256 ||
    evidence.kind !== 'file' ||
    (goalReport !== 'project' && goalReport !== 'local')
  )
    throw Error('缺少目标审计报告的文件版本或契约。');
  const path = sessionPath(o.goalId);
  const name = address(o.goalId, sha256);
  if (goalReport === 'project'
    ? ![join(o.root, '.lightmao', 'reports', name), '.lightmao/reports/' + name].includes(evidence.ref)
    : evidence.ref !== path)
    throw Error('报告与当前目标不匹配。');
  if (goalReport === 'project') {
    const copy = await readProjectFile(await directory(o.root, false), name, signal, 128000, true);
    if (digest(copy) !== sha256) throw Error('项目审计报告已变化，请重新核对。');
  }
  // Never replace the reviewed version with an unverified edit. During
  // acceptance a newer draft also invalidates the pending candidate.
  const item = o.workspace.get(version);
  if (
    item.id !== version.id ||
    item.version !== version.version ||
    item.kind !== 'report' ||
    item.path !== path ||
    item.sha256 !== sha256 ||
    (o.requireCurrent && (item.currentVersion !== item.version || item.stale))
  )
    throw Error('会话审计报告的版本或依据已变化，请重新核对。');
  const text = o.workspace.text(item);
  if (!text.startsWith(header(o) + '\n\n')) throw Error('报告与当前目标契约不匹配。');
  return text;
}

export async function saveGoalReport(
  o: Location & {
    report: GoalReport;
    contractHash: string;
    files: GoalEvidence[];
    projectWritable: boolean;
    authorize: () => Promise<void>;
    signal: AbortSignal;
  },
): Promise<GoalEvidence> {
  const report = goalReport.parse(o.report);
  const text = [
    header(o),
    '## 分析与结论',
    report.findings,
    '## 验证与依据',
    report.verification,
    '## 局限与风险',
    report.limitations,
    ...(o.files.length
      ? ['## 已核对文件', ...o.files.map((f) => '- ' + f.ref + '  SHA-256 ' + f.sha256)]
      : []),
    '',
  ].join('\n\n');
  if (text.includes('\0')) throw Error('审计报告必须是有效文本。');
  const sha256 = digest(text);
  await o.authorize();
  o.signal.throwIfAborted();
  const { workspace } = o;
  const path = sessionPath(o.goalId);
  const { id, version } = atomic(workspace.db, () => {
    const row = workspace.db
      .prepare('SELECT id FROM workspace_heads WHERE owner=? AND session_id=? AND path=?')
      .get(workspace.scope.ownerId, workspace.scope.sessionId, path);
    const head = row && workspace.head(String(row.id));
    if (head && head.kind !== 'report') throw Error('目标审计报告与其他会话文件同名，请先重命名。');
    if (head && head.sha256 === sha256 && head.runId === workspace.scope.runId) return head;
    return workspace.capture('report', path, text, head);
  });
  // Save once in the session, including in read-only projects. A project
  // copy is an additional deliverable with its own independent readback.
  let project = false;
  const name = address(o.goalId, sha256);
  const folder = o.projectWritable && (await directory(o.root, true).catch(() => undefined));
  if (folder) {
    await o.authorize();
    o.signal.throwIfAborted();
    if ((await directory(o.root, false)) !== folder) throw Error('报告目录已变化。');
    project = await writeFile(join(folder, name), text, { flag: 'wx', mode: 0o600 }).then(
      () => true,
      (err) => {
        if (err.code === 'EEXIST') return true;
        if (['EROFS', 'EACCES', 'EPERM'].includes(err.code)) return false;
        throw err;
      },
    );
  }
  const evidence: GoalEvidence = {
    kind: 'file',
    ref: project ? join(o.root, '.lightmao', 'reports', name) : path,
    sha256,
    goalReport: project ? 'project' : 'local',
    reportVersion: { id, version },
    summary: project ? '目标审计报告，已回读会话与项目内文件。' : '目标审计报告，已回读会话文件。',
  };
  await readGoalReport({ ...o, requireCurrent: true }, evidence, o.signal);
  return evidence;
}

/** The independent Goal reviewer never owns the ordinary answer's draft.
 * Bind its decision directly to the audit candidate and original run. */
export function recordGoalReportReview(
  workspace: SessionWorkspace,
  run: Run,
  evidence: GoalEvidence,
  outcome: WorkspaceReview['outcome'],
  reasons: string[] = [],
) {
  const { ownerId, sessionId, projectId, runId } = workspace.scope;
  const ref = evidence.reportVersion;
  if (
    !ref ||
    !evidence.goalReport ||
    run.id !== runId ||
    run.sessionId !== sessionId ||
    run.projectId !== projectId ||
    !run.goalId
  )
    throw Error('审计报告与提交运行不匹配。');
  const { db } = workspace;
  atomic(db, () => {
    const item = workspace.get(ref);
    if (
      item.kind !== 'report' ||
      item.path !== sessionPath(run.goalId!) ||
      item.runId !== runId ||
      item.sha256 !== evidence.sha256
    )
      throw Error('审计报告与提交版本不匹配。');
    workspace.recordReview(run, item, outcome, reasons);
    if (outcome === 'accepted') workspace.markDelivered(item);
  });
}
