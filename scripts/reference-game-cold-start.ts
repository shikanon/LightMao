import { createHash } from 'node:crypto';
import { createReadStream } from 'node:fs';
import { lstat, readFile, readdir, realpath } from 'node:fs/promises';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import type { ReferenceMedia } from '../packages/shared/perception.ts';
import type { Project, Session } from '../packages/shared/types.ts';

const cloudBootstrap = new Set([
  'account-seed',
  'agent-model-selection',
  'audit',
  'auth-device',
  'auth-refresh',
  'auth-session',
  'config',
  'plugin',
  'plugin-upgrade',
  'seed',
  'server-runtime-lease',
  'skill',
  'skill-upgrade',
  'token',
  'user',
]);
const localBootstrap = new Set(['backend-credential', 'device-identity', 'runtime-lease']);
const caches = [
  'attachment-samples',
  'collaboration',
  'generation-cache',
  'objects',
  'playtests',
  'skill-bundles',
];

type Inputs = { projectId: string; sessionId: string; referenceId: string; sourceSha256: string };

function requireCold(condition: unknown, reason: string): asserts condition {
  if (!condition) throw Error('Reference game cold-start rejected: ' + reason);
}

export async function referenceGameFileHash(path: string) {
  const digest = createHash('sha256');
  for await (const bytes of createReadStream(path)) digest.update(bytes);
  return digest.digest('hex');
}

async function directoryEntries(path: string): Promise<string[]> {
  const info = await lstat(path).catch((error) => {
    if (error.code !== 'ENOENT') throw error;
  });
  if (!info) return [];
  requireCold(info.isDirectory(), 'expected a real directory at ' + path);
  return (await readdir(path)).sort();
}

function records(db: DatabaseSync, allowed: Set<string>, owner: string, scope: string) {
  const rows = db
    .prepare('SELECT kind, owner, COUNT(*) AS count FROM records GROUP BY kind, owner')
    .all() as { kind: string; owner: string; count: number }[];
  const counts: Record<string, number> = Object.create(null);
  for (const row of rows) {
    requireCold(allowed.has(row.kind), scope + ' contains ' + row.kind);
    requireCold(row.owner === 'system' || row.owner === owner, scope + ' contains another owner');
    counts[row.kind] = (counts[row.kind] || 0) + row.count;
  }
  return counts;
}

function get<T>(db: DatabaseSync, kind: string, id: string, owner: string): T {
  const row = db
    .prepare('SELECT data FROM records WHERE kind=? AND id=? AND owner=?')
    .get(kind, id, owner);
  requireCold(typeof row?.data === 'string', 'missing scoped ' + kind);
  return JSON.parse(row.data) as T;
}

async function requireEntries(path: string, expected: string[]) {
  const actual = await directoryEntries(path);
  requireCold(
    actual.length === expected.length && actual.every((name, i) => name === expected[i]),
    'unexpected contents at ' + path,
  );
}

/** Run before creating a project and again immediately before the first Goal.
 * Works with split service data directories and the same-directory native layout. */
export async function auditReferenceGameColdStart(options: {
  apiDataDir: string;
  localDataDir: string;
  owner: string;
  inputs?: Inputs;
}) {
  const { owner, inputs } = options;
  for (const id of [
    owner,
    ...(inputs ? [inputs.projectId, inputs.sessionId, inputs.referenceId] : []),
  ])
    requireCold(
      /^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/u.test(id),
      'invalid scope identifier',
    );
  const apiDir = await realpath(options.apiDataDir),
    localDir = await realpath(options.localDataDir);
  const cloud = new DatabaseSync(join(apiDir, 'server.sqlite'), { readOnly: true });
  try {
    const cloudRecordCounts = records(cloud, cloudBootstrap, owner, 'backend');
    requireCold(cloudRecordCounts.user === 1, 'expected a single fresh account');
    requireCold(
      cloud
        .prepare("SELECT 1 FROM records WHERE kind='user' AND id=? AND owner='system'")
        .get(owner),
      'the benchmark account does not match the backend',
    );
    const local = new DatabaseSync(join(localDir, 'local.sqlite'), { readOnly: true });
    try {
      const allowed = inputs
        ? new Set([...localBootstrap, 'project', 'session', 'reference-media'])
        : localBootstrap;
      const localRecordCounts = records(local, allowed, owner, 'local runtime');
      for (const root of new Set([apiDir, localDir]))
        for (const cache of caches) await requireEntries(join(root, cache), []);
      const workspace = join(localDir, 'workspaces'),
        references = join(localDir, 'reference-media');
      if (!inputs) {
        await requireEntries(workspace, []);
        await requireEntries(references, []);
        return {
          protocol: 'lightmao-reference-cold-start-v1',
          phase: 'before-project',
          at: new Date().toISOString(),
          cloudRecordCounts,
          localRecordCounts,
        } as const;
      }

      const { projectId, sessionId, referenceId, sourceSha256 } = inputs;
      requireCold(
        localRecordCounts.project === 1 &&
          localRecordCounts.session === 1 &&
          localRecordCounts['reference-media'] === 1,
        'expected one project, one session and one reference',
      );
      const project = get<Project>(local, 'project', projectId, owner);
      const session = get<Session>(local, 'session', sessionId, owner);
      requireCold(
        session.projectId === projectId &&
          session.status === 'idle' &&
          !session.activeRunId &&
          session.messages?.length === 0 &&
          session.transcript?.length === 0,
        'session already contains work or belongs to a different project',
      );
      const root = join(workspace, owner, projectId);
      await requireEntries(workspace, [owner]);
      await requireEntries(join(workspace, owner), [projectId]);
      await requireEntries(root, ['README.md']);
      requireCold(project.source === 'created' && project.root === root, 'project is not managed');
      const rootInfo = await lstat(root, { bigint: true });
      requireCold(
        project.rootIdentity?.dev === String(rootInfo.dev) &&
          project.rootIdentity.ino === String(rootInfo.ino),
        'project directory identity changed',
      );
      const readme = join(root, 'README.md'),
        info = await lstat(readme);
      requireCold(info.isFile() && info.nlink === 1, 'project initializer is not a regular file');
      const initialText = `# ${project.name}\n\n${project.description || '一个新的游戏项目。'}\n\n引擎：${project.engine}\n`;
      const bytes = await readFile(readme);
      requireCold(bytes.equals(Buffer.from(initialText)), 'project initializer was edited');

      const reference = get<ReferenceMedia>(local, 'reference-media', referenceId, owner);
      requireCold(
        reference.projectId === projectId &&
          reference.status === 'ready' &&
          (reference.width || 0) > 0 &&
          (reference.height || 0) > 0 &&
          reference.sha256 === sourceSha256 &&
          /^[a-f0-9]{64}$/u.test(sourceSha256),
        'reference is not the selected original video',
      );
      const ownerHash = createHash('sha256').update(owner).digest('hex');
      const folder = join(references, ownerHash, referenceId);
      await requireEntries(references, [ownerHash]);
      await requireEntries(join(references, ownerHash), [referenceId]);
      const samples = [
        ...reference.frames.map(({ id, bytes, sha256 }) => ({ path: id + '.jpg', bytes, sha256 })),
        ...reference.audios.map(({ id, bytes, sha256 }) => ({ path: id + '.wav', bytes, sha256 })),
      ];
      const inputsToVerify = [
        { path: 'original', bytes: reference.bytes, sha256: sourceSha256 },
        ...samples,
      ];
      await requireEntries(folder, ['preview.mp4', ...inputsToVerify.map((f) => f.path)].sort());
      const preview = await lstat(join(folder, 'preview.mp4'));
      requireCold(
        preview.isFile() && preview.nlink === 1 && preview.size > 0,
        'reference preview is not a regular file',
      );
      for (const sample of inputsToVerify) {
        const path = join(folder, sample.path);
        const file = await lstat(path);
        requireCold(
          file.isFile() && file.nlink === 1 && file.size > 0 && file.size === sample.bytes,
          'reference bytes have an unexpected file identity at ' + sample.path,
        );
        requireCold(
          (await referenceGameFileHash(path)) === sample.sha256,
          'reference bytes changed at ' + sample.path,
        );
      }
      return {
        protocol: 'lightmao-reference-cold-start-v1',
        phase: 'before-goal',
        at: new Date().toISOString(),
        cloudRecordCounts,
        localRecordCounts,
        projectId,
        sessionId,
        referenceId,
        sourceSha256,
        referenceSamples: samples,
        projectInitializer: [
          { path: 'README.md', sha256: createHash('sha256').update(bytes).digest('hex') },
        ],
        generationJobsAtStart: 0,
        generatedAssetIdsAtStart: [],
      } as const;
    } finally {
      local.close();
    }
  } finally {
    cloud.close();
  }
}
