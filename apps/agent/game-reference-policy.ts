import type { AgentGoal } from '../../packages/shared/types.ts';
import { isGameAssetProductionTask } from '../../packages/shared/game-task-scope.ts';

/** Explicit visual fidelity may be requested without the word "remake".
 * A selected recording alone, or inspiration for an original asset, is not a
 * fidelity request. Only the canonical user goal and amendments are inputs. */
function explicitFootageFidelity(intent: string) {
  return (
    /(?<!不要|不用|无需|禁止|不必|不要求|不需要)(?:保留|保持|遵循)[^，。；\n]{0,24}(?:原片|原视频|原录屏|原画面|参考视频|参考录屏|参考画面|参考图)[^，。；\n]{0,32}(?:形态|外观|画面|动作|演出|轮廓|配色|身份)/u.test(intent) ||
    /(?:与|和|跟)[^，。；\n]{0,12}(?:原片|原视频|原录屏|原画面|参考视频|参考录屏|参考画面|参考图)[^，。；\n]{0,20}(?<!不|不是)(?:一致|相同|一样|匹配)/u.test(intent) ||
    /(?<!don't |do not |never )\b(?:match(?:ing)?|preserve|retain|reproduce)\b[^.;\n]{0,90}\b(?:original|reference|provided)\s+(?:footage|video|recording|appearance)\b/iu.test(intent)
  );
}

/** Faithful game/asset work keeps a real image reference; ordinary creation stays optional. */
export function gameReferenceRequired(
  goal: Pick<AgentGoal, 'objective' | 'userConstraints'> | undefined,
  referenceIds: ReadonlySet<string>,
) {
  if (!goal || !referenceIds.size) return false;
  const userConstraints = (goal.userConstraints || []).map((c) => c.text);
  const intent = [goal.objective, ...userConstraints].join('\n');
  return (
    (/游戏|game|godot/i.test(intent) ||
      isGameAssetProductionTask({ objective: goal.objective, userConstraints })) &&
    (/复刻|还原|重现|remake|recreate|replicat/i.test(intent) || explicitFootageFidelity(intent))
  );
}

/** Initial defaults only. A remake needs room for reference/source pagination,
 * implementation and verification before an independent review replaces its
 * working context. Existing supervision contracts retain their chosen interval. */
export function initialGoalReviewInterval(
  goal: Pick<AgentGoal, 'objective' | 'userConstraints'> | undefined,
  referenceIds: ReadonlySet<string>,
) {
  return gameReferenceRequired(goal, referenceIds) ? 12 : 4;
}
