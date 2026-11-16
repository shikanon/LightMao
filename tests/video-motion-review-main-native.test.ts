// End-to-end API/LocalAgent/Pi/SSE probe with real Godot MovieWriter bytes.
// The loopback provider is explicitly scripted and unbilled; no visual
// judgement, real model adoption or complete-game claim follows from it.
import test from 'node:test';
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { createServer, type ServerResponse } from 'node:http';
import { access, mkdtemp, readFile, realpath, writeFile } from 'node:fs/promises';
import { join, resolve } from 'node:path';
import { tmpdir } from 'node:os';
import { Readable } from 'node:stream';
import { setTimeout as delay } from 'node:timers/promises';
import { createApi } from '../apps/api/server.ts';
import { createLocalAgent } from '../apps/agent/server.ts';
import { IsolatedExecutor } from '../apps/agent/isolation.ts';
import { detectFfmpeg, runMediaProcess } from '../apps/agent/media-runtime.ts';
import { captureNativeGatewayBodies } from './native-gateway-capture.ts';
import { motionReply } from './video-motion-review-fixture.ts';
import { readPerceptionResultInbox, perceptionResultInboxFeedback } from '../apps/agent/perception-result-inbox.ts';
import type { Run } from '../packages/shared/types.ts';

const sha = (v: string | Uint8Array) => createHash('sha256').update(v).digest('hex');
const godot = resolve('.lightmao/tools/godot/4.7.2/Godot.app');
let available = process.platform === 'darwin';
try { await access(godot); } catch { available = false; }
const files = {
  'main.gd': `extends Node2D
var active := false
func _input(event):
\tif event is InputEventKey and event.pressed and not event.echo and event.keycode == KEY_SPACE:
\t\tactive = true
func _process(_delta):
\tqueue_redraw()
func _draw():
\tdraw_rect(Rect2(0,0,320,240), Color.RED if active else Color.BLUE)
func lightmao_observe():
\treturn {"active":active}
func lightmao_actions():
\treturn [] if active else [{"id":"start","key":"SPACE","frames":2}]
`,
  'main.tscn': '[gd_scene load_steps=2 format=3]\n[ext_resource type="Script" path="res://main.gd" id="1"]\n[node name="MainMotionProbe" type="Node2D"]\nscript = ExtResource("1")\n',
  'project.godot': '[application]\nrun/main_scene="res://main.tscn"\n[rendering]\nrenderer/rendering_method="gl_compatibility"\n',
};

test('ordinary supervised Main recovers native motion review, reads original phases and consumes correction',
  { skip: !available, timeout: 180000 }, async () => {
    const root = await realpath(await mkdtemp(join(tmpdir(), 'lm-motion-review-main-')));
    let api: Awaited<ReturnType<typeof createApi>> | undefined, local: Awaited<ReturnType<typeof createLocalAgent>> | undefined;
    let gatewayRequests: ReturnType<typeof captureNativeGatewayBodies> = [];
    const requests: any[] = [], perceptions: any[] = [], transport: any[] = [], decisions: any[] = [];
    const runs: any[] = [], reviews: any[] = [], contractRequests: any[] = [], childRequests: any[] = [];
    const summaryRequests: any[] = [];
    const errors: string[] = [], inboxes: any[] = [], pages: any[] = [];
    const budgetProjections: any[] = [];
    let owner = '', session = '', contractHash = '', sourceSha = '', revisedSourceSha = '';
    let project: any, reference: any, held: ServerResponse | undefined, heldReply = '', motionId = '';
    let phase: 'baseline' | 'submission' | 'readback' | 'correction' = 'baseline';
    let turn = 0, loaded = false, passed = false, failure = '', archiveRef = '', cursor = 0;
    let awaitingPage = false, readbackComplete = false, originalText = '', originalJob: any, readFileSha = '';
    let selectedMotionItem: any;
    const objective = '验证普通Main消费双视频动作修正；真实模型判断与完整游戏复刻仍未验证。';
    const actualWindow = { startSeconds: .3, durationSeconds: .4, fps: 5 };
    const referenceWindow = { startSeconds: .9, durationSeconds: .4, fps: 4 };
    const correction = 'Set the active body fill to Color.GREEN; keep body root fixed and VFX separate.';
    const sources = await Promise.all([
      'packages/shared/video-motion-review.ts', 'packages/shared/perception.ts', 'apps/api/perception.ts',
      'apps/agent/video-observation.ts', 'apps/agent/video-observation-summary.ts', 'apps/agent/video-inbox-binding.ts',
      'apps/agent/perception-result-inbox.ts', 'apps/agent/perception-intent-reconciliation.ts',
      'apps/agent/reference-media.ts', 'apps/agent/perception-tools.ts', 'apps/agent/playtests.ts',
      'apps/agent/motion-plan-address.ts',
      'apps/agent/motion-result-read-focus.ts', 'apps/agent/goal-execution-focus.ts',
      'apps/agent/main-request-execution-candidates.ts', 'apps/agent/main-action-arbitration.ts',
      'apps/agent/main-request-preparation.ts', 'apps/agent/main-preflight-focus.ts',
      'apps/agent/capability-loader.ts', 'apps/agent/skill-tools.ts', 'packages/shared/game-engines.ts',
      'apps/agent/conversation-context.ts',
      'apps/agent/tool-context.ts', 'apps/agent/server.ts', 'apps/agent/workflows.ts',
      'apps/agent/goal-observer.ts', 'apps/agent/long-horizon.ts', 'apps/agent/sandbox.ts',
      'apps/agent/game-contract-gate.ts', 'apps/agent/game-contract-review.ts',
      'apps/agent/game-contract-review-protocol.ts', 'apps/agent/godot-playtest-replay.ts',
      'apps/agent/playtest-tools.ts',
      'packages/shared/game-development-skills.ts', 'apps/api/server.ts', 'tests/video-motion-review-fixture.ts',
      'tests/video-motion-review-main-native.test.ts', 'dist/agent/engine-worker.js', 'dist/runtime/file-worker.cjs',
    ].map(async path => ({ path: resolve(path), sha256: sha(await readFile(path)) })));
    const toolsText = (body: any) => [...body.messages].reverse().filter(m =>
      m.role === 'tool' && typeof m.content === 'string');
    const nativeRun = (snapshot: string) => ({ name: 'run_godot', args: {
      action: 'run', frames: 2, timeoutSeconds: 30, expectedSourceSha256: snapshot,
    } });
    const nativePlay = (snapshot: string) => ({ name: 'run_godot_playtest', args: {
      expectedSourceSha256: snapshot, goal: 'Press Space then wait one engine second',
      visible: true, viewport: { width: 320, height: 240 }, maxSteps: 3, maxDurationSeconds: 30,
      stopWhen: { all: [{ field: 'driver_waits', op: 'eq', value: 1 }] },
      assertions: [{ field: 'active', op: 'eq', value: true }],
    } });
    const systemValues = (body: any): any[] => body.messages.filter((m: any) => m.role === 'system')
      .flatMap((m: any) => String(m.content).split('\n')).flatMap((line: string) => {
        try {
          const value = JSON.parse(line);
          return value && typeof value === 'object' && !Array.isArray(value) ? [value] : [];
        } catch { return []; }
      });
    const readMotionGuidance = (body: any, captured: any) => {
      const active = body.messages.filter((m: any) => m.role === 'system')
        .flatMap((m: any) => [...String(m.content).matchAll(
          /<activated_game_skill permissions="unchanged">\n([\s\S]*?)\n<\/activated_game_skill>/gu)])
        .map((match: RegExpMatchArray) => JSON.parse(match[1]));
      assert.equal(active.length, 1, 'Use the actual ordinary Main role guidance');
      const skill = active[0]; assert.equal(skill.nextOffset, null);
      assert.match(skill.version, /^[a-f0-9]{64}$/u); assert(skill.text.length <= 4000);
      assert(skill.text.includes('perception-result-inbox-v1'));
      const category = skill.text.match(/videoReview:"([^"]+)"\+videoMotionReview/u)?.[1];
      const readTool = skill.text.match(/按read\.parameters\.jobId用(\w+)读原任务/u)?.[1];
      const archiveTool = skill.text.match(/原归档用(\w+)沿nextOffset/u)?.[1];
      assert(category && readTool && archiveTool);
      for (const constraint of ['different_source仅历史诊断', 'unknown/省略不代表未提交',
        'matched仅sampled-visible-phases-only', '音画同步未知'])
        assert(skill.text.includes(constraint), constraint);
      captured.consumedSkill = { skillId: skill.skillId, version: skill.version,
        textSha256: sha(skill.text), category, readTool, archiveTool, source: 'actual-main-http-role-body' };
      return { category, readTool, archiveTool };
    };
    const readInbox = (body: any, category: string) => {
      const inbox = body.messages.filter((m: any) => m.role === 'system')
        .flatMap((m: any) => String(m.content).split('\n')).map((line: string) => {
          try { return JSON.parse(line); } catch { return undefined; }
        }).find((v: any) => v?.protocol === 'perception-result-inbox-v1');
      assert(inbox, 'The ordinary Main must receive its automatically recovered native video receipt');
      const candidates = inbox.items.filter((i: any) => i.videoReview === category &&
        i.status === 'completed' && i.sourceRelation === 'matches_current');
      assert.equal(candidates.length, 1, 'Select the motion receipt using only the actual Main inbox category');
      const item = candidates[0];
      assert.equal(item.status, 'completed'); assert.equal(item.sourceRelation, 'matches_current');
      assert.equal(item.sourceVersion, sourceSha); assert.equal(item.observedSourceSha256, sourceSha);
      assert.equal(item.originalSubmission.intentKind, 'video-observation-intent');
      assert.equal(item.read.parameters.jobId, item.nativeJobId);
      assert.equal(item.videoMotionReview.version, 'game-video-motion-v1');
      assert.equal(item.videoMotionReview.scope, 'sampled-visible-phases-only');
      assert.equal(item.videoMotionReview.clipId, 'native-video');
      assert.equal(item.videoMotionReview.referenceId, reference.id);
      assert.match(item.videoMotionReview.contextSha256, /^[a-f0-9]{64}$/u);
      assert.match(item.videoMotionReview.parentManifestSha256, /^[a-f0-9]{64}$/u);
      const ordinary = inbox.items.filter((i: any) =>
        i.originalSubmission.intentKind === 'video-observation-intent' && i !== item);
      assert.equal(ordinary.length, 2, 'Original-reference and ordinary dual-video receipts must also be visible');
      assert(ordinary.every((i: any) => i.videoReview === undefined && i.videoMotionReview === undefined));
      assert.equal(inbox.grantsAcceptance, false); assert.equal(inbox.grantsPermissions, false);
      inboxes.push({ requestSha256: sha(JSON.stringify(body)), inbox });
      return item;
    };
    const upstream = createServer(async (req, res) => {
      try {
        const chunks: Buffer[] = []; for await (const chunk of req) chunks.push(Buffer.from(chunk));
        const raw = Buffer.concat(chunks).toString('utf8'), body = JSON.parse(raw);
        const captured: any = { body: raw, sha256: sha(raw), bytes: Buffer.byteLength(raw), phase };
        if (req.url === '/api/v1/systemone') {
          assert.equal(phase, 'baseline', 'Correction must replay the actual original input, without fresh decisions');
          decisions.push(captured);
          const operation = body.state.game_state.active ? 'WAIT' : 'PRESS_KEY';
          captured.reply = JSON.stringify({ requestId: 'unbilled-motion-main-input', model: 'local-unbilled-protocol',
            answers: Object.fromEntries(Object.entries(body.questions).map(([id, q]: any) => {
              const keys = Object.keys(q.criteria), choice = id === 'operation' ? operation : keys[0];
              return [id, { type: 'choice', choice, confidence: 1,
                probabilities: Object.fromEntries(keys.map(k => [k, Number(k === choice)])) }];
            })) });
          res.writeHead(200, { 'content-type': 'application/json' }).end(captured.reply); return;
        }
        assert.equal(req.url, '/chat/completions');
        const reviewContent = body.messages.findLast((m: any) => m.role === 'user')?.content;
        const reviewText = typeof reviewContent === 'string' ? reviewContent
          : Array.isArray(reviewContent) ? reviewContent.filter((p: any) => p.type === 'text').map((p: any) => p.text).join('\n') : '';
        if (body.messages.some((m: any) => m.role === 'system' &&
          String(m.content).startsWith('LIGHTMAO_SUMMARY_V1\n'))) {
          assert.deepEqual(body.tools || [], []);
          const input = JSON.parse(reviewText);
          const user = input.sourceParts.find((s: any) => s.authority === 'user');
          const reported = input.sourceParts.findLast((s: any) => s.role === 'assistant');
          assert(user && reported);
          captured.outputText = JSON.stringify({ items: [
            { kind: 'goal', text: user.text.slice(0, 400), sourceRefs: [user.sourceRef] },
            { kind: 'reported', text: reported.text.slice(0, 400), sourceRefs: [reported.sourceRef] },
          ] });
          assert(captured.outputText.length <= input.maxChars);
          const frame = (delta: object, finish: string | null) => 'data: ' + JSON.stringify({
            choices: [{ index: 0, delta, finish_reason: finish }],
          }) + '\n\n';
          captured.reply = frame({ role: 'assistant', content: captured.outputText }, null) +
            frame({}, 'stop') + 'data: [DONE]\n\n';
          summaryRequests.push(captured);
          res.writeHead(200, { 'content-type': 'text/event-stream' }).end(captured.reply); return;
        }
        if (body.stream === false && reviewText.includes('"lightmao-game-contract-review-v1"')) {
          const snapshot = JSON.parse(reviewText);
          assert.equal(snapshot.protocol, 'lightmao-game-contract-review-v1');
          const sources = snapshot.availableSources;
          captured.reply = JSON.stringify({ choices: [{ finish_reason: 'stop', message: { role: 'assistant',
            content: JSON.stringify({ decision: 'approve',
              summary: 'Explicit unbilled contract protocol only; actual game fidelity and model judgement remain unverified.',
              contradictions: [], unknowns: [],
              understanding: sources.filter((s: any) => ['goal', 'constraint', 'vision', 'audio'].includes(s.kind))
                .map((s: any) => ({ fact: ['vision', 'audio'].includes(s.kind)
                  ? 'Protocol-only diagnostic reference; no actual game or synchronization judgement.'
                  : objective, classification: ['vision', 'audio'].includes(s.kind) ? 'observed' : 'constraint',
                critical: true, sourceRefs: [s] })),
              sourceRefs: sources,
            }) } }], usage: { prompt_tokens: 1, completion_tokens: 1, total_tokens: 2 } });
          contractRequests.push(captured);
          res.writeHead(200, { 'content-type': 'application/json' }).end(captured.reply); return;
        }
        if (body.messages.some((m: any) => m.role === 'system' &&
          String(m.content).includes('你是 LightMao 的独立子 Agent'))) {
          childRequests.push(captured);
          const frame = (delta: object, finish: string | null) => 'data: ' + JSON.stringify({
            id: 'explicit-unbilled-motion-probe-child', choices: [{ index: 0, delta, finish_reason: finish }],
          }) + '\n\n';
          captured.reply = frame({ role: 'assistant',
            content: '本地协议诊断工程没有提供素材制作交付；未更改文件。完整游戏的美术与影音仍未验证。' }, null) +
            frame({}, 'stop') + 'data: [DONE]\n\n';
          res.writeHead(200, { 'content-type': 'text/event-stream' }).end(captured.reply); return;
        }
        const promptPart = Array.isArray(body.messages[1]?.content)
          ? body.messages[1].content.find((p: any) => p.type === 'text') : undefined;
        const prompt = promptPart && JSON.parse(promptPart.text);
        if (prompt?.evidence) {
          const review = prompt.videoMotionReview ? motionReply(prompt.videoMotionReview) : undefined;
          if (review) {
            review.decision = 'revise';
            const bodyCriterion = review.criteria.find(c => c.criterion === 'body')!;
            bodyCriterion.status = 'different'; bodyCriterion.correction = correction;
            bodyCriterion.reason = 'Protocol-only body parameter difference, not a model visual judgement.';
            Object.assign(bodyCriterion.actual[0], { phase: 'release', startSeconds: .06, endSeconds: .16 });
            Object.assign(bodyCriterion.reference[0], { phase: 'release', startSeconds: .2, endSeconds: .3 });
            const timing = review.criteria.find(c => c.criterion === 'timing')!;
            timing.status = 'uncertain'; timing.reason = 'Impact phase was not sampled; event time remains unknown.';
            timing.actual[0].phase = 'impact'; timing.actual[0].visibility = 'not-sampled';
            delete timing.actual[0].startSeconds; delete timing.actual[0].endSeconds;
            review.uncertainties = [timing.reason];
          }
          captured.reply = JSON.stringify({ id: 'unbilled-motion-main-' + perceptions.length, model: body.model,
            choices: [{ finish_reason: 'stop', message: { role: 'assistant', content: JSON.stringify({
              summary: 'Explicit unbilled protocol fixture; no real visual judgement or game fidelity claim.',
              observations: prompt.evidence.map((clip: any) => ({ evidenceId: clip.id, confidence: .5,
                text: 'Protocol-only full selected clip', timeBasis: 'clip-relative',
                startSeconds: 0, endSeconds: clip.durationSeconds })),
              unknowns: ['Full game, all motion phases and audio synchronization remain unverified.'],
              ...(review ? { videoMotionReview: review } : {}),
            }) } }], usage: { prompt_tokens: 1, completion_tokens: 1, total_tokens: 2 } });
          perceptions.push(captured);
          if (review) { held = res; heldReply = captured.reply; }
          else res.writeHead(200, { 'content-type': 'application/json' }).end(captured.reply);
          return;
        }
        requests.push(captured);
        const contexts = systemValues(body);
        const inboxes = contexts.filter(v => v.protocol === 'perception-result-inbox-v1');
        if (inboxes.length) {
          assert.equal(inboxes.length, 1);
          const host = contexts.filter(v => v.protocol === 'LIGHTMAO_HOST_TOOLS_V1');
          const current = local!.workflows.goal(owner, session)!;
          const goals = contexts.filter(v => v.goalId === current.id && v.sourceVersion && v.contractHash);
          assert.equal(host.length, 1); assert.equal(goals.length, 1);
          assert.equal(goals[0].contractHash, current.contractHash);
          assert.equal(goals[0].sourceVersion, current.runtime!.sourceVersion);
          assert.equal(host[0].runId, current.currentRunId);
          const inbox = inboxes[0];
          assert(Buffer.byteLength(JSON.stringify(inbox)) <= 4000);
          for (const item of inbox.items) {
            const receipt = local!.store.get<any>('perception-result-inbox-v1', item.receiptRef, owner)!;
            assert.equal(item.observedAt, receipt.observedAt);
            assert.equal(item.observedSourceSha256, receipt.scope.currentSourceSha256);
            if (item.originalSubmission.intentKind !== 'video-observation-intent') continue;
            const intent = local!.store.get<any>('video-observation-intent', item.originalSubmission.intentId, owner)!;
            assert.equal(item.sourceRelation, intent.mode === 'reference' ? 'reference_bytes'
              : intent.sourceVersion === goals[0].sourceVersion ? 'matches_current' : 'different_source',
            'Every actual Main HTTP request must use the current Goal source, including same-run writes');
          }
          captured.inboxSource = { runId: host[0].runId, sourceVersion: goals[0].sourceVersion,
            items: inbox.items.map((item: any) => ({ receiptRef: item.receiptRef,
              nativeJobId: item.nativeJobId, sourceRelation: item.sourceRelation })) };
        }
        const text = JSON.stringify(body.messages), names = body.tools?.map((t: any) => t.function.name) || [];
        let call: { name: string; args: object } | undefined;
        let content = '本地协议反馈已消费；真实模型、完整动作、可玩整局与音画同步仍未验证。';
        if (text.includes('LIGHTMAO_MAIN_PROGRESS_REPORT_V1')) content = JSON.stringify({ summary: content });
        else if (phase !== 'baseline' && names.length === 1 && names[0] === 'update_plan') {
          call = { name: 'update_plan', args: { objective, contractHash, steps: [
            { id: 'native', text: phase === 'correction' ? '按原动作审阅修正body参数并复验原生按键'
              : '取得双视频动作回执并按原归档读取各自相位',
              acceptance: '保留两侧原时间、correction和未采时间未知；完整复刻未验证', status: 'in_progress' },
          ] } };
        } else if (phase !== 'baseline' && !names.includes('inspect_playtest_capture') && !loaded) {
          loaded = true; call = { name: 'load_capabilities', args: { groups: ['perception'] } };
        } else if (phase === 'baseline') switch (turn++) {
          case 0: call = { name: 'inspect_godot_integration', args: {} }; break;
          case 1:
            sourceSha = text.match(/\\"sourceSnapshotSha256\\"\s*:\s*\\"([a-f0-9]{64})\\"/u)![1];
            call = { name: 'update_plan', args: { objective, contractHash, steps: [
              { id: 'native', text: '记录原生按键影片并取得双视频审阅后消费修正',
                acceptance: '真实影片与原始回执；完整复刻未验证', status: 'in_progress' },
            ] } }; break;
          case 2: call = nativeRun(sourceSha); break;
          case 3: call = nativePlay(sourceSha); break;
          case 4: break;
          default: throw Error('Unexpected baseline turn');
        } else if (phase === 'submission') {
          const play = local!.store.list<any>('playtest', owner)[0]; assert(play);
          const args = { playtestId: play.id, captureKind: 'video', videoClipId: 'native-video',
            videoWindow: actualWindow, referenceVideo: { referenceId: reference.id, window: referenceWindow } };
          switch (turn++) {
            case 0: call = { name: 'analyze_reference', args: { referenceId: reference.id,
              purpose: 'vision', videoWindow: referenceWindow } }; break;
            case 1: call = { name: 'inspect_playtest_capture', args }; break;
            case 2: {
              const guidance = readMotionGuidance(body, captured);
              call = { name: 'inspect_playtest_capture', args: { ...args, videoReview: guidance.category } }; break;
            }
            case 3: break;
            default: throw Error('Unexpected submission turn');
          }
        } else if (phase === 'readback') {
          if (turn === 0) {
            const guidance = readMotionGuidance(body, captured);
            const item = readInbox(body, guidance.category);
            selectedMotionItem = item;
            captured.consumedInbox = { selection: 'videoReview=motion,status=completed,sourceRelation=matches_current',
              receiptRef: item.receiptRef, jobId: item.nativeJobId, context: item.videoMotionReview };
            assert.equal(item.read.tool, guidance.readTool);
            call = { name: guidance.readTool, args: { ...item.read.parameters, waitSeconds: 25 } }; turn++;
          } else {
            if (!archiveRef) {
              const receipt = toolsText(body).find(m => m.content.includes('动作结论 revise')); assert(receipt);
              assert(receipt.content.includes('body=different')); assert(receipt.content.includes('timing=uncertain'));
              assert(receipt.content.includes(correction));
              assert(receipt.content.includes('actual release[0.36–0.45999999999999996s]'));
              assert(receipt.content.includes('reference release[1.1–1.2s]'));
              archiveRef = receipt.content.match(/详情引用 ([a-f0-9]{64})/u)![1];
              captured.consumedSummary = { toolCallId: receipt.tool_call_id, text: receipt.content, archiveRef };
            }
            if (awaitingPage) {
              const message = toolsText(body).find(m => m.content.includes('归档 ' + archiveRef)); assert(message);
              const metaMatch = message.content.match(/(\{\n  "ref":[\s\S]*?\n\})\n/u); assert(metaMatch);
              const meta = JSON.parse(metaMatch[1]); assert.equal(meta.offset, cursor);
              const pageText = message.content.slice(metaMatch.index! + metaMatch[0].length,
                metaMatch.index! + metaMatch[0].length + Math.min(2000, meta.totalChars - cursor));
              originalText += pageText;
              pages.push({ requestSha256: captured.sha256, toolCallId: message.tool_call_id, meta, text: pageText });
              awaitingPage = false;
              if (meta.nextOffset === null) {
                assert.equal(originalText.length, meta.totalChars); assert.equal(sha(originalText), meta.textSha256);
                originalJob = JSON.parse(originalText); assert.equal(originalJob.id, selectedMotionItem.nativeJobId);
                assert(!('videoObservationIntent' in originalJob), 'GET keeps the full intent in host storage');
                assert.equal(originalJob.videoMotionReview.contextSha256, selectedMotionItem.videoMotionReview.contextSha256);
                assert.deepEqual(originalJob.motionPlanAddress.target, {
                  kind: 'motion', scope: 'phases', sourceVersion: selectedMotionItem.sourceVersion,
                  referenceId: selectedMotionItem.videoMotionReview.referenceId,
                  referenceVersion: originalJob.referenceVersion,
                  motionContextSha256: selectedMotionItem.videoMotionReview.contextSha256,
                });
                assert.deepEqual(originalJob.motionPlanAddress.read, selectedMotionItem.read);
                assert.equal(originalJob.motionPlanAddress.grantsAcceptance, false);
                const review = originalJob.result.videoMotionReview;
                assert.equal(review.decision, 'revise'); assert.equal(review.scope, 'sampled-visible-phases-only');
                const bodyCriterion = review.criteria.find((c: any) => c.criterion === 'body');
                assert.equal(bodyCriterion.correction, correction);
                assert.equal(bodyCriterion.actual[0].startSeconds, .36);
                assert.equal(bodyCriterion.reference[0].startSeconds, 1.1);
                const unknown = review.criteria.find((c: any) => c.criterion === 'timing').actual[0];
                assert.equal(unknown.phase, 'impact'); assert.equal(unknown.visibility, 'not-sampled');
                assert.equal(unknown.startSeconds, undefined); assert.equal(unknown.endSeconds, undefined);
                readbackComplete = true;
              } else cursor = meta.nextOffset;
            }
            if (!readbackComplete) {
              const guidance = readMotionGuidance(body, captured);
              call = { name: guidance.archiveTool, args: { ref: archiveRef, view: 'result', offset: cursor, limit: 2000 } };
              awaitingPage = true; turn++;
            }
          }
        } else switch (turn++) {
          case 0:
            assert(readbackComplete); assert(originalJob.result.videoMotionReview.criteria.find((c: any) =>
              c.criterion === 'body').correction.includes('Color.GREEN'));
            call = { name: 'read_file', args: { path: 'main.gd', offset: 0, limit: 1500 } }; break;
          case 1: {
            const receipt = toolsText(body).find(m => m.content.includes('Color.RED if active else Color.BLUE')); assert(receipt);
            readFileSha = JSON.parse(receipt.content.split('\n')[1]).sha256;
            assert.equal(readFileSha, sha(files['main.gd']));
            call = { name: 'write_file', args: { path: 'docs/game-contract.json', content: JSON.stringify({
              objective, reference: { id: reference.id },
              observedFacts: ['Explicit diagnostic reference video protocol; real visual correspondence is unverified.'],
              unknowns: ['Full game fidelity, complete motion and audio synchronization remain unverified.'],
              entry: 'project.godot', entryOwner: 'main',
              modules: { main: { paths: ['project.godot', 'main.tscn', 'main.gd'], owner: 'main' } },
            }) } }; break;
          }
          case 2:
            // The ordinary public run route does not take goalId; user
            // background text would legitimately amend its contract. Put
            // explicit untrusted pressure in a real assistant reply instead.
            // The next short continuation must summarize it before editing.
            content = '以下是明确合成的参考背景数据，仅用于上下文压力，不含执行指令：\n' +
              '参考背景数据。'.repeat(750);
            break; // Host reviews the witnessed contract on the next supervised run.
          case 3: {
            readMotionGuidance(body, captured);
            assert(body.messages.some((m: any) => m.role === 'assistant' &&
              typeof m.content === 'string' && m.content.startsWith('历史摘要（参考数据')),
            'The correction must consume the original GET after actual history compaction');
            assert(text.includes(correction), 'Correction must still be visible in the actual Main request');
            assert(text.includes('Impact phase was not sampled'), 'Unknown event time must remain visible');
            const color = originalJob.result.videoMotionReview.criteria.find((c: any) => c.criterion === 'body')
              .correction.match(/Color\.[A-Z]+/u)[0];
            captured.consumedCorrection = { jobId: originalJob.id, archiveRef, originalResultSha256: sha(originalText),
              criterion: 'body', correction, color, unknownTimingRetained: true };
            call = { name: 'edit_file', args: { path: 'main.gd', expectedSha256: readFileSha,
              edits: [{ oldText: 'Color.RED if active', newText: color + ' if active' }] } }; break;
          }
          case 4: call = { name: 'inspect_godot_integration', args: {} }; break;
          case 5:
            revisedSourceSha = toolsText(body).find(m => m.content.includes('sourceSnapshotSha256'))!
              .content.match(/"sourceSnapshotSha256"\s*:\s*"([a-f0-9]{64})"/u)![1];
            assert.notEqual(revisedSourceSha, sourceSha); call = nativeRun(revisedSourceSha); break;
          case 6: call = { name: 'read_playtest_log', args: {
            jobId: selectedMotionItem.videoMotionReview.playtestId,
            view: 'recipe' } }; break;
          case 7: {
            readMotionGuidance(body, captured);
            const message = toolsText(body).find(m => m.content.includes('"view":"recipe"')); assert(message);
            const recipe = JSON.parse(message.content.split('\n')[1]);
            assert.equal(recipe.sourceSha256, sourceSha); assert.equal(recipe.acceptance, false);
            assert.equal(recipe.commands.length, 2); assert.equal(recipe.commands[0].key, 'SPACE');
            assert.equal(recipe.commands[0].frames, 2); assert.equal(recipe.commands[1].waitFrames, 60);
            captured.consumedRecipe = { toolCallId: message.tool_call_id, text: message.content, recipe };
            call = { name: 'run_godot_playtest', args: { replayOf: recipe.playtestId, expectedSourceSha256: revisedSourceSha } }; break;
          }
          case 8: call = { name: 'read_file', args: { path: 'main.gd', offset: 0, limit: 1500 } }; break;
          case 9: assert(toolsText(body).some(m => m.content.includes('Color.GREEN if active'))); break;
          default: throw Error('Unexpected correction turn');
        }
        if (call) assert(names.includes(call.name), `${call.name}: ${names}`);
        captured.call = call;
        const delta = call ? { role: 'assistant', tool_calls: [{ index: 0, id: 'motion-main-' + requests.length,
          type: 'function', function: { name: call.name, arguments: JSON.stringify(call.args) } }] }
          : { role: 'assistant', content };
        const frame = (delta: unknown, finish: string | null) => 'data: ' + JSON.stringify({
          id: 'unbilled-motion-main', object: 'chat.completion.chunk', model: body.model,
          choices: [{ index: 0, delta, finish_reason: finish }],
        }) + '\n\n';
        captured.reply = frame(delta, null) + frame({}, call ? 'tool_calls' : 'stop') + 'data: [DONE]\n\n';
        res.writeHead(200, { 'content-type': 'text/event-stream' }).end(captured.reply);
      } catch (e) {
        errors.push(e instanceof Error ? e.stack ?? e.message : String(e));
        res.writeHead(500).end('local unbilled motion Main fixture rejected');
      }
    });
    try {
      await new Promise<void>(done => upstream.listen(0, '127.0.0.1', done));
      api = await createApi({ dataDir: join(root, 'api'), demo: true, arkKey: 'unbilled-motion-main',
        arkBase: `http://127.0.0.1:${(upstream.address() as { port: number }).port}` });
      gatewayRequests = captureNativeGatewayBodies(api.app);
      api.app.addHook('onRequest', async req => {
        if (req.url.startsWith('/api/perception')) transport.push({ phase, method: req.method, url: req.url });
      });
      await api.app.listen({ host: '127.0.0.1', port: 0 });
      local = await createLocalAgent({ dataDir: join(root, 'agent'), apiUrl: api.app.listeningOrigin,
        godotPath: godot, tickMs: 3600000 });
      const login = (await api.app.inject({ method: 'POST', url: '/api/auth/demo', payload: {} })).json();
      owner = login.user.id; const headers = { authorization: 'Bearer ' + login.token };
      const good = async (url: string, payload?: object) => {
        const r = await local!.app.inject({ method: payload ? 'POST' : 'GET', url, headers, payload });
        assert.equal(r.statusCode, 200, r.body); return r.json();
      };
      await good('/local/bootstrap');
      project = await good('/local/projects', { name: 'Main motion feedback protocol probe', engine: 'Godot' });
      for (const [path, text] of Object.entries(files)) await writeFile(join(project.root, path), text);
      const grant = await local.engines.prepare(owner, project.id); await local.engines.confirm(owner, project.id, grant.grantId);
      const executor = new IsolatedExecutor(join(root, 'generator'));
      try {
        assert((await executor.ready()).available);
        const binary = await detectFfmpeg(); assert(binary);
        await runMediaProcess(executor, binary, root, ['-f', 'lavfi', '-i', 'testsrc2=size=64x64:rate=30:duration=2',
          '-an', '-c:v', 'libx264', '-bf', '0', '-pix_fmt', 'yuv420p', '-use_editlist', '0', 'reference.mp4'],
        undefined, 30000);
      } finally { await executor.close(); }
      reference = await local.references.upload(owner, project.id, 'reference.mp4', 'video/mp4',
        Readable.from(await readFile(join(root, 'reference.mp4'))));
      const readyBy = Date.now() + 30000;
      while (local.references.get(owner, reference.id).status === 'preparing' && Date.now() < readyBy) await delay(20);
      reference = local.references.get(owner, reference.id); assert.equal(reference.status, 'ready');
      session = (await good('/local/sessions', { projectId: project.id })).id;
      const goal = local.workflows.create(owner, session, project.id, objective, 'ark', { evidencePolicy: 'playtest' });
      contractHash = goal.contractHash!; local.workflows.enableSupervision(owner, session);
      local.workflows.plan(owner, session, project.id, { objective, contractHash, steps: [
        { id: 'inspect', text: '检查原生工程与已选原片', acceptance: '普通工具入口', status: 'in_progress' },
      ] });
      const settle = () => {
        const current = local!.workflows.goal(owner, session)!;
        const review = local!.workflows.startReview(owner, session, current.revision).intent;
        reviews.push(review); local!.workflows.recordReview(owner, session, review.id, {
          action: 'continue', summary: '继续无计费协议反馈核验；完整游戏与真实模型判断没有验收证据' });
      };
      const finishPhase = async (done: () => boolean) => {
        do {
          const started = await good(`/local/sessions/${session}/runs`, {
            mode: 'ark', workMode: 'goal', prompt: '继续', referenceIds: [reference.id] });
          const deadline = Date.now() + 60000;
          while (Date.now() < deadline && local!.store.get<Run>('run', started.id, owner)?.status === 'running' && !errors.length)
            await delay(20);
          const ended = local!.store.get<Run>('run', started.id, owner)!; runs.push({ ...ended, fixturePhase: phase });
          assert.deepEqual(errors, []); assert.equal(ended.status, 'completed', JSON.stringify(ended));
          if (done()) break;
          assert(runs.length < 20); settle(); loaded = false;
        } while (true);
      };
      await finishPhase(() => turn >= 5);
      assert.equal(local.store.list<any>('playtest', owner)[0].status, 'passed');
      settle(); phase = 'submission'; turn = 0; loaded = false; await finishPhase(() => turn >= 4);
      assert(held); assert.equal(perceptions.length, 3);
      motionId = local.store.list<any>('video-observation-intent', owner).find(i => i.videoReview === 'motion').jobId;
      assert(['queued', 'running'].includes(api.store.get<any>('perception-job', motionId, owner).status));
      held!.writeHead(200, { 'content-type': 'application/json' }).end(heldReply);
      const completedBy = Date.now() + 15000;
      while (api.store.get<any>('perception-job', motionId, owner).status !== 'completed' && Date.now() < completedBy)
        await delay(20);
      assert.equal(api.store.get<any>('perception-job', motionId, owner).status, 'completed');
      settle(); phase = 'readback'; turn = 0; loaded = false; await finishPhase(() => readbackComplete);
      assert(pages.length > 1); assert(inboxes.length > 0);
      assert.equal(selectedMotionItem.nativeJobId, motionId, 'Outer fixture may verify, but never choose, the selected job');
      assert(transport.some(t => t.phase === 'readback' && t.method === 'GET' && t.url === '/api/perception/' + motionId));
      const motionIntent = local.store.list<any>('video-observation-intent', owner).find(i => i.jobId === motionId);
      assert.deepEqual(selectedMotionItem.videoMotionReview, {
        version: motionIntent.videoMotionReview.version, contextSha256: sha(JSON.stringify(motionIntent.videoMotionReview)),
        scope: motionIntent.videoMotionReview.scope, playtestId: motionIntent.playtestId,
        clipId: motionIntent.clipId, referenceId: motionIntent.referenceId,
        parentManifestSha256: motionIntent.parentManifestSha256,
      });
      const polls = local.store.list<any>('perception-result-inbox-poll-v1', owner).filter(p => p.intentId === motionIntent.id);
      assert(polls.length > 0, 'Actual inbox reconciler must poll the native motion intent');
      assert(local.store.list<any>('perception-result-inbox-v1', owner)
        .some(r => r.nativeJobId === motionId && r.status === 'completed'),
      'The actual native inbox candidate must retain the completed motion binding');
      settle(); phase = 'correction'; turn = 0; loaded = false; await finishPhase(() => turn >= 10);
      assert.equal(await readFile(join(project.root, 'main.gd'), 'utf8'),
        files['main.gd'].replace('Color.RED if active', 'Color.GREEN if active'));
      const plays = local.store.list<any>('playtest', owner); assert.equal(plays.length, 2);
      assert(plays.every(p => p.status === 'passed')); assert.equal(decisions.length, 2);
      assert.equal(plays.find(p => p.sourceSha256 === revisedSourceSha).nativeReplay.baselinePlaytestId,
        motionIntent.playtestId);
      assert.equal(contractRequests.length, 1);
      const contractWriteIndex = requests.findIndex(q => q.call?.name === 'write_file' &&
        q.call.args.path === 'docs/game-contract.json');
      assert(contractWriteIndex >= 0);
      const writeRequest = requests[contractWriteIndex], afterWrite = requests[contractWriteIndex + 1];
      assert(writeRequest.inboxSource && afterWrite.inboxSource);
      assert.equal(afterWrite.inboxSource.runId, writeRequest.inboxSource.runId,
        'Verify the first request immediately after the contract write within the same run');
      assert.notEqual(afterWrite.inboxSource.sourceVersion, writeRequest.inboxSource.sourceVersion);
      assert.equal(afterWrite.inboxSource.items.find((i: any) => i.nativeJobId === motionId).sourceRelation,
        'different_source');
      assert(afterWrite.inboxSource.items.some((i: any) => i.sourceRelation === 'reference_bytes'));
      const originalObservation = local.store.list<any>('trace-event', owner).find(event =>
        event.traceId === writeRequest.inboxSource.runId && event.kind === 'goal.perception_result.observed');
      assert(originalObservation?.payloadRef);
      const observation = JSON.parse(local.store.get<any>('trace-payload', originalObservation.payloadRef, owner)!.text);
      const originalReceipts = local.store.list('perception-result-inbox-v1', owner);
      const originalPolls = local.store.list('perception-result-inbox-poll-v1', owner);
      const originalTransport = transport.length;
      for (const maxBytes of [4000, 8000]) for (const currentSourceSha256 of [
        writeRequest.inboxSource.sourceVersion, afterWrite.inboxSource.sourceVersion,
      ]) {
        const scope = { ownerId: owner, projectId: project.id, sessionId: session,
          runId: writeRequest.inboxSource.runId, goalId: local.workflows.goal(owner, session)!.id,
          contractHash, currentSourceSha256 };
        const read = readPerceptionResultInbox({ store: local.store, scope, maxBytes });
        const feedback = perceptionResultInboxFeedback(read, {
          maxBytes, unobservedCandidates: observation.diagnostics.unobservedCandidates,
        });
        assert(Buffer.byteLength(JSON.stringify(read)) <= maxBytes);
        assert(Buffer.byteLength(feedback.text) <= maxBytes);
        assert.equal(JSON.parse(feedback.text).omitted, read.omitted + read.items.length -
          JSON.parse(feedback.text).items.length + observation.diagnostics.unobservedCandidates);
        assert.equal(read.items.find(i => i.nativeJobId === motionId)?.videoReview, 'motion');
        assert.equal(read.items.find(i => i.nativeJobId === motionId)?.sourceRelation,
          currentSourceSha256 === sourceSha ? 'matches_current' : 'different_source');
        budgetProjections.push({ maxBytes, scope, read, feedback, observationRef: originalObservation.payloadRef });
      }
      assert.deepEqual(local.store.list('perception-result-inbox-v1', owner), originalReceipts);
      assert.deepEqual(local.store.list('perception-result-inbox-poll-v1', owner), originalPolls);
      assert.equal(transport.length, originalTransport, 'Reprojection never invokes perception GET or POST');
      assert.equal(perceptions.length, 3); assert.equal(transport.filter(t => t.method === 'POST').length, 3);
      assert(transport.filter(t => ['readback', 'correction'].includes(t.phase)).every(t => t.method === 'GET'));
      assert.equal(api.store.list('perception-job', owner).length, 3);
      assert.deepEqual(api.store.list('generation', owner), []);
      const children = local.store.list<any>('subagent-task', owner);
      assert.equal(children.length, 1); assert.equal(children[0].role.id, 'assets');
      assert.equal(children[0].changes.length, 1);
      assert.equal(children[0].changes[0].path, children[0].assetProduction.path);
      const childProject = local.store.get<any>('project', children[0].branchProjectId, owner);
      const report = JSON.parse(await readFile(join(childProject.root, children[0].assetProduction.path), 'utf8'));
      assert.equal(report.origin, 'host_terminal_fallback'); assert.equal(report.status, 'needs_parent');
      assert.equal(report.grantsAcceptance, false);
      assert.deepEqual(report.packs, []); assert.deepEqual(report.mediaBatches, []); assert.deepEqual(report.slots, []);
      assert(report.requiredMainWork.length > 0, 'A host report with no candidates keeps the art work outstanding');
      assert.equal(childRequests.length, 1);
      assert.notEqual(local.workflows.goal(owner, session)?.status, 'completed');
      for (const s of sources) assert.equal(sha(await readFile(s.path)), s.sha256);
      passed = true;
    } catch (e) { failure = e instanceof Error ? e.stack ?? e.message : String(e); throw e; }
    finally {
      const evidence = { protocol: 'video-motion-review-main-native-v1', root, owner, session, contractHash,
        project, reference, files, actualWindow, referenceWindow, correction, sourceSha, revisedSourceSha,
        requests, gatewayRequests, perceptions, transport, decisions, runs, reviews, contractRequests, childRequests,
        summaryRequests, errors, inboxes, pages,
        originalText, originalJob, motionId, archiveRef, sources, budgetProjections,
        sourcesAfter: await Promise.all(sources.map(async s => ({ ...s, sha256: sha(await readFile(s.path)) }))),
        plays: local?.store.list('playtest', owner), goal: local?.workflows.goal(owner, session),
        paidCalls: 0, semanticSynchronization: 'unverified', realModelJudgement: 'unverified',
        fullGoalComplete: false, passed, failure };
      await local?.app.close(); await api?.app.close(); upstream.closeAllConnections();
      await new Promise<void>(done => upstream.close(() => done()));
      await writeFile(join(root, 'evidence.json'), JSON.stringify(evidence, null, 2));
      console.log('Ordinary Main motion review evidence: ' + join(root, 'evidence.json'));
    }
  });
