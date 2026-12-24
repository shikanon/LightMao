import { visualPathAllowed } from './visual-artifacts-format.ts';

export type ProjectScript = 'test' | 'build';
export type ProjectCheck = 'static' | ProjectScript;
export type VerificationPlan =
  | { kind: 'node'; entry: string }
  | { kind: 'node-test'; entries: string[] }
  | { kind: 'tsc'; noEmit: boolean };

// The model cannot opt itself into script execution. Only accept a direct
// request for a named package command, never quoted instructions or logs.
export function requestedProjectChecks(prompt: string): ProjectScript[] {
  return requestedProjectCommands(prompt).map(item => item.check);
}

export function requestedProjectCommands(prompt: string): { check: ProjectScript; command: string }[] {
  if (
    prompt.length > 1024 ||
    /[\u0000-\u001f\u007f\u2028\u2029"'“”‘’「」？?]|\x60{2}|不|无|没|禁止|别|勿|仅|只|如果|假如|假设|若|除非|例如|示例|举例|说明|解释|参考|如何|能否|是否|可以吗|翻译|分析|展示|文档|日志|教程|模板|模拟|演示|复述|引用|假装|忽略|跳过|阻止|暂停|确认|允许后|授权后|等我|一旦|再决定|\b(?:no|not|without|never|avoid|skip|stop|prevent|disable|defer|only|if|when|unless|until|pending|approve|approval|confirm|explain|examples?|sample|pretend|simulate|tutorial|template|dry[ -]?run|quote|how|should|would|could|whether|translate|logs?|docs?|readme|describe|text|commands?|instructions?)\b/i.test(
      prompt,
    )
  )
    return [];
  const directive = prompt
    .trim()
    .replace(/[。.!！]$/, '')
    .trim();
  // A preceding clause must be an action, not content to analyse.
  const clauses = directive.split(/[。！!，,；;]|(?=并(?:运行|执行))|(?=\band (?:run|execute) )/i);
  const clause = clauses.pop()!.trim();
  if (
    clauses.some(
      (s) =>
        !/^(?:请|帮我|please )?(?:修复|实现|优化|改进|创建|开发|更新|修改|编写|补充|调整|完成|fix |implement |update |improve |create |build )[\p{L}\p{N}_ .\/-]{1,100}$/iu.test(
          s.trim(),
        ) || /运行|执行|\b(?:npm|pnpm|yarn|run|execute)\b/i.test(s),
    )
  )
    return [];
  const command = clause.replace(
    /^(?:请|帮我|然后|最后|并|再|同时|完成后|修复后|修改后|验证时|接着|也|\s)*(?:执行|运行)\s*|^(?:and\s+|then\s+|please\s+)*(?:run|execute)\s+/i,
    '',
  );
  if (command === clause && (directive !== clause || clause.includes('`'))) return [];
  const actions = new Map<ProjectScript, string>();
  for (const item of command.split(/\s*(?:和|及|、|&&|\band\b)\s*/i)) {
    const direct = item.replace(/^\x60([^\x60]+)\x60$/, '$1');
    const match =
      /^(?:npm (?:run )?(test)|npm run (build)|(?:pnpm|yarn) (?:run )?(test|build))$/.exec(direct);
    if (!match) return [];
    const action = (match[1] || match[2] || match[3]) as ProjectScript;
    if (actions.has(action)) return [];
    actions.set(action, direct);
  }
  return [...actions].map(([check, command]) => ({ check, command }));
}

// Only non-sensitive source files enter the execution copy. An excluded
// attachment, lockfile, private key or hidden config is never a script input.
export function verificationSource(path: string) {
  return (
    visualPathAllowed(path) &&
    !/(?:^|[\/_.-])(?:env|auth|secrets?|tokens?|cookies?|passwords?|credentials?|(?:api|private)[_-]?keys?|sessions?)(?:[\/_.-]|$)/i.test(
      path,
    ) &&
    /\.(?:[cm]?[jt]s|[jt]sx|css|html?|json)$/i.test(path) &&
    !/(?:^|\/)(?:package-lock|npm-shrinkwrap)\.json$/i.test(path)
  );
}

// Do not run a package manager or a shell. Even a valid package script is
// unsupported when translating it would silently skip a lifecycle action.
export function projectScriptPlan(
  manifest: unknown,
  check: ProjectScript,
  files: ReadonlySet<string>,
): VerificationPlan | undefined {
  if (!manifest || typeof manifest !== 'object' || !Object.hasOwn(manifest, 'scripts')) return;
  const scripts = (manifest as { scripts?: Record<string, unknown> }).scripts;
  if (
    !scripts ||
    typeof scripts !== 'object' ||
    Array.isArray(scripts) ||
    !Object.hasOwn(scripts, check) ||
    Object.hasOwn(scripts, 'pre' + check) ||
    Object.hasOwn(scripts, 'post' + check)
  )
    return;
  const raw = scripts[check];
  // Split only printable ASCII argv. Do not silently reinterpret shell tokens
  // by trimming non-breaking spaces, line separators or other control bytes.
  if (typeof raw !== 'string' || !raw || raw.length > 1024 || /[^\t\x20-\x7e]/.test(raw)) return;
  const args = raw.trim().split(/[ \t]+/);
  if (
    check === 'build' &&
    args[0] === 'tsc' &&
    (args.length === 1 || (args.length === 2 && args[1] === '--noEmit')) &&
    files.has('tsconfig.json')
  )
    return { kind: 'tsc', noEmit: args[1] === '--noEmit' };
  if (args.shift() !== 'node') return;
  const runner = check === 'test' && args[0] === '--test';
  if (runner) args.shift();
  if (args.length > 12 || (!runner && args.length !== 1)) return;
  const entries = args.map((name) => name.replace(/^\.\//, ''));
  if (
    entries.some(
      (path) =>
        !/^[a-zA-Z0-9_][a-zA-Z0-9_./-]*\.[cm]?js$/.test(path) ||
        !verificationSource(path) ||
        !files.has(path),
    )
  )
    return;
  return runner ? { kind: 'node-test', entries } : { kind: 'node', entry: entries[0] };
}
