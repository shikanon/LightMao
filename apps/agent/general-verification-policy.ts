import { visualPathAllowed } from './visual-artifacts-format.ts';

export type ProjectScript = 'test' | 'build';
export type ProjectCheck = 'static' | ProjectScript;
export type VerificationPlan =
  | { kind: 'node'; entry: string }
  | { kind: 'node-test'; entries: string[] }
  | { kind: 'tsc'; noEmit: boolean };

// Inputs are individual commands selected by the model and bound to a user message.
export function packageCommand(command: string): ProjectScript | undefined {
  const match =
    /^(?:npm (?:run )?(test)|npm run (build)|(?:pnpm|yarn) (?:run )?(test|build))$/.exec(command);
  return match ? ((match[1] || match[2] || match[3]) as ProjectScript) : undefined;
}
export function requestedProjectChecks(commands: readonly string[]): ProjectScript[] {
  return [...new Set(commands.flatMap(command => packageCommand(command) ?? []))];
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
