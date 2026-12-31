import { z } from 'zod';
import type { FastifyInstance, FastifyRequest } from 'fastify';
import type { Store } from '../../packages/shared/store.ts';
import type { Session } from '../../packages/shared/types.ts';
import { deleteArchivedSession } from './archive-retention.ts';
import { SessionWorkspace } from './session-workspace.ts';
import { projectPath } from './project-file-access.ts';

const version = z.number().int().positive().safe();
const request = z
  .object({
    action: z.enum([
      'rendered',
      'autoSave',
      'list',
      'read',
      'create',
      'edit',
      'replace',
      'append',
      'rename',
      'pin',
      'archive',
      'restore',
      'export',
      'review',
      'organize',
      'import',
      'merge',
      'cite',
    ]),
    id: z.string().optional(),
    path: z.string().optional(),
    text: z.string().optional(),
    oldText: z.string().optional(),
    version: version.optional(),
    fromVersion: version.optional(),
    sourceSessionId: z.string().optional(),
    scope: z.enum(['active', 'history', 'all', 'delivered']).optional(),
    cursor: z.string().optional(),
    query: z.string().optional(),
    offset: z.number().int().nonnegative().optional(),
    limit: version.optional(),
    value: z.boolean().optional(),
    operationId: z.string().min(1).optional(),
    sources: z
      .array(z.object({ id: z.string(), version, fixed: z.boolean().optional() }))
      .optional(),
    refs: z.array(z.string()).optional(),
    summary: z.string().optional(),
  })
  .strict();

export function workspaceRoutes(
  app: FastifyInstance,
  store: Store,
  dataDir: string,
  owner: (r: FastifyRequest) => string,
  session: (id: string, owner: string) => Session,
  writeRoot: (id: string, owner: string, root?: string) => Promise<string>,
) {
  app.post<{ Params: { id: string } }>('/local/sessions/:id/workspace', async (req, reply) => {
    reply.header('Cache-Control', 'no-store');
    const ownerId = owner(req),
      sessionId = req.params.id;
    const { projectId, archivedAt, worktree } = session(sessionId, ownerId);
    const files = new SessionWorkspace(store, dataDir, { ownerId, sessionId, projectId });
    const input = request.parse(req.body);
    if (archivedAt && !['list', 'read', 'review', 'export'].includes(input.action))
      return reply.code(409).send({ error: '会话已归档，请先恢复再修改。' });
    if (input.action !== 'export') return files.execute(input);
    if (!input.id || !input.version || !input.path)
      return reply.code(400).send({ error: '请指定要另存的版本与项目内相对路径。' });
    const ref = { id: input.id, version: input.version };
    files.get(ref);
    const root = await writeRoot(projectId, ownerId, worktree?.path);
    const destination = await projectPath(root, input.path, true);
    await writeRoot(projectId, ownerId, root);
    if (session(sessionId, ownerId).projectId !== projectId) throw Error('项目已变化，请重试。');
    try {
      return files.exportFile(ref, destination, input.path);
    } catch (e) {
      if ((e as NodeJS.ErrnoException).code === 'EEXIST')
        return reply.code(409).send({ error: '该文件已存在，请选择另一名称。' });
      throw e;
    }
  });
  app.delete<{ Params: { id: string } }>('/local/sessions/:id', async (req) =>
    deleteArchivedSession(
      store.db,
      owner(req),
      req.params.id,
      z
        .object({ archivedAt: z.string().min(1), revision: z.number().int().nonnegative() })
        .strict()
        .parse(req.body),
    ),
  );
}
