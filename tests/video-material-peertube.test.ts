import assert from 'node:assert/strict';
import test from 'node:test';
import { isPeerTubePage, resolvePeerTubeFiles } from '../apps/agent/video-material-peertube.ts';
import { resolveVideoPage } from '../apps/agent/video-material-page.ts';

const origin = 'https://media.example';
const uuid = '7507a8c9-7f2d-4516-b59b-fbed098f9f66';
const shortUUID = 'fsbmspMHCru5i4PJtsHF9S';
const pageUrl = origin + '/videos/watch/' + uuid;
const lead = { provider: 'peertube', pageUrl, title: 'Archive', author: 'LINC', license: 'CC BY' };
const signal = new AbortController().signal;
const variant = {
  id: 690,
  resolution: { id: 720, label: '720p' },
  width: 1280,
  height: 720,
  fps: 24,
  size: 4_000_000,
  fileDownloadUrl:
    origin + '/download/streaming-playlists/hls/videos/' + uuid + '-720-fragmented.mp4',
  fileUrl: 'https://storage.example/play.mp4',
  playlistUrl: origin + '/static/list.m3u8',
  hasVideo: true,
};
const details = {
  uuid,
  shortUUID,
  privacy: { id: 1 },
  state: { id: 1 },
  downloadEnabled: true,
  duration: 20,
  files: [variant],
};
const resolve = (patch: object) =>
  resolvePeerTubeFiles(lead, signal, async () => JSON.stringify({ ...details, ...patch }));

test('Only public PeerTube watch and embed pages with an isolated UUID or short UUID trigger a lookup', async () => {
  for (const path of [
    '/videos/watch/' + uuid,
    '/videos/embed/' + uuid + '/',
    '/w/' + shortUUID + '?start=60',
  ])
    assert(isPeerTubePage(origin + path));
  const noRead = async () => assert.fail('unsupported lead must not make requests');
  for (const raw of [
    'http://media.example/w/' + uuid,
    'https://user:pass@media.example/w/' + uuid,
    'https://127.0.0.1/w/' + shortUUID,
    origin + '/watch/' + uuid,
    origin + '/w/12',
    origin + '/videos/watch/' + uuid + '/file.mp4',
    origin + '/videos/watch/' + uuid + '%2F',
    origin + '/videos/watch/' + uuid + '/../../admin',
  ]) {
    assert(!isPeerTubePage(raw));
    assert.deepEqual(await resolvePeerTubeFiles({ ...lead, pageUrl: raw }, signal, noRead), []);
  }
  assert.deepEqual(await resolvePeerTubeFiles({ ...lead, provider: 'page' }, signal, noRead), []);
});

test('PeerTube reads one public endpoint and ranks whole downloads with attribution, revision and estimated bitrate', async () => {
  const url = origin + '/w/' + shortUUID + '?start=2&token=private#context';
  const requests: string[] = [];
  const rows = await resolvePeerTubeFiles(
    { ...lead, pageUrl: url },
    signal,
    async (api, options) => {
      requests.push(api);
      assert.deepEqual(options, { signal });
      return JSON.stringify({
        ...details,
        name: 'Data centers',
        channel: { displayName: 'Original channel' },
        licence: { id: 5, label: 'CC BY-NC-SA 4.0' },
        files: [{ resolution: { id: 360 }, fileDownloadUrl: '/download/videos/low.webm' }],
        streamingPlaylists: [{ playlistUrl: variant.playlistUrl, files: [variant, variant] }],
      });
    },
  );
  assert.deepEqual(requests, [origin + '/api/v1/videos/' + shortUUID]);
  assert.deepEqual(
    rows.map((r) => r.resolution),
    [720, 360],
  );
  assert.equal(rows[0].mediaUrl, variant.fileDownloadUrl);
  assert.equal(rows[0].pageUrl, url);
  assert.equal(rows[0].title, 'Data centers');
  assert.equal(rows[0].author, 'Original channel');
  assert.equal(rows[0].license, 'CC BY-NC-SA 4.0');
  assert.equal(rows[0].width, 1280);
  assert.equal(rows[0].height, 720);
  assert.equal(rows[0].fileId, 690);
  assert.equal(rows[0].bytes, 4_000_000);
  assert.equal(rows[0].fps, 24);
  assert.equal(rows[0].estimatedBitrateKbps, 1600);
  assert.equal(rows[1].estimatedBitrateKbps, undefined);
  assert.equal(rows[1].mediaUrl, origin + '/download/videos/low.webm');
  const [fallback] = await resolve({});
  assert.equal(fallback.author, lead.author);
  assert.equal(fallback.license, lead.license);
  assert.equal(fallback.pageUrl, lead.pageUrl);
});

test('An advertised download does not override disabled downloads, restricted access or mismatched video identity', async () => {
  for (const restriction of [
    { downloadEnabled: false },
    { downloadEnabled: undefined },
    { downloadEnabled: 'true' },
    { privacy: { id: 2 } },
    { privacy: undefined },
    { state: { id: 3 } },
    { state: undefined },
    { isLive: true },
    { isLocal: false },
    { blacklisted: true },
    { nsfw: true },
    { isPaid: true },
    { price: 2 },
    { requiresPayment: true },
    { pluginData: { gate: { paywall: true } } },
    { uuid: '9ad41488-75ae-49e2-9b86-d7c4859894ac' },
    { files: [], streamingPlaylists: [{ playlistUrl: variant.playlistUrl }] },
  ])
    assert.deepEqual(await resolve(restriction), []);
});

test('Only same-origin video file downloads are returned, without playback links, segments, credentials or audio-only files', async () => {
  const invalid = [
    { hasVideo: false },
    { resolution: { id: 0 } },
    { downloadEnabled: false },
    { isPaid: true },
    ...[
      undefined,
      'http://media.example/download/video.mp4',
      'https://user@media.example/download/video.mp4',
      'https://media.example.invalid/download/video.mp4',
      '//127.0.0.1/download/video.mp4',
      '/download/audio.m4a',
      '/download/part.m4s',
      '/download/show.m3u8',
      '/static/player.mp4',
      '/download/clip.mp4?videoFileToken=abc',
    ].map((fileDownloadUrl) => ({ fileDownloadUrl })),
  ];
  const files = invalid.map((patch) => ({ ...variant, ...patch }));
  assert.deepEqual(await resolve({ files }), []);
  assert.equal((await resolve({ files: [...files, variant] })).length, 1);
});

test('Direct page lookup honours the same download permission and never falls back to HTML', async () => {
  for (const downloadEnabled of [true, false]) {
    const rows = await resolveVideoPage(pageUrl, signal, async (api) => {
      assert.equal(api, origin + '/api/v1/videos/' + uuid);
      return JSON.stringify({ ...details, downloadEnabled, name: 'Original title' });
    });
    assert.equal(rows.length, downloadEnabled ? 1 : 0);
    if (downloadEnabled) assert.equal(rows[0].title, 'Original title');
  }
});

test('PeerTube preserves cancellation and distinguishes a failed lookup from an empty result', async () => {
  await assert.rejects(
    resolvePeerTubeFiles(lead, AbortSignal.abort(), async () => assert.fail()),
    { name: 'AbortError' },
  );
  const controller = new AbortController();
  await assert.rejects(
    resolvePeerTubeFiles(lead, controller.signal, async () => {
      controller.abort();
      return JSON.stringify(details);
    }),
    { name: 'AbortError' },
  );
  await assert.rejects(
    resolvePeerTubeFiles(lead, signal, async () => '<html>'),
    /JSON/,
  );
  await assert.rejects(
    resolvePeerTubeFiles(lead, signal, async () => {
      throw Error('HTTP 503');
    }),
    /HTTP 503/,
  );
});
