import { createHash, randomUUID } from 'node:crypto';
import { mkdir, mkdtemp, rename, rm } from 'node:fs/promises';
import { basename, extname, join } from 'node:path';
import { Type } from 'typebox';
import type { AgentTool } from '@earendil-works/pi-agent-core';
import type { Store } from '../../packages/shared/store.ts';
import type { Project } from '../../packages/shared/types.ts';
import {
  gameAssetSlotAction,
  slotMediaTypes,
  type GameAssetSlot,
  type GameAssetSlotCandidate,
} from '../../packages/shared/game-asset-slots.ts';
import { verifiedArtifactBytes } from './engine-files.ts';
import type { IsolatedExecutor } from './isolation.ts';
import { captureMediaFile } from './media-runtime.ts';
import type { ProjectService } from './projects.ts';
import { resourcePath } from './resource-leases.ts';
import {
  gameAssetCoveragePage,
  readGameAssetCoverage,
  type GameAssetCoverageScope,
} from './game-asset-coverage.ts';
import { gameLayerReviewPageInput, type GameLayerReviewPage, type GameLayerReviewPageQuery } from './game-layer-review-page.ts';

const kind = 'game-asset-slot';
const limit = 20 * 1024 * 1024;
const fail = (statusCode: number, message: string): never => {
  throw Object.assign(Error(message), { statusCode });
};
type Stored = Omit<GameAssetSlot, 'canUndo' | 'status'> & {
  history: number[];
  pending?: { active: number; history: number[] };
};
type BeforeWrite = (path: string) => Promise<() => void>;
function mimeOf(path: string) {
  resourcePath(path);
  return (
    slotMediaTypes[extname(path).toLowerCase()] ||
    fail(400, '槽位支持 PNG、JPEG、WebP、GIF、MP4 和 WebM。')
  );
}
function hasMediaSignature(bytes: Buffer, mime: string) {
  if (bytes.length < 12) return false;
  const prefix = bytes.subarray(0, 12).toString('latin1');
  switch (mime) {
    case 'image/png':
      return bytes.subarray(0, 8).equals(Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]));
    case 'image/jpeg':
      return bytes[0] === 0xff && bytes[1] === 0xd8 && bytes[2] === 0xff;
    case 'image/webp':
      return prefix.startsWith('RIFF') && prefix.slice(8) === 'WEBP';
    case 'image/gif':
      return /^GIF8[79]a/.test(prefix);
    case 'video/mp4':
      return prefix.slice(4, 8) === 'ftyp';
    case 'video/webm':
      return bytes.readUInt32BE(0) === 0x1a45dfa3;
    default:
      return false;
  }
}

/** Metadata and candidate bytes live outside the game. Only an explicit apply
 * or undo changes a single existing consumer path in the authorized project. */
export class GameAssetSlots {
  private queues = new Map<string, Promise<unknown>>();
  constructor(
    private store: Store,
    private dataDir: string,
    private projects: ProjectService,
    private executor: IsolatedExecutor,
  ) {}
  private serial<T>(projectId: string, work: () => Promise<T>) {
    const pending = (this.queues.get(projectId) || Promise.resolve()).catch(() => {}).then(work);
    this.queues.set(projectId, pending);
    return pending.finally(() => {
      if (this.queues.get(projectId) === pending) this.queues.delete(projectId);
    });
  }
  private records(owner: string, projectId: string) {
    return (
      this.store.db
        .prepare(
          "SELECT data FROM records WHERE kind='game-asset-slot' AND owner=? AND json_extract(data,'$.projectId')=? ORDER BY rowid",
        )
        .all(owner, projectId) as { data: string }[]
    ).map(({ data }) => JSON.parse(data) as Stored);
  }
  private get(owner: string, projectId: string, id: string) {
    const slot = this.store.get<Stored>(kind, id, owner);
    return slot?.projectId === projectId ? slot : fail(404, '素材槽位不属于当前项目。');
  }
  private blobDirectory(owner: string) {
    return join(this.dataDir, 'game-asset-slots', createHash('sha256').update(owner).digest('hex'));
  }
  private candidate(slot: Stored, number: number) {
    return (
      slot.candidates.find((item) => item.number === number) || fail(404, '该候选编号不存在。')
    );
  }
  private view({ history, pending, ...slot }: Stored): GameAssetSlot {
    return {
      ...slot,
      canUndo: !pending && history.length > 0,
      status: pending ? 'pending' : 'ready',
    };
  }
  private async capture(
    owner: string,
    project: Project,
    path: string,
    mime: string,
    signal: AbortSignal,
  ) {
    if (mimeOf(path) !== mime) fail(400, '候选与槽位文件需要同一种格式。');
    if (!(await this.executor.ready()).available) fail(503, '素材槽位需要本机文件沙箱。');
    const folder = this.blobDirectory(owner);
    await mkdir(folder, { recursive: true, mode: 0o700 });
    const scratch = await mkdtemp(join(folder, 'capture-'));
    try {
      const size = await this.executor.file<{ bytes: number }>(
        project.root,
        false,
        'hash_file',
        { path },
        signal,
      );
      if (!size.bytes || size.bytes > limit) fail(413, '单个槽位候选支持 20 MiB 内的素材。');
      const snap = join(scratch, 'snapshot');
      const metadata = await captureMediaFile(this.executor, project.root, path, snap, signal);
      if (metadata.bytes > limit) fail(413, '单个槽位候选支持 20 MiB 内的素材。');
      const content = join(snap, 'content');
      if (!hasMediaSignature(await verifiedArtifactBytes(content, metadata), mime))
        fail(400, '文件实际格式与素材扩展名不符。');
      // Both paths are on the local data volume; content-addressed duplicates
      // can replace one another atomically because the bytes are identical.
      await rename(content, join(folder, metadata.sha256));
      return metadata;
    } finally {
      await rm(scratch, { recursive: true, force: true });
    }
  }
  private async current(project: Project, slot: Stored, signal?: AbortSignal) {
    return (
      await this.executor.file<{ sha256: string }>(
        project.root,
        false,
        'hash_file',
        { path: slot.path },
        signal,
      )
    ).sha256;
  }
  private async recover(
    owner: string,
    project: Project,
    slot: Stored,
    signal?: AbortSignal,
  ): Promise<Stored> {
    if (!slot.pending) return slot;
    const { pending, ...stable } = slot;
    const actual = await this.current(project, slot, signal).catch((error) => {
      if (error.code !== 'ENOENT') throw error;
    });
    if (actual === this.candidate(slot, pending.active).sha256)
      return this.store.put(kind, owner, { ...stable, ...pending, revision: slot.revision + 1 });
    if (actual === this.candidate(slot, slot.active).sha256)
      return this.store.put(kind, owner, stable);
    return slot;
  }
  list(owner: string, projectId: string, signal?: AbortSignal) {
    return this.serial(projectId, async () => {
      const project = await this.projects.requireAccess(projectId, owner);
      const slots: GameAssetSlot[] = [];
      for (const saved of this.records(owner, projectId)) {
        const slot = await this.recover(owner, project, saved, signal);
        slots.push(this.view(slot));
      }
      return slots;
    });
  }
  coverage(owner: string, projectId: string, scope: GameAssetCoverageScope, signal?: AbortSignal) {
    return readGameAssetCoverage({
      store: this.store, projects: this.projects, executor: this.executor,
      owner, projectId, scope, signal,
    });
  }
  async content(owner: string, projectId: string, id: string, number: number) {
    await this.projects.requireAccess(projectId, owner);
    const slot = this.get(owner, projectId, id),
      item = this.candidate(slot, number);
    return {
      mime: slot.mime,
      bytes: await verifiedArtifactBytes(join(this.blobDirectory(owner), item.sha256), item),
    };
  }
  writePath(owner: string, projectId: string, raw: unknown) {
    const parsed = gameAssetSlotAction.safeParse(raw);
    if (!parsed.success || (parsed.data.action !== 'apply' && parsed.data.action !== 'undo'))
      return;
    const slot = this.store.get<Stored>(kind, parsed.data.slotId, owner);
    if (slot?.projectId === projectId) return slot.path;
  }
  mutate(
    owner: string,
    projectId: string,
    raw: unknown,
    beforeWrite: BeforeWrite,
    signal?: AbortSignal,
  ) {
    const action = gameAssetSlotAction.parse(raw);
    const cancellation = signal ?? new AbortController().signal;
    return this.serial(projectId, async () => {
      cancellation.throwIfAborted();
      const project = await this.projects.requireAccess(projectId, owner, true);
      if (action.action === 'create') {
        const mime = mimeOf(action.path),
          existing = this.records(owner, projectId);
        if (existing.some((slot) => slot.path === action.path))
          fail(409, '这个游戏素材文件已有槽位。');
        if (existing.length >= 32) fail(409, '当前项目已有 32 个素材槽位。');
        const bytes = await this.capture(owner, project, action.path, mime, cancellation);
        const initial = { ...bytes, sourcePath: action.path, name: '原始素材', number: 1 };
        return this.view(
          this.store.put(kind, owner, {
            id: randomUUID(),
            projectId,
            name: action.name,
            path: action.path,
            mime,
            revision: 1,
            active: 1,
            candidates: [initial],
            history: [],
          }),
        );
      }
      const slot = await this.recover(
        owner,
        project,
        this.get(owner, projectId, action.slotId),
        signal,
      );
      if (slot.pending || slot.revision !== action.revision)
        fail(409, '槽位版本已变化，请刷新后核对当前素材。');
      if (action.action === 'add') {
        if (slot.candidates.length >= 32) fail(409, '这个槽位已有 32 个候选。');
        const bytes = await this.capture(
          owner,
          project,
          action.sourcePath,
          slot.mime,
          cancellation,
        );
        if (slot.candidates.some((item) => item.sha256 === bytes.sha256)) return this.view(slot);
        const item: GameAssetSlotCandidate = {
          ...bytes,
          sourcePath: action.sourcePath,
          name: action.name || basename(action.sourcePath),
          number: slot.candidates.length + 1,
        };
        return this.view(
          this.store.put(kind, owner, {
            ...slot,
            candidates: [...slot.candidates, item],
            revision: slot.revision + 1,
          }),
        );
      }
      const undo = action.action === 'undo';
      const number = undo ? slot.history.at(-1) : action.number;
      if (number === undefined) return this.view(slot);
      const selected = this.candidate(slot, number);
      const expectedSha256 = this.candidate(slot, slot.active).sha256;
      if ((await this.current(project, slot, signal)) !== expectedSha256)
        fail(409, '游戏里的槽位文件已被其他操作修改。请核对项目文件。');
      if (number === slot.active) return this.view(slot);
      const bytes = await verifiedArtifactBytes(
        join(this.blobDirectory(owner), selected.sha256),
        selected,
      );
      const release = await beforeWrite(slot.path);
      try {
        await this.projects.requireAccess(projectId, owner, true, project.root);
        cancellation.throwIfAborted();
        const pending = {
          active: number,
          history: undo ? slot.history.slice(0, -1) : [...slot.history, slot.active].slice(-64),
        };
        this.store.put(kind, owner, { ...slot, pending });
        const writeSignal = AbortSignal.any([cancellation, AbortSignal.timeout(45000)]);
        await this.executor.file(
          project.root,
          true,
          'replace_slot_asset',
          {
            path: slot.path,
            mime: slot.mime,
            base64: bytes.toString('base64'),
            sha256: selected.sha256,
            expectedSha256,
          },
          writeSignal,
        );
        const saved = await this.recover(owner, project, { ...slot, pending }, writeSignal);
        if (saved.pending || saved.active !== number)
          fail(409, '素材切换尚待核对，请刷新当前槽位。');
        return this.view(saved);
      } finally {
        release();
      }
    });
  }
}

export function createGameAssetSlotTools(options: {
  service: GameAssetSlots;
  owner: string;
  project: string;
  allowed: string[];
  beforeWrite: BeforeWrite;
  coverageScope?: () => GameAssetCoverageScope;
  layerReviews?: (query: GameLayerReviewPageQuery, signal?: AbortSignal) => Promise<GameLayerReviewPage>;
}): AgentTool[] {
  const output = (value: unknown, failed = false) => ({
    content: [{ type: 'text' as const, text: JSON.stringify(value) }],
    details: failed ? { failed: true } : {},
  });
  const receipt = (slot: GameAssetSlot) => {
    const active = slot.candidates.find((candidate) => candidate.number === slot.active);
    return active ? { ...slot, activeAsset: { path: slot.path, sha256: active.sha256 } } : slot;
  };
  const tools: AgentTool[] = [
    {
      name: 'list_game_asset_slots',
      label: '查看游戏素材槽位',
      description: '列出当前工程的素材候选槽位、使用编号和版本；slotId可查看候选。view:"coverage"只读开发合同全部素材槽位、显式消费路径、当前文件存在与同源试玩HTTP回执，offset/limit分页，无候选槽位也可读。view:"layer_reviews"分页发现当前生成图层的原始视觉评审、核验的视频/帧/时间/crop来源和当前合同精确路径声明，每页limit<=2默认1；可用assetPath精确查消费路径及同字节别名。续页照抄next（含snapshot），变化时重读首页；只GET已有任务，不生成或补提评审，unknown保持原状态。readReview读取具体原结果。origin.frameSelection定位来源原帧；declaredSlots只是声明，原裁图相符不证明适合目标角色或阶段。文件/评审均不证明当前游戏内还原。两个诊断view均不能与slotId同传。',
      executionMode: 'parallel',
      parameters: Type.Object(
        {
          slotId: Type.Optional(Type.String({ format: 'uuid' })),
          view: Type.Optional(Type.Union([Type.Literal('candidates'), Type.Literal('coverage'), Type.Literal('layer_reviews')])),
          offset: Type.Optional(Type.Integer({ minimum: 0 })),
          limit: Type.Optional(Type.Integer({ minimum: 1, maximum: 16 })),
          snapshot: Type.Optional(Type.String({ pattern: '^[a-f0-9]{64}$' })),
          assetPath: Type.Optional(Type.String({ minLength: 1, maxLength: 400 })),
        },
        { additionalProperties: false },
      ),
      execute: async (_, args, signal) => {
        const { slotId, view, offset, limit, snapshot, assetPath } = args as {
          slotId?: string; view?: string; offset?: number; limit?: number; snapshot?: string; assetPath?: string;
        };
        if (view === 'layer_reviews') {
          if (slotId || !options.layerReviews)
            return output({ error: '图层评审需要当前Main目标和已有评审读取能力，且不能传slotId。' }, true);
          const query = gameLayerReviewPageInput.safeParse({ offset, limit, snapshot, assetPath });
          if (!query.success)
            return output({ error: '图层评审每页1..2项；续页须原snapshot，assetPath须工程相对路径。' }, true);
          return output(await options.layerReviews(query.data, signal));
        }
        if (snapshot !== undefined || assetPath !== undefined)
          return output({ error: 'snapshot/assetPath仅用于view:"layer_reviews"。' }, true);
        if (view === 'coverage') {
          if (slotId || !options.coverageScope)
            return output({ error: '素材覆盖需要当前会话范围，且不能传候选slotId。' }, true);
          return output(gameAssetCoveragePage(await options.service.coverage(
            options.owner, options.project, options.coverageScope(), signal,
          ), offset, limit));
        }
        if (offset !== undefined || limit !== undefined)
          return output({ error: 'offset/limit仅用于view:"coverage"。' }, true);
        const slots = await options.service.list(options.owner, options.project, signal);
        if (slotId) {
          const slot = slots.find((item) => item.id === slotId);
          return slot
            ? output(receipt(slot))
            : output({ error: '当前项目中没有这个素材槽位' }, true);
        }
        return output(
          slots.map(({ candidates, ...slot }) => ({ ...slot, candidateCount: candidates.length })),
        );
      },
    },
    {
      name: 'edit_game_asset_slot',
      label: '管理游戏素材候选',
      description:
        'create用{name,path}绑定游戏实际读取的既有素材。add用{slotId,revision,sourcePath,name?}固定候选文件字节与编号。apply用{slotId,revision,number}替换游戏读取的同格式文件，undo用{slotId,revision}恢复上一次。每次使用列表返回的revision；冲突先读当前字节。一次切换一个槽位。若基线已有通过的规则试玩，用read_playtest_log(view=recipe)读取原配方，run_browser_playtest复用相同真实输入规则、停点和captureTargets。用view=resources和assetPath核对本次响应SHA与activeAsset，再配对同阶段截图。需要核对绘制位置和比例时用inspect_playtest_capture的captureKind=rendering。素材切换成功只证明项目文件变化。',
      executionMode: 'sequential',
      parameters: Type.Object(
        {
          action: Type.Union([
            Type.Literal('create'),
            Type.Literal('add'),
            Type.Literal('apply'),
            Type.Literal('undo'),
          ]),
          slotId: Type.Optional(Type.String({ format: 'uuid' })),
          revision: Type.Optional(Type.Integer({ minimum: 1 })),
          number: Type.Optional(Type.Integer({ minimum: 1 })),
          name: Type.Optional(Type.String({ minLength: 1, maxLength: 100 })),
          path: Type.Optional(Type.String({ minLength: 1, maxLength: 400 })),
          sourcePath: Type.Optional(Type.String({ minLength: 1, maxLength: 400 })),
        },
        { additionalProperties: false },
      ),
      execute: async (_, args, signal) => {
        try {
          return output(
            receipt(
              await options.service.mutate(
                options.owner,
                options.project,
                args,
                options.beforeWrite,
                signal,
              ),
            ),
          );
        } catch (e) {
          const failure = e as { code?: string; statusCode?: number };
          return output(
            {
              error: e instanceof Error ? e.message : '素材槽位操作未完成',
              code: failure?.code,
              status: failure?.statusCode,
              next: '重新列出槽位并核对当前版本和真实文件，再决定是否重试。',
            },
            true,
          );
        }
      },
    },
  ];
  return tools.filter(
    (tool) =>
      options.allowed.includes(tool.name) &&
      (tool.name !== 'edit_game_asset_slot' || options.allowed.includes('write_file')),
  );
}
