import assert from 'node:assert/strict';
import { createHash, randomUUID } from 'node:crypto';
import { mkdtemp, readFile, realpath, rm, writeFile } from 'node:fs/promises';
import { createServer } from 'node:http';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { Store } from '../packages/shared/store.ts';
import type { GenerationJob } from '../packages/shared/types.ts';
import { ConversationAttachmentService } from '../apps/agent/conversation-attachments.ts';
import { gameAssetHandoffCandidates } from '../apps/agent/game-asset-handoff-format.ts';
import {
  createGameAssetHandoffTool,
  requiresVideoAssetDelivery,
} from '../apps/agent/game-asset-handoff-tool.ts';
import { IsolatedExecutor } from '../apps/agent/isolation.ts';
import { ToolContextArchive } from '../apps/agent/tool-context.ts';

const sha = (value: string) => createHash('sha256').update(value).digest('hex');

test('a requested attack video is a deliverable while a reference recording is only input', () => {
  assert.equal(
    requiresVideoAssetDelivery(
      '生成绿幕 Boss 关键帧与一次完整攻击动作短视频候选',
      '交接已核验的候选素材',
    ),
    true,
  );
  assert.equal(requiresVideoAssetDelivery('制作动作素材', '需要真实 video jobId 和资产SHA'), true);
  assert.equal(
    requiresVideoAssetDelivery('Boss素材', '完整回执', '3) generate_video: ratio=1:1, duration=4'),
    true,
  );
  assert.equal(
    requiresVideoAssetDelivery('根据原片短视频生成角色图标', '交付独立PNG和像素回执'),
    false,
  );
});

test(
  'paired PNG evidence creates a mergeable private handoff and never overwrites another pack',
  {
    skip: process.platform !== 'darwin',
    timeout: 20000,
  },
  async () => {
    const root = await realpath(await mkdtemp(join(tmpdir(), 'lightmao-asset-handoff-')));
    const store = new Store(join(root, 'records.sqlite'));
    const executor = new IsolatedExecutor(root);
    const ownerId = 'owner',
      sessionId = 'asset-task',
      projectId = 'main-project',
      runId = 'asset-run';
    const at = new Date().toISOString(),
      reviewJobId = randomUUID(),
      referenceAssetId = randomUUID(),
      referenceId = randomUUID();
    const asset = {
      id: randomUUID(),
      name: 'Wind slash.png',
      mime: 'image/png',
      size: 90,
      sha256: sha('png'),
      createdAt: at,
    };
    const generation: GenerationJob = {
      id: randomUUID(),
      projectId,
      sessionId,
      kind: 'image',
      name: 'Layered frame',
      model: 'fixture',
      status: 'completed',
      createdAt: at,
      updatedAt: at,
      requestId: runId + ':image',
      sourceReferenceAssetId: referenceAssetId,
      sourceReferenceSha256: sha('reference PNG'),
      asset: { ...asset, id: randomUUID(), sha256: sha('base image') },
    };
    generation.layers = [
      { zIndex: 0, size: '100x120', asset: generation.asset! },
      {
        zIndex: 2,
        name: 'Wind slash',
        asset,
        boundingBox: { absolute: [10, 20, 40, 60], normalized: [100, 167, 400, 500] },
      },
    ];
    const frames = [
      {
        id: 'reference-attachment-' + referenceAssetId,
        seconds: 0,
        sha256: sha('reference sample'),
        bytes: 30,
      },
      { id: 'actual-attachment-' + asset.id, seconds: 0, sha256: sha('actual sample'), bytes: 41 },
    ];
    const intent = {
      id: 'paired',
      ownerId,
      projectId,
      sessionId,
      runId,
      assetId: asset.id,
      sourceSha256: asset.sha256,
      referenceAssetId,
      referenceSha256: generation.sourceReferenceSha256,
      requestId: 'attachment:paired',
      state: 'submitted',
      jobId: reviewJobId,
      sampledFrames: frames,
      createdAt: at,
    };
    store.put('attachment-perception-intent', ownerId, intent);
    const receipt = {
      id: reviewJobId,
      projectId,
      sessionId,
      runId,
      requestId: intent.requestId,
      purpose: 'vision',
      sourceVersion: asset.sha256,
      referenceVersion: intent.referenceSha256,
      status: 'completed',
      outputSha256: sha('model response'),
      updatedAt: at,
      inputManifest: frames.map((f) => ({ ...f, kind: 'image' })),
    };
    const observed: string[] = [];
    const backend = createServer((req, res) => {
      observed.push(req.method + ' ' + req.url);
      if (
        req.headers.authorization !== 'Bearer fixture' ||
        req.url !== '/api/perception/' + reviewJobId
      ) {
        res.writeHead(404).end();
        return;
      }
      res.writeHead(200, { 'content-type': 'application/json' }).end(JSON.stringify(receipt));
    });
    await new Promise<void>((resolve) => backend.listen(0, '127.0.0.1', resolve));
    const attachments = new ConversationAttachmentService({
      store,
      dataDir: root,
      executor,
      apiUrl: 'http://127.0.0.1:' + (backend.address() as { port: number }).port,
    });
    const archive = new ToolContextArchive(store);
    const scope = { ownerId, sessionId, runId, projectId: 'private-branch' };
    const inspection = archive.save(
      scope,
      {
        id: 'pixels',
        name: 'inspect_game_asset_pixels',
        arguments: { jobId: generation.id, layerZIndex: 2 },
      },
      {
        content: [
          {
            type: 'text',
            text: JSON.stringify({
              inspected: true,
              source: {
                assetId: asset.id,
                sha256: asset.sha256,
                bytes: asset.size,
                mime: asset.mime,
                byteVerification: 'sha256-and-size',
                binding: {
                  kind: 'completed-session-generation',
                  jobId: generation.id,
                  layerZIndex: 2,
                },
              },
              qa: {
                version: 'per-tile-alpha-qa-v1',
                scope: 'raw-png-alpha-visibility-only',
                usage: 'tiles',
                visibilityPassed: true,
                layout: { columns: 1, rows: 1, count: 1 },
                tiles: [{ name: 'wind-slash' }],
              },
            }),
          },
        ],
        details: {},
      },
      false,
      at,
    );
    const runs = new Set([runId]);
    const reviewScope = { ownerId, projectId, sessionId, token: 'fixture' };
    let allowed = true;
    const options: Parameters<typeof createGameAssetHandoffTool>[0] = {
      root,
      executor,
      projectId,
      readInspection: (ref) => archive.assetTileInspection(scope, ref, runs),
      findInspection: (source) => archive.findGeneratedAssetInspection(scope, source, runs),
      readReview: (jobId, signal) =>
        attachments.readPairedImageReview(reviewScope, runs, jobId, signal),
      readGeneration: async (id) => {
        assert.equal(id, generation.id);
        return generation;
      },
      requiresVideoDelivery: true,
      readReference: (id) =>
        id === referenceAssetId
          ? {
              assetId: id,
              sha256: intent.referenceSha256!,
              referenceId,
              frameId: 'frame-0',
              seconds: 34.4,
              frameSize: { width: 250, height: 300 },
              crop: { x: 20, y: 30, width: 100, height: 120 },
            }
          : undefined,
      beforeCommit: async () => {
        if (!allowed) throw Error('Permission revoked');
      },
    };
    const tool = createGameAssetHandoffTool(options);
    const run = (pack: string, inspectionRef = inspection.id) =>
      tool.execute('handoff', { pack, entries: [{ inspectionRef, reviewJobId }] });
    try {
      const result = await run('wave-effects');
      assert(!result.details.failed, JSON.stringify(result.content));
      assert.equal(result.details.readyToYield, false, 'an anchor alone is an interim handoff');
      const handoff = JSON.parse((result.content[0] as { text: string }).text);
      assert.deepEqual(handoff.videoAnchors.map(({ referenceLayer }: { referenceLayer: unknown }) => referenceLayer),
        [{ jobId: generation.id, layerZIndex: 2, assetId: asset.id, sha256: asset.sha256 }]);
      const path = join(root, result.details.path);
      const content = await readFile(path, 'utf8');
      const [candidate] = gameAssetHandoffCandidates(content);
      assert.equal(candidate.assetId, asset.id);
      assert.equal(candidate.reportedReviewJobId, reviewJobId);
      assert.equal(candidate.animation, false);
      assert.deepEqual(candidate.placement, { baseSize: [250, 300], drawRect: [30, 50, 30, 40] });
      assert.equal(sha(content), result.details.sha256);
      assert.equal(JSON.parse(content).grantsAcceptance, false);
      assert.equal((await run('wave-effects')).details.sha256, result.details.sha256);

      const inspected = archive.assetTileInspection(scope, inspection.id, runs).value as {
        qa: Record<string, unknown>;
        source: { assetId: string; binding: Record<string, unknown> };
      };
      archive.save(
        scope,
        {
          id: 'sibling-pixels',
          name: 'inspect_game_asset_pixels',
          arguments: { jobId: generation.id, layerZIndex: 3 },
        },
        {
          content: [{
            type: 'text',
            text: JSON.stringify({
              ...inspected,
              source: {
                ...inspected.source,
                assetId: randomUUID(),
                binding: { ...inspected.source.binding, layerZIndex: 3 },
              },
            }),
          }],
          details: {},
        },
        false,
        at,
      );
      const byReview = await tool.execute('handoff-from-job-and-review', {
        pack: 'paired-by-job',
        entries: [{ imageJobId: generation.id, reviewJobId }],
      });
      assert(!byReview.details.failed, JSON.stringify(byReview.content));
      assert.equal(byReview.details.sha256, result.details.sha256);
      const onlyReview = await tool.execute('handoff-from-review', {
        pack: 'paired-by-review',
        entries: [{ reviewJobId }],
      });
      assert(!onlyReview.details.failed, JSON.stringify(onlyReview.content));
      assert.equal(onlyReview.details.sha256, result.details.sha256);
      const scoped = createGameAssetHandoffTool({ ...options, packRoot: 'handoffs/assets/motion-case/' });
      for (const pack of ['anchor', 'second-anchor']) {
        const interim = await scoped.execute('scoped-handoff', { pack, entries: [{ reviewJobId }] });
        assert(!interim.details.failed, JSON.stringify(interim.content));
        assert.equal(interim.details.readyToYield, false);
        assert.equal(interim.details.path, `handoffs/assets/motion-case/${pack}/manifest.json`);
      }
      const unknownReview = await tool.execute('foreign-review', {
        pack: 'foreign-review',
        entries: [{ reviewJobId: randomUUID() }],
      });
      assert(unknownReview.details.failed);
      assert.equal(
        archive.findGeneratedAssetInspection(
          { ...scope, sessionId: 'foreign-child' },
          { assetId: asset.id, sha256: asset.sha256 },
          runs,
        ),
        undefined,
      );
      const grid = {
        columns: 2,
        rows: 1,
        count: 2,
        margin: 1,
        spacing: 2,
        sourceCrop: { x: 3, y: 4, width: 22, height: 12 },
      };
      const animation = archive.save(
        scope,
        {
          id: 'motion-pixels',
          name: 'inspect_game_asset_pixels',
          arguments: { jobId: generation.id },
        },
        {
          content: [
            {
              type: 'text',
              text: JSON.stringify({
                ...inspected,
                qa: {
                  ...inspected.qa,
                  usage: 'animation',
                  layout: grid,
                  tiles: [{ name: 'windup' }, { name: 'impact' }],
                },
              }),
            },
          ],
          details: {},
        },
        false,
        at,
      );
      const motion = await run('motion', animation.id);
      assert(!motion.details.failed, JSON.stringify(motion.content));
      const motionManifest = await readFile(join(root, motion.details.path), 'utf8');
      assert.deepEqual(gameAssetHandoffCandidates(motionManifest)[0].reportedGrid, grid);
      assert.deepEqual(JSON.parse(motionManifest).assets[0].layout.names, ['windup', 'impact']);
      assert.deepEqual(
        gameAssetHandoffCandidates(motionManifest)[0].reportedLayout,
        { usage: 'animation', grid, names: ['windup', 'impact'], omittedNames: 0 },
      );
      assert.equal(motion.details.readyToYield, false, 'an explicitly requested video still requires video');
      const motionTool = createGameAssetHandoffTool({
        ...options, requiresVideoDelivery: false, requiresMotionDelivery: true,
      });
      const submitMotion = (pack: string, inspectionRef: string) =>
        motionTool.execute('motion-handoff', { pack, entries: [{ inspectionRef, reviewJobId }] });
      assert.equal((await submitMotion('motion-anchor', inspection.id)).details.readyToYield, false);
      assert.equal((await submitMotion('motion-sheet', animation.id)).details.readyToYield, true);

      await writeFile(path, '{}');
      assert.equal((await run('wave-effects')).details.failed, true);
      assert.equal(await readFile(path, 'utf8'), '{}');
      const failed = async (pack: string) => {
        assert.equal((await run(pack)).details.failed, true);
        await assert.rejects(readFile(join(root, 'handoffs/assets', pack, 'manifest.json')), {
          code: 'ENOENT',
        });
      };
      receipt.inputManifest[1].sha256 = sha('different compared bytes');
      await failed('wrong-receipt');
      receipt.inputManifest[1].sha256 = frames[1].sha256;
      runs.clear();
      assert.equal(
        await attachments.readPairedImageReview(reviewScope, runs, reviewJobId),
        undefined,
      );
      runs.add(runId);
      allowed = false;
      await failed('revoked');
      assert(
        observed.length > 0 &&
          observed.every((request) => request === 'GET /api/perception/' + reviewJobId),
      );
    } finally {
      await attachments.close();
      backend.closeAllConnections();
      await new Promise<void>((resolve) => backend.close(() => resolve()));
      store.close();
      await rm(root, { recursive: true, force: true });
    }
  },
);
