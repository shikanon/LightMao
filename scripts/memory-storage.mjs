// Database maintenance only; MEMORY.md projections, worktrees and assets
// belong to the data directory and must accompany a whole-app backup.
import { DatabaseSync } from 'node:sqlite';
import { createHash } from 'node:crypto';
import { createReadStream, createWriteStream } from 'node:fs';
import { link, mkdtemp, rm, stat, chmod } from 'node:fs/promises';
import { dirname, join, resolve } from 'node:path';
import { pipeline } from 'node:stream/promises';
import { createGzip, createGunzip } from 'node:zlib';
const argv = process.argv.slice(2);
const mode = argv[0], arg = argv[1];
const isPackRestore = mode === 'pack' || mode === 'restore';
const destination = isPackRestore ? argv[2] : undefined;
const OWNER = mode?.startsWith('gc-') ? argv.slice(2).find((value) => value !== '--yes') : undefined;
const CONFIRM = argv.includes('--yes');
const MODES = ['stats', 'compact', 'pack', 'restore', 'dedupe-preview', 'dedupe-apply',
  'fts-status', 'fts-rebuild', 'gc-preview', 'gc-apply'];
if (
  !arg ||
  !MODES.includes(mode) ||
  (isPackRestore ? !destination : false)
)
  throw Error(
    'memory-storage stats|compact|dedupe-preview|dedupe-apply|fts-status DB  /  fts-rebuild DB [--reset]  /  gc-preview DB [owner]  /  gc-apply DB [owner] --yes  /  pack DB NEW.sqlite.gz  /  restore ARCHIVE NEW.sqlite',
  );
const src = resolve(arg),
  dest = destination && resolve(destination);
if (!(await stat(src)).isFile() || dest === src) throw Error('需要普通输入文件和独立的新输出路径');
const check = (db) => {
  if (db.prepare('PRAGMA quick_check').get()?.quick_check !== 'ok')
    throw Error('SQLite quick_check 失败');
  if (!db.prepare("SELECT name FROM sqlite_schema WHERE type='table' AND name='records'").get())
    throw Error('不属于 LightMao 记录库');
};
const metric = (db) => {
  const n = (p) => Number(Object.values(db.prepare('PRAGMA ' + p).get())[0]);
  return {
    bytes: n('page_size') * n('page_count'),
    freeBytes: n('page_size') * n('freelist_count'),
  };
};
const hash = async (path) => {
  const h = createHash('sha256');
  for await (const b of createReadStream(path)) h.update(b);
  return h.digest('hex');
};
if (mode.startsWith('dedupe-')) {
  const { compactMemoryMirrors } = await import('../apps/agent/compact-memory-mirrors.ts');
  const apply = mode === 'dedupe-apply',
    db = new DatabaseSync(src, { readOnly: !apply });
  try {
    check(db);
    console.log(JSON.stringify(compactMemoryMirrors(db, apply)));
  } finally {
    db.close();
  }
} else if (mode === 'fts-status' || mode === 'fts-rebuild') {
  const { archiveFtsStatus, rebuildArchiveFts } = await import('../apps/agent/archive-fts.ts');
  const db = new DatabaseSync(src);
  try {
    check(db);
    if (mode === 'fts-status') {
      console.log(JSON.stringify(archiveFtsStatus(db), null, 2));
    } else {
      const result = await rebuildArchiveFts(db, {
        reset: argv.includes('--reset'),
        onProgress: (p) => {
          if (p.indexed % 1000 === 0 || p.indexed === p.total)
            console.error(`fts rebuild ${p.indexed}/${p.total}`);
        },
      });
      console.log(JSON.stringify({ rebuilt: result, status: archiveFtsStatus(db) }, null, 2));
    }
  } finally {
    db.close();
  }
} else if (mode === 'gc-preview' || mode === 'gc-apply') {
  const {
    getRetentionConfig, planRetention, applyRetention, listRetentionConfigs, normalizeRetentionConfig,
  } = await import('../apps/agent/archive-retention.ts');
  const db = new DatabaseSync(src, { readOnly: mode === 'gc-preview' });
  try {
    check(db);
    const owners = OWNER ? [OWNER] : listRetentionConfigs(db).map((c) => c.owner);
    if (!owners.length)
      throw Error('没有保留策略；请通过应用内维护设置或显式传入 owner：gc-preview DB <owner>');
    const plans = owners.map((owner) => {
      const cfg = getRetentionConfig(db, owner);
      return planRetention(db, owner, cfg);
    });
    if (mode === 'gc-preview') {
      console.log(JSON.stringify(plans, null, 2));
    } else {
      if (!CONFIRM) throw Error('gc-apply 是破坏性操作；确认后追加 --yes');
      const reports = owners.map((owner) => {
        // Explicit CLI apply uses stored config, or safe defaults for that owner.
        const cfg = getRetentionConfig(db, owner);
        return applyRetention(db, owner, normalizeRetentionConfig(owner, cfg));
      });
      console.log(JSON.stringify(reports, null, 2));
    }
  } finally {
    db.close();
  }
} else if (mode === 'stats' || mode === 'compact') {
  const db = new DatabaseSync(src, { readOnly: mode === 'stats' });
  try {
    check(db);
    const before = metric(db);
    const categories = db
      .prepare(
        'SELECT kind,count(*) AS records,sum(length(CAST(data AS BLOB))) AS jsonBytes FROM records GROUP BY kind ORDER BY jsonBytes DESC LIMIT 15',
      )
      .all();
    if (mode === 'compact' && before.freeBytes) {
      db.exec('VACUUM');
      check(db);
    }
    console.log(JSON.stringify({ before, after: metric(db), categories }, null, 2));
  } finally {
    db.close();
  }
} else {
  const scratch = await mkdtemp(join(dirname(dest), '.lm-memory-'));
  try {
    const plain = join(scratch, 'snapshot'),
      packed = join(scratch, 'packed'),
      restored = join(scratch, 'restored');
    if (mode === 'pack') {
      const db = new DatabaseSync(src, { readOnly: true });
      try {
        check(db);
        db.prepare('VACUUM INTO ?').run(plain);
      } finally {
        db.close();
      }
      await pipeline(
        createReadStream(plain),
        createGzip(),
        createWriteStream(packed, { flags: 'wx', mode: 0o600 }),
      );
    }
    await pipeline(
      createReadStream(mode === 'pack' ? packed : src),
      createGunzip(),
      createWriteStream(restored, { flags: 'wx', mode: 0o600 }),
    );
    const db = new DatabaseSync(restored, { readOnly: true });
    try {
      check(db);
    } finally {
      db.close();
    }
    const sha256 = await hash(restored);
    if (mode === 'pack' && sha256 !== (await hash(plain))) throw Error('归档未能逐字恢复，未发布');
    const file = mode === 'pack' ? packed : restored;
    await chmod(file, 0o600);
    await link(file, dest); // Atomic no-clobber publication, same filesystem.
    console.log(
      JSON.stringify({
        destination: dest,
        sha256,
        bytes: (await stat(file)).size,
        restoredBytes: (await stat(restored)).size,
      }),
    );
  } finally {
    await rm(scratch, { recursive: true, force: true });
  }
}
