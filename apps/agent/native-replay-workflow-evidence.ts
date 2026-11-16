import type { PlaytestJob } from '../../packages/shared/types.ts';
import { nativeReplayEvidenceSchema, type NativeReplayEvidence } from '../../packages/shared/playtest-replay-evidence.ts';
import { goalDigest } from './long-horizon.ts';
import { z } from 'zod';
import { godotPlaytestMaxCommands } from './godot-playtest-protocol.ts';

const sha = z.string().regex(/^[a-f0-9]{64}$/u);
const commandSchema = z.discriminatedUnion('operation', [
  z.object({ operation: z.literal('PRESS_KEY'), actionId: z.string().min(1), key: z.string().min(1),
    frames: z.number().int().min(1).max(120) }),
  z.object({ operation: z.literal('WAIT'), waitFrames: z.literal(60) }),
]);
type RecipeRead = { recipeSha256: string; original: {
  playtestId: string; projectId: string; sessionId: string; runId?: string;
  sourceSha256: string; commands: unknown[]; request: Record<string, unknown>;
} };
export interface NativeReplayWorkflowHost {
  projectId: string; sessionId: string; goalId?: string; eligibleRunIds: ReadonlySet<string>;
  playtest: (id: string) => PlaytestJob;
  runGoal: (id: string) => string | undefined;
  /** Existing nativeRecipe authenticates raw sealed request/command/observation/stop files. */
  nativeRecipe: (id: string) => Promise<RecipeRead | undefined>;
  verifyVersion: (id: string) => Promise<unknown>;
  producedAfterAmendment: (at: string | undefined) => void;
}
function fail(message: string): never { throw Object.assign(Error('原输入阶段校准失败：' + message), { statusCode: 409 }); }
const core = ({ requestId: _, expectedSourceSha256: __, maxDurationSeconds: ___, ...rest }: Record<string, unknown>) => rest;
const commands = (recipe: RecipeRead) => z.array(commandSchema).min(1).max(godotPlaytestMaxCommands).parse(recipe.original.commands);

/** Read and compare real saved native inputs; no new execution, model call,
 * claim, plan mutation or media acceptance. Ordinary runs return no replay. */
export async function verifyNativeReplayWorkflowEvidence(
  host: NativeReplayWorkflowHost, supplied: PlaytestJob,
): Promise<NativeReplayEvidence | undefined> {
  if (!supplied.nativeReplay) return undefined;
  const job = host.playtest(supplied.id), replay = job.nativeReplay;
  if (!replay || goalDigest(job) !== goalDigest(supplied)) fail('当前试玩记录已变化');
  const baseline = host.playtest(replay.baselinePlaytestId);
  const identity = () => goalDigest([host.playtest(job.id), host.playtest(baseline.id)]);
  const before = identity();
  for (const j of [job, baseline]) {
    if (j.projectId !== host.projectId || j.sessionId !== host.sessionId ||
      !j.runId || !host.eligibleRunIds.has(j.runId) ||
      (host.goalId && host.runGoal(j.runId) !== host.goalId) ||
      j.status !== 'passed' || !j.inputActions || !j.endedAt ||
      !['headless', 'native-window'].includes(j.rendering || '') ||
      j.assertions.some(a => !a.passed)) fail('原试玩、当前试玩或 Goal 归属未通过');
    host.producedAfterAmendment(j.startedAt);
  }
  if (baseline.id === job.id || replay.baselineSourceSha256 !== baseline.sourceSha256 ||
    !sha.safeParse(replay.recipeSha256).success || replay.acceptance !== false ||
    replay.confirmedCommands !== replay.totalCommands || replay.confirmedCommands <= 0)
    fail('原配方来源或真实命令完成数不符');
  const original = await host.nativeRecipe(baseline.id), actual = await host.nativeRecipe(job.id);
  if (!original || !actual) fail('两侧缺少已封存的原生输入配方');
  const reads = [original!, actual!];
  for (const [i, r] of reads.entries()) {
    const j = i ? job : baseline;
    if (!sha.safeParse(r.recipeSha256).success || r.original.playtestId !== j.id ||
      r.original.projectId !== j.projectId || r.original.sessionId !== j.sessionId ||
      r.original.runId !== j.runId || r.original.sourceSha256 !== j.sourceSha256)
      fail('原配方身份或源码不符');
  }
  const selected = commands(original!), observed = commands(actual!);
  if (original!.recipeSha256 !== replay.recipeSha256 ||
    goalDigest(selected) !== goalDigest(observed) || observed.length !== replay.confirmedCommands ||
    observed.filter(c => c.operation === 'PRESS_KEY').length !== job.inputActions ||
    goalDigest(core(original!.original.request)) !== goalDigest(core(actual!.original.request)))
    fail('原物理按键、持续帧、等待顺序、请求或配方 SHA 不符');
  await host.verifyVersion(job.id);
  // Reading current inputs may take time. Reauthenticate first-side bytes and
  // both records before saving anything; metadata-only counters cannot pass.
  const finalOriginal = await host.nativeRecipe(baseline.id), finalActual = await host.nativeRecipe(job.id);
  if (identity() !== before || goalDigest([finalOriginal, finalActual]) !== goalDigest(reads))
    fail('校准期间原件或记录变化');
  await host.verifyVersion(job.id);
  if (identity() !== before) fail('最终版本校验期间记录变化');
  for (const j of [job, baseline])
    if (!j.runId || !host.eligibleRunIds.has(j.runId) ||
      (host.goalId && host.runGoal(j.runId) !== host.goalId)) fail('校准期间运行归属变化');
  return nativeReplayEvidenceSchema.parse({
    scope: 'same-native-input-commands', baselinePlaytestId: baseline.id,
    baselineSourceVersion: baseline.sourceSha256, recipeSha256: original!.recipeSha256,
    commandsSha256: goalDigest(observed), confirmedCommands: observed.length,
    receiptSha256: goalDigest({ before, recipes: reads }),
    mediaFidelityVerified: false,
  });
}
