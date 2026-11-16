import { z } from 'zod';
import type { GodotObservation } from '../../packages/shared/types.ts';
import type { DecisionObservation } from '../../packages/shared/system-one.ts';

export const godotPlaytestWaitFrames = 60;
export const godotPlaytestMaxCommands = 64;
export const godotPlaytestWaitTarget = 'godot-host:wait';

/** One bounded effect on one current observation. Never key+wait or arbitrary code. */
export const godotPlaytestCommand = z.union([
  z.object({ actionId: z.string().regex(/^[\w-]{1,60}$/) }).strict(),
  z.object({ waitFrames: z.literal(godotPlaytestWaitFrames) }).strict(),
  z.object({ quit: z.literal(true) }).strict(),
]);
export type GodotPlaytestCommand = z.infer<typeof godotPlaytestCommand>;

export function godotDecisionObservation(
  projectId: string,
  observed: GodotObservation,
): DecisionObservation {
  return {
    id: observed.id,
    url: 'godot://authorized-project/' + projectId,
    title: 'Godot 原生游戏场景',
    text: '真实引擎中的当前游戏状态；按键须来自当前观察。WAIT只推进60个固定引擎帧后重新观察，不发送按键，不代表完成。',
    gameState: observed.state,
    actions: [
      ...observed.actions.map((a): DecisionObservation['actions'][number] => ({
        id: 'godot:' + a.id,
        label: a.label + `（推进${a.frames}帧）`,
        operation: 'PRESS_KEY',
        key: a.key as DecisionObservation['actions'][number]['key'],
        holdMs: Math.min(500, Math.max(20, Math.round((a.frames * 1000) / 60))),
      })),
      ...(observed.waitFrames === godotPlaytestWaitFrames
        ? [{
            id: godotPlaytestWaitTarget,
            label: '不发送输入，推进60个固定引擎帧后重新观察',
            operation: 'WAIT' as const,
          }]
        : []),
    ],
  };
}
