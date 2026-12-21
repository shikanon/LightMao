import { createHash } from 'node:crypto';
import { closeSync, constants, fstatSync, openSync, readSync, realpathSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import type { Store } from '../../packages/shared/store.ts';
import type { Run } from '../../packages/shared/types.ts';
import { memoryContentSha } from './memory-evidence.ts';
import { sourceMutationDigest as digest } from './source-mutation.ts';
import type { VisualArtifact } from './visual-artifacts.ts';

export const controlChecks = {
  'control-contrast': '用相同视口复查实际控件文字与背景的对比度',
  'control-hidden': '检查文字可见性和透明度，按原交互路径复验',
  'control-clipped': '检查文字是否受控件边界裁剪，在原视口复验换行与尺寸',
};
type Cause = keyof typeof controlChecks;
type Proof = { ref: string; sha: string };
type Capture = {
  id: string;
  sessionId: string;
  projectId: string;
  rootSha: string;
  state: string;
  artifact: VisualArtifact;
  images: { sha256: string; bytes: number }[];
  observed?: string[];
  commands: unknown[][];
};

const fault = /^\[(control-contrast|control-hidden|control-clipped)\] (node-\d+:click) /;

// Never parse arbitrary page messages or publish historical labels. The host
// names control issues separately from page errors; only use those categories.
export function captureForRepair(store: Store, owner: string, run: Run, sample: VisualArtifact) {
  if (!/\.html?$/i.test(sample.input.path) || sample.kind !== 'baseline') return;
  const current = store.get<Capture>('visual-artifact', sample.id, owner);
  if (
    !current ||
    current.state !== 'ready' ||
    current.id !== sample.id ||
    current.artifact.input.path !== sample.input.path ||
    current.sessionId !== run.sessionId ||
    current.projectId !== run.projectId ||
    current.artifact.sourceSha256 !== sample.sourceSha256 ||
    current.artifact.kind !== 'baseline'
  )
    return;
  const errors = current.artifact.frames.flatMap((f) => f.errors);
  const causes = new Set<Cause>();
  let otherErrors = false;
  for (const error of errors) {
    const match = fault.exec(error);
    if (match) causes.add(match[1] as Cause);
    else otherErrors = true;
  }
  // Even a mixed capture disproves earlier advice for each host-observed fault.
  // Only an unambiguous single category may start a new repair.
  return {
    proof: { ref: sample.id, sha: digest(current) },
    causes: [...causes],
    mixed: otherErrors || causes.size > 1,
  };
}

function capture(store: Store, owner: string, run: Run, proof: Proof) {
  const row = store.get<Capture>('visual-artifact', proof.ref, owner);
  if (
    !row ||
    row.id !== proof.ref ||
    row.state !== 'ready' ||
    row.sessionId !== run.sessionId ||
    row.projectId !== run.projectId ||
    digest(row) !== proof.sha ||
    !/^[a-f0-9-]{36}$/.test(proof.ref)
  )
    return;
  const a = row.artifact;
  if (
    a.kind !== 'baseline' ||
    a.id !== proof.ref ||
    a.frames.length < 1 ||
    a.frames.length > 3 ||
    a.frames.length !== row.images.length ||
    a.frames.length !== row.commands.length ||
    a.baseSha256 !== a.sourceSha256
  )
    return;
  return row;
}

// Synchronous memory retrieval must stay bounded. Verify only explicitly
// matched, small retained captures. No image bytes leave this check.
function retained(store: Store, row: Capture) {
  const folder = join(realpathSync(dirname(store.db.location()!)), 'visual-artifact-' + row.id);
  if (
    realpathSync(folder) !== folder ||
    row.images.reduce((n, f) => n + f.bytes, 0) > 2 * 1024 * 1024
  )
    return false;
  return row.images.every(({ sha256, bytes }, i) => {
    if (
      !/^[a-f0-9]{64}$/.test(sha256) ||
      row.artifact.frames[i].sha256 !== sha256 ||
      !Number.isSafeInteger(bytes) ||
      bytes <= 0 ||
      bytes > 2 * 1024 * 1024
    )
      return false;
    const fd = openSync(
      join(folder, sha256),
      constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK,
    );
    try {
      const before = fstatSync(fd);
      if (!before.isFile() || before.nlink !== 1 || before.size !== bytes) return false;
      const data = Buffer.alloc(bytes);
      if (readSync(fd, data, 0, bytes, 0) !== bytes) return false;
      const after = fstatSync(fd);
      return (
        before.ctimeMs === after.ctimeMs &&
        before.mtimeMs === after.mtimeMs &&
        createHash('sha256').update(data).digest('hex') === sha256
      );
    } finally {
      closeSync(fd);
    }
  });
}

export function replayControlFix(
  store: Store,
  owner: string,
  run: Run,
  cause: string,
  first: Proof,
  last: Proof,
  change: { path: string; tool: string; at: number },
  end: number,
) {
  const a = capture(store, owner, run, first),
    b = capture(store, owner, run, last);
  const root = store.get<{ root: string }>('project', run.projectId, owner)?.root;
  if (
    !a ||
    !b ||
    !root ||
    a.rootSha !== memoryContentSha(resolve(root)) ||
    a.rootSha !== b.rootSha ||
    !a.observed?.includes(change.path) ||
    !b.observed?.includes(change.path)
  )
    return;
  const before = a.artifact,
    after = b.artifact;
  if (
    !(
      Date.parse(run.startedAt) <= Date.parse(before.createdAt) &&
      Date.parse(before.createdAt) < change.at &&
      change.at < Date.parse(after.createdAt) &&
      Date.parse(after.createdAt) <= end
    ) ||
    before.sourceSha256 === after.sourceSha256 ||
    digest(before.input) !== digest(after.input) ||
    digest(a.commands) !== digest(b.commands) ||
    before.frames.length !== after.frames.length
  )
    return;
  let found = false;
  for (const [i, left] of before.frames.entries()) {
    const right = after.frames[i];
    if (
      right.errors.length ||
      left.width !== right.width ||
      left.height !== right.height ||
      digest(left.viewport) !== digest(right.viewport)
    )
      return;
    for (const error of left.errors) {
      const m = fault.exec(error);
      if (!m || m[1] !== cause || left.sha256 === right.sha256) return;
      const key = m[2];
      const label = left.untrustedControlLabels?.[key];
      if (
        !label ||
        label !== right.untrustedControlLabels?.[key] ||
        !left.availableActionIds.includes(key) ||
        !right.availableActionIds.includes(key)
      )
        return;
      found = true;
    }
  }
  if (!found || !retained(store, a) || !retained(store, b)) return;
  return { path: before.input.path, tool: change.tool };
}
