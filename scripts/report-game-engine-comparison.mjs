import assert from 'node:assert/strict';
import { readFile, writeFile, mkdir } from 'node:fs/promises';
import { resolve, dirname, join, basename } from 'node:path';
import { createHash } from 'node:crypto';
import { parseArgs } from 'node:util';
import { diagnoseReferenceGoal } from './diagnose-reference-goal.ts';
import { referenceGamePromptForEngine } from './reference-game-benchmark.ts';
import { browserRenderingSampleSchema } from '../packages/shared/system-one.ts';
import {
  authenticateComparisonSource, authenticateComparisonRuntime,
  authenticateNativeComparisonMedia, authenticateCapabilityRenderers,
} from './game-engine-comparison-evidence.ts';

// Produce a portable, secret-free comparison from actual verification receipts.
// This report never turns a diagnostic fixture or a model score into acceptance.
const { values } = parseArgs({ options: {
  capability: { type: 'string' }, three: { type: 'string' }, godot: { type: 'string' },
  'visual-notes': { type: 'string' },
  'terminal-audit': { type: 'string' },
  round: { type: 'string', default: '4' },
  output: { type: 'string' }, 'allow-running': { type: 'boolean', default: false },
} });
for (const key of ['capability', 'three', 'godot', 'output'])
  if (!values[key]) throw Error('Required --' + key);
const sha = bytes => createHash('sha256').update(bytes).digest('hex');
assert.match(values.round, /^[1-9]\d?$/, 'Round must be 1..99');
const capabilityPath = resolve(values.capability), output = resolve(values.output);
const support = join(dirname(output), basename(output, '.md') + '-evidence');
const capabilityBytes = await readFile(capabilityPath);
const capability = JSON.parse(capabilityBytes);
assert.equal(capability.protocol, 'lightmao-3d-engine-capability-comparison-v1');
assert.equal(capability.passed, true);
assert.equal(capability.authoredDiagnosticOnly, true);
assert.equal(capability.fidelityAcceptance, false);
const capabilityRendererLogs = await authenticateCapabilityRenderers(dirname(capabilityPath), capability);
const failureCategory = error => {
  if (typeof error !== 'string' || !error) return null;
  if (/CONTEXT_|上下文预算|历史整理|摘要/.test(error)) return 'context-capacity-or-history';
  if (/试玩步数上限|试玩.*超时|阶段停点未命中|断言/.test(error)) return 'playtest-incomplete';
  return 'other-unclassified';
};
// A selected engine, a loaded library or zero Canvas2D draws does not prove
// WebGL rendering. Retain the actual browser context observations, bound to
// the corresponding source and capture. These cannot attest scene likeness.
async function rendererObservations(directory, r, play) {
  const result = [];
  assert.match(r.owner, /^[\w-]{1,100}$/);
  assert.match(play.id, /^[\w-]{1,100}$/);
  for (const capture of (play.renderingCaptures || []).slice(0, 128)) {
    assert.match(capture.evidenceRef, /^rendering-(?:final|capture-\d+)-[a-f0-9]{16}\.json$/);
    const path = join(resolve(directory), 'agent/playtests', r.owner, play.id, capture.evidenceRef);
    let bytes;
    try { bytes = await readFile(path); }
    catch (error) {
      if (error.code === 'ENOENT') {
        result.push({ captureId: capture.captureId, status: 'artifact-missing' });
        continue;
      }
      throw error;
    }
    assert.equal(sha(bytes), capture.evidenceSha256);
    const value = JSON.parse(bytes);
    for (const [key, expected] of Object.entries({
      version: 'playtest-rendering-evidence-v1', ownerId: r.owner,
      playtestId: play.id, projectId: r.project.id, sessionId: play.sessionId,
      runId: play.runId, sourceSha256: play.sourceSha256,
      captureId: capture.captureId, pixelsSha256: capture.pixelsSha256,
    })) assert.equal(value[key], expected, 'Renderer evidence binding: ' + key);
    const pixels = capture.captureId === 'final' ? play.screenshotSha256
      : play.captures?.find(c => c.id === capture.captureId)?.sha256;
    assert.equal(value.pixelsSha256, pixels);
    const sample = browserRenderingSampleSchema.parse(value.sample);
    result.push({
      captureId: capture.captureId, status: 'sha256-verified',
      evidenceSha256: capture.evidenceSha256, pixelsSha256: pixels,
      canvasContexts: sample.canvases.map(({ canvasId, contextKind, buffer, bbox }) =>
        ({ canvasId, contextKind, buffer, bbox })),
      observedCanvas2DImageCalls: sample.totalCalls,
      note: 'context observations only; no 3D scene or fidelity acceptance',
    });
  }
  return result;
}
const cases = [];
const referencePreviews = [];
const outputScreenshotPaths = [];
const nativeExports = [];
for (const [engine, directory] of [['Three.js', values.three], ['Godot', values.godot]]) {
  const path = join(resolve(directory), 'receipt.json'), bytes = await readFile(path), r = JSON.parse(bytes);
  assert.equal(r.engine, engine);
  assert.equal(r.prompt, referenceGamePromptForEngine(engine));
  assert.equal(r.promptSha256, sha(r.prompt));
  assert.equal(r.initialAdmission?.valid, true, engine + ': strict ordinary admission required');
  assert.equal(r.evaluatedRuntime?.mode, 'frozen-release');
  assert.equal(r.coldStartGate?.protocol, 'lightmao-reference-cold-start-v1');
  assert.equal(r.coldStartGate?.generationJobsAtStart, 0);
  assert.deepEqual(r.coldStartGate?.generatedAssetIdsAtStart, []);
  assert.equal(r.invocations?.length, 1, engine + ': comparison requires a fresh attempt');
  assert.equal(r.invocations[0].mode, 'cold-start');
  if (!r.endedAt && !values['allow-running']) throw Error(engine + ' case has not ended');
  const runtimeAuthentication = await authenticateComparisonRuntime(r);
  const sourceAuthentication = await authenticateComparisonSource(directory, r);
  const diagnostic = diagnoseReferenceGoal({
    localDb: join(resolve(directory), 'agent/local.sqlite'),
    apiDb: join(resolve(directory), 'api/server.sqlite'),
    owner: r.owner, goalId: r.initialAdmission.goalId, limit: 128,
  });
  const currentSource = r.finalSource?.sha256 || diagnostic.goal.sourceVersion;
  const frame = r.reference.frames.find(f => f.id === 'frame-0');
  assert(frame, 'Original first frame is required for output inspection');
  assert.match(r.reference.id, /^[\w-]{1,100}$/);
  referencePreviews.push({
    frame,
    path: join(resolve(directory), 'agent/reference-media', sha(r.owner), r.reference.id, frame.id + '.jpg'),
  });
  const currentPlays = (r.playtests || []).filter(p => p.sourceSha256 === currentSource);
  const actual = {
    engine, receiptPath: path, receiptSha256: sha(bytes), startedAt: r.startedAt, endedAt: r.endedAt || null,
    elapsedMinutes: r.endedAt ? (Date.parse(r.endedAt) - Date.parse(r.startedAt)) / 60000 : null,
    terminationReason: r.terminationReason || null, goalStatus: diagnostic.goal.status,
    executionPolicy: r.workflow?.goal?.executionPolicy || 'not-recorded',
    rounds: diagnostic.goal.rounds,
    runOutcomes: {
      total: r.runs.length, completed: r.runs.filter(run => run.status === 'completed').length,
      failed: r.runs.filter(run => run.status === 'failed').length,
      cancelled: r.runs.filter(run => run.status === 'cancelled').length,
      noProgressCancellations: r.runs.filter(run => run.status === 'cancelled' &&
        /反复失败或无进展循环/.test(run.error || '')).length,
      contextFailures: r.runs.filter(run => run.status === 'failed' &&
        failureCategory(run.error) === 'context-capacity-or-history').length,
    },
    nativeAdmission: r.initialAdmission, runtime: r.evaluatedRuntime,
    exitAuthentication: r.invocation?.runtimeExitAuthentication || null,
    reportAuthentication: { runtime: runtimeAuthentication, source: sourceAuthentication },
    referenceSha256: r.reference.sha256, promptSha256: r.promptSha256,
    referenceMedia: Object.fromEntries(['width', 'height', 'durationSeconds', 'hasVideo', 'hasAudio']
      .filter(key => typeof r.reference[key] === 'boolean' || Number.isFinite(r.reference[key]))
      .map(key => [key, r.reference[key]])),
    caps: r.caps, counts: r.counts, modelRoles: Object.fromEntries(Object.entries(r.modelRouting.roles)
      .map(([role, model]) => [role, model.modelId])),
    sourceSha256: currentSource || null, sourceFiles: r.finalSource?.files?.length ?? null,
    goalSourceSha256: diagnostic.goal.sourceVersion || null,
    finalSourceFiles: r.finalSource?.files || [],
    providerRequests: r.requests.map(({ kind, model, method, at, requestSha256, status }) =>
      ({ kind, model, method, at, requestSha256, status })),
    toolCounts: diagnostic.toolCounts, subagents: diagnostic.subagents,
    generations: diagnostic.generations, unknownOperations: diagnostic.unknownOperations,
    playtestEvidence: diagnostic.playtests, audioObservations: diagnostic.audioObservations,
    playtestAttempts: [],
    currentPlays: currentPlays.map(p => ({
      id: p.id, status: p.status, inputActions: p.inputActions,
      screenshotSha256: p.screenshotSha256 || null, audio: p.audio,
      audioSamples: p.audioCapture?.samples?.length || 0,
      videoSamples: p.videoCapture?.samples?.length || 0,
      nativeMediaStatus: p.nativeMedia?.status || 'not-recorded',
      assertions: p.assertions?.map(({ field, passed }) => ({ field, passed })),
    })),
    assessments: (r.perception || []).filter(p => p.purpose === 'score').map(p => ({
      id: p.id, status: p.status, sourceVersion: p.sourceVersion,
      referenceVersion: p.referenceVersion, visualScore: p.visualScore, model: p.model,
    })),
    // The native benchmark status remains visible, but is not a 1:1 claim.
    benchmarkPassed: r.passed, fullAudiovisualFidelity: 'unproved',
  };
  for (const play of r.playtests || []) {
    const native = await authenticateNativeComparisonMedia(directory, r, play);
    if (native) nativeExports.push({ engine, playtestId: play.id,
      sourceSha256: play.sourceSha256, ...native });
    actual.playtestAttempts.push({
      id: play.id, status: play.status, sourceSha256: play.sourceSha256,
      relation: play.sourceSha256 === currentSource ? 'current' : 'stale',
      inputActions: play.inputActions, failureCategory: failureCategory(play.error),
      rendering: play.rendering, audio: play.audio,
      rendererObservations: await rendererObservations(directory, r, play),
      nativeMedia: native?.evidence || { status: play.nativeMedia?.status || 'not-recorded' },
      assertions: (play.assertions || []).map(({ field, op, value, timing, passed }) =>
        ({ field, op, value, timing, passed })),
    });
  }
  // Preserve the last actual output even if it belongs to an older source.
  // An old screenshot must be labelled stale and never count as current acceptance.
  const shots = (r.playtests || []).filter(p => p.screenshotSha256)
    .sort((a, b) => Date.parse(b.startedAt) - Date.parse(a.startedAt));
  const shot = shots.find(p => p.sourceSha256 === currentSource) || shots[0];
  actual.lastOutput = shot ? {
    playtestId: shot.id, status: shot.status, sourceSha256: shot.sourceSha256,
    relation: shot.sourceSha256 === currentSource ? 'current' : 'stale',
    screenshotSha256: shot.screenshotSha256, inputActions: shot.inputActions,
    artifact: null, artifactStatus: 'not-exported',
  } : null;
  outputScreenshotPaths.push(shot
    ? join(resolve(directory), 'agent/playtests', r.owner, shot.id, 'screenshot.png') : null);
  cases.push(actual);
}
const [three, godot] = cases;
for (const key of ['referenceSha256', 'referenceMedia', 'executionPolicy', 'caps', 'modelRoles'])
  assert.deepEqual(three[key], godot[key], 'Paired cases differ in ' + key);
assert.equal(three.runtime.sha256, godot.runtime.sha256);
for (const key of ['visualMinScore', 'maxRounds', 'maxMinutes', 'mediaBudget', 'evidencePolicy'])
  assert.deepEqual(three.nativeAdmission[key], godot.nativeAdmission[key], 'Native Goal differs in ' + key);
assert.deepEqual(three.nativeAdmission.hostLimits, godot.nativeAdmission.hostLimits);
await mkdir(support, { recursive: true });
const evidence = { protocol: 'lightmao-engine-comparison-v2',
  at: new Date().toISOString(), scope: 'LightMao integration on the tested macOS host',
  fidelityAcceptance: false, readOnlyCases: true,
  capabilityReceiptSha256: sha(capabilityBytes), capability, capabilityRendererLogs, cases };
assert.deepEqual(referencePreviews[0].frame, referencePreviews[1].frame);
const referenceBytes = await readFile(referencePreviews[0].path);
assert.equal(sha(referenceBytes), referencePreviews[0].frame.sha256);
for (const [index, directory] of [values.three, values.godot].entries()) {
  const r = JSON.parse(await readFile(join(resolve(directory), 'receipt.json')));
  const original = await readFile(join(resolve(directory), 'agent/reference-media',
    sha(r.owner), r.reference.id, 'original'));
  assert.equal(sha(original), cases[index].referenceSha256, 'Original reference bytes changed');
  assert.equal(sha(await readFile(referencePreviews[index].path)), referencePreviews[index].frame.sha256);
}
evidence.referencePreview = {
  ...referencePreviews[0].frame, artifact: 'reference-start.jpg',
  referenceSha256: three.referenceSha256, alignment: 'not-time-aligned-to-output-captures',
};
await writeFile(join(support, evidence.referencePreview.artifact), referenceBytes);
for (const native of nativeExports) {
  const prefix = (native.engine === 'Godot' ? 'godot' : 'three') + '-' + native.playtestId;
  const attempt = cases.find(c => c.engine === native.engine).playtestAttempts
    .find(p => p.id === native.playtestId);
  attempt.nativeMedia.artifacts = {
    container: prefix + '.avi', pcm: prefix + '-mix.wav',
    audioSamples: native.samples.map(s => ({ id: s.id, artifact: prefix + '-' + s.id + '.wav' })),
  };
  await writeFile(join(support, attempt.nativeMedia.artifacts.container), native.container);
  await writeFile(join(support, attempt.nativeMedia.artifacts.pcm), native.pcm);
  for (const sample of native.samples) {
    const artifact = attempt.nativeMedia.artifacts.audioSamples.find(s => s.id === sample.id).artifact;
    await writeFile(join(support, artifact), sample.bytes);
  }
}
for (const [index, directory] of [values.three, values.godot].entries()) {
  const last = cases[index].lastOutput;
  if (!last) continue;
  assert.match(last.playtestId, /^[a-zA-Z0-9-]{1,100}$/);
  let bytes;
  try { bytes = await readFile(join(resolve(directory), 'captures', last.playtestId + '.png')); }
  catch (error) {
    if (error.code !== 'ENOENT') throw error;
    // A completed playtest's immutable capture is already available before
    // the overall Goal shuts down and exports its gallery.
    try { bytes = await readFile(outputScreenshotPaths[index]); }
    catch (fallback) {
      if (fallback.code === 'ENOENT') continue;
      throw fallback;
    }
  }
  assert.equal(sha(bytes), last.screenshotSha256, 'Replication screenshot bytes changed');
  last.artifact = index === 0 ? 'three-replication.png' : 'godot-replication.png';
  last.artifactStatus = 'sha256-verified';
  await writeFile(join(support, last.artifact), bytes);
}
for (const engine of Object.values(capability.engines)) {
  assert.equal(engine.passed, true);
  const stages = engine.stages;
  assert.equal(stages.length, 4);
  assert.notEqual(stages[0].screenshot.sha256, stages[1].screenshot.sha256);
  assert.notEqual(stages[1].screenshot.sha256, stages[2].screenshot.sha256);
  assert.equal(stages[0].screenshot.sha256, stages[3].screenshot.sha256);
  for (const stage of stages) {
    assert.equal(basename(stage.screenshot.path), stage.screenshot.path);
    const bytes = await readFile(join(dirname(capabilityPath), stage.screenshot.path));
    assert.equal(sha(bytes), stage.screenshot.sha256, 'Screenshot bytes changed');
    await writeFile(join(support, stage.screenshot.path), bytes);
  }
}
if (values['visual-notes']) {
  const notes = JSON.parse(await readFile(resolve(values['visual-notes']), 'utf8'));
  assert.equal(notes.protocol, 'lightmao-engine-output-inspection-v1');
  assert.equal(notes.referenceSha256, three.referenceSha256);
  assert.equal(notes.referenceFrameSha256, evidence.referencePreview.sha256);
  assert.equal(notes.method, 'assistant-local-image-inspection');
  assert.equal(notes.fidelityAcceptance, false);
  assert.equal(notes.captures.length, 2);
  for (const c of cases) {
    const bound = notes.captures.find(p => p.engine === c.engine);
    assert(bound, 'Visual notes must bind both inspected outputs');
    for (const key of ['playtestId', 'sourceSha256', 'screenshotSha256'])
      assert.equal(bound[key], c.lastOutput?.[key] ?? null, 'Visual notes are stale: ' + c.engine + ' ' + key);
  }
  assert(Array.isArray(notes.paragraphs) && notes.paragraphs.length > 0 && notes.paragraphs.length <= 8);
  for (const text of notes.paragraphs) assert(typeof text === 'string' && text.length <= 1500);
  evidence.visualInspection = notes;
}
if (values['terminal-audit']) {
  const bytes = await readFile(resolve(values['terminal-audit']));
  const audit = JSON.parse(bytes);
  assert(['lightmao-engine-terminal-audit-v1', 'lightmao-engine-pair5-terminal-audit-v1'].includes(audit.protocol));
  assert.equal(audit.verified, true);
  assert.equal(audit.readOnlyDatabases, true);
  assert.equal(audit.evaluatedCaseWrites, 0);
  assert.equal(audit.paidCalls, 0);
  assert.equal(audit.grantsAcceptance, false);
  assert.equal(audit.cases.length, cases.length);
  for (const c of cases) {
    const a = audit.cases.find(row => row.engine === c.engine);
    assert(a);
    assert.equal(a.receiptSha256, c.receiptSha256, 'Terminal audit receipt is stale');
    assert.equal(a.source.sha256, c.sourceSha256, 'Terminal audit source is stale');
    assert.equal(a.runtime.sha256, c.runtime.sha256, 'Terminal audit runtime is stale');
  }
  evidence.terminalAudit = { artifact: 'terminal-audit.json', sha256: sha(bytes), cases: audit.cases };
  await writeFile(join(support, 'terminal-audit.json'), bytes);
}
await writeFile(join(support, 'comparison.json'), JSON.stringify(evidence, null, 2) + '\n');
const link = name => basename(support) + '/' + name;
const count = (c, kind) => c.generations.filter(g => g.kind === kind && g.status === 'completed').length;
const playable = c => c.currentPlays.filter(p => p.status === 'passed' && p.inputActions > 0).length;
const fmt = value => typeof value === 'number' ? value.toFixed(2) : '未取得';
const timing = key => capability.engines[key].stages.map(s => s.timing.medianMs);
const range = data => `${fmt(Math.min(...data))}–${fmt(Math.max(...data))}`;
const allEnded = cases.every(c => c.endedAt);
const status = c => c.endedAt ? `${c.goalStatus} / ${c.terminationReason}` : `${c.goalStatus}（执行中快照）`;
const score = c => c.assessments.filter(a => a.status === 'completed' &&
  a.sourceVersion === c.sourceSha256 && a.referenceVersion === c.referenceSha256)
  .map(a => a.visualScore).filter(Number.isFinite).join('、') || '未取得';
const consumed = c => {
  const ids = new Set(c.currentPlays.map(p => p.id));
  return c.generations.filter(g => g.consumerCoverage.some(p =>
    ids.has(p.playtestId) && p.matchedHttpAssets > 0)).length;
};
const comparedAudio = c => c.audioObservations.filter(a =>
  a.sourceVersion === c.sourceSha256 && a.referenceVersion === c.referenceSha256 &&
  a.status === 'completed' && a.inputCoverage.actualOutput > 0 && a.inputCoverage.reference > 0).length;
const contexts = c => {
  const kinds = new Set(c.playtestAttempts.filter(p => p.sourceSha256 === c.sourceSha256)
    .flatMap(p => p.rendererObservations.flatMap(o => o.canvasContexts?.map(v => v.contextKind) || [])));
  return kinds.size ? [...kinds].join('、') : '未取得';
};
const nativeMovies = c => c.playtestAttempts.filter(p => p.nativeMedia?.status === 'sha256-verified');
const currentNative = c => nativeMovies(c).filter(p => p.relation === 'current');
const diagnosticDevices = [...new Set(capabilityRendererLogs.map(s => s.rendererDevice).filter(Boolean))];
const diagnosticDevice = diagnosticDevices.join('；') || '未取得可核验的设备日志';
const nativeMediaDescription = c => nativeMovies(c).map(p => {
  const m = p.nativeMedia.movie;
  return `${p.relation === 'current' ? '当前源码' : '旧源码'} ${m.video.frameCount} 帧 / ` +
    `${fmt(m.video.durationSeconds)} 秒，PCM ${m.pcm.silent ? '全静音' : '有非零样本'} ` +
    `(RMS=${m.pcm.rms})`;
}).join('；') || '未取得';
const nativeArtifacts = c => nativeMovies(c).map(p => {
  const m = p.nativeMedia;
  return `${c.engine} 原生试玩 \`${p.id}\`（${p.relation === 'current' ? '当前源码' : '旧源码'}）：` +
    `[原始录像](${link(m.artifacts.container)})、[实际 PCM 混音](${link(m.artifacts.pcm)})。` +
    `容器、PCM、全部帧时间、命令、观察及音轨衍生字节已重查；` +
    `实际设备日志：${m.rendererDevice || '未取得'}。语义音画同步仍未验证。`;
}).join('\n\n');
const lastOutput = c => {
  const p = c.lastOutput;
  if (!p) return `${c.engine}：未取得实际试玩截图。`;
  const status = p.relation === 'current' ? '对应最终记录源码' : '属于旧源码，不能证明最终版本';
  const caption = `${c.engine}：${status}；试玩状态 ${p.status}，已输入 ${p.inputActions} 次。`;
  return p.artifact
    ? `${caption}\n\n![${c.engine} 自主任务实际试玩](${link(p.artifact)})`
    : `${caption} 截图未导出，报告未补造画面。`;
};
const verdict = cases.every(c => !playable(c))
  ? '两条自主复刻任务尚无当前源码版本的通过试玩证据，完整可玩复刻效果尚无合格胜者。'
  : '可玩结果、独立画面对照和完整音画还原仍需分别核验；本次不把模型分数或局部截图写成 1:1 结论。';
const attemptsDescription = c => {
  const passed = c.playtestAttempts.filter(p => p.status === 'passed');
  return `${c.engine} 保存 ${c.playtestAttempts.length} 次实际试玩，其中通过 ${passed.length} 次，` +
    `对应当前源码的通过试玩 ${playable(c)} 次。`;
};
const text = `# LightMao：第 ${values.round} 轮 Three.js 与 Godot 录屏复刻实测

数据时点：${evidence.at}。${allEnded ? '本轮两条自主任务均已结束。' : '这是运行中快照，任务结果尚未全部结算。'}

## 结论

${verdict} ${cases.map(attemptsDescription).join(' ')}
实际混音状态和源码关系见下方经字节核验的音画产物，不沿用旧轮次结论。[cite:2]

纯前端 HTML / Canvas、Three.js 和 Godot 均已作为 LightMao 的工程路线保留。
浏览器路线已有本地依赖、隔离预览、真实输入和导出验证；Godot 已有原生输入、
硬件诊断和 MovieWriter 连续音画取证。本轮结果不足以根据还原效果选择优胜路线。[cite:3]

本次 Godot 诊断的已核验设备日志为：${diagnosticDevice}。
诊断场景没有测试复杂材质、
骨骼动画、物理或美术质量，不能据此给通用引擎画质排名。[cite:1][cite:2]

## 已接入的能力

| 项目 | 纯前端 HTML / Canvas | Three.js 3D | Godot |
| --- | --- | --- | --- |
| 项目入口 | 现有 Web 类型，明确显示纯前端标签 | 新增 Three.js 类型 | 保留原生工程类型 |
| 运行 | 本地浏览器模块 | 本地 ESM，WebGL 2 | 授权 Godot 工程副本 |
| 依赖 | 工程内资源 | 固定 0.187.0，core、OrbitControls、GLTFLoader | 实测 4.7.2 标准版 |
| 输入 | 浏览器真实按键/点击 | 浏览器真实按键/点击 | 已观察动作对应的原生按键 |
| 导出 | 浏览器游戏打包 | 已核对导出包的运行库原始字节 | 本轮未核验原生发布包 |
| 画面/声音取证 | 分段真实视频、独立音轨 | 共享浏览器取证链路 | MovieWriter 原始容器、全部帧及实际 PCM；本轮实际状态见下表 |
| 指南 | 官方离线搜索/读取 | 官方离线搜索/读取 | 原有 Godot 技能 |

Three.js 准备工具不会生成游戏或授予验收。写入仍检查插件、项目、角色路径、
Goal 契约和租约，排队后再次检查。已有完整同字节目录可复用，不覆盖不同文件。
导入识别仅读取有界的声明文件，不运行 package scripts。[cite:3]

## 同类 3D 场景的实际运行

两者使用 ${capability.fixture.viewport.join(' × ')} 逻辑视口、
${capability.fixture.cameraFovDegrees}° 透视相机、同尺寸无光照立方体，
输入移动 ${capability.fixture.moveX} 单位、镜头转动 ${capability.fixture.orbitRadians} 弧度，
随后重启。每阶段记录 ${capability.fixture.activeFrameSamples} 个预热后的活跃循环间隔。
所有数值来自原始回执，属于单台机器的一轮集成测试。[cite:1]

| 检查 | Three.js | Godot |
| --- | --- | --- |
| 几何实际可见 | 通过 | 通过 |
| 输入后位置与像素变化 | 通过 | 通过 |
| 镜头变化产生不同像素 | 通过 | 通过 |
| 重启恢复初始截图 SHA | 通过 | 通过 |
| 各阶段帧间隔中位数范围 | ${range(timing('three'))} ms | ${range(timing('godot'))} ms |
| 实际渲染路径 | 诊断状态记录的 Chromium WebGL 2 | ${diagnosticDevice} |
| 截图像素 | ${capability.engines.three.stages[0].screenshot.width} × ${capability.engines.three.stages[0].screenshot.height} | ${capability.engines.godot.stages[0].screenshot.width} × ${capability.engines.godot.stages[0].screenshot.height} |

帧间隔来自活跃回调的墙钟差值，排除了 Godot 等待命令的停顿。
浏览器截图包含显示缩放；相同逻辑视口不等于相同输出像素。
浏览器受显示节奏影响，Godot 使用固定引擎时间与非实时限速运行；
输出像素量、调度和引擎参数也不同，因此不计算性能倍数或 GPU 吞吐量。
设备名称来自经 SHA 核验的各阶段完整日志，不能单独证明复杂场景质量。
原始诊断及其日志身份保留在证据中。[cite:1]

Three.js 镜头阶段：

![Three.js 实际诊断画面](${link('three-camera.png')})

Godot 镜头阶段：

![Godot 实际诊断画面](${link('godot-camera.png')})

这些是本机真实截图，诊断工程未提供给后面的复刻 Agent。
它们只证明渲染和输入链路，不证明游戏录屏还原。

## 原录屏自主复刻

两条任务从独立新账号、空工程及空生成缓存开始。输入原片摘要相同：
\`${three.referenceSha256}\`。普通用户指令只改变目标引擎名称；
实际加载同一冻结框架，摘要为 \`${three.runtime.sha256}\`。[cite:2]
报告生成时又核对了全部 ${three.reportAuthentication.runtime.fileCount} 个冻结文件的真实字节；
终态主工程也重新采集了完整文件清单，新增文件、字节变化或路径变化都会拒绝导出。

原片流尺寸 ${three.referenceMedia.width} × ${three.referenceMedia.height}，
时长 ${fmt(three.referenceMedia.durationSeconds)} 秒。这些元数据不证明屏幕旋转或实际游戏区域；
需要结合原片像素决定游戏构图。

原片开头参考帧（解码预览有缩放）：

![用户录屏开头参考帧](${link(evidence.referencePreview.artifact)})

原生入口均自动进入严格 Goal：视觉门槛 ${three.nativeAdmission.visualMinScore}，
执行策略 \`${three.executionPolicy}\`。入场保留的 maxRounds=${three.nativeAdmission.maxRounds}、
maxMinutes=${three.nativeAdmission.maxMinutes} 是历史设置；continuous-v1 持续执行策略不把它们作为硬停止上限。
本次实际硬限制是外部验证窗口 ${three.nativeAdmission.hostLimits.maxMinutes} 分钟与下表提供商上限。
两条任务使用相同限制，
未将外部上限写入 Goal 媒体预算。角色模型为主控/编程 DeepSeek、
美术 Kimi、评审 Seed。[cite:2]

| 实际结果 | Three.js | Godot |
| --- | --- | --- |
| 原生 Goal 入场 | 已通过 | 已通过 |
| 当前状态 | ${status(three)} | ${status(godot)} |
| 已结束耗时 | ${fmt(three.elapsedMinutes)} 分钟 | ${fmt(godot.elapsedMinutes)} 分钟 |
| 原生累计轮次 | ${three.rounds} | ${godot.rounds} |
| 主控运行失败 / 总数 | ${three.runOutcomes.failed} / ${three.runOutcomes.total} | ${godot.runOutcomes.failed} / ${godot.runOutcomes.total} |
| 主控取消数（其中无进展循环） | ${three.runOutcomes.cancelled}（${three.runOutcomes.noProgressCancellations}） | ${godot.runOutcomes.cancelled}（${godot.runOutcomes.noProgressCancellations}） |
| 其中上下文/历史相关失败 | ${three.runOutcomes.contextFailures} | ${godot.runOutcomes.contextFailures} |
| 最终源码文件数 | ${three.sourceFiles ?? '未结算'} | ${godot.sourceFiles ?? '未结算'} |
| 当前源码通过试玩数 | ${playable(three)} | ${playable(godot)} |
| 当前源码浏览器图形上下文 | ${contexts(three)} | ${contexts(godot)}（原生路线） |
| 完成的图片生成任务 | ${count(three, 'image')} | ${count(godot, 'image')} |
| 完成的视频生成任务 | ${count(three, 'video')} | ${count(godot, 'video')} |
| 当前源码独立视觉分数 | ${score(three)} | ${score(godot)} |
| 当前源码实玩音频与原片对照次数 | ${comparedAudio(three)} | ${comparedAudio(godot)} |
| 当前源码取得视频样本的试玩数 | ${three.currentPlays.filter(p => p.videoSamples > 0).length} | ${godot.currentPlays.filter(p => p.videoSamples > 0).length} |
| 当前源码封存原生连续录像的试玩数 | ${currentNative(three).length} | ${currentNative(godot).length} |
| 所有版本已核验的原生音画产物 | ${nativeMediaDescription(three)} | ${nativeMediaDescription(godot)} |
| 完整同步音画还原 | 未证明 | 未证明 |

统计来自实际回执及只读诊断。[cite:2] 生成任务完成数不等于已经正确接入游戏。
“当前源码”只计算摘要匹配的试玩，旧版本通过不会沿用。
上下文相关失败按原始运行错误分类；未确认其根因或所有恢复尝试均有效，
不能把这部分中断归因于图形引擎。浏览器图形上下文来自实际采集文件，
经原始 SHA、源码及截图绑定核对；unknown 表示未观测到确定类型，
WebGL 类型本身也不能证明 3D 场景正确。
Three.js 有 ${consumed(three)} 个生成任务的产物获得当前试玩直接字节加载记录；
这只证明资源被提供，不能证明画面正确显示。Godot 当前没有等价的素材加载与绘制取证。
处理后字节变化的素材也不在直接匹配统计范围内。详细状态断言、资源取证和
音频观察保留在 JSON；诊断工具统计最多取最近 128 个检查点，不代表完整工具用量。
原生连续录像与浏览器分段样本分别统计；高层 \`audio: muted\` 表示播放静音，
不等于未采集音轨。是否存在实际声音取决于封存 PCM 的真实计量。

${lastOutput(three)}

${lastOutput(godot)}

${nativeArtifacts(three)}

${nativeArtifacts(godot)}

以上自主任务画面与前面的人工诊断立方体分别归档。图片绑定原试玩及源码摘要，
未按原片相同阶段对齐的截图仅供检查产物，不能用于直接打分。[cite:2]

${evidence.visualInspection ? '### 保留画面的直接观察\n\n' +
  evidence.visualInspection.paragraphs.join('\n\n') +
  '\n\n以上是对绑定截图的本地目视检查；不冒充独立模型评分，也不证明最终源码或完整游戏。'
  : ''}

${evidence.terminalAudit ? '### 完整执行链的终态核验\n\n' +
  evidence.terminalAudit.cases.map(c => `${c.engine}：核验 ${c.chains.length} 条主控/子任务链、` +
    `${c.verifiedTraceEvents} 条事件、${c.verifiedPayloads} 份载荷和${c.verifiedToolArchives} 份工具归档；` +
    `主控读取/搜索调用${c.mainReadSearchCalls} 次，成功文本写入/编辑${c.mainSuccessfulWrites} 次。`).join('\n\n') +
  `\n\n这是完整绑定链的统计，与上方最近128个检查点的诊断不同。` +
  `原始记录通过只读SQLite事务核对，逐条验证序号、前置哈希、事件及载荷SHA和工具归档关系；` +
  `它不解释每一次停滞的原因。[完整核验](${link(evidence.terminalAudit.artifact)})。` : ''}

| 提供商请求 | 共同上限 | Three.js 已提交 | Godot 已提交 |
| --- | --- | --- | --- |
${Object.keys(three.caps).map(kind => `| ${kind} | ${three.caps[kind]} | ${three.counts[kind]} | ${godot.counts[kind]} |`).join('\n')}

请求数包括实际提交后失败或未结算的请求，不等于成功数或费用。
未结算的生成或感知操作分别为 Three.js ${three.unknownOperations.length} 项、Godot ${godot.unknownOperations.length} 项，
身份及状态保留在证据 JSON；不会为补齐表格重放这些请求。[cite:2]

## Modern Web Guidance 集成

采用用户指定的 GoogleChrome 官方仓库及其 npm 发行版
\`modern-web-guidance@1.0.0\`，技能版本 \`2026_11_09-5bcc021b\`。
工具运行官方离线混合搜索与 retrieve，不安装开发仓库的服务端依赖，关闭遥测。
\`search_web_guidance\` 返回原始 ID/描述；\`read_web_guidance\` 返回原文、
分页偏移、全文 SHA 和来源。已验证完整 4,000 字符页包括尾部确实进入模型请求。[cite:3][cite:4]

上游 \`interactive-content-in-3d-scenes\` 的 Origin Trial 要求原样保留；
不启用 canvas-html 或绕过拒绝。Three.js HUD 采用标准 DOM 覆盖 canvas。
官方建议仍需结合当前浏览器实测，不能作为项目权限或游戏验收。[cite:3][cite:4]

## 后续优先项

1. 先完成当前源码的真实可玩交付和原片独立画面对照，之后才判断复刻效果。
2. 继续从原始 trace 定位协作与实现停滞，在独立原生生命周期中验证通用修复，再进行新的完整任务。
3. Godot 已取得硬件诊断和旧源码连续录像，仍需当前源码整局、非静音声音与原片对照；局部封存不能验收完整动画或声音。
4. 两条路线都需要完整时间线、未采样间隔和音画同步证据。浏览器分段视频与独立音轨也不能直接证明全片 1:1。

完整的“简单指令到 1:1 复刻”目标仍未证明完成。

本轮包含的实现，以冻结文件清单为准。工作区的独立能力检查已有
普通观察中标量 \`unknowns\` 的响应适配，以及 GDScript 源码交付验证：
完整回读的受权 \`.gd\` 文件沿用原有交付流程，并保留原生静态检查债务。
后续缺失模块创建修复要求真实合同和已实现源码的全量读取、原生无进展检查点、
当前角色/源码绑定和原子 createOnly 写入；源码仍由模型生成。
这些能力检查不会改变已结束案例，也不计为本轮成功。[cite:3]

## 来源与复核

<a id="cite-1"></a>[cite:1] 本机真实引擎能力回执：
[原始字段与截图摘要](${link('comparison.json')})。
原始文件：\`${capabilityPath}\`，SHA \`${sha(capabilityBytes)}\`。
这是直接观测，未作跨机器性能推广。

<a id="cite-2"></a>[cite:2] 同预算自主案例及只读诊断快照：
[便携证据 JSON](${link('comparison.json')})。
Three.js：\`${three.receiptPath}\`；
Godot：\`${godot.receiptPath}\`。各回执的读取时摘要保存在 JSON 中。
冻结的是框架构建与工作进程文件；node_modules 仍共享宿主依赖，此期间未安装或更改依赖。

<a id="cite-3"></a>[cite:3] 本地实现与原生验证：
[引擎接入说明](09-engine-bridge.md)；
[原生 Three.js/指南验证](../tests/frontend-engines-native.test.ts)；
[真实 Agent 原文上下文验证](../tests/frontend-agent-native.test.ts)；
[Godot 无输入等待验证](../tests/godot-playtest-wait-native.test.ts)；
[Godot 等待修复依据](superpowers/plans/2026-11-13-godot-observation-wait.md)；
[GDScript 交付修复依据](superpowers/plans/2026-11-13-godot-source-delivery-focus.md)；
[普通观察响应适配](superpowers/plans/2026-11-13-perception-unknowns-envelope.md)；
[缺失模块创建修复依据](superpowers/plans/2026-11-13-subagent-missing-module-creation.md)；
[真实缺失模块与契约变化验证](../tests/subagent-creation-focus-native.test.ts)；
[完整主控与子任务终态审计](../scripts/audit-game-engine-terminal.mts)；
[报告字节核验实现](../scripts/game-engine-comparison-evidence.ts)；
[同指令入场验证](../tests/game-request-admission-native.test.ts)。

<a id="cite-4"></a>[cite:4] 官方源：
[GoogleChrome Modern Web Guidance](https://github.com/GoogleChrome/modern-web-guidance)；
[官方 CLI 源](https://github.com/GoogleChrome/modern-web-guidance-src)；
[Three.js](https://github.com/mrdoob/three.js)；
[Godot 引擎](https://godotengine.org/)。
本次固定发行版本；本报告不将未实测的上游能力计为 LightMao 已交付能力。
`;
await writeFile(output, text, { mode: 0o600 });
console.log(JSON.stringify({ output, evidence: join(support, 'comparison.json'), allEnded,
  fidelityWinner: null, recommendationScope: 'no fidelity ranking supported' }));
