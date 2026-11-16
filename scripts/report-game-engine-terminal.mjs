import assert from 'node:assert/strict';
import { readFile, writeFile, mkdir, lstat, realpath } from 'node:fs/promises';
import { DatabaseSync } from 'node:sqlite';
import { createHash } from 'node:crypto';
import { parseArgs } from 'node:util';
import { resolve, join, dirname, basename, relative } from 'node:path';
import { authenticateReferenceRuntime } from './reference-game-runtime.mjs';
import { referenceGamePromptForEngine } from './reference-game-benchmark.ts';
import { diagnoseReferenceGoal } from './diagnose-reference-goal.ts';
import { findPreviousGameContractCorrection } from '../apps/agent/game-contract-correction.ts';

// Original receipts remain private and unchanged. Export only scoped metadata,
// authenticated source manifests and actual diagnostic screenshots.
const { values } = parseArgs({ options: {
  three: { type: 'string' }, godot: { type: 'string' },
  capability: { type: 'string' }, output: { type: 'string' },
} });
for (const key of ['three', 'godot', 'capability', 'output'])
  assert(values[key], 'Required --' + key);
const sha = bytes => createHash('sha256').update(bytes).digest('hex');
const output = resolve(values.output);
const support = join(dirname(output), basename(output, '.md') + '-evidence');
await mkdir(support, { recursive: true });
const scopeId = id => assert.match(id, /^[a-zA-Z0-9-]{1,100}$/u);
const evidence = {
  protocol: 'lightmao-engine-terminal-supplement-v1',
  at: new Date().toISOString(), readOnlyCases: true, fidelityAcceptance: false,
  cases: [], hardware: null, postRuntimeFixes: [],
};
for (const [engine, directory] of [['Three.js', values.three], ['Godot', values.godot]]) {
  const root = resolve(directory), receiptBytes = await readFile(join(root, 'receipt.json'));
  const r = JSON.parse(receiptBytes);
  assert.equal(r.engine, engine);
  assert.equal(r.prompt, referenceGamePromptForEngine(engine));
  assert.equal(r.promptSha256, sha(r.prompt));
  assert(r.endedAt, 'Terminal receipts required');
  assert.equal(r.initialAdmission.valid, true);
  assert.equal(r.invocations.length, 1);
  assert.equal(r.invocations[0].mode, 'cold-start');
  assert.equal(r.coldStartGate.generationJobsAtStart, 0);
  assert.deepEqual(r.coldStartGate.generatedAssetIdsAtStart, []);
  assert.equal(r.evaluatedRuntime.mode, 'frozen-release');
  assert.equal(r.invocation.runtimeExitAuthentication.sha256, r.evaluatedRuntime.sha256);
  const authenticated = await authenticateReferenceRuntime(r.evaluatedRuntime.root, r.evaluatedRuntime.sha256);
  for (const id of [r.owner, r.project.id, r.initialAdmission.goalId]) scopeId(id);
  const projectRoot = join(root, 'agent/workspaces', r.owner, r.project.id);
  assert.equal(sha(JSON.stringify(r.finalSource.files)), r.finalSource.sha256);
  for (const file of r.finalSource.files) {
    assert(typeof file.path === 'string' && !file.path.includes('\\') &&
      !file.path.split('/').some(p => !p || p === '.' || p === '..'));
    const path = join(projectRoot, file.path), stat = await lstat(path);
    assert.equal(relative(await realpath(projectRoot), await realpath(path)), file.path);
    assert(stat.isFile() && !stat.isSymbolicLink() && stat.nlink === 1);
    assert(stat.size <= 64 * 1024 * 1024);
    assert.equal(stat.size, file.bytes);
    assert.equal(sha(await readFile(path)), file.sha256, 'Final source changed');
  }
  const diagnostic = diagnoseReferenceGoal({
    localDb: join(root, 'agent/local.sqlite'), apiDb: join(root, 'api/server.sqlite'),
    owner: r.owner, goalId: r.initialAdmission.goalId, limit: 1000,
  });
  const db = new DatabaseSync(join(root, 'agent/local.sqlite'), { readOnly: true });
  const get = (kind, id, owner) => {
    const row = db.prepare('SELECT data FROM records WHERE kind=? AND id=? AND owner=?')
      .get(kind, id, owner);
    return row ? JSON.parse(row.data) : undefined;
  };
  try {
    const goal = get('agent-goal', r.initialAdmission.goalId, r.owner);
    const tasks = diagnostic.subagents;
    const sessions = [goal.sessionId, ...tasks.map(t => t.id)];
    const toolRows = db.prepare(
      `SELECT data FROM records WHERE kind='tool-detail' AND owner=? ORDER BY rowid`,
    ).all(r.owner).map(row => JSON.parse(row.data)).filter(row =>
      row.projectId === r.project.id && sessions.includes(row.sessionId));
    const writes = toolRows.filter(t => ['edit_file', 'write_file', 'prepare_frontend_engine'].includes(t.name))
      .map(t => {
        let args = {}, result = {};
        try { args = JSON.parse(t.argsSummary); } catch {}
        try { result = JSON.parse(t.summary); } catch {}
        return {
          at: t.at, sessionId: t.sessionId, name: t.name,
          path: typeof (args.path ?? args.outputDir) === 'string' ? args.path ?? args.outputDir : null,
          state: t.state, isError: t.isError,
          failureCode: /^GAME_[A-Z_]+$/u.test(result.code ?? '') ? result.code
            : t.summary === '前端引擎目录超出当前角色写入范围' ? 'FRONTEND_ROLE_DIRECTORY_DENIED' : null,
          writeApplied: t.state === 'completed' && !t.isError,
          detailsRef: t.id,
        };
      });
    const reviews = db.prepare(
      `SELECT data FROM records WHERE kind='game-contract-review-result' AND owner=?
       AND json_extract(data,'$.outcome.goalId')=? ORDER BY rowid`,
    ).all(r.owner, goal.id).map(row => JSON.parse(row.data)).map(row => ({
      id: row.id, sha256: row.sha256, at: row.createdAt,
      status: row.outcome.status, contractSha256: row.outcome.contractSha256,
      failureCode: row.diagnostic?.code ?? null,
      contradictions: row.outcome.decision?.contradictions.length ?? 0,
    }));
    const correctiveProof = [];
    for (const review of reviews.filter(row => row.status === 'invalid')) {
      const request = get('game-contract-review-request', review.id, r.owner);
      const current = get('game-contract-review-result', review.id, r.owner).outcome;
      const proof = findPreviousGameContractCorrection({ db, get }, {
        owner: r.owner, projectId: r.project.id, sessionId: goal.sessionId,
        engine: request.snapshot.engine, goal,
        contract: {
          path: 'docs/game-contract.json',
          text: await readFile(join(projectRoot, 'docs/game-contract.json'), 'utf8'),
          sha256: request.snapshot.contract.sha256, writeRunId: request.writeRunId,
        },
        selectedReferenceIds: request.snapshot.references.map(ref => ref.sourceRef.id),
      }, current);
      if (proof) correctiveProof.push({
        currentReviewId: proof.currentReviewId, priorReviewId: proof.priorReviewId,
        priorRequestSha256: proof.priorRequestSha256, priorResultSha256: proof.priorResultSha256,
        priorResponseSha256: proof.priorResponseSha256,
        contractSha256: proof.contractSha256, coverage: proof.coverage,
        unreviewedAdvisoryPlan: proof.unreviewedAdvisoryPlan,
        grantsImplementation: false, evaluatedInFrozenRuntime: false,
      });
    }
    const childSource = [];
    for (const task of tasks) {
      const row = get('subagent-task', task.id, r.owner);
      childSource.push({
        ...task, assignedPaths: row.writePaths,
        successfulPrivateWrites: writes.filter(w => w.sessionId === row.id && w.writeApplied).length,
        submission: row.sourceSubmission ? {
          sourceSha256: row.sourceSubmission.sourceSha256, status: row.sourceSubmission.status,
        } : null,
        changesAreDeliveredManifest: true,
      });
    }
    const frame = r.reference.frames.find(f => f.id === 'frame-0');
    if (!evidence.referencePreview) {
      scopeId(r.reference.id);
      const bytes = await readFile(join(root, 'agent/reference-media', sha(r.owner),
        r.reference.id, frame.id + '.jpg'));
      assert.equal(sha(bytes), frame.sha256);
      await writeFile(join(support, 'reference-start.jpg'), bytes);
      evidence.referencePreview = { sha256: frame.sha256, referenceSha256: r.reference.sha256,
        path: 'reference-start.jpg', alignment: 'reference-preview-only' };
    }
    evidence.cases.push({
      engine, receiptSha256: sha(receiptBytes), prompt: r.prompt, promptSha256: r.promptSha256,
      referenceSha256: r.reference.sha256, initialAdmissionValid: true,
      start: r.startedAt, end: r.endedAt, terminationReason: r.terminationReason,
      elapsedMinutes: (Date.parse(r.endedAt) - Date.parse(r.startedAt)) / 60000,
      frozenRuntime: { sha256: authenticated.sha256, fileCount: authenticated.fileCount,
        exitAuthenticatedAt: r.invocation.runtimeExitAuthentication.authenticatedAt },
      admission: Object.fromEntries(['evidencePolicy', 'visualMinScore', 'maxRounds', 'maxMinutes',
        'mediaBudget', 'hostLimits'].map(k => [k, r.initialAdmission[k]])),
      executionPolicy: r.workflow.goal.executionPolicy,
      coldStart: { generationJobsAtStart: 0, generatedAssetIdsAtStart: [],
        initializer: r.coldStartGate.projectInitializer },
      modelRoles: Object.fromEntries(Object.entries(r.modelRouting.roles)
        .map(([role, model]) => [role, model.modelId])),
      counts: r.counts, caps: r.caps, goal: diagnostic.goal,
      runCounts: { total: r.runs.length, failed: r.runs.filter(run => run.status === 'failed').length,
        contextFailures: r.runs.filter(run =>
          run.status === 'failed' && /CONTEXT_|上下文预算|历史整理|摘要/u.test(run.error ?? '')).length },
      finalSource: r.finalSource, toolCounts: diagnostic.toolCounts,
      childSource, writes, reviews, correctiveProof,
      playtests: diagnostic.playtests, generations: diagnostic.generations,
      audioObservations: diagnostic.audioObservations,
    });
  } finally { db.close(); }
}
const [three, godot] = evidence.cases;
for (const key of ['referenceSha256', 'frozenRuntime', 'caps', 'admission', 'modelRoles', 'executionPolicy']) {
  if (key === 'frozenRuntime') assert.equal(three[key].sha256, godot[key].sha256);
  else assert.deepEqual(three[key], godot[key]);
}
assert.equal(three.playtests.length, 0, 'This supplement describes the observed no-playtest round');
assert.equal(godot.playtests.length, 0);
const capabilityPath = resolve(values.capability);
const capabilityBytes = await readFile(capabilityPath);
const capability = JSON.parse(capabilityBytes);
assert.equal(capability.protocol, 'lightmao-3d-engine-capability-comparison-v1');
assert.equal(capability.passed, true);
assert.equal(capability.authoredDiagnosticOnly, true);
assert.equal(capability.fidelityAcceptance, false);
evidence.hardware = { receiptSha256: sha(capabilityBytes),
  at: capability.at, authoredDiagnosticOnly: true, fidelityAcceptance: false,
  timingDefinition: capability.timingDefinition, engines: {} };
for (const [key, engine] of Object.entries(capability.engines)) {
  assert.equal(engine.passed, true);
  assert.equal(engine.stages.length, 4);
  assert.notEqual(engine.stages[0].screenshot.sha256, engine.stages[1].screenshot.sha256);
  assert.notEqual(engine.stages[1].screenshot.sha256, engine.stages[2].screenshot.sha256);
  assert.equal(engine.stages[0].screenshot.sha256, engine.stages[3].screenshot.sha256);
  const stages = [];
  for (const stage of engine.stages) {
    const shot = stage.screenshot;
    assert.equal(basename(shot.path), shot.path);
    const bytes = await readFile(join(dirname(capabilityPath), shot.path));
    assert.equal(sha(bytes), shot.sha256);
    await writeFile(join(support, shot.path), bytes);
    stages.push({ stage: stage.stage, state: {
      x: stage.state.x, angle: stage.state.angle, renderer: stage.state.renderer,
    }, timing: {
      medianMs: stage.timing.medianMs, p95Ms: stage.timing.p95Ms,
      samples: stage.timing.samples,
    }, screenshot: shot });
  }
  const rendererLines = key === 'godot'
    ? (await readFile(join(dirname(capabilityPath), 'godot-camera.log'), 'utf8')).split('\n')
      .filter(line => /OpenGL API.*Apple.*M5 Pro/u.test(line)).map(line => line.slice(0, 300)) : [];
  if (key === 'godot') assert(rendererLines.length, 'Hardware renderer must be observed');
  evidence.hardware.engines[key] = {
    engine: engine.engine, version: engine.version, runtimeSha256: engine.runtimeSha256,
    fixtureSha256: engine.fixtureSha256, rendererLines, stages,
  };
}
for (const path of ['apps/agent/game-contract-correction.ts', 'apps/agent/game-collaboration-orchestrator.ts',
  'apps/agent/game-contract-review-guidance.ts', 'apps/agent/frontend-engine-tools.ts',
  'apps/agent/server.ts', 'apps/agent/native-graphics-policy.ts', 'apps/agent/isolation.ts']) {
  evidence.postRuntimeFixes.push({ path, sha256: sha(await readFile(resolve(path))),
    evaluatedInFrozenRuntime: false });
}
await writeFile(join(support, 'comparison.json'), JSON.stringify(evidence, null, 2) + '\n');
const link = path => basename(support) + '/' + path;
const format = n => n.toFixed(2);
const medians = key => evidence.hardware.engines[key].stages.map(s => s.timing.medianMs);
const range = key => format(Math.min(...medians(key))) + '–' + format(Math.max(...medians(key)));
const rejectedWrites = c => c.writes.filter(w => w.failureCode === 'GAME_CONTRACT_REVIEW_UNAVAILABLE').length;
const text = `# LightMao：第三轮终态与硬件渲染补充实测

数据核验时间：${evidence.at}。完整元数据与原始字节摘要见[证据 JSON](${link('comparison.json')})。
本补充保留[此前第二轮报告](frontend-engine-comparison-2026-11-13.md)的历史结论和图片。

两条普通指令复刻任务均因提供商请求上限结束，都没有发起实际试玩，因此本轮无法判断哪种引擎能更好地还原原录屏。Three.js 已交付玩法模块和部分主入口、素材；Godot 停留在开发契约和观察阶段。单独的实际 3D 诊断确认两种引擎都能渲染、移动、转动相机和重启，但不证明游戏复刻成功。

## 相同条件下的普通任务结果

两次均从新账号、空项目及空生成缓存开始，只有一条普通指令和原录屏。冻结运行时在结束时和报告生成时均逐文件核验，SHA 为 \`${three.frozenRuntime.sha256}\`。原录屏 SHA 为 \`${three.referenceSha256}\`。执行策略为 \`${three.executionPolicy}\`；视觉门槛 ${three.admission.visualMinScore}。主控与编程、视觉与美术、独立审核的路由记录分别保存在证据 JSON 中。

| 终态证据 | Three.js | Godot |
| --- | --- | --- |
| 结束原因 | ${three.terminationReason} | ${godot.terminationReason} |
| 已用时间 | ${format(three.elapsedMinutes)} 分钟 | ${format(godot.elapsedMinutes)} 分钟 |
| Goal 状态 / 轮次 | ${three.goal.status} / ${three.goal.rounds} | ${godot.goal.status} / ${godot.goal.rounds} |
| 上下文或历史相关运行失败 | ${three.runCounts.contextFailures} | ${godot.runCounts.contextFailures} |
| 最终主工程文件 | ${three.finalSource.files.length} | ${godot.finalSource.files.length} |
| 实际试玩、游戏输出视频、视觉评分 | 均未取得 | 均未取得 |
| 原片对照游戏实际混音 | 未取得 | 未取得 |
| 完整可玩、动画、音画同步复刻 | 未证明 | 未证明 |

最终主工程源码 SHA：Three.js \`${three.finalSource.sha256}\`；Godot \`${godot.finalSource.sha256}\`。所有清单文件已与当前真实字节核对，未修改评测工程。

原片开头预览，仅用于查看参考：

![原片开头](${link('reference-start.jpg')})

| 提供商请求类别 | 同一上限 | Three.js 已提交 | Godot 已提交 |
| --- | --- | --- | --- |
${Object.keys(three.caps).map(k => `| ${k} | ${three.caps[k]} | ${three.counts[k]} | ${godot.counts[k]} |`).join('\n')}

请求数包括失败和待结算请求，不等于成功生成数、实际计费量或素材验收。两边未提升上限、续跑旧尝试或降低验收要求。

## 实际 trace 暴露的 Agent 缺口

Godot 的同一开发契约先收到无效回复（观察没有视听来源），后收到有效拒绝，指出角色、素材槽和大招归属错误。新观察引发的后续回复又使用不存在的合同指针而成为无效校核。本轮共 ${rejectedWrites(godot)} 条写入归档返回 \`GAME_CONTRACT_REVIEW_UNAVAILABLE\`，包括修正契约的请求；此前有效缺陷结论被当前校核故障遮住，合同字节一直未变。回读和重试消耗了余下额度。详细时序、真实错误码与原记录摘要保存在 JSON；本报告不把格式故障说成引擎故障。

Three.js 框架角色只获 \`runtime/renderer.js\`、\`runtime/assets.js\`、\`runtime/audio.js\` 的写权限，却收到引擎安装工具，尝试安装到未授权的 \`runtime/vendor/three\`。主工程已经有 \`vendor/three/three.mjs\`。它成功写入两个私有模块并再次重写音频模块，但尚未交付 renderer 和源码提交回执便因外部额度结束中断。终态 \`changes=[]\` 表示没有形成交付清单，不能据此声称从未写过私有源码。

本轮之后已补充通用能力：逐链核验未变的既有拒绝，仅提供契约修正范围；保留当前失败、新证据未核验和禁止实现状态。真实旧记录的只读重查证明存在这样的有效修正来源。只获单文件权限的角色也不再收到无法执行的引擎安装工具，独立审核指引显式列出实际观察来源和从 0 开始的数组索引。上述修复及 Metal 硬件权限调整均不在冻结第三轮中；新增集成检查通过不能替代下一次普通任务实测。

## 硬件渲染诊断的范围

实际 Godot 日志显示 Apple M5 Pro，移动和镜头阶段均产生不同像素，重启恢复初始截图 SHA。此前 Apple Software Renderer 问题已经通过精确的图形权限修正；仅显示硬件名称而仍出现灰屏的中间候选未被接受。

| 实测项 | Three.js | Godot |
| --- | --- | --- |
| 实际图形链路 | Chromium WebGL 2 | OpenGL Compatibility / Apple M5 Pro |
| 四阶段移动、相机、重启及像素核验 | 通过 | 通过 |
| 实际输出像素 | 1280 × 720 | 640 × 360 |
| 活跃循环间隔中位数范围 | ${range('three')} ms | ${range('godot')} ms |
| 时间条件 | 浏览器显示节奏 | 固定引擎时间、非实时限速运行 |

这些间隔测量的运行条件不同，输出像素量也不同，不能计算性能倍数、GPU 吞吐量或通用画质排名。立方体诊断没有覆盖复杂场景、骨骼动画、完整录屏内容或游戏规则。图片是实际诊断截图，与两条 Agent 任务分别归档。

![Three.js 镜头阶段](${link('three-camera.png')})

![Godot 镜头阶段](${link('godot-camera.png')})

Godot 内置 MovieWriter 现已接入产品试玩取证链路，保留同一原始容器、全部帧 PTS 与实际 PCM 混音，并提供有来源绑定的视听窗口。真实原生诊断还核验了损坏文件、像素限制、取消、引擎失败与独立音频评分的原始字节重查，详情见[实施与验证记录](superpowers/plans/2026-11-13-godot-continuous-media.md)。这些是冻结第三轮结束后的通用能力改进；本地无付费模型的协议检查没有证明原游戏保真或整局同步，仍需新的普通任务实测。

纯前端与 Three.js 的本地依赖、浏览器运行和 GoogleChrome modern-web-guidance 已接入；原生 Godot 仍保留。当前先解决 Agent 的实现与交付停滞，再用新的普通任务检验完整游戏效果，才能提出有实测依据的路线选择。
`;
await writeFile(output, text);
console.log(JSON.stringify({
  output, evidence: join(support, 'comparison.json'), reportSha256: sha(text),
  frozenRuntimeSha256: three.frozenRuntime.sha256,
  finalSourceVerified: true, fidelityAcceptance: false,
}, null, 2));
