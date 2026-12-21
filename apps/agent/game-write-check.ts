import { randomUUID } from 'node:crypto';
import { mkdir, rm } from 'node:fs/promises';
import { join } from 'node:path';
import { sourceOnlyCheck } from './game-source-check.ts';
import { captureEngineSnapshot } from './engine-files.ts';
import type { EngineSnapshot } from './engine-snapshot.ts';
import type { IsolatedExecutor } from './isolation.ts';
import type { ProbeReport } from './game-visual-probe.ts';

export type GameWriteCheck = (
  operation: string,
  args: Record<string, unknown>,
  signal?: AbortSignal,
) => Promise<{ evidence: object; applied: () => void } | undefined>;

type PreviewProbe = (
  folder: string,
  snapshot: EngineSnapshot,
  entry: string,
  signal: AbortSignal,
) => Promise<ProbeReport>;

// Called inside the original project's serialized write boundary. Test the exact
// file-worker operation on an independent snapshot. Never run or restore over
// the user's live workspace. Only a successful commit advances the baseline.
export function gameWriteCheck(options: {
  executor: IsolatedExecutor;
  root: string;
  probe: PreviewProbe;
  authorize: (signal: AbortSignal) => Promise<void>;
  report: (problem?: string) => void;
}): GameWriteCheck {
  const { executor, root, probe, authorize, report } = options;
  const checkSource = sourceOnlyCheck(executor, root, report);
  let previous: { sha: string; entry: string; result: ProbeReport } | undefined;
  return async (operation, args, rawSignal) => {
    const path = String(args.path);
    if (!/\.(?:html?|[cm]?js|css)$/i.test(path)) return;
    const signal = rawSignal || new AbortController().signal;
    const folder = join(executor.dataDir, 'game-check-' + randomUUID());
    const stage = join(folder, 'project');
    await authorize(signal);
    await mkdir(folder, { recursive: true, mode: 0o700 });
    try {
      const base = await captureEngineSnapshot(executor, root, stage, 20000, signal, 'web');
      const has = (snapshot: EngineSnapshot, name: string) =>
        snapshot.files.some((f) => f.path === name);
      const entry = has(base, 'index.html')
        ? 'index.html'
        : /\.html?$/i.test(path)
          ? path
          : base.files.find((f) => /(^|\/)index\.html?$/i.test(f.path))?.path;
      if (!entry) return checkSource(operation, args, signal);
      const original = base.files.find((f) => f.path === path);
      const existing = has(base, entry);
      const fingerprint = (dir: string) =>
        executor.file<EngineSnapshot>(dir, false, 'fingerprint_project', {}, signal);
      if (existing && path === entry && operation === 'delete_file')
        throw Error('无法直接删除当前试玩入口。请先准备新的入口并核对项目。');
      // A competing external editor can still change the file while Electron runs.
      if (original) args.expectedSha256 ??= original.sha256;
      else if (operation === 'write_file') args.createOnly = true;
      await executor.file(stage, true, operation, args, signal);
      const candidate = await fingerprint(stage);
      if (!has(candidate, entry)) throw Error('候选入口未进入隔离预览，未写入。');
      if (candidate.sha256 === base.sha256) throw Error('内容与当前版本相同，请勿重复写入。');
      const result = await probe(folder, candidate, entry, signal);
      let baseline =
        previous?.sha === base.sha256 && previous.entry === entry ? previous.result : undefined;
      if (
        existing &&
        !baseline &&
        (result.status === 'failed' || result.input === 'none' || !result.visibleWebGL)
      ) {
        const before = join(folder, 'before');
        await mkdir(before, { mode: 0o700 });
        const snapshot = await captureEngineSnapshot(
          executor,
          root,
          join(before, 'project'),
          20000,
          signal,
          'web',
        );
        if (snapshot.sha256 !== base.sha256) throw Error('试玩期间工程已变化，未提交');
        baseline = await probe(before, snapshot, entry, signal);
        previous = { sha: base.sha256, entry, result: baseline };
      }
      if (baseline?.status === 'passed' && baseline.input !== 'none' && result.input === 'none') {
        result.status = 'failed';
        result.issues.push('此前可验证的移动操作已无法复验，检查状态发布和 W 输入');
      }
      if (baseline?.visibleWebGL && !result.visibleWebGL) {
        result.status = 'failed';
        result.issues.push('原有可见 WebGL 画布消失，请核对渲染器、资源和相机初始化');
      }
      const problem = result.status === 'failed' ? result.issues.join('；') : undefined;
      if (
        problem &&
        baseline &&
        (baseline.status === 'passed' ||
          (baseline.visibleWebGL && !result.visibleWebGL) ||
          (!baseline.errors.length && result.errors.length))
      ) {
        report(problem);
        throw Error(
          '候选试玩回归，保留原版本，未写入。请基于原文件精确修复。' + JSON.stringify(result),
        );
      }
      await authorize(signal);
      if ((await fingerprint(root)).sha256 !== base.sha256)
        throw Error('试玩期间工程已变化，未提交');
      signal.throwIfAborted();
      return {
        evidence: { ...result, entry, sourceSha256: candidate.sha256 },
        applied: () => {
          previous = { sha: candidate.sha256, entry, result };
          report(problem);
        },
      };
    } finally {
      await rm(folder, { force: true, recursive: true, maxRetries: 3 });
    }
  };
}
