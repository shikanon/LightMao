import { createHash } from 'node:crypto';
import { z } from 'zod';
import type { EngineJob, GodotObservation, GodotReplayCommand } from '../../packages/shared/types.ts';
import type { EngineSnapshot } from './engine-snapshot.ts';
import { godotPlaytestMaxCommands, godotPlaytestWaitFrames } from './godot-playtest-protocol.ts';

const digest = (v: unknown) => createHash('sha256').update(JSON.stringify(v)).digest('hex');
const reject = (message: string): never => { throw Error('原生输入配方不可用：' + message); };
const keys = ['UP', 'DOWN', 'LEFT', 'RIGHT', 'W', 'A', 'S', 'D', 'SPACE', 'ENTER', 'ESCAPE',
  'R', 'E', 'SHIFT', '0', '1', '2', '3', '4', '5', '6', '7', '8', '9'] as const;
const observationSchema = z.object({
  id: z.string().regex(/^\d{1,2}$/), state: z.record(z.string(), z.unknown()),
  engineFrame: z.number().int().min(0).max(3600),
  renderedFrame: z.number().int().min(0).max(3600).optional(),
  waitFrames: z.literal(godotPlaytestWaitFrames).optional(),
  actions: z.array(z.object({
    id: z.string().regex(/^[\w-]{1,60}$/), label: z.string().max(300),
    key: z.enum(keys), frames: z.number().int().min(1).max(120),
  }).strict()).max(24),
}).strict();
export interface GodotCommandRecord {
  id: string; jobId: string; observationId: string; actionId?: string; waitFrames?: 60;
  quit: boolean; state: string; at: string; observedAt?: string;
}
export interface GodotInputEvidence {
  engineJobId: string; sourceSha256: string; driverSha256: string;
  commandsSha256: string; observationsSha256: string;
  commands: GodotReplayCommand[]; observations: GodotObservation[];
}

/** Cross-check the actual native output with host receipts. A proposal or a
 * submitted command without a subsequent observation is never a recipe. */
export function verifiedGodotInputs(input: {
  job: EngineJob; snapshot: EngineSnapshot; driverSha256: string;
  commands: GodotCommandRecord[]; observationsBytes: Buffer;
}): GodotInputEvidence {
  const { job, snapshot, commands } = input;
  if (job.action !== 'playtest' || job.status !== 'completed' || job.stage !== 'finished' ||
    job.error || !job.endedAt || job.snapshot?.sha256 !== snapshot.sha256 ||
    digest(snapshot.files) !== snapshot.sha256 || snapshot.files.length !== job.snapshot.fileCount ||
    snapshot.totalBytes !== job.snapshot.totalBytes ||
    !job.phases.some(p => p.name === 'playtest') ||
    job.phases.some(p => p.code !== 0 || p.signal || p.errorCount))
    reject('引擎执行或源码清单不完整');
  const raw = z.array(observationSchema).min(2).max(godotPlaytestMaxCommands + 1)
    .parse(JSON.parse(input.observationsBytes.toString('utf8')));
  if (commands.length !== raw.length) reject('命令与观测数量不符');
  const result: GodotReplayCommand[] = [];
  let presses = 0, waits = 0;
  for (const [index, before] of raw.entries()) {
    if (before.id !== String(index) || before.state.driver_inputs !== presses ||
      before.state.driver_waits !== waits || before.state.driver_steps !== index ||
      new Set(before.actions.map(a => a.id)).size !== before.actions.length)
      reject('固定驱动观测次序或计数不符');
    const id = job.id + ':' + before.id, command = commands[index];
    if (command.id !== job.id + ':' + id || command.jobId !== job.id ||
      command.observationId !== id || !Number.isFinite(Date.parse(command.at)))
      reject('命令归属不符');
    if (index === raw.length - 1) {
      if (command.quit !== true || command.actionId !== undefined || command.waitFrames !== undefined ||
        command.state !== 'submitted') reject('缺少正常退出');
      continue;
    }
    if (command.quit || command.state !== 'completed' ||
      !Number.isFinite(Date.parse(command.observedAt || '')) ||
      Date.parse(command.observedAt!) < Date.parse(command.at))
      reject('输入没有完成回执');
    const after = raw[index + 1], common = {
      beforeObservationId: id, afterObservationId: job.id + ':' + after.id,
      beforeEngineFrame: before.engineFrame, afterEngineFrame: after.engineFrame,
    };
    if (command.waitFrames !== undefined) {
      if (command.actionId !== undefined || command.waitFrames !== godotPlaytestWaitFrames ||
        before.waitFrames !== godotPlaytestWaitFrames ||
        after.engineFrame - before.engineFrame !== godotPlaytestWaitFrames)
        reject('固定等待与实际帧不符');
      result.push({ ...common, operation: 'WAIT', waitFrames: godotPlaytestWaitFrames });
      waits++;
    } else {
      const action = before.actions.find(a => a.id === command.actionId);
      if (!action || after.engineFrame - before.engineFrame !== action.frames + 1)
        reject('按键或实际持续帧不符');
      result.push({ ...common, operation: 'PRESS_KEY', actionId: action!.id,
        key: action!.key, frames: action!.frames });
      presses++;
    }
  }
  if (!presses) reject('没有真实玩家输入');
  return {
    engineJobId: job.id, sourceSha256: snapshot.sha256, driverSha256: input.driverSha256,
    commandsSha256: digest(commands),
    observationsSha256: createHash('sha256').update(input.observationsBytes).digest('hex'),
    commands: result, observations: raw.map(o => ({ ...o, id: job.id + ':' + o.id })),
  };
}

/** A changed action definition is a regression, not permission to silently
 * inject a different physical key or run a different number of frames. */
export function godotReplayAction(command: GodotReplayCommand, observed: GodotObservation) {
  if (command.operation === 'WAIT') {
    if (observed.waitFrames !== command.waitFrames) reject('当前观察没有原固定等待');
    return;
  }
  const action = observed.actions.find(a => a.id === command.actionId &&
    a.key === command.key && a.frames === command.frames);
  if (!action) reject(`动作 ${command.actionId} 的ID、物理键或持续帧已变化`);
  return action;
}
