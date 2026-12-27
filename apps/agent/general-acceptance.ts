import type { AgentTool } from '@earendil-works/pi-agent-core';
import type { Store } from '../../packages/shared/store.ts';
import type { ProjectVerification } from './general-verification.ts';
import {
  requestedProjectChecks,
  requestedProjectCommands,
  verificationSource,
  type ProjectCheck,
  type ProjectScript,
} from './general-verification-policy.ts';
import { visualHash } from './visual-review-history.ts';
import { visualWork, visualReferenceGoal } from './visual-quality.ts';

export function acceptanceGuidance(prompt: string) {
  const items: string[] = [];
  if (visualWork(prompt)) {
    items.push(
      '确认实际入口与引用，核对窄屏、关键控件及真实操作前后状态。报告已检查的视口、页码和仍未覆盖的状态。',
    );
    if (visualReferenceGoal(prompt))
      items.push(
        '对照参考画面的光影、空间、材质、构图，用可证伪的改法比较结果。先解决最大的差距，连续无改善时换实现方法。',
      );
  }
  if (/报告|文档|演示文稿|幻灯片|\b(?:pdf|pptx?|slides?|document|report)\b/iu.test(prompt))
    items.push(
      '核对交付对象、来源和关键数字。可渲染文档按页检查分页、标题、表格与溢出，说明未检页。',
    );
  if (/核算|转换|统计|汇总|表格|\b(?:csv|tsv|data set|aggregate)\b/iu.test(prompt))
    items.push('从原始数据独立复算总量、边界与异常行，回读输出核对字段、记录数和顺序。');
  if (
    /编译|构建|代码|单测|\b(?:npm|pnpm|yarn|tests?|build|typescript|javascript)\b|\.[cm]?[jt]sx?\b/iu.test(
      prompt,
    )
  )
    items.push(
      '检查受影响的模块与主路径。分别说明语法、编译、用例与功能验证结果，未执行的项目不能写成通过。',
    );
  if (/调查|研究|对比分析|调研|文献|\b(?:research|literature)\b/iu.test(prompt))
    items.push('为关键断言保留可回读出处，交叉检查时间、口径和反例，分开事实与推断。');
  return items.length ? '按任务适用范围验收。' + items.join('') : '';
}

type Scope = {
  owner: string;
  session: string;
  project: string;
  revision: number;
  goalId?: string;
  target: () => { objective: string; contract?: string };
  store: Store;
  signal: AbortSignal;
  tool?: AgentTool;
  terminal?: string;
  currentSource: () => Promise<string>;
  report: (result: ProjectVerification) => void;
};
type State = {
  id: string;
  modified: string[];
  checks: Partial<Record<ProjectCheck, ProjectVerification>>;
};
const kind = 'project-check-receipts';

/** Only native tool responses may satisfy a check. No automatic dispatch of package
 * scripts. Across Goal turns the ledger is scoped to the same user contract. */
export class GeneralAcceptance {
  private state?: State;
  private commands = new Map<ProjectScript, { key: string; id: string; passed?: boolean; source?: string }>();
  private retries = 0;
  private reminder = '';
  readonly tool?: AgentTool;
  constructor(private scope: Scope) {
    const tool = scope.tool;
    if (tool)
      this.tool = {
        ...tool,
        execute: async (...args) => {
          const key = this.key();
          const response = await tool.execute(...args);
          if (key !== this.key()) throw Error('目标已变化，检查结果失效。');
          const result = (response.details as { verification: ProjectVerification }).verification;
          this.data().checks[result.check] = result;
          this.save();
          return response;
        },
      };
  }
  private key() {
    const { owner, session, project, revision, target } = this.scope;
    return visualHash([owner, session, project, revision, target()]);
  }
  // Keep the list of changed files across amendments, never a pass verdict.
  private editsKey() {
    const { owner, session, project, revision, goalId } = this.scope;
    return goalId && visualHash([owner, session, project, revision, goalId]);
  }
  private data() {
    const id = this.key();
    if (this.state?.id !== id) {
      const edits = this.editsKey();
      this.state = (this.scope.target().contract
        ? this.scope.store.get<State>(kind, id, this.scope.owner)
        : undefined) ?? {
        id,
        modified: edits
          ? (this.scope.store.get<{ id: string; paths: string[] }>(
              'project-check-edits',
              edits,
              this.scope.owner,
            )?.paths ?? [])
          : [],
        checks: {},
      };
      this.reminder = '';
    }
    return this.state;
  }
  private save() {
    if (!this.scope.target().contract) return;
    const state = this.data();
    const edits = this.editsKey();
    this.scope.store.put(kind, this.scope.owner, state);
    if (edits)
      this.scope.store.put('project-check-edits', this.scope.owner, {
        id: edits,
        paths: state.modified,
      });
  }
  write(name: string, args: unknown) {
    if (!['edit_file', 'write_file', 'delete_file', 'promote_visual_candidate'].includes(name))
      return;
    const path = (args as { path?: string })?.path?.replace(/^\.\//, '');
    if (!path) return;
    this.commands.clear();
    const state = this.data();
    state.checks = {};
    this.reminder = '';
    if (name === 'delete_file') state.modified = state.modified.filter((p) => p !== path);
    else if (
      this.tool &&
      verificationSource(path) &&
      /\.(?:[cm]?[jt]sx?|css)$/i.test(path) &&
      !state.modified.includes(path) &&
      !/故意|反例|无效示例|不要检查|不要验证|invalid fixture|negative test|do not check/i.test(
        this.scope.target().objective,
      )
    )
      state.modified.push(path);
    this.save();
  }
  private get scripts() {
    return requestedProjectChecks(this.scope.target().objective);
  }
  // Bind real shell execution to the current run only. Never infer a pass
  // from a launch, matching stdout, a prior session or an arbitrary script.
  prepareCommand({ command, cwd }: { command: string; cwd?: string }) {
    if (!this.scope.terminal || (cwd && cwd !== '.')) return;
    const requested = requestedProjectCommands(this.scope.target().objective);
    const parts = command.trim().split(/\s*&&\s*/);
    const matches = requested.filter(item => parts.includes(item.command));
    if (!matches.length || parts.length !== matches.length ||
        !matches.every((item, i) => item.command === parts[i])) return;
    const key = this.key();
    return (result: { process_id: string; reused: boolean }) => {
      if (result.reused || key !== this.key()) return;
      for (const { check } of matches) {
        delete this.data().checks[check];
        this.commands.set(check, { key, id: result.process_id });
      }
      this.save();
    };
  }
  async observeProcess(job: { process_id: string; status: string; exit_code: number | null }) {
    if (job.status !== 'exited' || job.exit_code !== 0) return;
    const entries = [...this.commands.values()].filter(entry => !entry.passed &&
      entry.id === job.process_id && entry.key === this.key());
    if (!entries.length) return;
    // Build artifacts and test logs are part of the project fingerprint.
    // Pin it at the first observed exit, never refresh it on a later read.
    const source = this.tool ? await this.scope.currentSource().catch(() => undefined) : undefined;
    const state = this.data();
    if (source && state.checks.static && state.checks.static.sourceSha256 !== source) {
      state.checks = {};
      this.save();
    }
    for (const entry of entries) {
      entry.passed = true;
      entry.source = source;
    }
  }
  private nativePassed(check: ProjectScript, source?: string) {
    const entry = this.commands.get(check);
    return entry?.passed && entry.key === this.key() && entry.source === source;
  }
  modifiedPaths() {
    return this.data().modified;
  }
  required() {
    return !!(this.scripts.length || this.data().modified.length);
  }
  hint() {
    const checks = this.scripts;
    return [
      checks.length && this.scope.terminal
        ? '用户指定了项目脚本。可在项目根目录用 ' + this.scope.terminal +
          ' 原样执行指定命令。已启动时用 process_read 核对退出码，避免重复执行。'
        : checks.length && this.tool
        ? '用户指定项目脚本。先用 verify_project 的 static 取得当前版本，再分别验证 ' +
          checks.join('、') +
          '。不要盲目重试未确认的执行。'
        : checks.length
        ? '当前无法使用项目终端或隔离检查。请说明指定命令尚未验证。'
        : '',
      this.reminder,
    ]
      .filter(Boolean)
      .join('\n');
  }
  async check() {
    if (!this.required()) return;
    const state = this.data();
    const scripts = this.scripts;
    if (!this.tool) {
      if (!state.modified.length && scripts.every(script => this.nativePassed(script))) return;
      return '未取得当前项目的检查结果。请核对项目读取权限、隔离环境和命令执行结果。';
    }
    if (!state.checks.static) {
      const response = await this.tool.execute(
        'local-syntax-check',
        { check: 'static' },
        this.scope.signal,
      );
      this.scope.report((response.details as { verification: ProjectVerification }).verification);
    }
    const syntax = state.checks.static;
    if (!syntax || state.id !== this.key()) return '目标发生变化，请重新核验。';
    const source = syntax.sourceSha256;
    if (source && (source !== (await this.scope.currentSource()) || state.id !== this.key())) {
      state.checks = {};
      this.save();
      return '项目版本已变化，请重新核验。';
    }
    if (!source || syntax.status === 'unavailable' || syntax.status === 'stale')
      return '当前版本未能完成语法检查。' + syntax.reason;
    if (syntax.status === 'failed') {
      const bad = syntax.diagnostics?.find((d) => state.modified.includes(d.path));
      if (bad) return '修改的源文件语法检查失败。请回读并修复后复验。' + JSON.stringify(bad);
      if (!syntax.diagnostics || syntax.diagnostics.length < (syntax.failures ?? 1))
        return '存在未定位的语法问题，请通过 verify_project 核对完整范围。';
    }
    for (const check of scripts) {
      if (this.nativePassed(check, source)) continue;
      const proof = state.checks[check];
      if (!proof || proof.sourceSha256 !== source || proof.status !== 'passed')
        return (
          '项目 ' +
          check +
          ' 未通过当前版本核验。' +
          (proof?.reason ?? '请调用 verify_project，以当前 static 的 sourceSha256 为准。')
        );
    }
  }
  async finish() {
    const reason = await this.check();
    if (!reason) return;
    this.reminder = reason;
    return this.tool &&
      this.retries++ < 2 &&
      !this.scripts.some((c) => this.data().checks[c]?.status === 'unavailable')
      ? 'retry'
      : reason;
  }
}
