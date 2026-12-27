import assert from 'node:assert/strict';
import test from 'node:test';
import { searchVideoMaterials } from '../apps/agent/video-material-search.ts';

function commonsVideo(pageid: number, index: number, media = pageid) {
  return {
    pageid,
    index,
    title: 'File:Clip ' + pageid + '.webm',
    imageinfo: [
      {
        mime: 'video/webm',
        width: 1920,
        height: 1080,
        duration: 42.5,
        size: 24000000,
        url: 'https://upload.wikimedia.org/' + media + '.webm?utm_source=commons',
        descriptionurl: 'https://commons.wikimedia.org/wiki/File:Clip_' + pageid + '.webm',
        extmetadata: {
          Artist: { value: '<a href="https://example.org">A &amp; B</a><script>fake</script>' },
          LicenseShortName: { value: 'CC BY-SA 4.0' },
          LicenseUrl: { value: 'https://creativecommons.org/licenses/by-sa/4.0/' },
        },
      },
    ],
  };
}

test('Commons preserves source ranking, file metadata and attribution, excluding photos and duplicate encodings', async () => {
  const result = await searchVideoMaterials(
    { query: '  data center  ', providers: ['commons'], limit: 5, page: 3 },
    undefined,
    async (url) => {
      const params = new URL(url).searchParams;
      assert.equal(params.get('gsrsearch'), 'data center filetype:video');
      assert.equal(params.get('gsroffset'), '10');
      return JSON.stringify({
        continue: { gsroffset: 15 },
        query: {
          pages: [
            commonsVideo(10, 2),
            commonsVideo(11, 1),
            commonsVideo(12, 3, 10),
            { ...commonsVideo(13, 4), imageinfo: [{ mime: 'image/png' }] },
          ],
        },
      });
    },
  );
  assert.equal(result.sources[0].hasMore, true);
  assert.equal(result.sources[0].returned, 2);
  assert.deepEqual(
    result.candidates.map((r) => r.title),
    ['Clip 11.webm', 'Clip 10.webm'],
  );
  const first = result.candidates[0];
  assert.equal(first.author, 'A & B');
  assert.equal(first.license, 'CC BY-SA 4.0');
  assert.equal(first.licenseUrl, 'https://creativecommons.org/licenses/by-sa/4.0/');
  assert.equal(first.mediaUrl, 'https://upload.wikimedia.org/11.webm');
  assert.deepEqual(
    [first.durationSeconds, first.width, first.height, first.bytes],
    [42.5, 1920, 1080, 24000000],
  );
});

test('Commons busy response uses public page IDs, without guessing a media URL or hiding the original warning', async () => {
  const result = await searchVideoMaterials(
    { query: 'moon', providers: ['commons'] },
    undefined,
    async (url) => {
      const u = new URL(url);
      if (u.pathname.includes('/rest.php/')) return '{"pages":[{"id":3},{"id":2}]}';
      if (u.searchParams.has('generator'))
        return '{"error":{"code":"cirrussearch-too-busy-error"}}';
      assert.equal(u.searchParams.get('pageids'), '3|2');
      const bad = commonsVideo(3, 7);
      bad.imageinfo[0].url = 'https://unrelated.example/clip.webm';
      return JSON.stringify({ query: { pages: [commonsVideo(2, 1), bad] } });
    },
  );
  assert.match(result.sources[0].warning!, /cirrussearch-too-busy-error/);
  assert.equal(result.candidates[0].title, 'Clip 3.webm');
  assert.equal(result.candidates[0].mediaUrl, undefined);
  assert.equal(result.candidates[1].mediaUrl, 'https://upload.wikimedia.org/2.webm');
});

test('Chinese search handles highlights, keeps the requested page and interleaves PeerTube without assuming redistribution rights', async () => {
  const calls: string[] = [];
  const result = await searchVideoMaterials(
    { query: '机房 & 设备', providers: ['bilibili', 'peertube', 'bilibili'], limit: 3, page: 2 },
    undefined,
    async (url) => {
      calls.push(url);
      const u = new URL(url),
        q = u.searchParams;
      if (u.hostname === 'api.bilibili.com') {
        assert.equal(q.get('keyword'), '机房 & 设备');
        assert.equal(q.get('page'), '2');
        assert.equal(q.get('page_size'), '3');
        const entry = {
          type: 'video',
          title: '<em class="keyword">机房</em>参观',
          bvid: 'BV1nv421C7Ln',
          pic: '//i1.hdslb.com/test.jpg',
          author: '博主',
          pubdate: 1710000000,
          duration: '75:48',
        };
        return JSON.stringify({
          code: 0,
          data: {
            numPages: 3,
            result: [entry, { ...entry, bvid: 'BV1hXHDzvEYv' }, { ...entry, type: 'ketang' }],
          },
        });
      }
      assert.equal(q.get('start'), '3');
      return JSON.stringify({
        total: 6,
        data: [
          {
            url: 'https://media.example/videos/watch/1',
            name: 'Servers 机房',
            duration: 45,
            licence: { label: 'CC BY-NC' },
            channel: { displayName: 'Studio' },
          },
          { url: 'https://127.0.0.1/private', name: 'invalid' },
          { url: 'https://media.example/videos/watch/2?token=hidden', name: 'bad' },
        ],
      });
    },
  );
  assert.equal(calls.length, 2);
  assert.deepEqual(
    result.candidates.map((c) => c.provider),
    ['bilibili', 'peertube', 'bilibili'],
  );
  const [first, second] = result.candidates;
  assert.equal(first.pageUrl, 'https://www.bilibili.com/video/BV1nv421C7Ln/');
  assert.equal(first.author, '博主');
  assert.equal(first.title, '机房参观');
  assert.equal(first.durationSeconds, 4548);
  assert.equal(first.thumbnailUrl, 'https://i1.hdslb.com/test.jpg');
  assert.equal(first.license, undefined);
  assert.equal(second.license, 'CC BY-NC');
  assert.ok(result.candidates.every((c) => !c.mediaUrl));
  assert.doesNotMatch(JSON.stringify(result), /hidden|127\.0\.0\.1/);
});

test('A Chinese keyword or full version match outranks isolated characters and nearby product versions', async () => {
  const input = ['英語 第1课', '英伟达 v3.2', '英伟达 V3.1'];
  const result = await searchVideoMaterials(
    { query: '英伟达 v3.1', providers: ['peertube'] },
    undefined,
    async () =>
      JSON.stringify({
        data: input.map((name, i) => ({ name, url: 'https://media.example/watch/' + i })),
      }),
  );
  assert.deepEqual(
    result.candidates.map((c) => c.title),
    input.reverse(),
  );
});

test('NASA uses the asset manifest only for shortlisted items, preferring playable MP4s and retaining failed page leads', async () => {
  const fetched: string[] = [];
  const result = await searchVideoMaterials(
    { query: 'moon', providers: ['nasa', 'commons'], limit: 3 },
    undefined,
    async (url) => {
      const u = new URL(url);
      if (u.hostname === 'commons.wikimedia.org')
        return JSON.stringify({ query: { pages: [commonsVideo(1, 1)] } });
      if (u.pathname === '/search') {
        assert.equal(u.searchParams.get('media_type'), 'video');
        const items = ['a b', 'broken', 'not requested'].map((id) => ({
          data: [{ nasa_id: id, title: 'Title ' + id, media_type: 'video', center: 'JPL' }],
          links: [
            { rel: 'preview', render: 'image', href: 'https://images-assets.nasa.gov/preview.jpg' },
          ],
        }));
        return JSON.stringify({ collection: { items, links: [{ rel: 'next' }] } });
      }
      fetched.push(u.pathname);
      if (u.pathname.includes('broken')) throw Object.assign(Error('denied'), { status: 403 });
      const items = ['~orig.mp4', '~preview.jpg', '~medium.mp4', '~large.mp4'].map((file) => ({
        href: 'http://images-assets.nasa.gov/video/a b' + file,
      }));
      return JSON.stringify({ collection: { items } });
    },
  );
  assert.deepEqual(fetched.sort(), ['/asset/a%20b', '/asset/broken']);
  assert.equal(result.candidates[0].pageUrl, 'https://images.nasa.gov/details/a%20b');
  assert.equal(
    result.candidates[0].mediaUrl,
    'https://images-assets.nasa.gov/video/a%20b~large.mp4',
  );
  assert.equal(result.candidates[0].license, undefined);
  assert.equal(result.candidates[2].mediaUrl, undefined);
  assert.match(result.candidates[2].mediaError!, /403/);
  assert.equal(result.sources[0].returned, 2);
  assert.equal(result.sources[0].count, 3);
});

test('YouTube discovery only reads public search results, and explicitly reports the first-page boundary', async () => {
  const contents = ['A1111111111', 'B2222222222'].map((videoId) => ({
    videoRenderer: {
      videoId,
      title: { runs: [{ text: 'AI ' }, { text: 'Interview' }] },
      lengthText: { simpleText: '1:02:03' },
      longBylineText: { simpleText: 'Channel' },
    },
  }));
  const raw = {
    contents: {
      twoColumnSearchResultsRenderer: {
        primaryContents: {
          sectionListRenderer: { contents: [{ itemSectionRenderer: { contents } }] },
        },
      },
    },
  };
  const result = await searchVideoMaterials(
    { query: 'AI', providers: ['youtube'], page: 2, limit: 1 },
    undefined,
    async (url) => {
      assert.equal(url, 'https://www.youtube.com/results?search_query=AI');
      return (
        '<script>var ytInitialData = ' +
        JSON.stringify(raw) +
        ';</script><script>throw new Error()</script>'
      );
    },
  );
  assert.equal(result.sources[0].hasMore, false);
  assert.match(result.sources[0].warning!, /首屏/);
  assert.equal(result.candidates[0].pageUrl, 'https://www.youtube.com/watch?v=B2222222222');
  assert.equal(result.candidates[0].mediaUrl, undefined);
  assert.equal(result.candidates[0].durationSeconds, 3723);
  assert.equal(result.candidates[0].title, 'AI Interview');
});

test('Provider errors, blocked pages and genuine empty results remain distinguishable and keep other results usable', async () => {
  const result = await searchVideoMaterials({ query: 'demo' }, undefined, async (url) => {
    switch (new URL(url).hostname) {
      case 'commons.wikimedia.org':
        return '{"batchcomplete":true}';
      case 'api.bilibili.com':
        return '{"code":-412,"message":"请求受限"}';
      case 'images-api.nasa.gov':
        throw Object.assign(Error('HTTP https://example.org?token=secret'), { status: 429 });
      case 'www.youtube.com':
        return '<html>consent</html>';
      default:
        return '{"data":[{"name":"Usable video","url":"https://example.org/watch/1"}]}';
    }
  });
  const byId = Object.fromEntries(result.sources.map((s) => [s.provider, s]));
  assert.equal(byId.commons.status, 'empty');
  assert.equal(byId.bilibili.status, 'error');
  assert.match(byId.bilibili.error!, /-412/);
  assert.match(byId.nasa.error!, /429/);
  assert.doesNotMatch(JSON.stringify(result), /secret/);
  assert.equal(byId.youtube.status, 'error');
  assert.equal(byId.peertube.status, 'ok');
  assert.equal(result.candidates[0].title, 'Usable video');
});

test('Search stops on caller cancellation and rejects invalid input before reading remote data', async () => {
  const stopped = new AbortController();
  let called = 0;
  const read = async () => {
    called++;
    stopped.abort(Error('cancelled'));
    return '{"batchcomplete":true}';
  };
  for (const input of [
    { query: ' ' },
    { query: 'demo', page: 51 },
    { query: 'demo', limit: 0 },
    { query: 'demo', providers: [] },
  ])
    await assert.rejects(searchVideoMaterials(input, undefined, read));
  assert.equal(called, 0);
  await assert.rejects(searchVideoMaterials({ query: 'moon' }, stopped.signal, read), /cancelled/);
  assert.equal(called, 1);
});
