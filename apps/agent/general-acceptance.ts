import type { AgentTool } from '@earendil-works/pi-agent-core';
import type { Store } from '../../packages/shared/store.ts';
import type { ProjectVerification } from './general-verification.ts';
import {
  packageCommand,
  verificationSource,
  type ProjectCheck,
} from './general-verification-policy.ts';
import { requiredCommands } from './task-requirements.ts';
import { visualHash } from './visual-review-history.ts';

type Scope = {
  owner: string;
  session: string;
  project: string;
  revision: number;
  goalId?: string;
  target: () => {
    objective: string;
    instructions?: string[];
    commands?: string[];
    contract?: string;
    constraints?: import('../../packages/shared/task-requirements.ts').TaskConstraint[];
  };
  store: Store;
  signal: AbortSignal;
  tool?: AgentTool;
  terminal?: string;
  currentSource: () => Promise<string>;
  report: (result: ProjectVerification) => void;
  onQualityGap?: () => void;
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
  private commands = new Map<
    string,
    { key: string; id: string; passed?: boolean; source?: string }
  >();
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
          // A process exit alone can be an environment or permission issue.
          if (result.status === 'failed' && result.sourceSha256 &&
              (result.resultCode === 'ERR_ASSERTION' || result.diagnostics?.length))
            this.scope.onQualityGap?.();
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
          : [...(this.state?.modified ?? [])],
        checks: {},
      };
      this.reminder = '';
      this.retries = 0;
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
      !this.scope
        .target()
        .constraints?.some(
          (rule) => rule.action === 'test' && rule.value === 'forbid' && !rule.command,
        )
    )
      state.modified.push(path);
    this.save();
  }
  private get scripts() {
    const target = this.scope.target();
    return target.commands ?? requiredCommands(target.constraints ?? []);
  }
  private get retryForbidden() {
    return this.scope.target().constraints?.findLast(rule => rule.action === 'retry')?.value === 'forbid';
  }
  private commandAdvice(command: string) {
    const terminal = this.scope.terminal;
    if (!terminal) return '';
    if (this.retryForbidden) return '用户禁止重试，不要重跑。仅核对已有进程及回执。';
    return '若已启动原命令，用 process_read 核对退出码。否则确认没有未决操作且可安全复验后，在项目根目录单独调用 ' +
      terminal + ' ' + JSON.stringify({ command }) +
      '。省略 cwd，勿拼接 echo、cat、管道或其他命令。取得该命令自身的 exit_code 0 后再提交，重复提交草稿不能补齐回执。';
  }
  // An unrelated Act amendment must not repeat an already completed command.
  // Reuse is local to this run, exact command, working directory and source.
  private receiptKey() {
    const { owner, session, project, revision, target } = this.scope;
    return target().contract ? this.key() : visualHash([owner, session, project, revision]);
  }
  // Bind real shell execution to the current run only. Never infer a pass
  // from a launch, matching stdout, a prior session or an arbitrary script.
  prepareCommand(
    { command, cwd }: { command: string; cwd?: string },
    onMismatch?: (reason: string) => void,
  ) {
    if (!this.scope.terminal) return;
    const requested = this.scripts;
    const parts = command.trim().split(/\s*&&\s*/);
    const matches = requested.filter((item) => parts.includes(item));
    if (
      (cwd && cwd !== '.') ||
      !matches.length ||
      parts.length !== matches.length ||
      !matches.every((item, i) => item === parts[i])
    ) {
      // A substring can explain why there is no receipt. Never use it to
      // bind an invocation, mutate the ledger or re-dispatch the command.
      const intended = requested.find(item => command.includes(item));
      if (intended && onMismatch)
        onMismatch(
          '本次调用无法核验指定命令 ' + JSON.stringify(intended) +
          (cwd && cwd !== '.' ? '。未使用默认项目根目录。' : '。命令不完全匹配，整段脚本退出码和打印结果均不能代替独立回执。') +
          this.commandAdvice(intended),
        );
      return;
    }
    const key = this.receiptKey();
    return (result: { process_id: string; reused: boolean }) => {
      if (result.reused || key !== this.receiptKey()) return;
      this.reminder = '';
      for (const command of matches) {
        const check = packageCommand(command);
        if (check) delete this.data().checks[check];
        this.commands.set(command, { key, id: result.process_id });
      }
      this.save();
    };
  }
  async observeProcess(job: { process_id: string; status: string; exit_code: number | null }) {
    if (job.status !== 'exited' || job.exit_code !== 0) return;
    const entries = [...this.commands.values()].filter(
      (entry) => !entry.passed && entry.id === job.process_id && entry.key === this.receiptKey(),
    );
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
  private nativePassed(check: string, source?: string) {
    const entry = this.commands.get(check);
    return entry?.passed && entry.key === this.receiptKey() && entry.source === source;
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
        ? '待核对命令 ' +
          JSON.stringify(checks) +
          '。在项目根目录用 ' +
          this.scope.terminal +
          ' 单独原样执行，省略 cwd，勿追加其他命令。已启动时只用 process_read 核对退出码。' +
          (this.retryForbidden ? '用户禁止重试。' : '')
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
      if (!state.modified.length && scripts.every((script) => this.nativePassed(script))) return;
      const missing = scripts.find(script => !this.nativePassed(script));
      if (missing && this.scope.terminal)
        return '指定的测试命令尚无成功退出回执。' + missing + '。' + this.commandAdvice(missing);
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
    if (source && syntax.status === 'unavailable' && syntax.resultCode === 'NO_APPLICABLE_SOURCE'
        && !state.modified.length && scripts.length) {
      const missing = scripts.find(command => !this.nativePassed(command, source));
      if (!missing) return;
      if (this.scope.terminal) return '没有适用的语法检查，指定命令尚无成功退出回执。' + missing + '。' + this.commandAdvice(missing);
    }
    if (!source || syntax.status === 'unavailable' || syntax.status === 'stale')
      return '当前版本未能完成语法检查。' + syntax.reason;
    if (syntax.status === 'failed') {
      const bad = syntax.diagnostics?.find((d) => state.modified.includes(d.path));
      if (bad) return '修改的源文件语法检查失败。请回读并修复后复验。' + JSON.stringify(bad);
      if (!syntax.diagnostics || syntax.diagnostics.length < (syntax.failures ?? 1))
        return '存在未定位的语法问题，请通过 verify_project 核对完整范围。';
    }
    for (const command of scripts) {
      if (this.nativePassed(command, source)) continue;
      const check = packageCommand(command);
      if (!check) return '指定的测试命令尚无成功退出回执。' + command + '。' + this.commandAdvice(command);
      const proof = state.checks[check];
      if (!proof || proof.sourceSha256 !== source || proof.status !== 'passed')
        return (
          '项目 ' +
          check +
          ' 未通过当前版本核验。' +
          (proof?.reason ?? (this.commandAdvice(command) || '请调用 verify_project，以当前 static 的 sourceSha256 为准。'))
        );
    }
  }
  async finish() {
    const reason = await this.check();
    if (!reason) return;
    this.reminder = reason;
    return !this.retryForbidden &&
      (this.tool || this.scope.terminal) &&
      this.retries++ < 2 &&
      !this.scripts.some((c) => {
        const check = packageCommand(c);
        return check && this.data().checks[check]?.status === 'unavailable';
      })
      ? 'retry'
      : reason;
  }
}
