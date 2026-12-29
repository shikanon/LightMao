import { visualPathAllowed } from './visual-artifacts-format.ts';

export type ProjectScript = 'test' | 'build';
export type ProjectCheck = 'static' | ProjectScript;
export type VerificationPlan =
  | { kind: 'node'; entry: string }
  | { kind: 'node-test'; entries: string[] }
  | { kind: 'tsc'; noEmit: boolean };

// Only recognise direct command syntax here. The model can register other
// commands as receipt requirements. Nothing in this parser executes them.
export function requestedProjectChecks(prompt: string): ProjectScript[] {
  return requestedProjectCommands(prompt).map((item) => item.check);
}
export function packageCommand(command: string): ProjectScript | undefined {
  const match =
    /^(?:npm (?:run )?(test)|npm run (build)|(?:pnpm|yarn) (?:run )?(test|build))$/.exec(command);
  return match ? ((match[1] || match[2] || match[3]) as ProjectScript) : undefined;
}
export function requestedProjectCommands(
  prompt: string,
): { check: ProjectScript; command: string }[] {
  return directCommands(prompt).flatMap((command) => {
    const check = packageCommand(command);
    return check ? [{ check, command }] : [];
  });
}

// Conservative compatibility path for standalone shell syntax, first-party
// command shortcuts and the two previously supported isolated scripts.
export function directCommands(prompt: string): string[] {
  if (/[\u0000-\u0009\u000b\u000c\u000e-\u001f\u007f\u2028\u2029]|\x60{2}/.test(prompt)) return [];
  const clauses = prompt
    .trim()
    .replace(/[。.!！]$/, '')
    .split(/[。！!，,；;\n]|(?=并(?:运行|执行))|(?=\band (?:run|execute) )/i)
    .map((s) => s.trim())
    .filter(Boolean);
  const actions = new Map<string, string>();
  let ambiguous = false;
  for (const clause of clauses) {
    const command = clause.replace(
      /^(?:请|帮我|然后|最后|并|再|同时|完成后|修复后|修改后|验证时|接着|也|\s)*(?:执行|运行)\s*|^(?:and\s+|then\s+|please\s+)*(?:run|execute)\s+/i,
      '',
    );
    if (command !== clause || clauses.length === 1) {
      const parts = command.split(/\s*(?:和|及|、|&&|\band\b)\s*/i);
      for (const part of parts) {
        const direct = command === clause ? part : part.replace(/^\x60([^\x60]+)\x60$/, '$1');
        const key =
          packageCommand(direct) ??
          (/^(?:(?:npm run|(?:pnpm|yarn) (?:run )?)(?:lint|typecheck)|(?:python3? -m )?pytest(?: [-\w./:=]+)*|go test(?: [-\w./:=]+)*|cargo test)$/u.test(
            direct,
          )
            ? direct
            : undefined);
        if (!key || actions.has(key)) return [];
        actions.set(key, direct);
      }
    } else {
      // Unrelated edit constraints cannot cancel a separate test instruction.
      // Mixed examples/quotes are left to the model for contextual interpretation.
      const standaloneEdit =
        /^(?:请|帮我|please )?(?:修复|实现|优化|改进|创建|开发|更新|修改|编写|补充|调整|完成|fix |implement |update |improve |create |build )[\p{L}\p{N}_ .\/-]{1,100}$/iu.test(
          clause,
        );
      const independentLimit =
        /^(?:不要|禁止|别|勿)(?:修改|改动?|推送|部署|删除|发布)[\p{L}\p{N}_ .\/-]*$/u.test(clause);
      if (
        (!standaloneEdit && !independentLimit) ||
        /说明|教程|引用|示例|确认|运行|执行|\b(?:readme|example|sample|approval|npm|pnpm|run|execute)\b/i.test(
          clause,
        )
      )
        ambiguous = true;
    }
  }
  return ambiguous ? [] : [...actions.values()];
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
