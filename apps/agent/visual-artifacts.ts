import { createHash, randomUUID } from 'node:crypto';
import { mkdir, mkdtemp, realpath, rm, writeFile } from 'node:fs/promises';
import { extname, join, resolve } from 'node:path';
import { isDeepStrictEqual } from 'node:util';
import { z } from 'zod';
import { visualChecksSchema } from './visual-quality.ts';
import type { BrowserInputCommand } from '../../packages/shared/browser-input-replay.ts';
import type { Store } from '../../packages/shared/store.ts';
import { captureEngineSnapshot, verifiedArtifactBytes } from './engine-files.ts';
import type { EngineSnapshot } from './engine-snapshot.ts';
import { exactFileEdits } from './file-edit-batch.ts';
import type { IsolatedExecutor } from './isolation.ts';
import { verifyVisualFormat, visualMime, visualPathAllowed } from './visual-artifacts-format.ts';
import { renderVisualArtifact, visualInputDigest } from './visual-artifacts-render.ts';

const pathSchema = z
  .string()
  .min(1)
  .max(400)
  .refine(visualPathAllowed, '文件必须位于本项目内且非敏感文件');
const extent = z.number().int().min(240).max(1920);
const viewport = z.object({ width: extent, height: extent }).strict();
const documentPath = /\.(?:pdf|pptx)$/i;
const htmlPath = /\.html?$/i;
export const visualCaptureInputSchema = z
  .object({
    path: pathSchema.refine(
      (path) =>
        htmlPath.test(path) || /\.svg$/i.test(path) || visualMime.has(extname(path).toLowerCase()),
      '不支持的作品类型',
    ),
    checks: visualChecksSchema.optional(),
    page: z.number().int().min(1).max(10000).optional(),
    actionIds: z
      .array(z.string().regex(/^[\w:-]{1,120}$/))
      .max(8)
      .optional(),
    settleMs: z.number().int().min(0).max(4000).optional(),
    viewports: z.array(viewport).min(1).max(3).optional(),
  })
  .strict()
  .refine((v) => !v.checks?.allPages || documentPath.test(v.path), '逐页检查仅支持 PDF 和 PPTX')
  .refine(
    (v) =>
      !(
        v.checks?.responsive ||
        v.checks?.interaction ||
        v.checks?.visibleChange ||
        v.checks?.maxLoadMs
      ) || htmlPath.test(v.path),
    '视口、交互和加载时间检查仅支持 HTML',
  )
  .refine((v) => !v.page || documentPath.test(v.path), '仅 PDF 和 PPTX 支持页码')
  .refine((v) => !v.actionIds?.length || htmlPath.test(v.path), '仅 HTML 支持可观察输入');
export type VisualCaptureInput = z.infer<typeof visualCaptureInputSchema>;

const sourceEdit = z
  .object({
    path: pathSchema.refine(
      (p) => /\.(?:html?|css|m?js|svg|json)$/i.test(p),
      '仅支持可渲染作品源文件的精确编辑',
    ),
    edits: exactFileEdits,
  })
  .strict();
export const visualExperimentChangeSchema = z.union([
  sourceEdit
    .extend({ related: z.array(sourceEdit).min(1).max(3).optional() })
    .strict()
    .refine((change) => {
      const all = [change, ...(change.related ?? [])];
      return (
        new Set(all.map((c) => c.path)).size === all.length &&
        all
          .flatMap((c) => c.edits)
          .reduce((sum, e) => sum + e.oldText.length + e.newText.length, 0) <= 64000
      );
    }, '每个路径只允许出现一次，实验总文本不能超过 64000 字符'),
  z
    .object({ path: pathSchema, replacementPath: pathSchema })
    .strict()
    .refine((v) => {
      const mime = visualMime.get(extname(v.path).toLowerCase());
      return (
        !!mime &&
        mime === visualMime.get(extname(v.replacementPath).toLowerCase()) &&
        v.path !== v.replacementPath
      );
    }, '替代版本必须为项目内不同路径的同类型二进制作品'),
]);
export type VisualExperimentChange = z.infer<typeof visualExperimentChangeSchema>;

export interface VisualArtifact {
  id: string;
  kind: 'baseline' | 'candidate';
  baseId?: string;
  input: VisualCaptureInput;
  sourceSha256: string;
  baseSha256: string;
  createdAt: string;
  changePath?: string;
  // Combined previews deliberately lack a one-file apply receipt. Main uses
  // ordinary guarded edits and captures the actual integrated version again.
  previewEdits?: { path: string; expectedSha256: string; candidateSha256: string }[];
  frames: Array<{
    id: string;
    sha256: string;
    width: number;
    height: number;
    errors: string[];
    availableActionIds: string[];
    untrustedControlLabels?: Record<string, string>;
    viewport: z.infer<typeof viewport>;
    webGL: boolean;
    pageCount?: number;
    browser?: { actions: number; lastActionChanged?: boolean; loadMs: number };
  }>;
}
interface Options {
  store: Store;
  dataDir: string;
  executor: IsolatedExecutor;
  root: string;
  ownerId: string;
  projectId: string;
  sessionId: string;
  electronPath?: string;
  authorize: (write: boolean, signal: AbortSignal) => Promise<void>;
}
interface BlobRef {
  bytes: number;
  sha256: string;
}
interface RecordData {
  id: string;
  artifact: VisualArtifact;
  sessionId: string;
  projectId: string;
  rootSha: string;
  commands: BrowserInputCommand[][];
  images: BlobRef[];
  // Keep private dependency paths out of model-facing capture results.
  observed?: string[];
  renderSha256?: string;
  // A revalidation pins unchanged pixels to a new project version. The
  // original receipt, image blobs and any attached reviews remain immutable.
  pixelsFrom?: string;
  before?: BlobRef;
  after?: BlobRef;
  state: 'ready' | 'promoting' | 'promoted' | 'reverting' | 'reverted';
}
const kind = 'visual-artifact';
const digest = (input: string | Buffer) => createHash('sha256').update(input).digest('hex');
const ref = (bytes: Buffer): BlobRef => ({ bytes: bytes.length, sha256: digest(bytes) });
const stale = (input?: VisualCaptureInput) =>
  Object.assign(
    Error(
      '工程已变化，旧视觉证据不可用于当前版本，请重新采集' +
        (input
          ? '。调用 capture_visual_output ' + JSON.stringify(input) + '，使用新回执的 id。'
          : ''),
    ),
    { statusCode: 409 },
  );
const unknown = () =>
  Object.assign(Error('写入结果待核实，请先核对当前文件，禁止盲目重放'), {
    statusCode: 409,
    outcome: 'unknown',
  });

/** Host-owned capture and isolated experiments. No model-supplied URL, file
 * bytes, executable, selectors or script is accepted as rendering evidence. */
export class VisualArtifacts {
  constructor(private readonly options: Options) {}
  get root() { return this.options.root; }
  private record(id: string) {
    const { store, ownerId, projectId, sessionId, root } = this.options;
    const record = z.uuid().safeParse(id).success && store.get<RecordData>(kind, id, ownerId);
    if (
      !record ||
      record.id !== id ||
      record.artifact.id !== id ||
      record.rootSha !== digest(resolve(root)) ||
      record.projectId !== projectId ||
      record.sessionId !== sessionId
    )
      throw Object.assign(
        Error(
          '当前会话无此视觉作品。请传采集或实验返回的完整 id。检查和单版评审可用 latest 指向本轮最近一次基线采集。',
        ),
        { statusCode: 404 },
      );
    return record;
  }
  get(id: string): VisualArtifact {
    return this.record(id).artifact;
  }
  observed(id: string, path: string) {
    return this.record(id).observed?.includes(path) ?? false;
  }
  async htmlEntry(signal: AbortSignal) {
    await this.authorized(false, signal);
    const snapshot = await this.fingerprint(this.options.root, signal);
    await this.authorized(false, signal);
    const entries = snapshot.files
      .map((f) => f.path)
      .filter((p) => htmlPath.test(p) && visualPathAllowed(p));
    if (entries.length === 1) return entries[0];
    if (entries.includes('index.html')) return 'index.html';
    return undefined;
  }
  private async authorized(write: boolean, signal: AbortSignal) {
    signal.throwIfAborted();
    await this.options.authorize(write, signal);
    signal.throwIfAborted();
  }
  private async folder(id: string, create = false) {
    const root = await realpath(this.options.dataDir);
    const directory = join(root, 'visual-artifact-' + z.uuid().parse(id));
    if (create) await mkdir(directory, { mode: 0o700 });
    if ((await realpath(directory)) !== directory) throw Error('视觉作品目录已变化');
    return directory;
  }
  private async read(id: string, metadata: BlobRef) {
    if (!/^[a-f0-9]{64}$/.test(metadata.sha256)) throw Error('作品索引无效');
    return verifiedArtifactBytes(join(await this.folder(id), metadata.sha256), metadata);
  }
  private pixelSource(record: RecordData) {
    if (!record.pixelsFrom) return record.id;
    const source = this.record(record.pixelsFrom);
    if (
      source.pixelsFrom ||
      source.state !== 'ready' ||
      record.state !== 'ready' ||
      source.artifact.kind !== 'baseline' ||
      record.artifact.kind !== 'baseline' ||
      !source.renderSha256 ||
      source.renderSha256 !== record.renderSha256 ||
      !isDeepStrictEqual(source.artifact.input, record.artifact.input) ||
      !isDeepStrictEqual(source.artifact.frames, record.artifact.frames) ||
      !isDeepStrictEqual(source.images, record.images) ||
      !isDeepStrictEqual(source.observed, record.observed) ||
      !isDeepStrictEqual(source.commands, record.commands)
    )
      throw stale();
    return source.id;
  }
  async readFrame(
    id: string,
    frameId: string,
    signal = new AbortController().signal,
  ): Promise<Buffer> {
    await this.authorized(false, signal);
    const record = this.record(id),
      index = record.artifact.frames.findIndex((f) => f.id === frameId);
    if (index < 0 || record.images[index]?.sha256 !== record.artifact.frames[index].sha256)
      throw Object.assign(Error('当前作品无此截图'), { statusCode: 404 });
    const bytes = await this.read(this.pixelSource(record), record.images[index]);
    await this.authorized(false, signal);
    return bytes;
  }
  private fingerprint(root: string, signal?: AbortSignal) {
    return this.options.executor.file<EngineSnapshot>(
      root,
      false,
      'fingerprint_project',
      {},
      signal,
    );
  }
  private async checkFrames(record: RecordData) {
    const { images, artifact, commands } = record;
    const source = this.pixelSource(record);
    const { input, frames } = artifact;
    if (
      frames.length !== (input.viewports?.length ?? 1) ||
      images.length !== frames.length ||
      commands.length !== frames.length
    )
      throw stale();
    for (const [i, image] of images.entries()) {
      if (
        image.sha256 !== frames[i].sha256 ||
        !isDeepStrictEqual(
          commands[i].map((c) => c.actionId),
          input.actionIds ?? [],
        )
      )
        throw stale();
      await this.read(source, image);
    }
    return source;
  }
  private revalidate(record: RecordData, pixelsFrom: string, actual: string) {
    const { store, ownerId } = this.options;
    const index = digest(
      JSON.stringify([ownerId, record.projectId, record.sessionId, pixelsFrom, actual]),
    );
    const prior = store.get<{ artifactId: string }>('visual-revalidation', index, ownerId);
    if (prior) {
      const saved = this.record(prior.artifactId);
      if (
        saved.pixelsFrom !== pixelsFrom ||
        saved.artifact.sourceSha256 !== actual ||
        saved.artifact.baseSha256 !== actual ||
        this.pixelSource(saved) !== pixelsFrom
      )
        throw stale();
      return saved.artifact;
    }
    const refreshed = {
      ...record.artifact,
      id: randomUUID(),
      baseSha256: actual,
      sourceSha256: actual,
    };
    store.put(kind, ownerId, { ...record, id: refreshed.id, artifact: refreshed, pixelsFrom });
    store.put('visual-revalidation', ownerId, { id: index, artifactId: refreshed.id });
    return refreshed;
  }
  async verifyCurrent(
    id: string,
    signal = new AbortController().signal,
    mode: 'exact' | 'inspect' | 'assess' = 'exact',
  ): Promise<VisualArtifact | undefined> {
    await this.authorized(false, signal);
    const { executor, root, store, ownerId } = this.options;
    return executor.exclusive(root, async () => {
      const record = this.record(id);
      const { artifact, state } = record;
      const snapshot = await this.fingerprint(root, signal);
      const actual = snapshot.sha256;
      const changed =
        actual !== (state === 'promoted' ? artifact.sourceSha256 : artifact.baseSha256);
      const interrupted = state === 'promoting' || state === 'reverting';
      if (interrupted) {
        // A process can disappear after the atomic rename but before saving
        // the receipt. Reconcile only by exact project SHA, never by retrying.
        if (actual !== artifact.sourceSha256 && actual !== artifact.baseSha256) throw unknown();
      } else if (changed) {
        // Only a read of an ordinary baseline can use equivalent render
        // inputs. Proofs, candidates, promotion and rollback require exact SHA.
        if (
          mode === 'exact' ||
          state !== 'ready' ||
          artifact.kind !== 'baseline' ||
          artifact.sourceSha256 !== artifact.baseSha256 ||
          !record.renderSha256 ||
          record.renderSha256 !== visualInputDigest(snapshot, artifact.input.path)
        )
          throw stale({ ...artifact.input, path: join(this.root, artifact.input.path) });
      }
      const pixelsFrom = await this.checkFrames(record);
      await this.authorized(false, signal);
      if (changed && !interrupted && mode === 'assess')
        return this.revalidate(record, pixelsFrom, actual);
      if (interrupted)
        store.put(kind, ownerId, {
          ...record,
          state: actual === artifact.sourceSha256 ? 'promoted' : 'reverted',
        });
    });
  }
  capture(
    input: VisualCaptureInput,
    signal = new AbortController().signal,
  ): Promise<VisualArtifact> {
    return this.sample(visualCaptureInputSchema.parse(input), signal);
  }
  async experiment(
    baseId: string,
    change: VisualExperimentChange,
    signal = new AbortController().signal,
  ): Promise<VisualArtifact> {
    const base = this.record(baseId);
    if (base.artifact.kind !== 'baseline') throw Error('实验必须从基线启动');
    const parsed = visualExperimentChangeSchema.parse(change);
    if (
      !htmlPath.test(base.artifact.input.path) &&
      (parsed.path !== base.artifact.input.path || ('related' in parsed && parsed.related))
    )
      throw Error('目标文件未被受控预览加载，独立作品只能替换本身');
    if ('replacementPath' in parsed && parsed.path !== base.artifact.input.path)
      throw Error('二进制替换只允许已采集的作品本身');
    return this.sample(base.artifact.input, signal, base, parsed);
  }
  private async sample(
    input: VisualCaptureInput,
    signal: AbortSignal,
    base?: RecordData,
    change?: VisualExperimentChange,
  ) {
    const { executor, store, dataDir, root, ownerId, projectId, sessionId } = this.options;
    await this.authorized(!!change, signal);
    const status = await executor.ready();
    // Windows can stage a read-only web snapshot for the sandboxed Electron
    // renderer. Converters that spawn external programs still require OS isolation.
    const windowsPreview =
      process.platform === 'win32' &&
      status.projectFiles &&
      !status.available &&
      !/\.pptx$/i.test(input.path);
    if (!status.available && !windowsPreview)
      throw Error('当前环境不支持工程隔离，视觉输出尚未验证');
    const scratch = await mkdtemp(join(await realpath(dataDir), 'visual-work-')),
      stage = join(scratch, 'project');
    const id = randomUUID();
    try {
      const snapshot = await executor.exclusive(root, async () => {
        await this.authorized(!!change, signal);
        return windowsPreview
          ? executor.captureWindowsWeb(root, stage, signal)
          : captureEngineSnapshot(executor, root, stage, 20000, signal, 'web');
      });
      if (base && base.artifact.sourceSha256 !== snapshot.sha256) throw stale();
      const source = async (path: string) => {
        const meta = snapshot.files.find((f) => f.path === path);
        if (!meta) throw Error('文件不在当前允许的工程快照中');
        return verifiedArtifactBytes(join(stage, path), meta);
      };
      let before: Buffer | undefined, after: Buffer | undefined;
      let candidate = snapshot;
      const changes = change
        ? [change, ...('related' in change ? (change.related ?? []) : [])]
        : [];
      const previewEdits: NonNullable<VisualArtifact['previewEdits']> = [];
      if (changes.length) {
        for (const part of changes) {
          const path = part.path,
            bytes = await source(path),
            expectedSha256 = digest(bytes);
          if ('replacementPath' in part) {
            const replacement = await source(part.replacementPath);
            verifyVisualFormat(path, bytes);
            await this.replace(stage, path, replacement, expectedSha256, signal);
          } else {
            if (!Buffer.from(bytes.toString()).equals(bytes))
              throw Error('文本候选只接受 UTF-8 原文');
            await executor.file(
              stage,
              true,
              'edit_file',
              { path, edits: part.edits, expectedSha256 },
              signal,
            );
          }
          if (changes.length === 1) before = bytes;
        }
        candidate = await this.fingerprint(stage, signal);
        const updated = new Map(candidate.files.map((f) => [f.path, f]));
        const changedPaths = new Set(changes.map((c) => c.path));
        const expected = snapshot.files.map((f) => {
          if (!changedPaths.has(f.path)) return f;
          const value = updated.get(f.path);
          if (!value || f.sha256 === value.sha256) throw Error('实验未改变目标文件');
          previewEdits.push({
            path: f.path,
            expectedSha256: f.sha256,
            candidateSha256: value.sha256,
          });
          return value;
        });
        if (digest(JSON.stringify(expected)) !== candidate.sha256)
          throw Error('实验发生了非预期的文件变化');
        if (changes.length === 1)
          after = await verifiedArtifactBytes(
            join(stage, changes[0].path),
            updated.get(changes[0].path)!,
          );
      }
      await this.authorized(!!change, signal);
      const { frames, images, commands, observedPaths } = await renderVisualArtifact(
        this.options,
        scratch,
        candidate,
        input,
        signal,
        base?.commands,
      );
      if (changes.some((part) => !observedPaths.has(part.path)))
        throw Error('候选修改的文件未被受控预览加载，拒绝将未验证的变更提升到当前版本');
      if ((await this.fingerprint(root, signal)).sha256 !== snapshot.sha256) throw stale();
      const artifact: VisualArtifact = {
        id,
        kind: change ? 'candidate' : 'baseline',
        input,
        ...(change && base ? { changePath: change.path, baseId: base.id } : {}),
        ...(changes.length > 1 ? { previewEdits } : {}),
        sourceSha256: candidate.sha256,
        baseSha256: snapshot.sha256,
        frames,
        createdAt: new Date().toISOString(),
      };
      const record: RecordData = {
        id,
        artifact,
        projectId,
        sessionId,
        rootSha: digest(resolve(root)),
        state: 'ready',
        commands,
        images: images.map(ref),
        observed: [...observedPaths].filter(visualPathAllowed),
        renderSha256: visualInputDigest(candidate, input.path),
        ...(before && after ? { before: ref(before), after: ref(after) } : {}),
      };
      const folder = await this.folder(id, true);
      try {
        const blobs = new Map(
          [...images, ...(before && after ? [before, after] : [])].map((bytes) => [
            digest(bytes),
            bytes,
          ]),
        );
        for (const [sha, bytes] of blobs)
          await writeFile(join(folder, sha), bytes, { mode: 0o600, flag: 'wx', signal });
        await this.authorized(!!change, signal);
        store.put(kind, ownerId, record);
      } catch (error) {
        await rm(folder, { recursive: true, force: true });
        throw error;
      }
      return artifact;
    } finally {
      await rm(scratch, { recursive: true, force: true, maxRetries: 3 });
    }
  }
  private replace(
    root: string,
    path: string,
    bytes: Buffer,
    expectedSha256: string,
    signal: AbortSignal,
    before?: () => Promise<void>,
  ) {
    const binary = visualMime.has(extname(path).toLowerCase());
    const args = binary
      ? {
          path,
          expectedSha256,
          mime: verifyVisualFormat(path, bytes),
          base64: bytes.toString('base64'),
          sha256: digest(bytes),
        }
      : { path, expectedSha256, content: bytes.toString('utf8') };
    return this.options.executor.file(
      root,
      true,
      binary ? 'replace_visual_artifact' : 'write_file',
      args,
      signal,
      before,
    );
  }
  promote(id: string, signal = new AbortController().signal, validateSelection?: () => void) {
    return this.switchVersion(id, false, signal, validateSelection);
  }
  rollback(id: string, signal = new AbortController().signal) {
    return this.switchVersion(id, true, signal);
  }
  private async switchVersion(
    id: string,
    rollback: boolean,
    signal: AbortSignal,
    validateSelection?: () => void,
  ) {
    const { ownerId, store, root } = this.options;
    await this.authorized(true, signal);
    let record = this.record(id);
    if (record.state === 'promoting' || record.state === 'reverting') {
      await this.verifyCurrent(id, signal);
      record = this.record(id);
    }
    if (record.artifact.previewEdits)
      throw Error(
        '多文件对照仅在副本试验。逐文件复核原版哈希后用 edit_file 应用，再重新采集并评审集成版。',
      );
    const { artifact, before, after } = record,
      path = artifact.changePath;
    if (artifact.kind !== 'candidate' || !before || !after || !path || !artifact.baseId)
      throw Error('需要当前会话的实验候选');
    const base = !rollback && this.record(artifact.baseId);
    if (
      base &&
      (base.artifact.kind !== 'baseline' ||
        base.artifact.sourceSha256 !== artifact.baseSha256 ||
        !isDeepStrictEqual(base.artifact.input, artifact.input) ||
        !isDeepStrictEqual(base.commands, record.commands))
    )
      throw stale();
    if (
      base &&
      (artifact.frames.some((f) => f.errors.length) ||
        base.artifact.frames.some((f, i) => f.webGL && !artifact.frames[i]?.webGL))
    )
      throw Error('当前候选存在浏览器错误或失去原有 WebGL 画布，未替换');
    const from = rollback ? artifact.sourceSha256 : artifact.baseSha256,
      to = rollback ? artifact.baseSha256 : artifact.sourceSha256;
    const expected = rollback ? after : before,
      target = rollback ? before : after;
    const bytes = await this.read(id, target);
    const state = record.state;
    if (state === 'promoting' || state === 'reverting') throw unknown();
    if (rollback ? state !== 'promoted' : state !== 'ready')
      throw Error('候选状态已改变，拒绝重复应用');
    const change = (state: RecordData['state']) => store.put(kind, ownerId, { ...record, state });
    let started = false;
    try {
      await this.replace(root, path, bytes, expected.sha256, signal, async () => {
        // The file worker also enforces the exact target SHA at the atomic rename.
        if (
          this.record(id).state !== state ||
          (await this.fingerprint(root, signal)).sha256 !== from
        )
          throw stale();
        if (base) {
          await this.checkFrames(base);
          await this.checkFrames(record);
        }
        await this.read(id, expected); // keep a verified reverse path before overwriting
        await this.authorized(true, signal);
        validateSelection?.();
        change(rollback ? 'reverting' : 'promoting');
        started = true;
      });
    } catch (error) {
      if (!started) throw error;
      // Never re-dispatch a write after a cancellation/lost worker reply.
      const sha = await this.fingerprint(root).then(
        (v) => v.sha256,
        () => undefined,
      );
      if (sha === from) change(state);
      else if (sha === to) change(rollback ? 'reverted' : 'promoted');
      if (sha !== from) throw unknown();
      throw error;
    }
    change(rollback ? 'reverted' : 'promoted');
    if ((await this.fingerprint(root, signal)).sha256 !== to) throw unknown();
    return { sourceSha256: to, path, sha256: target.sha256 };
  }
}
