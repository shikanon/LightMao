import { z } from 'zod';
import type { Store } from '../../packages/shared/store.ts';
import type { AgentGoal, Run, Session } from '../../packages/shared/types.ts';
import type { GoalCheckpoint } from '../../packages/shared/long-horizon.ts';
import { goalDigest } from './long-horizon.ts';

const digest = z.string().regex(/^[a-f0-9]{64}$/);
const schema = z.object({
  id: digest,
  version: z.literal(1),
  purpose: z.literal('existing-child-during-preterminal-main-loop-review'),
  ownerId: z.string().min(1),
  goalId: z.string().min(1),
  projectId: z.string().min(1),
  sessionId: z.string().min(1),
  contractHash: digest,
  mainRunId: z.string().min(1),
  mainIdentitySha256: digest,
  checkpointId: z.string().min(1),
  checkpointSha256: digest,
  checkpointSequence: z.number().int().positive(),
  stoppedGoalRevision: z.number().int().positive(),
  at: z.iso.datetime({ offset: true }),
  grantsDelegation: z.literal(false),
  grantsAcceptance: z.literal(false),
  sha256: digest,
}).strict();
export type GoalLoopChildTransition = z.infer<typeof schema>;
export const goalLoopChildTransitionKind = 'goal-loop-child-transition';
const identity = (run: Run) => ({
  id: run.id, goalId: run.goalId, projectId: run.projectId,
  sessionId: run.sessionId, mode: run.mode, workMode: run.workMode,
  startedAt: run.startedAt, prompt: run.prompt,
});
const idFor = (goal: AgentGoal) => goalDigest({
  kind: goalLoopChildTransitionKind,
  goalId: goal.id, mainRunId: goal.currentRunId, checkpointId: goal.runtime?.checkpointId,
});
const validHash = (value: { sha256: string }) => {
  const { sha256, ...body } = value;
  return sha256 === goalDigest(body);
};

export function installGoalLoopChildTransitions(store: Store) {
  store.db.exec(`
    CREATE TRIGGER IF NOT EXISTS immutable_goal_loop_child_transition_update
      BEFORE UPDATE ON records WHEN OLD.kind='goal-loop-child-transition'
      BEGIN SELECT RAISE(ABORT,'immutable goal loop child transition'); END;
    CREATE TRIGGER IF NOT EXISTS immutable_goal_loop_child_transition_delete
      BEFORE DELETE ON records WHEN OLD.kind='goal-loop-child-transition'
      BEGIN SELECT RAISE(ABORT,'immutable goal loop child transition'); END;`);
}

/** Caller independently checks canonical contracts and loop-review eligibility.
 * This verifies the current running host boundary, including the exact runtime.
 * A blocked cache alone never suffices, nor does a terminal or unrelated Main. */
function currentBoundary(store: Store, owner: string, goal: AgentGoal, clock: number) {
  if (goal.status !== 'blocked' || !goal.currentRunId || !goal.runtime ||
      goal.runtime.action !== 'blocked' || !goal.contractHash)
    return;
  const session = store.get<Session>('session', goal.sessionId, owner),
    main = store.get<Run>('run', goal.currentRunId, owner),
    checkpoint = store.get<GoalCheckpoint>('goal-checkpoint', goal.runtime.checkpointId, owner);
  if (!session || session.id !== goal.sessionId || session.projectId !== goal.projectId ||
      session.status !== 'running' || session.activeRunId !== goal.currentRunId || session.archivedAt ||
      !main || main.id !== goal.currentRunId || main.status !== 'running' || main.endedAt || main.error ||
      main.goalId !== goal.id || main.projectId !== goal.projectId || main.sessionId !== goal.sessionId ||
      main.mode !== goal.provider || main.workMode !== 'goal' ||
      !checkpoint || !validHash(checkpoint) || checkpoint.id !== goal.runtime.checkpointId ||
      checkpoint.goalId !== goal.id || checkpoint.projectId !== goal.projectId ||
      checkpoint.sessionId !== goal.sessionId || checkpoint.runId !== main.id ||
      checkpoint.contractHash !== goal.contractHash || checkpoint.sequence !== goal.checkpointCount ||
      goalDigest(checkpoint.runtime) !== goalDigest(goal.runtime) ||
      !Number.isFinite(Date.parse(main.startedAt)) || !Number.isFinite(Date.parse(checkpoint.at)) ||
      Date.parse(checkpoint.at) < Date.parse(main.startedAt) || Date.parse(checkpoint.at) > clock ||
      store.db.prepare(`SELECT 1 FROM records WHERE kind='run' AND owner=? AND id<>?
        AND json_extract(data,'$.sessionId')=? AND json_extract(data,'$.status')='running' LIMIT 1`)
        .get(owner, main.id, goal.sessionId))
    return;
  return { main, checkpoint };
}

/** Runs only inside the checkpoint transaction, after saving its blocked Goal.
 * The receipt does not dispatch anything or alter the Main's loop guard. */
export function sealGoalLoopChildTransition(
  store: Store, owner: string, goal: AgentGoal, clock: number,
) {
  const boundary = currentBoundary(store, owner, goal, clock);
  if (!boundary) return;
  const body = {
    id: idFor(goal), version: 1 as const,
    purpose: 'existing-child-during-preterminal-main-loop-review' as const,
    ownerId: owner, goalId: goal.id, projectId: goal.projectId, sessionId: goal.sessionId,
    contractHash: goal.contractHash!, mainRunId: boundary.main.id,
    mainIdentitySha256: goalDigest(identity(boundary.main)),
    checkpointId: boundary.checkpoint.id, checkpointSha256: boundary.checkpoint.sha256,
    checkpointSequence: boundary.checkpoint.sequence, stoppedGoalRevision: goal.revision,
    at: boundary.checkpoint.at, grantsDelegation: false as const, grantsAcceptance: false as const,
  };
  return store.put(goalLoopChildTransitionKind, owner, { ...body, sha256: goalDigest(body) });
}

/** Caller supplies the freshly authenticated, canonical current Goal, never a
 * model's proof. Every read rechecks the host, receipt and immutable checkpoint. */
export function readGoalLoopChildTransition(
  store: Store, owner: string, goal: AgentGoal, clock: number,
): GoalLoopChildTransition | undefined {
  const boundary = currentBoundary(store, owner, goal, clock);
  if (!boundary) return;
  const parsed = schema.safeParse(store.get(goalLoopChildTransitionKind, idFor(goal), owner));
  if (!parsed.success) return;
  const receipt = parsed.data;
  if (!validHash(receipt) || receipt.id !== idFor(goal) || receipt.ownerId !== owner ||
      receipt.goalId !== goal.id || receipt.projectId !== goal.projectId ||
      receipt.sessionId !== goal.sessionId || receipt.contractHash !== goal.contractHash ||
      receipt.mainRunId !== boundary.main.id ||
      receipt.mainIdentitySha256 !== goalDigest(identity(boundary.main)) ||
      receipt.checkpointId !== boundary.checkpoint.id ||
      receipt.checkpointSha256 !== boundary.checkpoint.sha256 ||
      receipt.checkpointSequence !== boundary.checkpoint.sequence ||
      receipt.stoppedGoalRevision !== goal.revision || receipt.at !== boundary.checkpoint.at)
    return;
  return receipt;
}
