import { dirname } from 'node:path';
import {
  listFiles,
  readProjectFile,
  maxPagedProjectTextBytes,
  defaultReadFilePageChars,
  writeProjectFile,
  deleteProjectFile,
  importProjectAsset,
  editProjectFile,
  editProjectFileBatch,
  projectFileDigest,
  searchProject,
  inspectModuleLinks,
  inspectGodotIntegration,
} from './sandbox.ts';
import type { ProjectSearchCursor } from './project-search.ts';
import { snapshotSkillDirectory } from './skill-snapshot.ts';
import { snapshotEngineProject } from './engine-snapshot.ts';
import { createHash } from 'node:crypto';
import { applyFileChanges, readTextBases, type FileChange } from './shared-file-changes.ts';
import { snapshotMediaFile } from './media-file-snapshot.ts';
import { commitGameAssetBundle, verifyGameAssetReplacement, type AssetBundleFile } from './game-asset-bundle.ts';
import { installCanvasAnimation } from './game-animation-runtime.ts';
import { installCanvasTiles } from './game-canvas-tiles-runtime.ts';
import { installThreeMedia } from './game-three-media-runtime.ts';
import { prepareEventAudio } from './game-event-audio.ts';
import { installWebAudioRuntime } from './game-web-audio-runtime.ts';
import { installFrontendEngine } from './frontend-engine-runtime.ts';
import { detectProjectEngine } from './project-engine-detection.ts';
import type { PackagedModuleSurface } from './frontend-module-surface.ts';
import { checkTable } from './table-check.ts';
import { fitSourcePage, jsonSourcePage } from './json-source-selection.ts';
import { missingDirectoryObservation, PROJECT_DIRECTORY_MISSING } from './missing-directory-observation.ts';
import { startWorkerFileMutationObservation, workerFileMutationEffect, workerDirectoryMutationEffect } from './source-mutation.ts';
import { readContractSourcePacket } from './game-contract-source-packet.ts';

async function main() {
  const chunks: Buffer[] = [];
  for await (const chunk of process.stdin) chunks.push(Buffer.from(chunk));
  let requestedOperation: string | undefined, requestedPath: unknown;
  let requestedArguments: unknown, mutationPaths: ReturnType<typeof startWorkerFileMutationObservation> | undefined;
  try {
    const { root, operation, args, writable, expectedVersion } = JSON.parse(Buffer.concat(chunks).toString('utf8')) as {
      root: string;
      writable?: boolean;
      expectedVersion?: string | null;
      operation: string;
      args: {
        path?: string;
        sourcePaths?: string[];
        sourceObservationFocus?: {line:number;column:number};
        content?: string;
        base64?: string;
        sha256?: string;
        mime?: string;
        offset?: number;
        limit?: number;
        line?: number;
        check?: unknown;
        jsonPointer?: string;
        valueOffset?: number;
        oldText?: string;
        newText?: string;
        edits?: unknown;
        expectedSha256?: string;
        expectedSourceSha256?: string;
        createOnly?: boolean;
        paths?: string[];
        changes?: FileChange[];
        outputDir?: string;
        kind?: unknown;
        engine?: unknown;
        usage?: unknown;
        files?: AssetBundleFile[];
        query?: string;
        glob?: string;
        cursor?: ProjectSearchCursor;
        packagedSurfaces?: PackagedModuleSurface[];
      };
    };
    if (process.platform === 'win32') {
      const permissions = process.permission;
      if (!permissions?.has('fs.read', root) || permissions.has('fs.read', dirname(root)) ||
          permissions.has('fs.write', root) !== (writable === true) || permissions.has('fs.write', dirname(root)) ||
          permissions.has('child') || permissions.has('worker') || permissions.has('addons'))
        throw Error('项目文件权限自检失败');
    }
    if (expectedVersion !== undefined &&
        ((expectedVersion === null && operation !== 'write_file') ||
         (expectedVersion !== null && !/^[a-f0-9]{64}$/.test(expectedVersion)) ||
         (args.expectedSha256 !== undefined && args.expectedSha256 !== expectedVersion)))
      throw Error('文件版本校验不一致，未写入');
    requestedOperation = operation;
    requestedPath = args.path;
    requestedArguments = args;
    mutationPaths = startWorkerFileMutationObservation(root);
    let value: unknown;
    if (operation === 'install_frontend_engine')
      value = await installFrontendEngine(root, { engine: args.engine, outputDir: args.outputDir }, args.files!);
    else if (operation === 'commit_game_asset_bundle')
      value = await commitGameAssetBundle(root, args.outputDir!, args.files!);
    else if (operation === 'verify_game_asset_replacement')
      value = await verifyGameAssetReplacement(root, args.path!, { kind: args.kind, usage: args.usage }, args.expectedSha256);
    else if (operation === 'install_canvas_animation') value = await installCanvasAnimation(root, args);
    else if (operation === 'install_canvas_tiles') value = await installCanvasTiles(root, args);
    else if (operation === 'install_three_media') value = await installThreeMedia(root, args);
    else if (operation === 'prepare_event_audio') value = await prepareEventAudio(root, args);
    else if (operation === 'install_web_audio_runtime') value = await installWebAudioRuntime(root, args);
    else if (operation === 'snapshot_media_file') value = await snapshotMediaFile(root, args.path!);
    else if (operation === 'read_text_bases') value = await readTextBases(root, args.paths!);
    else if (operation === 'commit_text_changes') value = await applyFileChanges(root, args.changes!, true);
    else if (operation === 'apply_changes') value = await applyFileChanges(root, args.changes!);
    else if (operation === 'snapshot_skill') value = await snapshotSkillDirectory(root);
    else if (operation === 'snapshot_project') value = await snapshotEngineProject(root, true, true, args.sourcePaths);
    else if (operation === 'fingerprint_project')
      value = await snapshotEngineProject(root, false, false, args.sourcePaths);
    else if (operation === 'read_contract_source_packet')
      value = await readContractSourcePacket(root, args.expectedSourceSha256, args.sourcePaths);
    else if (operation === 'snapshot_web') value = await snapshotEngineProject(root, false, true, args.sourcePaths);
    else if (operation === 'list_files') value = await listFiles(root, args.path || '.');
    else if (operation === 'search_project') value = await searchProject(root, args);
    else if (operation === 'inspect_module_links')
      value = await inspectModuleLinks(root, { path: args.path,
        ...(args.sourceObservationFocus===undefined?{}:{sourceObservationFocus:args.sourceObservationFocus}) },
      undefined, args.packagedSurfaces);
    else if (operation === 'inspect_godot_integration') {
      const { sourcePaths, ...input } = args;
      value = await inspectGodotIntegration(root, input, undefined, sourcePaths);
    }
    else if (operation === 'read_file_json') {
      const text = await readProjectFile(root, args.path!, undefined, maxPagedProjectTextBytes);
      value = jsonSourcePage(text, args);
    }
    else if (operation === 'read_file') value = await readProjectFile(root, args.path!);
    else if (operation === 'hash_file') value = await projectFileDigest(root, args.path!);
    else if (operation === 'read_file_page') {
      const text = await readProjectFile(root, args.path!, undefined, maxPagedProjectTextBytes);
      if (
        args.line !== undefined &&
        (!Number.isInteger(args.line) || args.line < 1 || args.offset !== undefined)
      )
        throw Error('行号无效或与偏移同时提供');
      const lineOffset =
        args.line === undefined
          ? 0
          : text
              .split('\n')
              .slice(0, args.line - 1)
              .reduce((n, line) => n + line.length + 1, 0);
      const offset = args.offset ?? lineOffset,
        // Continuations and the first page must use the same stride. Table
        // checks still reserve room for the computed report.
        limit = args.limit ?? (args.check === undefined ? defaultReadFilePageChars : 2400);
      if (
        !Number.isInteger(offset) ||
        offset < 0 ||
        offset > text.length ||
        !Number.isInteger(limit) ||
        limit < 1 ||
        limit > defaultReadFilePageChars
      )
        throw Error('文件分页范围无效');
      const sha256 = createHash('sha256').update(text).digest('hex');
      const check = args.check !== undefined ? checkTable(args.path!, text, args.check) : undefined;
      value = fitSourcePage(text, offset, Math.min(text.length, offset + limit), end => ({
        path: args.path,
        offset,
        totalChars: text.length,
        nextOffset: end < text.length ? end : null,
        sha256,
        text: text.slice(offset, end),
        ...(check && { check }),
      }));
    } else if (operation === 'write_file')
      value = await writeProjectFile(
        root,
        args.path!,
        args.content!,
        undefined,
        args.createOnly === true || expectedVersion === null ? null : expectedVersion ?? args.expectedSha256,
      );
    else if (operation === 'edit_file')
      value = args.edits !== undefined ? await editProjectFileBatch(root, args) : await editProjectFile(
        root,
        args.path!,
        args.oldText!,
        args.newText!,
        expectedVersion ?? args.expectedSha256,
      );
    else if (operation === 'delete_file')
      value = await deleteProjectFile(root, args.path!, undefined, expectedVersion ?? args.expectedSha256);
    else if (operation === 'import_asset')
      value = await importProjectAsset(
        root,
        args as { path: string; base64: string; sha256: string; mime: string },
      );
    else if (operation === 'replace_visual_artifact') {
      if (!args.expectedSha256) throw Error('作品替换缺少原始文件哈希');
      value = await importProjectAsset(
        root,
        args as { path: string; base64: string; sha256: string; mime: string },
        undefined,
        args.expectedSha256,
        true,
      );
    }
    else if (operation === 'replace_slot_asset') {
      if (!args.expectedSha256) throw Error('槽位替换缺少原始文件哈希');
      value = await importProjectAsset(
        root,
        args as { path: string; base64: string; sha256: string; mime: string },
        undefined,
        args.expectedSha256,
      );
    }
    else if (operation === 'inspect_project') {
      const files = await listFiles(root);
      value = {
        engine: await detectProjectEngine(root,
          files.filter(file => file.type === 'file').map(file => file.name),
          files.filter(file => file.type === 'directory').map(file => file.name)),
        files,
        verification: '静态目录检查，未执行引擎',
      };
    } else if (operation === 'asset_inventory') {
      const files = await listFiles(root);
      value = {
        files: files.some((f) => f.name === 'assets' && f.type === 'directory')
          ? await listFiles(root, 'assets')
          : [],
        summary: '仅列举文件名，不推断授权状态',
      };
    } else throw new Error('未知文件工具');
    const result = { ok: true, value };
    const sourceMutation = workerFileMutationEffect(operation, args, mutationPaths.files(), result);
    const directoryMutation = workerDirectoryMutationEffect(operation, args, mutationPaths.directories(), result);
    process.stdout.write(JSON.stringify({ ...result, ...(sourceMutation ? { sourceMutation } : {}),
      ...(directoryMutation ? { directoryMutation } : {}) }));
  } catch (error) {
    const e = error as Error & { code?: string; statusCode?: number; directoryObservation?: unknown };
    const observation = requestedOperation === 'list_files' && e.code === PROJECT_DIRECTORY_MISSING
      ? missingDirectoryObservation(e.directoryObservation, requestedPath) : undefined;
    const result = { ok: false, error: e.message, code: e.code, statusCode: e.statusCode,
      ...(observation ? { directoryObservation: observation } : {}) };
    const sourceMutation = workerFileMutationEffect(
      requestedOperation ?? '', requestedArguments, mutationPaths?.files() ?? [], result);
    const directoryMutation = workerDirectoryMutationEffect(
      requestedOperation ?? '', requestedArguments, mutationPaths?.directories() ?? [], result);
    process.stdout.write(JSON.stringify({ ...result, ...(sourceMutation ? { sourceMutation } : {}),
      ...(directoryMutation ? { directoryMutation } : {}) }));
  }
}
void main();
