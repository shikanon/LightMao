import { parseArgs } from 'node:util';
import { resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import type { AgentGoal, Run } from '../packages/shared/types.ts';
import { gameProductionTeamForEngine, type GameProductionTeamId } from '../packages/shared/expert-teams.ts';

export const benchmarkRoot = fileURLToPath(new URL('../', import.meta.url));
export const referenceGamePrompt =
  '请根据所附游戏录屏，完整复刻为可以直接游玩的浏览器游戏，并通过实际操作和录屏对照持续修正玩法、画面、动画与声音。';
export type ReferenceGameEngine = 'Web' | 'Three.js' | 'Godot';
export function referenceGameTeam(engine: ReferenceGameEngine) {
  const team = gameProductionTeamForEngine(engine);
  if (!team) throw Error(`No game production team for ${engine}`);
  return team.id;
}
export function referenceGamePromptForEngine(engine: ReferenceGameEngine = 'Web') {
  return engine === 'Web' ? referenceGamePrompt :
    '请根据所附游戏录屏，完整复刻为可以直接游玩的' +
    (engine === 'Three.js' ? 'Three.js 3D浏览器游戏' : 'Godot游戏') +
    '，并通过实际操作和录屏对照持续修正玩法、画面、动画与声音。';
}
/** Ordinary composer input follows the project's expert team. Native admission
 * owns lifecycle and defaults; external benchmark limits never select a Goal. */
export function referenceGameRunPayload(referenceId: string, engine: ReferenceGameEngine = 'Web') {
  return { prompt: referenceGamePromptForEngine(engine), mode: 'ark' as const, referenceIds: [referenceId] };
}
/** Typed native facts, including the actual objective field. Preserve an
 * invalid admission snapshot without mistaking evaluator settings for it. */
export function referenceGameInitialAdmission(
  run: Pick<Run, 'id' | 'workMode' | 'goalId' | 'prompt' | 'referenceIds' | 'expertTeamId'>,
  goal: Pick<AgentGoal,
    'id' | 'objective' | 'contractHash' | 'evidencePolicy' | 'visualMinScore' |
    'maxRounds' | 'maxMinutes' | 'mediaBudget'> | undefined,
  payload: ReturnType<typeof referenceGameRunPayload>,
  expectedTeamId: GameProductionTeamId,
) {
  return {
    valid: run.workMode === 'goal' && !!goal && run.goalId === goal.id &&
      run.expertTeamId === expectedTeamId &&
      goal.objective === payload.prompt && run.prompt === payload.prompt &&
      JSON.stringify(run.referenceIds) === JSON.stringify(payload.referenceIds) &&
      goal.evidencePolicy === 'playtest' && goal.visualMinScore === 90,
    runId: run.id, runWorkMode: run.workMode,
    expertTeamId: run.expertTeamId, expectedTeamId,
    runPrompt: run.prompt, runReferenceIds: run.referenceIds?.slice(),
    goalId: goal?.id, objective: goal?.objective, contractHash: goal?.contractHash,
    evidencePolicy: goal?.evidencePolicy, visualMinScore: goal?.visualMinScore,
    maxRounds: goal?.maxRounds, maxMinutes: goal?.maxMinutes,
    mediaBudget: goal?.mediaBudget ? { ...goal.mediaBudget } : null,
  };
}
export const referenceGameCaps = {
  chat: 180, decision: 200, vision: 24, audio: 12, audioGeneration: 4, image: 12, video: 8, videoPoll: 600,
};
export type ProviderKind = keyof typeof referenceGameCaps;
export type ReferenceLimit = { kind: ProviderKind; reason: 'wall-time' | 'request-cap' };

/** Adding a provider to the benchmark must not silently grant an older case
 * a new cumulative allowance. An explicit override still does not amend its Goal. */
export function referenceContinuationCaps(
  caps: Partial<Record<ProviderKind, number>>,
  counts: Partial<Record<ProviderKind, number>>,
  overrides: Partial<Record<ProviderKind, number>> = {},
) {
  return {
    caps: {
      ...referenceGameCaps, audioGeneration: 0, ...caps, ...overrides,
    },
    counts: Object.fromEntries(Object.keys(referenceGameCaps).map((key) => [
      key, counts[key as ProviderKind] ?? 0,
    ])) as Record<ProviderKind, number>,
  };
}

export function referenceBenchmarkMediaBudget(caps: Record<ProviderKind, number>) {
  return {
    image: Math.min(caps.image, 128),
    video: Math.min(caps.video, 32),
    audio: Math.min(caps.audioGeneration, 128),
  };
}

/** A continuation starts a new time window, but keeps every charged request.
 * Only a previously rejected modality can carry a request-cap latch forward. */
export function referenceContinuationLimit(
  prior: ReferenceLimit | undefined,
  counts: Record<ProviderKind, number>,
  caps: Record<ProviderKind, number>,
): ReferenceLimit | undefined {
  if (prior?.reason === 'request-cap' && counts[prior.kind] >= caps[prior.kind])
    return { ...prior };
}

/** The application owns per-provider/idle timeouts. A transparent evaluator
 * only adds its explicit overall deadline, never a shorter generation cap. */
export function referenceRelayTimeout(deadline: number, now = Date.now()) {
  if (!Number.isSafeInteger(deadline) || !Number.isSafeInteger(now))
    throw Error('Relay requires a finite verification deadline');
  return Math.max(0, Math.min(2 ** 31 - 1, deadline - now));
}

/** Count modality by payload, not streaming: reasoning also supports nonstreaming calls. */
export function referenceProviderKind(method: string, url: string, body: any): ProviderKind | undefined {
  const path = new URL(url, 'http://localhost').pathname;
  if (method === 'GET' && /^\/api\/v3\/contents\/generations\/tasks\/[^/]+$/.test(path))
    return 'videoPoll';
  if (method !== 'POST') return;
  if (path === '/api/v1/systemone') return 'decision';
  if (path === '/api/v3/tts/create') return 'audioGeneration';
  if (path === '/api/v3/contents/generations/tasks') return 'video';
  if (path === '/api/v3/images/generations') return 'image';
  if (path !== '/api/v3/chat/completions') return;
  const content = (body.messages || []).flatMap((message: any) =>
    Array.isArray(message.content) ? message.content : []);
  if (content.some((part: any) => part.type === 'input_audio')) return 'audio';
  if (content.some((part: any) => ['image_url', 'video_url'].includes(part.type))) return 'vision';
  return 'chat';
}

export function referenceBenchmarkOptions(args = process.argv.slice(2), env = process.env) {
  const { values } = parseArgs({
    args,
    options: {
      reference: { type: 'string' },
      output: { type: 'string' },
      resume: { type: 'string' },
      'max-minutes': { type: 'string' },
      'min-score': { type: 'string' },
      caps: { type: 'string' },
      engine: { type: 'string' },
      'runtime-root': { type: 'string' },
      'runtime-sha256': { type: 'string' },
      'preflight-only': { type: 'boolean', default: false },
      'score-only': { type: 'boolean', default: false },
    },
  });
  const resume = values.resume || env.LIGHTMAO_REFERENCE_RESUME;
  const engine = values.engine || 'Web';
  if (!!values['runtime-root'] !== !!values['runtime-sha256'] ||
    (values['runtime-sha256'] && !/^[a-f0-9]{64}$/.test(values['runtime-sha256'])))
    throw Error('Use --runtime-root with the explicit frozen --runtime-sha256');
  if (!['Web', 'Three.js', 'Godot'].includes(engine)) throw Error('engine must be Web, Three.js or Godot');
  const preflightOnly = values['preflight-only'];
  const scoreOnly = values['score-only'] || env.LIGHTMAO_REFERENCE_SCORE_ONLY === '1';
  if (resume && values.output) throw Error('Use --resume or --output, not both');
  if (preflightOnly && resume) throw Error('Preflight requires a new case');
  if (scoreOnly && !resume) throw Error('Score-only requires --resume');
  const integer = (value: string, min: number, max: number, name: string) => {
    const number = Number(value);
    if (!Number.isInteger(number) || number < min || number > max)
      throw Error(`${name} must be an integer in ${min}..${max}`);
    return number;
  };
  const caps = { ...referenceGameCaps };
  const capOverrides: Partial<typeof referenceGameCaps> = {};
  if (values.caps) {
    const override = JSON.parse(values.caps);
    if (!override || typeof override !== 'object' || Array.isArray(override)) throw Error('Invalid caps');
    for (const [key, value] of Object.entries(override)) {
      if (!Object.hasOwn(caps, key)) throw Error('Unknown request cap: ' + key);
      caps[key as ProviderKind] = capOverrides[key as ProviderKind] =
        integer(String(value), 0, 2000, key);
    }
  }
  return {
    engine: engine as ReferenceGameEngine, explicitEngine: !!values.engine,
    runtimeRoot: values['runtime-root'] && resolve(values['runtime-root']),
    runtimeSha256: values['runtime-sha256'],
    reference: resolve(values.reference || resolve(benchmarkRoot, 'examples/游戏录屏.mp4')),
    explicitReference: !!values.reference,
    output: values.output && resolve(values.output),
    resume: resume && resolve(resume),
    preflightOnly, scoreOnly, caps, capOverrides,
    maxMinutes: integer(values['max-minutes'] || '45', 1, 1440, 'max-minutes'),
    minScore: integer(values['min-score'] || '90', 0, 100, 'min-score'),
  };
}

/** Independent review and an authenticated host recovery remain in-flight.
 * Recovery waiting never authorizes a model call; the Agent scheduler owns it. */
export function referenceGoalIsSettled(
  goal: { status: string; currentRunId?: string } | undefined,
  recovery?: { status: string; holdKind?: string },
) {
  if (goal && !goal.currentRunId && (recovery?.status === 'held' || recovery?.holdKind))
    return true;
  if (
    goal?.status === 'interrupted' && !recovery?.holdKind &&
    ['waiting', 'claimed', 'active'].includes(recovery?.status || '')
  ) return false;
  return !!goal && !goal.currentRunId && !['active', 'reviewing'].includes(goal.status);
}
