import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, readFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createApi } from '../apps/api/server.ts';
import { musicTools, musicIntent } from '../apps/agent/music-tools.ts';
import { fileToolBlocked } from '../apps/agent/file-policy.ts';
import { importProjectAsset, projectFileDigest } from '../apps/agent/sandbox.ts';
import {
  searchMusic,
  musicPath,
  verifiedMusicFile,
  type MusicTrack,
  type MusicCatalog,
} from '../packages/shared/music.ts';
import seed from '../apps/api/music/catalog.json' with { type: 'json' };

test('music ranks titles, versions, artist and scene, and keeps unavailable tracks distinct', async () => {
  const items = seed as MusicTrack[];
  const find = (q: string) => searchMusic(items, q);
  assert(items.every((t) => t.artist && t.description.length >= 20 && t.tags.length && t.usage));
  assert.equal(new Set(items.map((t) => t.sha256)).size, items.length);
  assert.equal(find('古风送别的纯音乐')[0].id, 'mist');
  assert.equal(find('做菜美食纪录片，想要轻快的吉他，留点空间给旁白')[0].id, 'morning');
  assert.equal(find('城市夜景快剪')[0].id, 'neon');
  assert.equal(find('学生毕业典礼合唱')[0].title, '步青云');
  assert.equal(find('周华健的《天下有情人》')[0].artist, '周华健、齐豫');
  assert.equal(find('阿拉斯加海湾 钢琴')[0].artist, '昼夜');
  assert.equal(find('阿拉斯加海湾 人声')[0].artist, '菲道尔');
  assert.equal(find('天下有情人').length, 2);
  assert(find('纯音乐').every((t) => t.vocal === '器乐'));
  assert.equal(find('夜、萤火虫和你')[0].available, false);
  assert.equal(find('深海科幻恐怖工业金属').length, 0);
  assert(musicIntent('给这个镜头找一段快门音效'));
  assert.equal(find('雨声音效')[0].id, 'rain');
  for (const [query, kind] of [
    ['BGM', 'bgm'],
    ['音乐', 'music'],
    ['音效', 'sfx'],
  ]) {
    const matches = find(query);
    assert(matches.some((t) => t.available));
    assert(matches.every((t) => t.soundKind === kind));
  }
  assert(!musicIntent('请整理历史月报'));
  assert(musicIntent('给这段 MV 找首配乐'));
  assert(fileToolBlocked('read-only', 'import_music'));
  assert(!fileToolBlocked('read-only', 'search_music'));
  for (const item of items.filter((t) => t.available)) {
    const audio = new Blob([
      new Uint8Array(
        await readFile(new URL('../apps/api/music/' + item.id + '.mp3', import.meta.url)),
      ),
    ]);
    assert(await verifiedMusicFile(audio, item));
    assert(!(await verifiedMusicFile(audio, { ...item, sha256: '0'.repeat(64) })));
  }
});

test('official library gates downloads, checks file integrity, imports idempotently, and routes misses to Music Search', async (t) => {
  const dir = await mkdtemp(join(tmpdir(), 'lm-music-'));
  const service = await createApi({ demo: true, dataDir: dir });
  t.after(async () => {
    await service.app.close();
    await rm(dir, { recursive: true, force: true });
  });
  const base = await service.app.listen({ host: '127.0.0.1', port: 0 });
  const call = async (url: string, token = '', body?: object, status = 200) => {
    const headers: Record<string, string> = token ? { authorization: 'Bearer ' + token } : {};
    if (body && !(body instanceof FormData)) headers['content-type'] = 'application/json';
    const r = await fetch(base + url, {
      method: body ? 'POST' : 'GET',
      headers,
      body: body instanceof FormData ? body : JSON.stringify(body),
    });
    assert.equal(r.status, status, url + ' ' + r.status);
    return r.json() as Promise<any>;
  };
  const admin = (await call('/api/auth/demo', '', {})).token;
  const user = (
    await call('/api/auth/register', '', {
      name: 'Listener',
      email: 'lm-music@example.test',
      password: 'local-music-fixture-password',
    })
  ).token;
  const edit = '/api/admin/official-music';
  await call(edit, user, undefined, 403);
  await call(edit + '/upload', user, {}, 403);
  await call(musicPath, '', undefined, 401);
  const catalog: MusicCatalog = await call(musicPath, user);
  assert(!JSON.stringify(catalog).includes('evidence'));
  assert.deepEqual(await call(musicPath + '?since=' + catalog.revision, user), {
    revision: catalog.revision,
  });
  const ref = catalog.items.find((t) => !t.available)!;
  await call(musicPath + '/' + ref.id + '/audio', user, undefined, 404);
  await call(musicPath + '/' + ref.id + '/save', user, {}, 404);
  const item = catalog.items.find((t) => t.available)!;
  const saved = await call(musicPath + '/' + item.id + '/save', user, {});
  assert.equal(saved.sha256, item.sha256);
  assert.equal(saved.soundKind, 'bgm');
  const copies = await Promise.all(
    Array.from({ length: 3 }, () => call(musicPath + '/rain/save', user, {})),
  );
  assert.equal(new Set(copies.map((c) => c.id)).size, 1);
  assert.equal(copies[0].soundKind, 'sfx');
  const deleted = await fetch(base + '/api/assets/' + copies[0].id, {
    method: 'DELETE',
    headers: { Authorization: 'Bearer ' + user },
  });
  assert.equal(deleted.status, 200);
  assert.equal((await call(musicPath + '/rain/save', user, {})).id, copies[0].id);
  assert.equal((await call(musicPath + '/' + item.id + '/save', user, {})).id, saved.id);
  const input = {
    catalog: async () => catalog,
    token: user,
    apiUrl: base,
    root: dir,
    skillId: 'selected-search',
    executor: {
      file: async <T>(
        root: string,
        writable: boolean,
        operation: string,
        args: Record<string, unknown>,
        _signal?: AbortSignal,
        beforeWrite?: () => Promise<void | string | null>,
      ) => {
        if (operation === 'hash_file') {
          assert(!writable);
          return (await projectFileDigest(root, String(args.path))) as T;
        }
        assert(beforeWrite);
        await beforeWrite();
        assert(writable);
        assert.equal(operation, 'import_asset');
        return (await importProjectAsset(
          root,
          args as Parameters<typeof importProjectAsset>[1],
        )) as T;
      },
    },
  };
  assert.equal(musicTools(input).length, 1);
  const [search, save] = musicTools({ ...input, authorizeWrite: async () => {} });
  const fx = await search.execute('test', { query: '快门', soundKind: 'sfx' });
  const match = JSON.parse((fx.content[0] as { text: string }).text);
  assert.equal(match.items[0].id, 'shutter');
  assert.match(match.items[0].description, /拍照/);
  assert(match.items.every((i: MusicTrack) => i.soundKind === 'sfx'));
  const misses = await search.execute('test', { query: '深海科幻恐怖工业金属' });
  const result = JSON.parse((misses.content[0] as { text: string }).text);
  assert.equal(result.total, 0);
  assert.equal(result.fallback.skillId, 'selected-search');
  const args = { id: item.id, path: 'bed.mp3', sha256: item.sha256 };
  const revoked = musicTools({
    ...input,
    authorizeWrite: async () => {
      throw Error('写入权限已撤销');
    },
  })[1];
  const denied = await revoked.execute('test', args);
  assert.match((denied.content[0] as { text: string }).text, /写入权限已撤销/);
  await assert.rejects(readFile(join(dir, args.path)), { code: 'ENOENT' });
  const importTrack = async (data: typeof args) =>
    (await save.execute('test', data)).details as { failed?: boolean };
  assert((await importTrack({ ...args, sha256: '0'.repeat(64) })).failed);
  assert((await importTrack({ ...args, path: '../escape.mp3' })).failed);
  assert((await importTrack({ ...args, path: 'wrong.wav' })).failed);
  assert((await importTrack({ ...args, id: ref.id, sha256: ref.sha256 })).failed);
  const effect = match.items[0];
  assert(
    !(await importTrack({ id: effect.id, path: 'shutter.mp3', sha256: effect.sha256 })).failed,
  );
  assert(
    await verifiedMusicFile(
      new Blob([new Uint8Array(await readFile(join(dir, 'shutter.mp3')))]),
      effect,
    ),
  );
  assert(!(await importTrack(args)).failed);
  assert(!(await importTrack(args)).failed);
  const receipt = await save.execute('test', args);
  const verified = JSON.parse((receipt.content[0] as { text: string }).text);
  assert.equal(verified.disk.sha256, args.sha256);
  assert.equal(verified.disk.bytes, item.size);
  const stale = musicTools({
    ...input,
    authorizeWrite: async () => {},
    executor: {
      file: async <T>(_root: string, _writable: boolean, operation: string) =>
        ({
          path: args.path,
          bytes: item.size,
          sha256: operation === 'hash_file' ? '0'.repeat(64) : args.sha256,
        }) as T,
    },
  })[1];
  const mismatch = await stale.execute('test', args);
  assert.match((mismatch.content[0] as { text: string }).text, /目标文件已变化/);
  const second = catalog.items.filter((t) => t.available)[1];
  assert((await importTrack({ ...args, id: second.id, sha256: second.sha256 })).failed);
  assert(
    await verifiedMusicFile(new Blob([new Uint8Array(await readFile(join(dir, args.path)))]), item),
  );
  const rev = catalog.revision;
  const hidden = await call(edit, admin, { id: item.id, action: 'withdraw', revision: rev });
  await call(musicPath + '/' + item.id + '/audio', user, undefined, 404);
  assert((await importTrack(args)).failed);
  await call(edit, admin, { id: item.id, action: 'publish', revision: rev }, 409);
  const form = (confirmed: boolean, bad = false) => {
    const f = new FormData();
    f.append(
      'metadata',
      JSON.stringify({
        revision: hidden.revision,
        title: '灯下',
        artist: '测试',
        version: '样带',
        vocal: '器乐',
        description: '适合夜晚慢镜头，安静克制且律动舒缓。',
        tags: ['夜晚'],
        usage: '本机测试',
        evidence: '音频测试样本',
        confirmed,
      }),
    );
    const wav = Buffer.alloc(16044);
    wav.write('RIFF');
    wav.writeUInt32LE(wav.length - 8, 4);
    wav.write('WAVEfmt ', 8);
    wav.writeUInt32LE(16, 16);
    wav.writeUInt16LE(1, 20);
    wav.writeUInt16LE(1, 22);
    wav.writeUInt32LE(8000, 24);
    wav.writeUInt32LE(16000, 28);
    wav.writeUInt16LE(2, 32);
    wav.writeUInt16LE(16, 34);
    wav.write('data', 36);
    wav.writeUInt32LE(16000, 40);
    f.append('file', new Blob([new Uint8Array(bad ? Buffer.from('invalid') : wav)]), 'test.wav');
    return f;
  };
  await call(edit + '/upload', admin, form(false), 400);
  await call(edit + '/upload', admin, form(true, true), 400);
  const draft = await call(edit + '/upload', admin, form(true));
  const track = draft.items[0];
  assert(!track.published && track.seconds === 1);
  await call(musicPath + '/' + track.id + '/audio', user, undefined, 404);
  const published = await call(edit, admin, {
    id: track.id,
    revision: draft.revision,
    action: 'publish',
  });
  assert.equal((await call(musicPath, user)).items[0].id, track.id);
  await call(edit, admin, { id: track.id, revision: published.revision, action: 'remove' }, 409);
  const withdrawn = await call(edit, admin, {
    id: track.id,
    revision: published.revision,
    action: 'withdraw',
  });
  const removed = await call(edit, admin, {
    id: track.id,
    revision: withdrawn.revision,
    action: 'remove',
  });
  assert(!removed.items.some((i: MusicTrack) => i.id === track.id));
});

test('upgrading the sounds catalog preserves withdrawals, drafts and personal classifications', async (t) => {
  const dataDir = await mkdtemp(join(tmpdir(), 'lm-sounds-upgrade-'));
  let api = await createApi({ dataDir });
  t.after(async () => {
    await api.app.close();
    await rm(dataDir, { recursive: true, force: true });
  });
  const get = () =>
    api.store.get<MusicCatalog<MusicTrack & { published: boolean }>>(
      'publication',
      'music',
      'system',
    )!;
  const [a, b] = get().items;
  const old = [
    { ...a, soundKind: undefined, published: false },
    { ...b, soundKind: undefined },
    { ...a, id: 'draft', published: false, preset: false, sha256: 'f'.repeat(64) },
  ];
  api.store.put('publication', 'system', { id: 'music', revision: 10, items: old });
  api.store.put('asset', 'alice', { id: 'copy', sha256: a.sha256 });
  api.store.put('asset', 'bob', { id: 'custom', sha256: b.sha256, soundKind: 'music' });
  await api.app.close();
  api = await createApi({ dataDir });
  assert.equal(get().revision, 11);
  assert.equal(get().items.find((t) => t.id === a.id)?.published, false);
  assert.equal(get().items.find((t) => t.id === 'draft')?.published, false);
  assert(get().items.some((t) => t.soundKind === 'sfx' && t.published));
  assert.equal(api.store.get<MusicTrack>('asset', 'copy', 'alice')?.soundKind, 'bgm');
  assert.equal(api.store.get<MusicTrack>('asset', 'custom', 'bob')?.soundKind, 'music');
  await api.app.close();
  api = await createApi({ dataDir });
  assert.equal(get().revision, 11);
});
