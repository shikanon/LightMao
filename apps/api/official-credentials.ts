import { createCipheriv, createDecipheriv, randomBytes } from 'node:crypto';
import { closeSync, constants, fstatSync, openSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import type { FastifyInstance } from 'fastify';
import { z } from 'zod';
import type { Store } from '../../packages/shared/store.ts';
import {
  credentialLabels,
  type CredentialKind,
  type CredentialStatus,
} from '../../packages/shared/official-credentials.ts';

type RecordValue = { id: CredentialKind; revision: number; encrypted?: string; updatedAt: string };
const record = 'official-credential';
const kinds = Object.keys(credentialLabels) as CredentialKind[];
const keyName = 'official-credentials.key';

// Kept outside SQLite and the app bundle. A database backup alone cannot reveal credentials.
function loadKey(directory: string, existing: boolean) {
  const path = join(directory, keyName);
  if (!existing) {
    try {
      writeFileSync(path, randomBytes(32), { mode: 0o600, flag: 'wx' });
    } catch (e) {
      if ((e as NodeJS.ErrnoException).code !== 'EEXIST') throw e;
    }
  }
  const fd = openSync(path, constants.O_RDONLY | constants.O_NOFOLLOW);
  try {
    const stat = fstatSync(fd);
    if (
      !stat.isFile() ||
      stat.nlink !== 1 ||
      stat.size !== 32 ||
      (process.platform !== 'win32' && stat.mode & 0o077)
    )
      throw Error('官方服务密钥文件权限或内容无效');
    return readFileSync(fd);
  } finally {
    closeSync(fd);
  }
}

export function officialCredentials(
  app: FastifyInstance,
  store: Store,
  config: { dataDir: string; arkKey?: string; voiceKey?: string },
  actor: (req: object) => { id: string; role: string },
  audit: (owner: string, action: string, detail: string) => unknown,
) {
  const read = (kind: CredentialKind) => store.get<RecordValue>(record, kind, 'system');
  const key = loadKey(
    config.dataDir,
    store.list<RecordValue>(record, 'system').some((r) => !!r.encrypted),
  );
  // Only Ark capabilities may inherit the shared Ark credential.
  const fallback = { ark: config.arkKey, voice: config.voiceKey, bailian: undefined };
  const independent = (kind: CredentialKind): kind is keyof typeof fallback =>
    Object.hasOwn(fallback, kind);
  function value(kind: CredentialKind): string | undefined {
    const saved = read(kind);
    if (!saved?.encrypted) return independent(kind) ? fallback[kind] : value('ark');
    const b = Buffer.from(saved.encrypted, 'base64');
    const cipher = createDecipheriv('aes-256-gcm', key, b.subarray(0, 12));
    cipher.setAAD(Buffer.from(kind));
    cipher.setAuthTag(b.subarray(12, 28));
    return Buffer.concat([cipher.update(b.subarray(28)), cipher.final()]).toString('utf8');
  }
  // Fail closed on a mismatched key before accepting traffic after restore.
  for (const kind of kinds) if (read(kind)?.encrypted) value(kind);
  const statuses = () =>
    kinds.map((kind): CredentialStatus => {
      const saved = read(kind);
      return {
        kind,
        revision: saved?.revision ?? 0,
        updatedAt: saved?.updatedAt,
        source: saved?.encrypted
          ? 'website'
          : independent(kind)
            ? fallback[kind]
              ? 'environment'
              : 'none'
            : value('ark')
              ? 'ark'
              : 'none',
      };
    });
  function owner(req: object) {
    const user = actor(req);
    if (user.role !== 'admin')
      throw Object.assign(Error('需要超级管理员权限'), { statusCode: 403 });
    return user.id;
  }
  app.get('/api/admin/credentials', async (req) => {
    owner(req);
    return statuses();
  });
  app.put('/api/admin/credentials/:kind', { bodyLimit: 8192 }, async (req) => {
    const user = owner(req);
    const { kind } = z.object({ kind: z.enum(kinds) }).parse(req.params);
    const { revision, secret } = z
      .object({
        revision: z.number().int().nonnegative(),
        secret: z
          .string()
          .trim()
          .min(1)
          .max(4096)
          .regex(/^[!-~]+$/)
          .nullable(),
      })
      .strict()
      .parse(req.body);
    if (kind === 'bailian' && secret && !/^sk-[\w.-]{12,1024}$/.test(secret))
      throw Object.assign(Error('请输入完整的百炼北京地域 API Key'), { statusCode: 400 });
    if ((read(kind)?.revision ?? 0) !== revision)
      throw Object.assign(Error('密钥已经更新，请刷新后再试'), { statusCode: 409 });
    let encrypted: string | undefined;
    if (secret) {
      const iv = randomBytes(12),
        cipher = createCipheriv('aes-256-gcm', key, iv);
      cipher.setAAD(Buffer.from(kind));
      const bytes = Buffer.concat([cipher.update(secret, 'utf8'), cipher.final()]);
      encrypted = Buffer.concat([iv, cipher.getAuthTag(), bytes]).toString('base64');
    }
    store.db.exec('BEGIN IMMEDIATE');
    try {
      store.put<RecordValue>(record, 'system', {
        id: kind,
        revision: revision + 1,
        encrypted,
        updatedAt: new Date().toISOString(),
      });
      audit(user, secret ? 'credential.update' : 'credential.remove', credentialLabels[kind]);
      store.db.exec('COMMIT');
    } catch (e) {
      store.db.exec('ROLLBACK');
      throw e;
    }
    return statuses();
  });
  return value;
}
