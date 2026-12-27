import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import {
  mkdir,
  mkdtemp,
  readFile,
  readdir,
  realpath,
  rm,
  utimes,
  writeFile,
} from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test, { type TestContext } from 'node:test';
import { promisify } from 'node:util';
import sharp from 'sharp';
import { readArchivedDirectImage } from '../apps/agent/direct-image-read.ts';
import { Store } from '../packages/shared/store.ts';
import { ToolContextArchive } from '../apps/agent/tool-context.ts';
import { IsolatedExecutor } from '../apps/agent/isolation.ts';
import { detectFfmpeg } from '../apps/agent/media-runtime.ts';
import { probeVideoMaterial } from '../apps/agent/video-material-clips.ts';
import { videoResponse } from '../apps/agent/video-material-http.ts';
import { pruneVideoMaterialCache, videoDigest } from '../apps/agent/video-material-library.ts';
import {
  pageVideoLeads,
  publicVideoUrl,
  resolveVideoPage,
  videoProvenanceUrl,
} from '../apps/agent/video-material-page.ts';
import { createVideoMaterialTools } from '../apps/agent/video-material-tools.ts';

const search = 'search_video_materials';
const prepare = 'prepare_video_source';
const inspect = 'inspect_video_material';
const exportClip = 'export_video_clip';
const pageUrl = 'https://studio.example/demo?v=123&token=private#intro';
const mediaUrl = 'https://cdn.example/footage.mp4?signature=private';

test('Article discovery resolves relative and serialized URLs in order without downloading scripts, playlists or duplicate files', async () => {
  const rows = pageVideoLeads(
    String.raw`
    <title>Demo</title>
    <meta property="og:title" content="Demo &amp; results">
    <meta name="author" content="Studio">
    <meta property="og:video" content="/clip.mp4?key=1&amp;id=2">
    <video><source src="/clip.mp4?key=1&amp;id=2"><source src="//cdn.example/intro.webm"></video>
    <video src="stream.m3u8"></video>
    <source src="/unrelated.webp" type="image/webp">
    <a href="https://127.0.0.1/not-public.mp4">private</a>
    <a href="/part.mov#start">clip</a>
    <script>throw new Error("do not run"); const data={"asset":"https:\/\/studio.example\/clip2.mp4"};</script>
  `,
    pageUrl,
  );
  assert.deepEqual(
    rows.map((row) => row.mediaUrl),
    [
      'https://studio.example/clip.mp4?key=1&id=2',
      'https://cdn.example/intro.webm',
      'https://studio.example/part.mov',
      'https://studio.example/clip2.mp4',
    ],
  );
  assert(rows.every((row) => row.author === 'Studio' && row.title.startsWith('Demo & results')));
  assert.equal(
    pageVideoLeads('<video src="a.mp4"></video><video src="b.mp4"></video>', pageUrl, 1).length,
    1,
  );
  const direct = await resolveVideoPage(mediaUrl, new AbortController().signal, async () => {
    throw Error('no fetch');
  });
  assert.equal(direct[0].mediaUrl, mediaUrl);
  assert.equal(direct[0].title, 'footage.mp4');
  assert.equal(videoProvenanceUrl(pageUrl), 'https://studio.example/demo?v=123');
});

test('Network validation rejects nonpublic URLs before making a connection and honours cancellation', async () => {
  for (const url of [
    'file:///tmp/clip.mp4',
    'http://studio.example/video',
    'https://user:pass@studio.example/video',
    'https://127.0.0.1/demo',
    'https://[::1]/clip',
    'https://host.local/clip',
    'https://host.example:9000/clip',
  ]) {
    assert.throws(() => publicVideoUrl(url));
    await assert.rejects(videoResponse(url, new AbortController().signal));
  }
  await assert.rejects(videoResponse(mediaUrl, AbortSignal.abort()), { name: 'AbortError' });
});

test('Bilibili public multipart discovery chooses the requested part and excludes other hosts, audio and non-video representations', async () => {
  const signal = new AbortController().signal;
  const requests: string[] = [];
  const read = async (raw: string) => {
    requests.push(raw);
    const url = new URL(raw);
    assert.equal(url.hostname, 'api.bilibili.com');
    assert.equal(url.searchParams.get('bvid'), 'BV1nv421C7Ln');
    if (url.pathname.endsWith('/view'))
      return JSON.stringify({
        code: 0,
        data: {
          title: '数据中心',
          owner: { name: '作者' },
          pages: [
            { cid: 1, part: '第一段', duration: 5 },
            { cid: 2, part: '第二段', duration: 8 },
          ],
        },
      });
    assert.equal(url.searchParams.get('cid'), '2');
    const entry = { width: 1280, height: 720, mimeType: 'video/mp4', codecs: 'avc1' };
    return JSON.stringify({
      code: 0,
      data: {
        dash: {
          audio: [{ ...entry, baseUrl: 'https://cdn.bilivideo.com/other.m4s' }],
          video: [
            { ...entry, baseUrl: 'https://cdn.bilivideo.com/low.m4s' },
            { ...entry, baseUrl: 'https://cdn.bilivideo.com.invalid/blocked.m4s' },
            { ...entry, baseUrl: 'https://cdn.bilivideo.com/audio.m4s', mimeType: 'audio/mp4' },
            { ...entry, base_url: 'https://cdn.bilivideo.cn/high.m4s', width: 1920, height: 1080 },
          ],
        },
      },
    });
  };
  const url = 'https://www.bilibili.com/video/BV1nv421C7Ln/?p=';
  const rows = await resolveVideoPage(url + '2', signal, read);
  assert.equal(requests.length, 2);
  assert.deepEqual(
    rows.map((r) => r.mediaUrl),
    ['https://cdn.bilivideo.cn/high.m4s', 'https://cdn.bilivideo.com/low.m4s'],
  );
  assert.equal(rows[0].durationSeconds, 8);
  assert.match(rows[0].title, /第二段/);
  await assert.rejects(resolveVideoPage(url + '3', signal, read), /分P/);
  assert.equal(requests.length, 3);
  await assert.rejects(
    resolveVideoPage(url + '2', signal, async () => '{"code":-412}'),
    /-412/,
  );
});

type Options = Parameters<typeof createVideoMaterialTools>[0];

async function fixture(t: TestContext) {
  const dir = await realpath(await mkdtemp(join(tmpdir(), 'lm-video-tools-')));
  const root = join(dir, 'project'),
    cacheDir = join(dir, 'cache');
  await mkdir(root);
  const executor = new IsolatedExecutor(join(dir, 'state'));
  t.after(async () => {
    await executor.close();
    await rm(dir, { recursive: true, force: true });
  });
  const binary = await detectFfmpeg();
  assert(binary, 'FFmpeg required for video material tools');
  const path = join(dir, 'fixture.mp4');
  await promisify(execFile)(binary.path, [
    '-nostdin',
    '-v',
    'error',
    '-f',
    'lavfi',
    '-i',
    'color=green:size=320x180:rate=20:duration=2',
    '-f',
    'lavfi',
    '-i',
    'anullsrc=d=2',
    '-c:a',
    'aac',
    '-c:v',
    'libx264',
    '-preset',
    'ultrafast',
    path,
  ]);
  const original = await readFile(path);
  const downloads: string[] = [];
  const options: Options = {
    root,
    cacheDir,
    executor,
    fullAccess: false,
    ffmpegPath: binary.path,
    allowed: [search, prepare, inspect, exportClip],
    validate: async () => {},
    canSee: () => true,
    samplePixels: async (source) => {
      const { data: bytes, info } = await sharp(source)
        .resize({ width: 320 })
        .jpeg()
        .toBuffer({ resolveWithObject: true });
      return {
        bytes,
        sample: {
          pipelineVersion: 'attachment-visible-v2',
          sourceSha256: videoDigest(source),
          sampleSha256: videoDigest(bytes),
          width: info.width,
          height: info.height,
          mime: 'image/jpeg',
          bytes: bytes.length,
          firstFrameOnly: true,
          decoderSha256: binary.sha256,
        },
      };
    },
    search: async ({ query }) => ({
      query,
      page: 1,
      limit: 1,
      sources: [],
      candidates: [
        {
          provider: 'commons',
          title: 'Test',
          pageUrl,
          mediaUrl,
          thumbnailUrl: 'https://cdn.example/image.jpg?signature=private',
          author: 'Author',
          license: 'CC BY',
          licenseUrl: 'https://creativecommons.org/licenses/by/4.0/',
        },
      ],
    }),
    resolvePage: async () => {
      throw Error('unexpected network request');
    },
    download: async (lead, destination) => {
      assert(lead.mediaUrl);
      downloads.push(lead.mediaUrl);
      await writeFile(destination, original, { flag: 'wx' });
      return { bytes: original.length, sha256: videoDigest(original) };
    },
  };
  function create(overrides: Partial<Options> = {}) {
    const tools = createVideoMaterialTools({ ...options, ...overrides });
    const invoke = async (name: string, args: Record<string, unknown>, signal?: AbortSignal) => {
      const tool = tools.find((row) => row.name === name);
      assert(tool);
      const result = await tool.execute('test', args as never, signal);
      const item = result.content[0];
      assert.equal(item.type, 'text');
      return { result, body: JSON.parse(item.text.split('\n')[0]) };
    };
    return { tools, invoke };
  }
  return { root, cacheDir, original, downloads, options, create };
}

test('Material tools honour enabled names, exclusive inputs and candidate scope; multi-video pages require selection', async (t) => {
  const { create, downloads } = await fixture(t);
  assert.deepEqual(
    create({ allowed: [search] }).tools.map((r) => r.name),
    [search],
  );
  const { invoke } = create({
    search: async ({ query }) => ({
      query,
      page: 1,
      limit: 1,
      sources: [],
      candidates: [{ title: 'Interview', pageUrl, provider: 'youtube' }],
    }),
    resolvePage: async (page) =>
      pageVideoLeads('<video src="one.mp4"></video><video src="two.mp4"></video>', page),
  });
  for (const args of [
    {},
    { query: ' ' },
    { query: 'a', pageUrl },
    { pageUrl, page: 1 },
    { query: 'a', providers: ['unsupported'] },
    { query: 'a', limit: 33 },
  ])
    await assert.rejects(invoke(search, args));
  const found = await invoke(search, { query: 'interview' });
  const candidate = found.body.candidates[0];
  assert.equal(candidate.access, 'page');
  await assert.rejects(
    invoke(prepare, { candidateId: candidate.candidateId, localPath: 'source.mp4' }),
  );
  await assert.rejects(invoke(prepare, { localPath: 'source.mp4', pageUrl }));
  await assert.rejects(create().invoke(prepare, { candidateId: candidate.candidateId }), /候选 ID/);
  const choices = (await invoke(prepare, { candidateId: candidate.candidateId })).body.candidates;
  assert.equal(choices.length, 2);
  assert.equal(downloads.length, 0);
  const direct = await invoke(search, { pageUrl, limit: 1 });
  assert.equal(direct.body.count, 2);
  assert.equal(direct.body.candidates.length, 1);
  await invoke(prepare, { candidateId: choices[1].candidateId });
  assert.deepEqual(downloads, ['https://studio.example/two.mp4']);
});

test('Real FFmpeg, verified direct-image replay and project file worker preserve provenance, crop, silence and no-clobber export', async (t) => {
  const { create, root, original, downloads, options, cacheDir } = await fixture(t);
  const { invoke } = create();
  const found = await invoke(search, { query: 'test' });
  assert.doesNotMatch(JSON.stringify(found.result), /private|signature/);
  assert.equal(found.body.candidates[0].access, 'file');
  const { candidateId } = found.body.candidates[0];
  const source = (await invoke(prepare, { candidateId })).body;
  assert.equal(source.sha256, videoDigest(original));
  assert.equal(source.rights, 'unverified');
  assert.equal(source.license, 'CC BY');
  assert.equal(source.author, 'Author');
  assert.equal(source.pageUrl, 'https://studio.example/demo?v=123');
  assert.doesNotMatch(JSON.stringify(source), /private|signature/);
  assert.equal(source.source.hasAudio, true);
  assert.equal((await invoke(prepare, { candidateId })).body.reused, true);
  assert.deepEqual(downloads, [mediaUrl]);
  const selection = {
    sourceId: source.sourceId,
    startSeconds: 0.2,
    endSeconds: 1.2,
    aspect: '9:16',
    focusX: 0.56,
  };
  const args = { ...selection, count: 3 };
  const sheet = await invoke(inspect, args);
  assert.equal(sheet.body.samples.length, 3);
  assert(readArchivedDirectImage(inspect, args, sheet.result));
  assert.equal(readArchivedDirectImage(inspect, { ...args, focusX: 0.3 }, sheet.result), undefined);
  const textOnly = await create({
    canSee: () => false,
    samplePixels: async () => {
      throw Error('should not sample');
    },
  }).invoke(inspect, args);
  assert.equal(textOnly.result.content.length, 1);
  assert(!readArchivedDirectImage(inspect, args, textOnly.result));
  // Linux has no project file sandbox. Verify that export fails closed after encoding.
  if (process.platform === 'linux') {
    await assert.rejects(invoke(exportClip, { ...selection, path: 'clip.mp4' }), {
      code: 'SANDBOX_UNAVAILABLE',
    });
    assert.deepEqual(await readdir(root), []);
    assert.deepEqual(await readdir(cacheDir), [source.sourceId]);
    return;
  }
  const exported = (await invoke(exportClip, { ...selection, path: 'clip.mp4' })).body;
  assert.deepEqual(exported.crop, sheet.body.crop);
  assert.equal(exported.provenance.sha256, source.sha256);
  assert.equal(exported.provenance.licenseUrl, source.licenseUrl);
  const clip = join(root, 'clip.mp4');
  assert.equal(videoDigest(await readFile(clip)), exported.sha256);
  const probe = await probeVideoMaterial({ ffmpegPath: options.ffmpegPath!, inputPath: clip });
  assert(!probe.hasAudio);
  assert.equal(probe.durationSeconds, 1);
  assert.equal(probe.width * 16, probe.height * 9);
  await writeFile(join(root, 'existing.mp4'), 'keep');
  await assert.rejects(invoke(exportClip, { ...selection, path: 'existing.mp4' }), /已存在/);
  assert.equal(await readFile(join(root, 'existing.mp4'), 'utf8'), 'keep');
  assert.deepEqual(await readdir(cacheDir), [source.sourceId]);
  assert.doesNotMatch(
    await readFile(join(cacheDir, source.sourceId, 'receipt.json'), 'utf8'),
    /private|signature/,
  );
});

test('Revocation and cancellation prevent cache commits, pixel delivery and project writes; tampered bytes cannot be replayed', async (t) => {
  const { create, options, root, cacheDir, original } = await fixture(t);
  let revoked = false;
  const validate = async () => {
    if (revoked) throw Error('permission revoked');
  };
  const blocked = create({
    validate,
    download: async (...args) => {
      const saved = await options.download!(...args);
      revoked = true;
      return saved;
    },
  });
  await assert.rejects(blocked.invoke(prepare, { mediaUrl }), /permission revoked/);
  assert.deepEqual(await readdir(cacheDir), []);
  revoked = false;
  const { invoke } = create({
    validate,
    samplePixels: async (...args) => {
      const sample = await options.samplePixels(...args);
      revoked = true;
      return sample;
    },
  });
  const { sourceId } = (await invoke(prepare, { mediaUrl })).body;
  await assert.rejects(invoke(inspect, { sourceId, count: 1 }), /permission revoked/);
  await assert.rejects(
    invoke(exportClip, { sourceId, startSeconds: 0, endSeconds: 1, path: 'blocked.mp4' }),
    /permission revoked/,
  );
  assert.deepEqual(await readdir(root), []);
  revoked = false;
  await assert.rejects(invoke(inspect, { sourceId, count: 1 }, AbortSignal.abort()), {
    name: 'AbortError',
  });
  await assert.rejects(invoke(inspect, { sourceId: '../unsafe' }));
  const receipt = join(cacheDir, sourceId, 'receipt.json');
  const before = await readFile(receipt, 'utf8');
  await writeFile(receipt, JSON.stringify({ ...JSON.parse(before), author: 'Unrelated' }));
  await assert.rejects(invoke(prepare, { mediaUrl }), /缓存已变化/);
  await writeFile(receipt, before);
  const corrupt = Buffer.from(original);
  corrupt[0] ^= 1;
  await writeFile(join(cacheDir, sourceId, 'content'), corrupt);
  await assert.rejects(invoke(prepare, { mediaUrl }), /校验失败/);
  assert.deepEqual(await readdir(cacheDir), [sourceId]);
});

test('Local video uses an immutable project snapshot and export rechecks access at the serialized write boundary', async (t) => {
  const { root, cacheDir, original, downloads, options, create } = await fixture(t);
  const { executor } = options;
  await executor.ready();
  const localPath = 'local.mp4';
  const output = 'revoked.mp4';
  await writeFile(join(root, localPath), original);
  let revoked = false;
  const { invoke } = create({
    validate: async (name, path) => {
      if (name === prepare) assert.equal(path, localPath);
      if (name === exportClip) {
        assert.equal(path, output);
        if (revoked) throw Error('revoked while queued');
      }
    },
  });
  if (process.platform === 'linux') {
    await assert.rejects(invoke(prepare, { localPath }), { code: 'SANDBOX_UNAVAILABLE' });
    assert.deepEqual(await readFile(join(root, localPath)), original);
    assert.deepEqual(await readdir(root), [localPath]);
    assert.deepEqual(downloads, []);
    return;
  }
  const source = (await invoke(prepare, { localPath })).body;
  assert.equal(source.provider, 'local');
  assert.equal(source.sha256, videoDigest(original));
  assert.deepEqual(downloads, []);
  await writeFile(join(root, localPath), 'changed after snapshot');
  assert.deepEqual(await readFile(join(cacheDir, source.sourceId, 'content')), original);
  const exclusive = executor.exclusive.bind(executor);
  t.mock.method(executor, 'exclusive', <T>(dir: string, work: () => Promise<T>) =>
    exclusive(dir, () => {
      revoked = true;
      return work();
    }),
  );
  await assert.rejects(
    invoke(exportClip, { sourceId: source.sourceId, startSeconds: 0, endSeconds: 1, path: output }),
    /revoked while queued/,
  );
  assert.deepEqual(await readdir(root), [localPath]);
  assert.deepEqual(await readdir(cacheDir), [source.sourceId]);
});

test('Startup cleanup only expires inactive session folders in the material cache', async (t) => {
  const dir = await mkdtemp(join(tmpdir(), 'material-retention-'));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const stale = videoDigest('old'),
    active = videoDigest('new');
  for (const name of [stale, active, 'project']) {
    const folder = join(dir, name);
    await mkdir(folder);
    if (name !== active) await utimes(folder, new Date(0), new Date(0));
  }
  await pruneVideoMaterialCache(dir);
  assert.deepEqual((await readdir(dir)).sort(), [active, 'project'].sort());
});

test('large searches preserve whole selectable candidates and source failures on the model page', async (t) => {
  const dir = await mkdtemp(join(tmpdir(), 'materials-summary-'));
  const store = new Store(join(dir, 'test.sqlite'));
  t.after(async () => {
    store.close();
    await rm(dir, { recursive: true, force: true });
  });
  const archive = new ToolContextArchive(store);
  const scope = { ownerId: 'owner', projectId: 'project', sessionId: 'session', runId: 'run' };
  const candidates = Array.from({ length: 30 }, (_, i) => ({
    candidateId: 'candidate-' + i,
    provider: 'commons',
    title: 'Landsat ' + i,
    access: 'file',
    author: 'NASA',
    pageUrl: 'https://commons.wikimedia.org/wiki/File:' + i + '.webm',
    description: 'Description '.repeat(15),
    thumbnailUrl: 'https://example.org/' + i + '.jpg',
  }));
  const sources = [{ provider: 'bilibili', status: 'error', error: 'HTTP 412' }];
  const payload = JSON.stringify({ candidates, sources });
  const detail = archive.save(
    scope,
    { id: 'search', name: search, arguments: { query: 'Landsat' } },
    { content: [{ type: 'text', text: payload }], details: {} },
    false,
    new Date().toISOString(),
  );
  const summary = JSON.parse(detail.summary);
  assert.deepEqual(summary.sources, sources);
  assert(summary.candidates.length > 0);
  assert.equal(summary.candidates[0].candidateId, candidates[0].candidateId);
  assert.equal(summary.candidates.length + summary.omitted, candidates.length);
  assert(summary.omitted > 0);
  assert(!detail.summary.includes('thumbnailUrl'));
});
