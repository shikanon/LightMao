import { AsyncLocalStorage } from 'node:async_hooks';
import { createHash } from 'node:crypto';
import { realpathSync } from 'node:fs';
import type { AgentTool } from '@earendil-works/pi-agent-core';
import type {
  FileMutationEffect, DirectoryMutationEffect, SourceMutationEffect, SourceMutationReceipt, SourceMutationScope,
} from '../../packages/shared/source-mutation.ts';
import { observedDirectoryPath } from './missing-directory-observation.ts';

export const sourceMutationDigest = (value: unknown) =>
  createHash('sha256').update(JSON.stringify(value)).digest('hex');
const operations = new Set([
  'write_file', 'edit_file', 'delete_file', 'import_asset', 'replace_visual_artifact', 'apply_changes', 'commit_text_changes', 'commit_game_asset_bundle',
  'install_frontend_engine', 'install_canvas_animation', 'install_canvas_tiles', 'install_three_media',
  'install_web_audio_runtime', 'prepare_event_audio',
]);
const sha = (v: unknown): v is string => typeof v === 'string' && /^[a-f0-9]{64}$/u.test(v);
const object = (v: unknown): v is Record<string, unknown> =>
  !!v && typeof v === 'object' && !Array.isArray(v);
const keys = (v: Record<string, unknown>, wanted: string[]) =>
  Object.keys(v).length === wanted.length && wanted.every(k => Object.hasOwn(v, k));
const token = (v: unknown): v is string =>
  typeof v === 'string' && v.length > 0 && v.length <= 256 && !/[\u0000-\u001f\u007f]/u.test(v);
function paths(value: unknown): value is string[] {
  return Array.isArray(value) && value.length > 0 && value.length <= 270 &&
    value.every(p => observedDirectoryPath(p) === p) && new Set(value).size === value.length;
}
function mutationEffect(value: unknown): SourceMutationEffect | undefined {
  if (!object(value) || !keys(value, ['protocol', 'operation', 'outcome', 'paths', 'argumentsSha256', 'resultSha256']) ||
      !['project-file-effects-v1', 'project-directory-effects-v1'].includes(String(value.protocol)) ||
      typeof value.operation !== 'string' ||
      !operations.has(value.operation) || !['completed', 'unknown'].includes(String(value.outcome)) ||
      !paths(value.paths) || !sha(value.argumentsSha256) ||
      (value.resultSha256 !== null && !sha(value.resultSha256)) ||
      value.outcome === 'completed' && value.resultSha256 === null) return;
  return value as unknown as SourceMutationEffect;
}
export function fileMutationEffect(value: unknown): FileMutationEffect | undefined {
  const effect = mutationEffect(value);
  return effect?.protocol === 'project-file-effects-v1' ? effect : undefined;
}
export function directoryMutationEffect(value: unknown): DirectoryMutationEffect | undefined {
  const effect = mutationEffect(value);
  return effect?.protocol === 'project-directory-effects-v1' ? effect : undefined;
}
export function sourceMutationReceipt(value: unknown): SourceMutationReceipt | undefined {
  if (!object(value) || !keys(value, ['protocol', 'ownerId', 'projectId', 'sessionId', 'runId',
    'toolCallId', 'toolName', 'toolArgumentsSha256', 'effects']) ||
      value.protocol !== 'project-source-mutation-v1' ||
      !['ownerId', 'projectId', 'sessionId', 'runId', 'toolCallId', 'toolName'].every(k => token(value[k])) ||
      !sha(value.toolArgumentsSha256) || !Array.isArray(value.effects) || !value.effects.length ||
      value.effects.length > 32 || !value.effects.every(mutationEffect)) return;
  return value as unknown as SourceMutationReceipt;
}

// Only the native file-worker starts this scope. Files are recorded after the
// real commit and directories after mkdir/rmdir, never inferred from a plan.
const workerObservation = new AsyncLocalStorage<{
  root: string; paths: Set<string>; directories: Set<string>;
}>();
export function startWorkerFileMutationObservation(root: string) {
  const observation = { root: realpathSync(root), paths: new Set<string>(), directories: new Set<string>() };
  workerObservation.enterWith(observation);
  return { files: () => [...observation.paths], directories: () => [...observation.directories] };
}
export function recordWorkerDirectoryMutation(root: string, rawPath: string) {
  const observation = workerObservation.getStore(), path = observedDirectoryPath(rawPath);
  if (!observation || !path) return;
  try {
    if (realpathSync(root) !== observation.root) return;
    // A deeper actual mkdir affects the same ancestor listings. Keep the
    // deepest paths, so 200-level parents and 270-file bundles stay bounded
    // without turning a directory into a file or covering unrelated siblings.
    if ([...observation.directories].some(p => p === path || p.startsWith(path + '/'))) return;
    for (const p of observation.directories) if (path.startsWith(p + '/')) observation.directories.delete(p);
    if (observation.directories.size < 270) observation.directories.add(path);
  } catch { /* Observation must not change a committed filesystem operation. */ }
}
export function recordWorkerFileMutation(root: string, rawPath: string) {
  const observation = workerObservation.getStore(), path = observedDirectoryPath(rawPath);
  if (!observation || !path || observation.paths.size >= 270) return;
  try { if (realpathSync(root) === observation.root) observation.paths.add(path); }
  catch { /* Observation must never change an already committed write result. */ }
}
export function workerDirectoryMutationEffect(operation: string, args: unknown, touched: string[], result: { ok: boolean }) {
  if (!operations.has(operation) || !touched.length) return;
  return directoryMutationEffect({
    protocol: 'project-directory-effects-v1', operation, outcome: result.ok ? 'completed' : 'unknown',
    paths: touched, argumentsSha256: sourceMutationDigest(args), resultSha256: sourceMutationDigest(result),
  });
}
export function workerFileMutationEffect(operation: string, args: unknown, touched: string[], result: { ok: boolean }) {
  if (!operations.has(operation) || !touched.length) return;
  return fileMutationEffect({
    protocol: 'project-file-effects-v1', operation, outcome: result.ok ? 'completed' : 'unknown',
    paths: touched, argumentsSha256: sourceMutationDigest(args), resultSha256: sourceMutationDigest(result),
  });
}

/** Only called after a writable native process was actually started and its
 * response became unavailable. These are uncertain dispatched targets, never
 * successful writes. Invalid/protected/oversized targets grant no coverage. */
export function dispatchedFileMutationTargets(operation: string, args: Record<string, unknown>) {
  if (!operations.has(operation)) return [];
  let candidates: unknown[];
  if (operation === 'apply_changes' || operation === 'commit_text_changes') candidates = Array.isArray(args.changes)
    ? args.changes.map(c => object(c) ? c.path : undefined) : [];
  else if (['commit_game_asset_bundle', 'install_frontend_engine'].includes(operation))
    candidates = Array.isArray(args.files) ? args.files.map(f =>
      object(f) && typeof args.outputDir === 'string' && typeof f.path === 'string'
        ? args.outputDir + '/' + f.path : undefined) : [];
  else if (['install_canvas_animation', 'install_canvas_tiles', 'install_three_media', 'install_web_audio_runtime', 'prepare_event_audio'].includes(operation)) {
    const filename = ({ install_canvas_animation: 'canvas-animation.mjs', install_canvas_tiles: 'canvas-tiles.mjs', install_three_media: 'three-atlas.mjs',
      install_web_audio_runtime: 'web-audio.mjs', prepare_event_audio: 'event.wav' } as Record<string, string>)[operation];
    candidates = [typeof args.outputDir === 'string' ? args.outputDir + '/' + filename : undefined];
  } else candidates = [args.path];
  if (!candidates.length || candidates.length > 270) return [];
  const canonical = candidates.map(observedDirectoryPath);
  if (canonical.some(p => !p) || new Set(canonical).size !== canonical.length) return [];
  return canonical as string[];
}

const thrownEffects = new WeakMap<object, SourceMutationEffect[]>();
export function retainThrownFileMutationEffects(error: unknown, effects: SourceMutationEffect[]) {
  if (error && typeof error === 'object' && effects.length) thrownEffects.set(error, effects);
}
export function captureSourceMutationTool(
  tool: AgentTool,
  executor: { captureFileMutations: <T>(root: string, work: () => Promise<T>) =>
    Promise<{ value: T; effects: SourceMutationEffect[] }> },
  root: string,
  scope: SourceMutationScope,
): AgentTool {
  return {
    ...tool,
    execute: async (id, args, signal, onUpdate) => {
      let captured: { value: Awaited<ReturnType<AgentTool['execute']>>; effects: SourceMutationEffect[] };
      try { captured = await executor.captureFileMutations(root,
        () => tool.execute(id, args, signal, onUpdate)); }
      catch (error) {
        const effects = error && typeof error === 'object' ? thrownEffects.get(error) : undefined;
        if (!effects?.length) throw error; // Preserve ordinary pre-effect failures and cancellation.
        thrownEffects.delete(error as object);
        captured = { effects, value: { content: [{ type: 'text', text:
          error instanceof Error ? error.message : '工具写入后的结果尚未确认' }],
        details: { failed: true, outcome: 'unknown' } } };
      }
      const { value, effects } = captured;
      // Native execution owns this reserved metadata. Plugin/model text cannot
      // fabricate it; successful result content and existing metadata survive.
      const { sourceMutation: _untrusted, ...details } = (value.details ?? {}) as Record<string, unknown>;
      const receipt = effects.length ? sourceMutationReceipt({
        protocol: 'project-source-mutation-v1', ...scope, toolCallId: id, toolName: tool.name,
        toolArgumentsSha256: sourceMutationDigest(args), effects,
      }) : undefined;
      return { ...value, details: { ...details, ...(receipt ? { sourceMutation: receipt } : {}) } };
    },
  };
}
