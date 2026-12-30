import { lstat, mkdir, mkdtemp, readFile, realpath, rm, writeFile } from 'node:fs/promises';
import { dirname, join, resolve, sep } from 'node:path';
import type { AgentTool } from '@earendil-works/pi-agent-core';
import { Type } from 'typebox';
import { z } from 'zod';
import { captureEngineSnapshot, verifiedArtifactBytes } from './engine-files.ts';
import type { EngineSnapshot } from './engine-snapshot.ts';
import type { IsolatedExecutor } from './isolation.ts';
import {
  projectScriptPlan,
  requestedProjectChecks,
  verificationSource,
  type ProjectCheck,
  type ProjectScript,
  type VerificationPlan,
} from './general-verification-policy.ts';

export { requestedProjectChecks } from './general-verification-policy.ts';

interface Options {
  executor: IsolatedExecutor;
  root: string;
  authorize: (signal: AbortSignal) => Promise<void>;
  prompt: string | (() => string | string[]);
  commands?: () => string[];
  modifiedPaths?: () => readonly string[];
}
type Outcome = {
  status: 'passed' | 'failed' | 'unavailable' | 'stale';
  reason: string;
  exitCode?: number | null;
  resultCode?: string;
  elapsedMs?: number;
  runner?: VerificationPlan['kind'];
  checked?: number;
  failures?: number;
  diagnostics?: { path: string; line: number; column: number; code: string }[];
};
export type ProjectVerification = Outcome & {
  check: ProjectCheck;
  sourceSha256?: string;
  grantsAcceptance: false;
  excluded?: number;
  availableScripts?: string[];
};
const unavailable = (reason: string): Outcome => ({ status: 'unavailable', reason });
const stale: Outcome = { status: 'stale', reason: '项目已变化，原检查失效。请重新检查最新版本。' };
const form = z
  .object({
    check: z.enum(['static', 'test', 'build']),
    expectedSourceSha256: z
      .string()
      .regex(/^[a-f0-9]{64}$/)
      .optional(),
  })
  .strict();

async function parseSource(
  executor: IsolatedExecutor,
  root: string,
  files: EngineSnapshot['files'],
  signal: AbortSignal,
): Promise<Outcome> {
  const source = await readFile(
    resolve(import.meta.dirname, '../../dist/runtime/general-verification-worker.cjs'),
  );
  const report = await executor.runJSON<
    Required<Pick<Outcome, 'checked' | 'failures' | 'diagnostics'>>
  >(
    executor.executable,
    ['--max-old-space-size=384'],
    { root, writable: false, timeoutMs: 15_000 },
    files,
    signal,
    { source, extension: 'cjs' },
  );
  if (report.checked !== files.length) return unavailable('未完成全部源文件的语法检查。');
  return {
    ...report,
    status: report.failures ? 'failed' : 'passed',
    reason: report.failures
      ? '检测到语法错误，请按文件位置修复后复验。'
      : '已检查范围内的源码与 HTML 内联脚本语法。未执行项目脚本或核验类型、依赖和交互。',
  };
}

// Both apps/agent and dist/agent live two levels below the app manifest.
// Allow the desktop package's internal pnpm link, never PATH, NODE_PATH,
// a parent installation or a compiler supplied by the work project.
export async function bundledTypeScript(app = resolve(import.meta.dirname, '../..')) {
  try {
    const modules = join(await realpath(app), 'node_modules');
    const lib = await realpath(join(modules, 'typescript/lib'));
    if (!lib.startsWith(modules + sep) || !lib.endsWith(sep + join('typescript', 'lib'))) return;
    for (const name of ['tsc.js', '_tsc.js', 'lib.d.ts']) {
      const info = await lstat(join(lib, name));
      if (!info.isFile() || !info.size) return;
    }
    return join(lib, 'tsc.js');
  } catch {
    return;
  }
}

// Project scripts may launch helpers. Seatbelt restricts the entire process
// tree to the verification copy, approved runtime files and private scratch.
// Node's additional --permission layer can leave spawned Node helpers without
// their parent's fs grants, including read access to the verification copy.
// Do not return script-controlled output to the model, archive or host log.
async function runScript(
  executor: IsolatedExecutor,
  root: string,
  plan: VerificationPlan,
  sources: ReadonlySet<string>,
  signal: AbortSignal,
  authorize: () => Promise<void>,
): Promise<Outcome> {
  const args = [
    '--no-addons',
    '--no-global-search-paths',
    '--max-old-space-size=384',
  ];
  const readPaths: string[] = [];
  if (plan.kind === 'tsc') {
    const compiler = await bundledTypeScript();
    if (!compiler) return unavailable('缺少应用内置的 TypeScript 编译器，未执行构建。');
    // Node reads the package type before loading the bundled compiler.
    readPaths.push(dirname(compiler), join(dirname(compiler), '../package.json'));
    args.push(compiler, '--pretty', 'false');
    if (plan.noEmit) args.push('--noEmit');
  } else if (plan.kind === 'node-test') {
    args.push('--test', '--test-reporter=tap', ...plan.entries);
  } else args.push(plan.entry);
  if ([root, ...readPaths].some((p) => /[*?,\r\n]/.test(p)))
    return unavailable('运行路径不适用于隔离权限限制。');
  await authorize();
  const start = performance.now();
  const proc = await executor.spawn(executor.executable, args, { root, writable: true, readPaths });
  const output: Buffer[] = [];
  let bytes = 0,
    timeout = false;
  const collect = (chunk: Buffer) => {
    bytes += chunk.length;
    if (bytes > 256 * 1024) proc.terminate();
    else output.push(chunk);
  };
  const timer = setTimeout(() => {
    timeout = true;
    proc.terminate();
  }, 30_000);
  signal.addEventListener('abort', proc.terminate, { once: true });
  if (signal.aborted) proc.terminate();
  proc.child.stdin.on('error', () => {});
  proc.child.stdin.end();
  proc.child.stdout.on('data', collect);
  proc.child.stderr.on('data', collect);
  try {
    const result = await proc.done;
    signal.throwIfAborted();
    const summary = {
      runner: plan.kind,
      elapsedMs: Math.round(performance.now() - start),
      exitCode: result.code,
    };
    if (timeout || bytes > 256 * 1024 || result.signal)
      return {
        ...summary,
        ...unavailable('执行超时、异常结束或超过 256 KiB 输出限额，结果未确认。'),
      };
    const outputText = Buffer.concat(output).toString('utf8');
    const resultCode =
      /\b(?:TS\d{3,5}|ERR_ASSERTION|ERR_ACCESS_DENIED|ERR_MODULE_NOT_FOUND|MODULE_NOT_FOUND|SyntaxError|TypeError|ReferenceError)\b/.exec(
        outputText,
      )?.[0];
    if (result.code !== 0) {
      // Extract only bounded locations from the bundled compiler. Untrusted
      // scripts do not get to supply arbitrary paths or diagnostic prose.
      const diagnostics: Required<Outcome>['diagnostics'] = [];
      if (plan.kind === 'tsc') {
        for (const row of outputText.split('\n')) {
          const issue = /^(.{1,400})\(([1-9]\d{0,6}),([1-9]\d{0,6})\): error (TS\d{3,5}):/.exec(
            row,
          );
          if (!issue || !sources.has(issue[1])) continue;
          diagnostics.push({
            path: issue[1],
            line: Number(issue[2]),
            column: Number(issue[3]),
            code: issue[4],
          });
          if (diagnostics.length === 10) break;
        }
      }
      return {
        ...summary,
        status: 'failed',
        reason: '隔离进程返回非零退出码。诊断仅为线索，副本不含外部依赖和敏感文件。',
        resultCode,
        ...(diagnostics.length ? { diagnostics } : {}),
      };
    }
    if (plan.kind === 'node-test' && !/^# pass [1-9]\d*\s*$/m.test(outputText))
      return { ...summary, ...unavailable('Node 未报告实际通过的用例，不能视为测试通过。') };
    return {
      ...summary,
      status: 'passed',
      reason:
        plan.kind === 'tsc'
          ? '内置 TypeScript 编译器在隔离副本中成功退出，构建产物未写回。'
          : '仅确认指定 Node 进程在隔离副本中成功退出。未执行包管理器，不能据此证明测试覆盖和交付质量。',
    };
  } finally {
    clearTimeout(timer);
    signal.removeEventListener('abort', proc.terminate);
    await proc.close();
  }
}

const credential =
  /-----BEGIN [A-Z ]*PRIVATE KEY-----|\b(?:sk-|ark-|gh[pousr]_|github_pat_|AKIA)[a-z0-9_-]{12,}|\bBearer\s+[a-z0-9._~+/-]{12,}|(?:api[_-]?key|(?:access|refresh|auth)?[_-]?token|secret|password|authorization|private[_-]?key)\b["']?\s*[:=]\s*["'\x60][^"'\x60]+/i;

export function createGeneralVerificationTool(options: Options): AgentTool {
  const { root, executor } = options;
  const instructions = () => {
    const value = typeof options.prompt === 'string' ? options.prompt : options.prompt();
    return Array.isArray(value) ? value : [value];
  };
  const objective = () => JSON.stringify([instructions(), options.commands?.()]);
  let previous: { sha256: string; prompt: string; succeeded?: ProjectScript } | undefined;
  async function verify(
    input: z.infer<typeof form>,
    signal: AbortSignal,
    automatic: boolean,
  ): Promise<ProjectVerification> {
    const { check, expectedSourceSha256 } = input;
    const prompt = objective();
    const commands = options.commands?.() ?? [];
    const requested = requestedProjectChecks(commands);
    const authorize = async () => {
      signal.throwIfAborted();
      await options.authorize(signal);
      signal.throwIfAborted();
      if (objective() !== prompt) throw Error('用户指令已变更');
    };
    const result: ProjectVerification = {
      check,
      grantsAcceptance: false,
      ...unavailable('检查未完成。'),
    };
    const finish = (value: Outcome) => ({ ...result, ...value });
    await authorize();
    if (check !== 'static') {
      if (!requested.includes(check))
        return finish(unavailable('未收到用户直接运行该项目脚本的明确要求。如有原话，请先用 load_capabilities.requirements 登记 test 和具体 command。'));
      if (!expectedSourceSha256 || !previous)
        return finish({ ...stale, reason: '请先执行 static，再将其 sourceSha256 原样传入 expectedSourceSha256。' });
      if (previous.prompt !== prompt || previous.sha256 !== expectedSourceSha256)
        return finish(stale);
      // A shell-style chain grants the second script conditionally. The
      // model cannot reorder it or reuse a pass from a different snapshot.
      if (check === requested[1] && previous.succeeded !== requested[0] &&
          instructions().some(text => text.split(/\s*&&\s*/).some((part,i,parts) =>
            part.endsWith(commands[0]) && parts[i+1]?.startsWith(commands[1]))))
        return finish({
          status: 'stale',
          reason: '请先在当前版本成功完成前序命令 ' + requested[0] + '。',
        });
      previous.succeeded = undefined;
    } else previous = undefined;
    if (executor.broker || !(await executor.ready()).available)
      return finish(unavailable('当前平台没有可用的离线隔离执行器，未运行项目。'));
    const base = await mkdtemp(join(await realpath(executor.dataDir), 'verification-'));
    const raw = join(base, 'snapshot');
    try {
      const snapshot = await captureEngineSnapshot(executor, root, raw, 20_000, signal, 'web');
      if (expectedSourceSha256 && snapshot.sha256 !== expectedSourceSha256) return finish(stale);
      // The done hook can limit its automatic syntax check to files actually
      // edited by this task. Never run scripts against a partial source copy.
      const edited = new Set(
        automatic && check === 'static' && requested.length === 0 ? options.modifiedPaths?.() : [],
      );
      const files = snapshot.files.filter(
        (f) => verificationSource(f.path) && (!edited.size || edited.has(f.path)),
      );
      if (edited.size && edited.size !== files.length) return finish(stale);
      result.sourceSha256 = snapshot.sha256;
      result.excluded = snapshot.excludedCount + snapshot.files.length - files.length;
      if (!files.length) return finish({ ...unavailable('未找到支持检查的源文件。'), resultCode: 'NO_APPLICABLE_SOURCE' });
      if (
        files.length > 512 ||
        files.some((f) => f.bytes > 1024 * 1024) ||
        files.reduce((n, f) => n + f.bytes, 0) > 12 * 1024 * 1024
      )
        return finish(
          unavailable('源文件超过检查预算，最多 512 个文件、每个 1 MiB、合计 12 MiB。'),
        );
      const manifest = files.find((f) => f.path === 'package.json');
      const sourceNames = new Set(files.map((f) => f.path));
      let pkg: unknown;
      if (manifest) {
        const bytes = await verifiedArtifactBytes(join(raw, manifest.path), manifest);
        try {
          pkg = JSON.parse(bytes.toString('utf8'));
        } catch {
          /* reported by syntax check */
        }
      }
      result.availableScripts = requested.filter((name) =>
        projectScriptPlan(pkg, name, sourceNames),
      );
      let outcome: Outcome;
      if (check === 'static') {
        await authorize();
        outcome = await parseSource(executor, raw, files, signal);
      } else {
        const plan = projectScriptPlan(pkg, check, sourceNames);
        if (!plan)
          return finish(
            unavailable(
              '项目缺少支持的 package.json 脚本。仅支持直接 Node 入口、node --test 和构建时的 tsc，不执行钩子、外部依赖或 shell。',
            ),
          );
        if (plan.kind === 'node-test' && !plan.entries.length) {
          const omitted = [...snapshot.excluded, ...snapshot.files.map((f) => f.path)].some(
            (path) =>
              !sourceNames.has(path) &&
              /(?:^|\/)(?:test\/.*|test|test-.+|.+[._-]test)\.[cm]?[jt]s$/i.test(path),
          );
          if (omitted)
            return finish(unavailable('部分测试文件已排除，无法确认完整的 Node 测试发现范围。'));
        }
        const copy = join(base, 'source');
        await mkdir(copy, { mode: 0o700 });
        for (const file of files) {
          signal.throwIfAborted();
          const bytes = await verifiedArtifactBytes(join(raw, file.path), file);
          if (credential.test(bytes.toString('utf8')))
            return finish(unavailable('副本可能包含敏感值，未运行项目脚本。'));
          const path = join(copy, file.path);
          await mkdir(dirname(path), { recursive: true, mode: 0o700 });
          await writeFile(path, bytes, { flag: 'wx', mode: 0o600 });
        }
        outcome = await runScript(executor, copy, plan, sourceNames, signal, authorize);
      }
      await authorize();
      const current = await executor.file<EngineSnapshot>(
        root,
        false,
        'fingerprint_project',
        {},
        signal,
      );
      signal.throwIfAborted();
      if (current.sha256 !== snapshot.sha256 || objective() !== prompt) return finish(stale);
      if (check === 'static' && outcome.status !== 'unavailable')
        previous = { sha256: snapshot.sha256, prompt };
      else if (
        check !== 'static' &&
        outcome.status === 'passed' &&
        previous?.sha256 === snapshot.sha256
      )
        previous.succeeded = check;
      return finish(outcome);
    } finally {
      await rm(base, { recursive: true, force: true });
    }
  }
  return {
    name: 'verify_project',
    label: '隔离检查软件项目',
    description:
      '先用 static 检查 JS、TS、CSS、JSON 和 HTML 内联脚本语法。用户明确要求运行 npm test 或 npm run build 时，才可将本轮 static 返回的 sourceSha256 传给 expectedSourceSha256，并选择 test 或 build 检查根目录 package.json 中支持的 Node 脚本。隔离副本不含 node_modules 等外部依赖和敏感路径，不写回。检查无法替代功能验收。',
    executionMode: 'sequential',
    parameters: Type.Object(
      {
        check: Type.Union([Type.Literal('static'), Type.Literal('build'), Type.Literal('test')]),
        expectedSourceSha256: Type.Optional(Type.String({ pattern: '^[0-9a-f]{64}$' })),
      },
      {
        additionalProperties: false,
        if: { properties: { check: { enum: ['test', 'build'] } } },
        then: { required: ['expectedSourceSha256'] },
      },
    ),
    execute: async (id, raw, signal = new AbortController().signal) => {
      const input = form.parse(raw);
      let verification: ProjectVerification;
      try {
        verification = await verify(input, signal, id === 'local-syntax-check');
      } catch {
        signal.throwIfAborted();
        verification = {
          check: input.check,
          grantsAcceptance: false,
          ...unavailable('执行环境、授权或工程快照不可用，未能确认结果。'),
        };
      }
      const failed = verification.status !== 'passed';
      return {
        content: [{ type: 'text', text: JSON.stringify(verification) }],
        details: { failed, outcome: failed ? 'failed' : 'completed', verification },
        isError: failed,
      };
    },
  };
}
