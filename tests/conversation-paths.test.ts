import assert from 'node:assert/strict';
import test from 'node:test';
import { createElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { Markdown } from '../apps/web/src/components/MarkdownContent.tsx';
import { conversationPaths, restorePreviewPaths, verifiedAliases } from '../apps/web/src/features/conversation-paths.ts';
import { addCanvasItems, projectMedia } from '../apps/web/src/features/media-canvas-state.ts';
import { emptyArtifactTabs, openArtifact } from '../apps/web/src/features/workspace-tabs.ts';

const root = 'D:\\轻喵';
test('session previews resolve exact paths across pages and read only the requested revision', async (t) => {
  const original = Object.getOwnPropertyDescriptor(globalThis, 'sessionStorage');
  Object.defineProperty(globalThis, 'sessionStorage', { configurable: true, value: { getItem: () => null } });
  t.after(() => {
    if (original) Object.defineProperty(globalThis, 'sessionStorage', original);
    else Reflect.deleteProperty(globalThis, 'sessionStorage');
  });
  const { resolveSessionFile, workspaceText } = await import('../apps/web/src/features/session-workspace-client.ts');
  const path = '报告/示例.md';
  const file = { id: 'stored-id', path, version: 3, currentVersion: 4 };
  t.mock.method(globalThis, 'fetch', async (url: string, request: RequestInit) => {
    assert.equal(url, '/local/sessions/this-session/workspace');
    const input = JSON.parse(String(request.body));
    if (input.action === 'read') {
      assert.equal(input.id, file.id);
      assert.equal(input.version, 3);
      return Response.json({ item: file, offset: 0, nextOffset: null, totalChars: 2, text: '原文' });
    }
    assert.equal(input.action, 'list');
    assert.equal(input.path, path);
    assert.equal(input.scope, 'all');
    if (!input.cursor) return Response.json({
      items: [{ ...file, id: 'other', path: path + '.backup' }, { ...file, version: 4 }], nextCursor: '2',
    });
    assert.equal(input.cursor, '2');
    return Response.json({ items: [file], nextCursor: null });
  });
  const target = await resolveSessionFile('this-session', path, 3);
  assert.deepEqual(target, { id: file.id, version: 3 });
  assert.equal(await workspaceText('this-session', target!), '原文');
  assert.deepEqual(await resolveSessionFile('this-session', path, 'current'), { id: file.id, version: 4 });
  assert.equal(await resolveSessionFile('this-session', path, 1), undefined);
});

test('personal links use known custom session paths and prefer recorded project outputs', () => {
  const name = '报告/试用记录.md';
  const render = (children: string, files: { path: string }[] = []) =>
    renderToStaticMarkup(createElement(Markdown, {
      children, autoLinks: true, projectFiles: { root, sessionPaths: [name], files },
    }));
  assert.match(render('结论见 ' + name + '（v3）。'), /data-session-file="3"/);
  assert.match(render('见 `' + name + '`（第 2 版）。'), /data-session-file="2"/);
  assert.doesNotMatch(render('`' + name + '`（v3）', [{path: name}]), /data-session-file/);
  assert.doesNotMatch(render('`./' + name + '`（v3）'), /data-session-file/);
});

test('session reports keep exact version links separate from project paths and glob examples', () => {
  const path = '报告/42424242-1234-4321-beef-123456789abc.md';
  const children = [
    '输出目录：`out/`',
    '报告正文已存为本会话文件：`' + path + '`（v3，校验通过）。',
    '会话文件：[笔记](笔记.md)（第 2 版）',
    '`vpl-*.py` `vpl-%2A.py` [示例](vpl-*.py) `vpl-ok.py` [网址](https://example.org/*.py)',
  ].join('\n\n');
  const { contexts, aliases, sessionFiles } = conversationPaths(root, [{ id: 'reply', text: children }]);
  assert.deepEqual([...sessionFiles], [[path, 3], ['笔记.md', 2]]);
  assert.deepEqual([...aliases], [['vpl-ok.py', 'out/vpl-ok.py']]);
  const html = renderToStaticMarkup(createElement(Markdown, { children, projectFiles: contexts.get('reply') }));
  assert.match(html, /data-session-file="3"/);
  assert.match(html, /data-session-file="2"/);
  assert.match(html, /<code>vpl-\*\.py<\/code>/);
  assert.match(html, /href="https:\/\/example.org\/\*\.py"/);
  assert.equal(html.match(/<a /g)?.length, 4);
  const unversioned = conversationPaths(root, [{ id: 'report', text: '[原文](' + path + ')' }]);
  assert.equal(unversioned.sessionFiles.get(path), 'current');
  for (const reply of [
    { text: '`' + path + '`', files: [{ path }] },
    { text: '`./' + path + '`' },
    { text: '`D:/轻喵/' + path + '`' },
  ]) assert.equal(conversationPaths(root, [{ id: 'project', ...reply }]).sessionFiles.size, 0);
});

const replies = [
  { id: 'voice', text: [
    '- `D:\\轻喵\\audio\\voice.mp3`',
    '- `D:\\轻喵\\audio\\voice.wav`',
    '- `segments\\01.wav` … `05.wav`',
    '- `script.md`',
    '', '`root.txt`',
  ].join('\n') },
  { id: 'video', text: [
    '**成品位置**：`D:\\轻喵\\movie\\`',
    '- `clip.mp4`', '- `cover.png`',
    '', '使用上一版 `voice.mp3`',
    '', '~~~', '`example.png`', '~~~',
  ].join('\n') },
];

test('desktop links and canvas agree on mixed absolute and short output lists and prior voiceovers', () => {
  const { contexts, media } = conversationPaths(root, replies);
  const hrefs = replies.flatMap(({ id, text }) => {
    const html = renderToStaticMarkup(createElement(Markdown, { children: text, projectFiles: contexts.get(id) }));
    return [...html.matchAll(/href="([^"]+)"/g)].map(m => m[1]);
  });
  assert.deepEqual(hrefs, [
    'audio/voice.mp3', 'audio/voice.wav', 'audio/segments/01.wav', 'audio/segments/05.wav',
    'audio/script.md', 'root.txt', 'movie/clip.mp4', 'movie/cover.png', 'audio/voice.mp3',
  ]);
  assert.deepEqual(media.get('video'), ['movie/clip.mp4', 'movie/cover.png']);
});

test('restore verified stale tabs and canvas references once, retaining edits, selection and hidden files', async () => {
  const { aliases, media } = conversationPaths(root, replies);
  const state = openArtifact(emptyArtifactTabs(), 'clip.mp4');
  state.canvas = addCanvasItems(state.canvas, [projectMedia('clip.mp4')!]);
  state.canvas.items[0].video = { start: 2, end: 10, muted: true };
  state.canvas.hidden = ['project:cover.png'];
  const verified = await verifiedAliases(state, aliases, async dir => dir === '.' ? [] :
    ['clip.mp4', 'cover.png'].map(name => ({ name, type: 'file' })));
  const next = restorePreviewPaths(state, verified);
  assert.equal(next.active, 'movie/clip.mp4');
  assert.equal(next.tabs[0].path, next.active);
  assert.equal(next.canvas.selected, 'project:movie/clip.mp4');
  assert.deepEqual(next.canvas.items[0].video, state.canvas.items[0].video);
  assert.deepEqual(next.canvas.items[0].frame, state.canvas.items[0].frame);
  assert.equal(addCanvasItems(next.canvas, media.get('video')!.map(path => projectMedia(path)!), false, true), next.canvas);
  assert.deepEqual(restorePreviewPaths(next, verified), next);
});

test('do not relink real root files, unknown targets, ambiguous names or truncated listings', async () => {
  const state = openArtifact(emptyArtifactTabs(), 'cover.png');
  const { aliases } = conversationPaths(root, replies);
  const cover = { name: 'cover.png', type: 'file' };
  for (const entries of [[cover], [], Array(150).fill({ name: 'other', type: 'file' })]) {
    const result = await verifiedAliases(state, aliases, async dir => dir === '.' || !entries.length ? entries : [cover]);
    assert.equal(result.size, 0);
  }
  const ambiguous = conversationPaths(root, [...replies, { id: 'another', text: '目录：`other/`\n- `cover.png`' }]);
  assert.equal(ambiguous.aliases.has('cover.png'), false);
});

const gallery = {
  id: 'gallery',
  text: [
    '产物在 `D:\\轻喵\\deliverables\\intro_pictext\\`：',
    '',
    '**图文** `images\\`',
    '1. `01_cover.png` 封面',
    '2. `02_story.png` 正文',
    '',
    '**BGM 与预览**',
    '- `preview_slideshow.mp4`',
    '- `bgm.wav` / `bgm.mp3`',
    '',
    '`README.md` 里有说明。',
  ].join('\n'),
};
const output = 'deliverables/intro_pictext/';

test('a relative picture directory scopes its list, then links and the gallery return to the output directory', () => {
  const { contexts, media } = conversationPaths(root, [gallery]);
  const expected = ['images/01_cover.png', 'images/02_story.png', 'preview_slideshow.mp4',
    'bgm.wav', 'bgm.mp3', 'README.md'].map(name => output + name);
  const html = renderToStaticMarkup(createElement(Markdown, {
    children: gallery.text, projectFiles: contexts.get(gallery.id),
  }));
  assert.deepEqual([...html.matchAll(/href="([^"]+)"/g)].map(m => m[1]), expected);
  assert.deepEqual(media.get(gallery.id), expected.slice(0, 3));
});

test('migrate stale nested previews only when the original is provably missing', async () => {
  const { aliases } = conversationPaths(root, [gallery]);
  const old = 'images/preview_slideshow.mp4';
  const state = openArtifact(emptyArtifactTabs(), old);
  state.canvas = addCanvasItems(state.canvas, [projectMedia('images/01_cover.png')!]);
  const list = async (dir: string) => {
    if (dir === '.') return [{ name: 'deliverables', type: 'directory' }];
    if (dir === output.slice(0, -1)) return [{ name: 'preview_slideshow.mp4', type: 'file' }];
    if (dir === output + 'images') return [{ name: '01_cover.png', type: 'file' }];
    throw Error('unknown directory');
  };
  const verified = await verifiedAliases(state, aliases, list);
  const restored = restorePreviewPaths(state, verified);
  assert.equal(restored.active, output + 'preview_slideshow.mp4');
  assert.equal(restored.canvas.selected, 'project:' + output + 'images/01_cover.png');
  for (const files of [undefined, [{ name: 'PREVIEW_SLIDESHOW.MP4', type: 'file' }],
    Array(150).fill({ name: 'other', type: 'file' })]) {
    const checked = await verifiedAliases(state, aliases, async dir => {
      if (dir === '.') return [{ name: 'images', type: 'directory' }];
      if (dir === 'images' && files) return files;
      return list(dir);
    });
    assert.equal(checked.has(old), false);
  }
  const other = { id: 'other', text: gallery.text.replace('intro_pictext', 'another') };
  assert.equal(conversationPaths(root, [gallery, other]).aliases.has(old), false);
});
