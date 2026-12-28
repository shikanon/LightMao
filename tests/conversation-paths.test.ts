import assert from 'node:assert/strict';
import test from 'node:test';
import { createElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { Markdown } from '../apps/web/src/components/MarkdownContent.tsx';
import { conversationPaths, restorePreviewPaths, verifiedAliases } from '../apps/web/src/features/conversation-paths.ts';
import { addCanvasItems, projectMedia } from '../apps/web/src/features/media-canvas-state.ts';
import { emptyArtifactTabs, openArtifact } from '../apps/web/src/features/workspace-tabs.ts';

const root = 'D:\\轻喵';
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
