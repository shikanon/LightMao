import test, { type TestContext } from 'node:test';
import assert from 'node:assert/strict';
import { createHash, randomUUID } from 'node:crypto';
import { mkdtemp, mkdir, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Store } from '../packages/shared/store.ts';
import type { Run, ToolDetail } from '../packages/shared/types.ts';
import { WorkflowService } from '../apps/agent/workflows.ts';
import { ProjectService } from '../apps/agent/projects.ts';
import { ToolContextArchive } from '../apps/agent/tool-context.ts';
import { editProjectFile, writeProjectFile } from '../apps/agent/sandbox.ts';
import { snapshotEngineProject } from '../apps/agent/engine-snapshot.ts';
import {
  MAIN_CHANGE_RECEIPT_LIMITS,
  readMainChangeReceipt,
  type MainChangeReceiptScope,
} from '../apps/agent/main-change-receipt.ts';

const sha = (text: string) => createHash('sha256').update(text).digest('hex');
const digest = (value: unknown) => sha(JSON.stringify(value));
async function fixture(t: TestContext) {
  const dir = await mkdtemp(join(tmpdir(), 'lm-main-change-receipt-')),
    store = new Store(join(dir, 'local.sqlite')),
    owner = randomUUID(),
    session = randomUUID(),
    project = await new ProjectService(store, dir).create(owner, {
      name: 'Change receipt fixture',
      description: '',
      engine: 'Web',
    });
  let clock = Date.parse('2026-11-04T12:00:00Z');
  const workflows = new WorkflowService(store, () => clock),
    goal = workflows.create(owner, session, project.id, '复刻参考并核对实际画面', 'ark', {}),
    archive = new ToolContextArchive(store),
    tick = () => new Date(++clock).toISOString();
  t.after(async () => {
    store.close();
    await rm(dir, { recursive: true, force: true });
  });
  const start = async () => {
    const run: Run = {
      id: randomUUID(),
      projectId: project.id,
      sessionId: session,
      goalId: goal.id,
      mode: 'ark',
      workMode: 'goal',
      status: 'running',
      prompt: '继续原目标',
      text: '',
      startedAt: tick(),
    };
    store.put('run', owner, run);
    workflows.begin(owner, goal.id, run.id);
    const source = await snapshotEngineProject(project.root, false, false);
    workflows.checkpoint(owner, goal.id, run.id, { phase: 'start', sourceVersion: source.sha256 });
    return run;
  };
  const scope = (run: Run): MainChangeReceiptScope => ({
    ownerId: owner,
    projectId: project.id,
    sessionId: session,
    runId: run.id,
    goalId: goal.id,
  });
  const save = (
    run: Run,
    name: string,
    args: Record<string, unknown>,
    value: unknown,
    options: { isError?: boolean; details?: Record<string, unknown> } = {},
  ) =>
    archive.save(
      scope(run),
      { id: randomUUID(), name, arguments: args },
      {
        content: [{ type: 'text', text: JSON.stringify(value) }],
        details: options.details || {},
      },
      options.isError || false,
      tick(),
    );
  const finish = async (run: Run) => {
    const source = await snapshotEngineProject(project.root, false, false);
    workflows.checkpoint(owner, goal.id, run.id, { phase: 'finish', sourceVersion: source.sha256 });
    const ended = { ...run, status: 'completed' as const, endedAt: tick() };
    store.put('run', owner, ended);
    workflows.finishRun(owner, ended);
    return ended;
  };
  return {
    dir,
    store,
    owner,
    project,
    session,
    goal,
    workflows,
    archive,
    start,
    scope,
    save,
    finish,
    tick,
  };
}

test('video clip handoff binds the source, file and exact time window without treating a render as acceptance', async (t) => {
  const f = await fixture(t), run = await f.start();
  const args = { path: 'shots/test.mp4', sourceId: sha('record'), startSeconds: 1, endSeconds: 4 };
  const result = { ...args, bytes: 123, sha256: sha('clip'), muted: true,
    provenance: { sourceId: args.sourceId, sha256: sha('original') } };
  f.save(run, 'export_video_clip', args, result);
  f.save(run, 'export_video_clip', { ...args, endSeconds: 3 }, result);
  f.save(run, 'export_video_clip', { ...args, sourceId: sha('other') }, result);
  const receipt = readMainChangeReceipt(f.store, f.scope(run));
  assert.equal(receipt.current!.operations.length, 1);
  assert.equal(receipt.current!.operations[0].sourceAssetSha256, sha('original'));
  assert.equal(receipt.current!.operations[0].sha256, sha('clip'));
  assert.equal(receipt.grantsAcceptance, false);
});

test('Three runtime installation is a source change with bound manifest identity and no art acceptance', async (t) => {
  const f = await fixture(t), run = await f.start();
  const manifestPath = 'assets/motion/manifest.json', path = 'assets/runtime/three-atlas.mjs';
  const manifest = '{"kind":"sprite_sheet"}', content = 'export const threeAtlas = true;';
  await writeProjectFile(f.project.root, manifestPath, manifest);
  await writeProjectFile(f.project.root, path, content);
  const args = { mode: 'three-runtime', sourcePath: manifestPath,
    expectedSourceSha256: sha(manifest), outputDir: 'assets/runtime' };
  const result = { protocol: 'lightmao-three-atlas-v1', path, sha256: sha(content), bytes: Buffer.byteLength(content),
    manifestPath, manifestSha256: sha(manifest), grantsAcceptance: false };
  f.save(run, 'prepare_game_asset', args, result);
  const receipt = readMainChangeReceipt(f.store, f.scope(run));
  const operation = receipt.current!.operations[0];
  assert.equal(operation.path, path);
  assert.equal(operation.sha256, sha(content));
  assert.equal(operation.sourceAssetSha256, sha(manifest));
  f.save(run, 'prepare_game_asset', { ...args, expectedSourceSha256: '0'.repeat(64) }, result);
  f.save(run, 'prepare_game_asset', args, { ...result, grantsAcceptance: true });
  assert.equal(readMainChangeReceipt(f.store, f.scope(run)).current!.operations.length, 1);
});

test('real file edits and ToolContextArchive distinguish a settled background replacement from this Main halo edit without changing history', async (t) => {
  const f = await fixture(t),
    path = 'src/render.js';
  await mkdir(join(f.project.root, 'src'));
  await writeFile(
    join(f.project.root, path),
    "BG.src = 'tower-night.png';\nfor (const r of rings) drawHalo(r,1);\n",
  );
  const oldRun = await f.start(),
    oldArgs = {
      path,
      oldText: "BG.src = 'tower-night.png';",
      newText: "BG.src = 'icewall-ref.png';",
      expectedSha256: sha(await readFile(join(f.project.root, path), 'utf8')),
    };
  const prior = f.save(
    oldRun,
    'edit_file',
    oldArgs,
    await editProjectFile(
      f.project.root,
      path,
      oldArgs.oldText,
      oldArgs.newText,
      oldArgs.expectedSha256,
    ),
  );
  await f.finish(oldRun);
  const current = await f.start(),
    args = {
      path,
      oldText: 'drawHalo(r,1)',
      newText: 'drawHalo(r,0.62)',
      expectedSha256: sha(await readFile(join(f.project.root, path), 'utf8')),
    };
  const changed = f.save(
    current,
    'edit_file',
    args,
    await editProjectFile(f.project.root, path, args.oldText, args.newText, args.expectedSha256),
  );
  const before = f.store.db.prepare('SELECT total_changes() n').get()!.n,
    receipt = readMainChangeReceipt(f.store, f.scope(current));
  assert.equal(receipt.status, 'available');
  assert.equal(receipt.current?.operations[0].new?.exactText, 'drawHalo(r,0.62)');
  assert.equal(receipt.current?.operations[0].old?.sha256, sha(args.oldText));
  assert.equal(receipt.current?.operations[0].archiveRef, changed.id);
  assert.equal(receipt.recent[0].runId, oldRun.id);
  assert.equal(receipt.recent[0].validity, 'historical_not_current');
  assert.equal(receipt.recent[0].operations[0].new?.exactText, oldArgs.newText);
  assert.equal(receipt.recent[0].operations[0].archiveRef, prior.id);
  assert.equal(receipt.damaged, 0);
  assert.equal(receipt.grantsAcceptance, false);
  assert.equal(f.store.db.prepare('SELECT total_changes() n').get()!.n, before);
  assert.equal(
    f.store
      .get<{ text: string }>('tool-payload', prior.id, f.owner)
      ?.text.includes(oldArgs.oldText),
    true,
  );
});

test('fragment hashes remain exact while writes and sensitive text are omitted and small whitespace is preserved', async (t) => {
  const f = await fixture(t),
    run = await f.start(),
    secret = 'private-canary-9386';
  const content = `const apiKey = '${secret}';\n` + 'large module body\n'.repeat(2400);
  const write = await writeProjectFile(f.project.root, 'module.js', content);
  f.save(run, 'write_file', { path: 'module.js', content }, write);
  const edit = (oldText: string, newText: string, path = 'module.js') =>
    f.save(
      run,
      'edit_file',
      {
        path,
        oldText,
        newText,
        expectedSha256: sha('before'),
      },
      { path, bytes: 999, previousSha256: sha('before'), sha256: sha('after') },
    );
  edit('x'.repeat(400), 'y'.repeat(500));
  edit(`const access_token = '${secret}';`, `const value = '${secret}';`);
  edit('  drawHalo(r,1);\n', '  drawHalo(r,0.62);\n');
  edit('api_key="not-supplied-to-sanitizer"', 'api_key="another-private-value"');
  const receipt = readMainChangeReceipt(f.store, f.scope(run), [secret]),
    operations = receipt.current!.operations;
  assert.equal(operations[0].sha256, sha(content));
  assert.equal(operations[0].bytes, Buffer.byteLength(content));
  assert.equal(operations[0].new, undefined);
  assert.deepEqual(operations[1].old, {
    sha256: sha('x'.repeat(400)),
    chars: 400,
    bytes: 400,
    textOmitted: 'over_300_chars',
  });
  assert.equal(operations[2].old?.textOmitted, 'sensitive');
  assert.equal(operations[2].new?.textOmitted, 'sensitive');
  assert.equal(operations[3].new?.exactText, '  drawHalo(r,0.62);\n');
  assert.equal(operations[4].old?.textOmitted, 'sensitive');
  assert.equal(operations[4].new?.textOmitted, 'sensitive');
  assert(!JSON.stringify(receipt).includes(secret));
  assert(!JSON.stringify(receipt).includes('large module body'));
  assert(!JSON.stringify(receipt).includes('not-supplied-to-sanitizer'));
  assert(
    f.store.list<{ text: string }>('tool-payload', f.owner).some((p) => p.text.includes(secret)),
  );
});

async function mergeFixture(t: TestContext) {
  const f = await fixture(t), run = await f.start();
  const merged = (paths = ['handoffs/assets/manifest.json', 'src/loader.js']) => {
    const taskId = randomUUID(), checkpointId = randomUUID(), verifiedAt = f.tick();
    const files = paths.map((path, index) => ({
      path, before: index ? 'PRIVATE_OLD_CHILD_SOURCE' : null,
      beforeSha256: index ? sha('PRIVATE_OLD_CHILD_SOURCE') : null,
      afterSha256: sha('new ' + path),
    }));
    const checkpoint = {
      id: checkpointId, taskId, ownerId: f.owner, projectId: f.project.id,
      status: 'applied', createdAt: f.tick(), updatedAt: f.tick(), files,
    };
    const value = {
      id: taskId, agentId: taskId, status: 'merged', checkpointId,
      projectId: f.project.id, sessionId: f.session, verifiedRunId: run.id,
      verifiedAt, verifiedProjectSha256: sha('before-project'),
      goalBinding: { goalId: f.goal.id, contractHash: f.goal.contractHash },
      changes: files.map((file) => ({
        path: file.path, before: file.beforeSha256, after: file.afterSha256,
      })),
      summary: 'PRIVATE_CHILD_REPORT', objective: 'PRIVATE_CHILD_OBJECTIVE',
    };
    return { value, checkpoint, args: { taskId } };
  };
  return { ...f, run, merged };
}

test('a merged file manifest survives Main handoffs with exact checkpoint hashes and no child content', async (t) => {
  const f = await mergeFixture(t), merge = f.merged();
  f.store.put('shared-checkpoint', f.owner, merge.checkpoint);
  const detail = f.save(f.run, 'apply_subagent_changes', merge.args, merge.value);
  const before = JSON.stringify(f.store.db.prepare('SELECT * FROM records ORDER BY rowid').all());
  const receipt = readMainChangeReceipt(f.store, f.scope(f.run));
  assert.equal(receipt.damaged, 0);
  assert.deepEqual(receipt.current!.operations.map((item) => item.path),
    ['handoffs/assets/manifest.json', 'src/loader.js']);
  for (const [index, item] of receipt.current!.operations.entries()) {
    assert.equal(item.archiveRef, detail.id);
    assert.equal(item.mergedFile!.taskId, merge.value.id);
    assert.equal(item.mergedFile!.checkpointId, merge.checkpoint.id);
    assert.equal(item.mergedFile!.beforeSha256, merge.checkpoint.files[index].beforeSha256);
    assert.equal(item.mergedFile!.afterSha256, merge.checkpoint.files[index].afterSha256);
    assert.equal(item.mergedFile!.totalFiles, 2);
  }
  assert(!JSON.stringify(receipt).includes('PRIVATE_'));
  assert.equal(JSON.stringify(f.store.db.prepare('SELECT * FROM records ORDER BY rowid').all()), before);
  await f.finish(f.run);
  const next = await f.start(), history = readMainChangeReceipt(f.store, f.scope(next));
  assert.equal(history.current!.operations.length, 0);
  assert.equal(history.recent[0].validity, 'historical_not_current');
  assert.deepEqual(history.recent[0].operations, receipt.current!.operations);
  assert.equal(history.grantsAcceptance, false);
});

test('merge provenance rejects unmatched or incomplete checkpoints without salvaging partial changes', async (t) => {
  const f = await mergeFixture(t);
  for (const invalid of ['owner', 'project', 'task', 'unknown', 'wrong-before', 'wrong-after',
    'missing-file', 'duplicate-file', 'future', 'run', 'goal', 'sensitive']) {
    const m = f.merged(), point = m.checkpoint, value = m.value;
    if (invalid === 'owner') point.ownerId = randomUUID();
    if (invalid === 'project') point.projectId = randomUUID();
    if (invalid === 'task') point.taskId = randomUUID();
    if (invalid === 'unknown') point.status = 'unknown';
    if (invalid === 'wrong-before') point.files[1].before = 'altered old body';
    if (invalid === 'wrong-after') point.files[0].afterSha256 = sha('other');
    if (invalid === 'missing-file') point.files.pop();
    if (invalid === 'duplicate-file') point.files[1] = point.files[0];
    if (invalid === 'future') point.updatedAt = '2099-01-01T00:00:00.000Z';
    if (invalid === 'run') value.verifiedRunId = randomUUID();
    if (invalid === 'goal') value.goalBinding.goalId = randomUUID();
    if (invalid === 'sensitive') value.changes[0].path = point.files[0].path = '.env';
    f.store.put('shared-checkpoint', f.owner, point);
    f.save(f.run, 'apply_subagent_changes', m.args, value);
  }
  const before = f.store.db.prepare('SELECT total_changes() n').get()!.n;
  const receipt = readMainChangeReceipt(f.store, f.scope(f.run));
  assert.equal(receipt.current!.operations.length, 0);
  assert.equal(receipt.damaged, 12);
  assert.equal(f.store.db.prepare('SELECT total_changes() n').get()!.n, before);
});

test('later Main rejects old merges with reverted or missing CAS, changed archive or foreign contract', async (t) => {
  const f = await mergeFixture(t);
  const originals: ReturnType<typeof f.merged>[] = [];
  for (const invalid of ['reverted', 'missing', 'archive', 'contract']) {
    const m = f.merged();
    if (invalid === 'contract') m.value.goalBinding.contractHash = sha('foreign original contract');
    f.store.put('shared-checkpoint', f.owner, m.checkpoint);
    const d = f.save(f.run, 'apply_subagent_changes', m.args, m.value);
    if (invalid === 'reverted')
      f.store.put('shared-checkpoint', f.owner, { ...m.checkpoint, status: 'reverted' });
    if (invalid === 'missing') f.store.remove('shared-checkpoint', m.checkpoint.id, f.owner);
    if (invalid === 'archive') {
      const p = f.store.get<{ id: string; text: string }>('tool-payload', d.id, f.owner)!;
      f.store.put('tool-payload', f.owner, { ...p, text: p.text + ' ' });
    }
    originals.push(m);
  }
  await f.finish(f.run);
  const next = await f.start();
  const before = JSON.stringify(f.store.db.prepare('SELECT * FROM records ORDER BY rowid').all());
  const receipt = readMainChangeReceipt(f.store, f.scope(next));
  assert.equal(receipt.status, 'available');
  assert.equal(receipt.current!.operations.length, 0);
  assert.equal(receipt.recent.length, 0, 'No partial historical group may be salvaged');
  assert.equal(receipt.damaged, originals.length);
  assert.equal(JSON.stringify(f.store.db.prepare('SELECT * FROM records ORDER BY rowid').all()), before);
});

test('large merges retain bounded whole file facts and report omitted files', async (t) => {
  const f = await mergeFixture(t), m = f.merged(Array.from({ length: 40 }, (_, i) => `src/module-${i}.js`));
  f.store.put('shared-checkpoint', f.owner, m.checkpoint);
  f.save(f.run, 'apply_subagent_changes', m.args, m.value);
  const receipt = readMainChangeReceipt(f.store, f.scope(f.run));
  assert.equal(receipt.damaged, 0);
  assert(receipt.current!.operations.length > 0 && receipt.omitted > 0);
  assert.equal(receipt.current!.operations.length + receipt.omitted, 40);
  assert(receipt.current!.operations.every((item) => item.mergedFile?.totalFiles === 40));
  assert(JSON.stringify(receipt).length <= MAIN_CHANGE_RECEIPT_LIMITS.chars);
  assert(!JSON.stringify(receipt).includes('PRIVATE_'));
});

test('medium replacements retain complete before/after meaning without exposing oversized or sensitive text', async (t) => {
  const f = await fixture(t), run = await f.start();
  const oldText = 'export function cardRects() {\n' +
    '  return [{ x:434, y:706, w:94, h:108 }];\n}\n' +
    '// retained layout context\n'.repeat(9) +
    'export function victoryButtons() { return [{ label:"继续", y:726 }]; }\n';
  const newText = oldText.replace('x:434, y:706, w:94, h:108', 'x:18, y:1002, w:160, h:148')
    .replace('label:"继续", y:726', 'label:"下一关", y:986');
  const edit = (before: string, after: string) => f.save(run, 'edit_file', {
    path: 'scene.js', oldText: before, newText: after, expectedSha256: sha('before'),
  }, { path: 'scene.js', bytes: 900, previousSha256: sha('before'), sha256: sha('after') });
  const changed = edit(oldText, newText);
  edit('x'.repeat(1200), 'y'.repeat(1200));
  const secret = 'private-medium-fragment-canary';
  edit(oldText + `\nconst value="${secret}";`, newText);
  edit(oldText + '\nconst api_key="unsupplied-private-canary";', newText);
  const snapshot = JSON.stringify(f.store.db.prepare('SELECT * FROM records ORDER BY rowid').all());
  const receipt = readMainChangeReceipt(f.store, f.scope(run), [secret]);
  const operations = receipt.current!.operations;
  assert(oldText.length > 300 && newText.length > 300);
  assert.deepEqual(operations[0].replacement, {
    scope: 'complete-replacement-fragments', oldText, newText,
  });
  assert.equal(operations[0].archiveRef, changed.id);
  assert.equal(operations[0].old?.sha256, sha(oldText));
  assert.equal(operations[0].new?.sha256, sha(newText));
  assert(operations.slice(1).every((operation) => !operation.replacement));
  assert(!JSON.stringify(receipt).includes(secret));
  assert(!JSON.stringify(receipt).includes('unsupplied-private-canary'));
  assert(JSON.stringify(receipt).length <= MAIN_CHANGE_RECEIPT_LIMITS.chars);
  assert.equal(JSON.stringify(f.store.db.prepare('SELECT * FROM records ORDER BY rowid').all()), snapshot);
});

test('media import and prepared manifest remain actual identities and preserve failed technical QA without implying display or acceptance', async (t) => {
  const f = await fixture(t),
    run = await f.start(),
    jobId = randomUUID(),
    assetId = randomUUID(),
    manifestSha256 = sha('real manifest');
  f.save(
    run,
    'import_generated_asset',
    { jobId, path: 'assets/hero.png' },
    {
      jobId,
      assetId,
      path: 'assets/hero.png',
      bytes: 1024,
      sha256: sha('actual image bytes'),
      reused: false,
    },
  );
  f.save(
    run,
    'prepare_game_asset',
    { sourcePath: 'assets/hero.png', outputDir: 'assets/prepared' },
    {
      manifestPath: 'assets/prepared/manifest.json',
      manifestSha256,
      sourceSha256: sha('actual image bytes'),
      technicalPassed: false,
      committedFiles: [
        { path: 'assets/prepared/manifest.json', bytes: 22, sha256: manifestSha256 },
        { path: 'assets/prepared/frame.png', bytes: 12, sha256: sha('frame') },
      ],
      ignoredModelClaim: 'visual accepted and displayed',
    },
  );
  const r = readMainChangeReceipt(f.store, f.scope(run));
  assert.equal(r.current!.operations[0].jobId, jobId);
  assert.equal(r.current!.operations[0].assetId, assetId);
  assert.equal(r.current!.operations[0].originalReference, false);
  assert.equal(r.current!.operations[1].technicalPassed, false);
  assert.equal(r.current!.operations[1].manifestSha256, manifestSha256);
  assert.equal(r.current!.operations[1].committedFileCount, 2);
  assert.equal(
    r.current!.operations[1].animationFrameCount,
    undefined,
    'legacy file count is never inferred as frame count',
  );
  assert(!JSON.stringify(r).includes('visual accepted'));
  assert.equal(r.damaged, 0);
});

test('frame count and failed alpha diagnostics survive handoff separately from package file count', async (t) => {
  const f = await fixture(t),
    run = await f.start(),
    manifestSha256 = sha('49-frame manifest');
  const value = {
    manifestPath: 'assets/attack/manifest.json',
    manifestSha256,
    sourceSha256: sha('video'),
    frameCount: 49,
    frameSize: { width: 342, height: 512 },
    fps: 12,
    technicalPassed: false,
    qaSummary: {
      emptyFrames: [],
      opaqueFrames: [16, 17, 36],
      edgeTouchFrames: [1, 16, 36],
      clippedFrames: [],
    },
    committedFiles: Array.from({ length: 56 }, (_, i) => ({
      path: 'assets/attack/' + (i === 0 ? 'manifest.json' : i + '.png'),
      bytes: 100,
      sha256: i === 0 ? manifestSha256 : sha('file-' + i),
    })),
  };
  f.save(run, 'prepare_game_asset', { sourcePath: 'video.mp4', outputDir: 'assets/attack' }, value);
  const receipt = readMainChangeReceipt(f.store, f.scope(run));
  const op = receipt.current!.operations[0];
  assert.equal(op.animationFrameCount, 49);
  assert.equal(op.committedFileCount, 56);
  assert.equal(op.technicalPassed, false);
  assert.equal(op.fps, 12);
  assert.deepEqual(op.frameSize, { width: 342, height: 512 });
  assert.deepEqual(op.qaIssueCounts, {
    emptyFrames: 0,
    edgeTouchFrames: 3,
    clippedFrames: 0,
    opaqueFrames: 3,
  });
  assert.equal(receipt.grantsAcceptance, false);
  f.save(
    run,
    'prepare_game_asset',
    { sourcePath: 'video.mp4', outputDir: 'assets/attack' },
    { ...value, frameCount: 10000 },
  );
  assert.equal(
    readMainChangeReceipt(f.store, f.scope(run)).current!.operations.at(-1)!.animationFrameCount,
    undefined,
  );
});

test('generated layer zero remains generated while original frame imports preserve exact source and crop identity', async (t) => {
  const f = await fixture(t),
    run = await f.start(),
    jobId = randomUUID(),
    referenceId = randomUUID();
  const outputSha256 = sha('reference bytes'),
    path = 'assets/reference.png';
  f.save(
    run,
    'import_generated_asset',
    { jobId, layerZIndex: 0, path },
    {
      jobId,
      assetId: randomUUID(),
      path,
      bytes: 100,
      sha256: outputSha256,
      layer: { zIndex: 0 },
      originalReference: true,
      sourceKind: 'original-video-frame',
    },
  );
  const value = {
    path: 'assets/original.png',
    bytes: 100,
    sha256: outputSha256,
    reference: {
      kind: 'original-video-frame',
      generated: false,
      referenceId,
      frameId: 'frame-3',
      sourceSha256: sha('source-video'),
      frameSha256: sha('sample-frame'),
      seconds: 3,
      resolution: 'native',
      outputSha256,
      crop: null,
    },
  };
  const args = { path: value.path, referenceId, frameId: 'frame-3' };
  f.save(run, 'import_reference_frame', args, value);
  let receipt = readMainChangeReceipt(f.store, f.scope(run));
  assert.equal(receipt.current!.operations[0].sourceKind, 'model-generated-layer');
  assert.equal(receipt.current!.operations[0].originalReference, false);
  assert.equal(receipt.current!.operations[0].layerZIndex, 0);
  const original = receipt.current!.operations[1];
  assert.equal(original.sourceKind, 'original-video-frame');
  assert.equal(original.originalReference, true);
  assert.equal(original.reference?.outputSha256, outputSha256);
  assert.equal(original.reference?.resolution, 'native');
  assert.equal(original.reference?.crop, null);
  f.save(run, 'import_reference_frame', args, {
    ...value,
    reference: { ...value.reference, sourceSha256: 'forged', outputSha256: sha('different') },
  });
  receipt = readMainChangeReceipt(f.store, f.scope(run));
  assert.equal(receipt.current!.operations.length, 2);
  assert.equal(receipt.damaged, 1);
});

test('foreign scopes, child runs, missing/stale contracts and revoked project cannot supply Main facts', async (t) => {
  const f = await fixture(t),
    prior = await f.start();
  f.save(
    prior,
    'write_file',
    { path: 'private.txt', content: 'private-child-canary' },
    { path: 'private.txt', bytes: 20 },
  );
  await f.finish(prior);
  f.store.put('run', f.owner, {
    ...f.store.get<Run>('run', prior.id, f.owner)!,
    taskId: 'child-task',
  });
  const wrongContract = await f.start();
  f.save(
    wrongContract,
    'write_file',
    { path: 'wrong-contract.txt', content: 'foreign-contract-canary' },
    { path: 'wrong-contract.txt', bytes: 23 },
  );
  await f.finish(wrongContract);
  const cp = f.store
    .list<Record<string, unknown>>('goal-checkpoint', f.owner)
    .find((v) => v.runId === wrongContract.id)!;
  const { sha256: _, ...original } = cp;
  const body = { ...original, id: randomUUID(), contractHash: sha('old contract') };
  f.store.put('goal-checkpoint', f.owner, { ...body, sha256: digest(body) });
  const run = await f.start();
  f.save(
    run,
    'write_file',
    { path: 'main.txt', content: 'only-current-main' },
    { path: 'main.txt', bytes: 17 },
  );
  const r = readMainChangeReceipt(f.store, f.scope(run));
  assert.equal(r.recent.length, 0);
  assert.equal(r.excludedRuns, 2);
  assert(!JSON.stringify(r).includes('private-child-canary'));
  for (const changed of [
    { ownerId: randomUUID() },
    { projectId: randomUUID() },
    { sessionId: randomUUID() },
    { goalId: randomUUID() },
    { runId: prior.id },
  ]) {
    assert.equal(
      readMainChangeReceipt(f.store, { ...f.scope(run), ...changed }).status,
      'unavailable',
    );
  }
  f.store.put('project', f.owner, { ...f.project, access: 'revoked' });
  assert.equal(readMainChangeReceipt(f.store, f.scope(run)).status, 'unavailable');
});

test('damaged payload/SHA/result bindings and failed/unknown tool outcomes are explicit and never become successful changes', async (t) => {
  const f = await fixture(t),
    run = await f.start();
  const args = {
      path: 'a.js',
      oldText: 'old()',
      newText: 'new()',
      expectedSha256: sha('old file'),
    },
    value = { path: 'a.js', bytes: 12, previousSha256: sha('old file'), sha256: sha('new file') };
  const payload = f.save(run, 'edit_file', args, value);
  f.store.put('tool-payload', f.owner, { id: payload.id, text: '{"forged":true}' });
  const foreign = f.save(run, 'edit_file', args, value);
  f.store.put<ToolDetail>('tool-detail', f.owner, { ...foreign, projectId: randomUUID() });
  const wrongCall = f.save(run, 'edit_file', args, value);
  f.store.put<ToolDetail>('tool-detail', f.owner, { ...wrongCall, toolCallId: randomUUID() });
  f.save(run, 'edit_file', args, { ...value, path: 'different.js' });
  f.save(run, 'edit_file', { ...args, expectedSha256: sha('mismatched CAS') }, value);
  f.save(run, 'edit_file', args, { error: 'No write committed' }, { isError: true });
  f.save(run, 'edit_file', args, value, { details: { failed: true } });
  f.save(run, 'edit_file', args, value, { details: { outcome: 'unknown' } });
  f.archive.begin(
    f.scope(run),
    {
      id: randomUUID(),
      name: 'write_file',
      arguments: { path: 'unknown.js', content: 'never assume' },
    },
    f.tick(),
  );
  const r = readMainChangeReceipt(f.store, f.scope(run));
  assert.equal(r.current!.operations.length, 0);
  assert.equal(r.failed, 2);
  assert.equal(r.unknown, 2);
  assert.equal(r.damaged, 5);
});

test('mutable Goal/Run caches cannot replace a sealed contract or checkpoint binding', async (t) => {
  const f = await fixture(t),
    run = await f.start(),
    scope = f.scope(run),
    current = f.workflows.goal(f.owner, f.session)!;
  f.store.put('agent-goal', f.owner, { ...current, contractHash: sha('forged cached contract') });
  assert.equal(readMainChangeReceipt(f.store, scope).status, 'unavailable');
  f.store.put('agent-goal', f.owner, { ...current, objective: 'forged cached objective' });
  assert.equal(readMainChangeReceipt(f.store, scope).status, 'unavailable');
  const otherRun = { ...run, id: randomUUID() };
  f.store.put('run', f.owner, otherRun);
  f.store.put('agent-goal', f.owner, { ...current, currentRunId: otherRun.id });
  assert.equal(
    readMainChangeReceipt(f.store, { ...scope, runId: otherRun.id }).status,
    'unavailable',
  );
});

test('bounded JSON preserves complete structured entries, limits historical runs, accounts omissions and honors cancellation', async (t) => {
  const f = await fixture(t);
  for (let i = 0; i < 12; i++) {
    const r = await f.start();
    f.save(
      r,
      'write_file',
      { path: `old${i}.js`, content: `const a=${i}` },
      { path: `old${i}.js`, bytes: Buffer.byteLength(`const a=${i}`) },
    );
    await f.finish(r);
  }
  const run = await f.start();
  for (let i = 0; i < 40; i++)
    f.save(
      run,
      'edit_file',
      {
        path: `file${i}.js`,
        oldText: 'a'.repeat(280),
        newText: 'b'.repeat(280),
        expectedSha256: sha('before'),
      },
      { path: `file${i}.js`, bytes: 280, previousSha256: sha('before'), sha256: sha('after') },
    );
  const r = readMainChangeReceipt(f.store, f.scope(run)),
    wire = JSON.stringify(r);
  assert(wire.length <= MAIN_CHANGE_RECEIPT_LIMITS.chars);
  assert(r.omitted > 16);
  assert(r.current!.operations.length > 0);
  assert(r.recent.length <= MAIN_CHANGE_RECEIPT_LIMITS.recentRuns);
  assert.equal(r.olderRunsOmitted, 2);
  for (const op of JSON.parse(wire).current.operations) {
    assert.equal(op.old.exactText.length, 280);
    assert.equal(op.new.exactText.length, 280);
    assert.equal(op.old.sha256, sha(op.old.exactText));
  }
  const abort = new AbortController();
  abort.abort();
  assert.throws(
    () => readMainChangeReceipt(f.store, { ...f.scope(run), signal: abort.signal }),
    /abort/iu,
  );
});

test('Goal binds an absolute file operation to its project worker result, never to a foreign or traversed path', async (t) => {
  const f = await fixture(t), run = await f.start();
  const path = 'report.json', absolute = join(f.project.root, path), content = '{"ok":true}';
  const write = await writeProjectFile(f.project.root, path, content);
  f.save(run, 'write_file', { path: absolute, content }, write);
  const edited = await editProjectFile(f.project.root, path, 'true', 'false', sha(content));
  f.save(run, 'edit_file', { path: absolute, oldText: 'true', newText: 'false' }, edited);
  for (const invalid of [join(f.dir, path), absolute + '.bak', f.project.root + '/x/../' + path])
    f.save(run, 'write_file', { path: invalid, content }, write);
  const receipt = readMainChangeReceipt(f.store, f.scope(run));
  assert.equal(receipt.damaged, 3);
  assert.equal(receipt.grantsAcceptance, false);
  assert.deepEqual(receipt.current?.operations.map(o => [o.tool, o.path, o.sha256]), [
    ['write_file', path, sha(content)], ['edit_file', path, sha('{"ok":false}')],
  ]);
  assert(!JSON.stringify(receipt).includes(f.project.root));
});
