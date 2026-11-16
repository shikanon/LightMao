import { z } from 'zod';
import type { PlaytestJob } from '../../packages/shared/types.ts';
import { browserReplayEvidenceSchema, type BrowserReplayEvidence } from '../../packages/shared/playtest-replay-evidence.ts';
import { browserInputCommandSchema, browserInputCount } from '../../packages/shared/browser-input-replay.ts';
import { browserReplayRequestCore, type BrowserInputRecipe } from './browser-playtest-replay.ts';
import { goalDigest } from './long-horizon.ts';

const sha = z.string().regex(/^[a-f0-9]{64}$/u);
type RecipeRead = { recipeSha256: string; original: BrowserInputRecipe };
export interface BrowserReplayWorkflowHost {
  projectId: string; sessionId: string; goalId?: string; eligibleRunIds: ReadonlySet<string>;
  playtest: (id: string) => PlaytestJob;
  runGoal: (id: string) => string | undefined;
  /** Reauthenticates sealed request, commands, transitions, stops and assertions. */
  browserRecipe: (id: string) => Promise<RecipeRead | undefined>;
  verifyVersion: (id: string) => Promise<unknown>;
  producedAfterAmendment: (at: string | undefined) => void;
}
function fail(message: string): never {
  throw Object.assign(Error('浏览器原输入阶段校准失败：' + message), { statusCode: 409 });
}
/** Read-only stage calibration, never a new run or media-fidelity acceptance. */
export async function verifyBrowserReplayWorkflowEvidence(
  host: BrowserReplayWorkflowHost, supplied: PlaytestJob,
): Promise<BrowserReplayEvidence | undefined> {
  if (!supplied.inputReplay) return undefined;
  const job = host.playtest(supplied.id), replay = job.inputReplay;
  if (!replay || goalDigest(job) !== goalDigest(supplied)) fail('当前试玩记录已变化');
  const baseline = host.playtest(replay.baselinePlaytestId);
  const identity = () => goalDigest([host.playtest(job.id), host.playtest(baseline.id)]);
  const before = identity();
  for (const j of [job, baseline]) {
    if (j.projectId !== host.projectId || j.sessionId !== host.sessionId ||
      !j.runId || !host.eligibleRunIds.has(j.runId) ||
      (host.goalId && host.runGoal(j.runId) !== host.goalId) ||
      j.status !== 'passed' || !j.inputActions || !j.endedAt || j.rendering !== 'browser-window' ||
      j.assertions.some(a => !a.passed)) fail('两侧试玩或 Goal 归属未通过');
    host.producedAfterAmendment(j.startedAt);
  }
  if (baseline.id === job.id || replay.baselineSourceSha256 !== baseline.sourceSha256 ||
    !sha.safeParse(replay.recipeSha256).success || replay.acceptance !== false ||
    replay.scope !== 'same-browser-input-commands' || replay.timing !== 'host-command-durations-only' ||
    replay.confirmedCommands !== replay.totalCommands || replay.confirmedCommands <= 0)
    fail('原配方来源、范围或真实命令完成数不符');
  const original = await host.browserRecipe(baseline.id), actual = await host.browserRecipe(job.id);
  if (!original || !actual) fail('两侧缺少已封存的浏览器命令配方');
  const reads = [original!, actual!];
  for (const [i, r] of reads.entries()) {
    const j = i ? job : baseline, recipe = r.original;
    if (!sha.safeParse(r.recipeSha256).success || recipe.version !== 'browser-input-recipe-v1' ||
      recipe.playtestId !== j.id || recipe.projectId !== j.projectId || recipe.sessionId !== j.sessionId ||
      recipe.runId !== j.runId || recipe.sourceSha256 !== j.sourceSha256 ||
      recipe.timing !== 'host-command-durations-only')
      fail('配方身份、源码或时间范围不符');
  }
  const selected = z.array(browserInputCommandSchema).min(1).parse(original!.original.commands);
  const observed = z.array(browserInputCommandSchema).min(1).parse(actual!.original.commands);
  if (original!.recipeSha256 !== replay.recipeSha256 ||
    goalDigest(selected) !== goalDigest(observed) || observed.length !== replay.confirmedCommands ||
    browserInputCount(observed) !== job.inputActions || browserInputCount(selected) !== baseline.inputActions ||
    original!.original.commandsSha256 !== goalDigest(selected) ||
    actual!.original.commandsSha256 !== goalDigest(observed) ||
    goalDigest(browserReplayRequestCore(original!.original.request)) !==
      goalDigest(browserReplayRequestCore(actual!.original.request)))
    fail('原物理命令、持续时间、请求或配方 SHA 不符');
  await host.verifyVersion(job.id);
  const finalOriginal = await host.browserRecipe(baseline.id), finalActual = await host.browserRecipe(job.id);
  if (identity() !== before || goalDigest([finalOriginal, finalActual]) !== goalDigest(reads))
    fail('校准期间原件或记录变化');
  await host.verifyVersion(job.id);
  if (identity() !== before) fail('最终版本校验期间记录变化');
  for (const j of [job, baseline])
    if (!j.runId || !host.eligibleRunIds.has(j.runId) ||
      (host.goalId && host.runGoal(j.runId) !== host.goalId)) fail('校准期间运行归属变化');
  return browserReplayEvidenceSchema.parse({
    scope: 'same-browser-input-commands', timing: 'host-command-durations-only',
    baselinePlaytestId: baseline.id, baselineSourceVersion: baseline.sourceSha256,
    recipeSha256: original!.recipeSha256, commandsSha256: goalDigest(observed),
    confirmedCommands: observed.length, receiptSha256: goalDigest({ before, recipes: reads }),
    mediaFidelityVerified: false,
  });
}
