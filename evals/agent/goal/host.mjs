import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { existsSync, mkdirSync, readdirSync, readFileSync, rmSync, symlinkSync } from 'node:fs';
import { join } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

export const root = fileURLToPath(new URL('../../../', import.meta.url));
const git = (...args) => execFileSync('git', args, { cwd: root, maxBuffer: 64 * 1024 * 1024 });
const resolve = (rev) =>
  git('rev-parse', '--verify', rev + '^{commit}')
    .toString()
    .trim();
const trees = ['apps/agent', 'packages/shared', 'packages/skills'];
const modules = [
  'packages/shared/store',
  'apps/agent/workflows',
  'apps/agent/goal-coordinator',
  'apps/agent/goal-request-intent',
  'apps/agent/goal-review-application',
  'apps/agent/goal-review-host',
  'apps/agent/goal-supervisor-protocol',
  'apps/agent/structured-plan',
  'apps/agent/goal-tracking',
];

function fingerprint(dir) {
  const hash = createHash('sha256');
  for (const tree of trees) {
    const files = readdirSync(join(dir, tree), { recursive: true })
      .filter((p) => p.endsWith('.ts'))
      .sort();
    for (const file of files) {
      const key = join(tree, file);
      hash
        .update(key + '\0')
        .update(readFileSync(join(dir, key)))
        .update('\0');
    }
  }
  return hash.digest('hex');
}

// Never check out over the user's branch. The baseline runs only locally
// selected, trusted repository code with the current dependency installation.
export async function withHost(out, baseline, run) {
  if (baseline) assert(/^[a-fA-F0-9]{7,40}$/.test(baseline), 'Specify a trusted local commit hash');
  const commit = resolve(baseline || 'HEAD');
  const dir = baseline ? join(out, 'source') : root;
  if (baseline) mkdirSync(dir);
  try {
    if (baseline) {
      const input = git(
        'archive',
        '--format=tar',
        commit,
        '--',
        'package.json',
        'tsconfig.json',
        ...trees.map((t) => t + '/*.ts'),
      );
      execFileSync('tar', ['-xf', '-', '-C', dir], { input });
      symlinkSync(join(root, 'node_modules'), join(dir, 'node_modules'), 'junction');
    }
    const sourceSha256 = fingerprint(dir);
    const api = {};
    for (const name of modules) {
      const file = join(dir, name + '.ts');
      if (name === 'apps/agent/goal-tracking' && !existsSync(file)) continue;
      Object.assign(api, await import(pathToFileURL(file).href));
    }
    const result = await run(api);
    assert.equal(fingerprint(dir), sourceSha256, 'Sources changed during evaluation');
    return { commit, sourceSha256, rows: result };
  } finally {
    if (baseline) rmSync(dir, { recursive: true, force: true });
  }
}
