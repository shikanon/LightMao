import assert from 'node:assert/strict';
import test from 'node:test';
import { createElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { Markdown, MarkdownContent } from '../apps/web/src/components/MarkdownContent.tsx';
import { linkedProjectFile } from '../apps/web/src/features/project-preview-paths.ts';

test('personal summaries link URLs and original document versions without activating examples or images', () => {
  const path = '报告/12345678-abcd-4567-89ab-000000000000.md';
  const children = [
    '已保存为本会话文件：`' + path + '`（v3，校验通过）。',
    '会话文件：' + path + '（第 2 版）。',
    '项目产物：提纲.md，`*.py`，`/remote/example.py`。',
    '证据：`GET https://example.test:9000/new/`，参考 https://example.test/a?q=1&v=2。',
    '[网站](https://example.test/label) 和 `https://example.test/inline`',
    '![图片](https://example.test/tracker) https://alice:secret@example.test/',
    '~~~\nhttps://example.test/fenced\n' + path + '\n~~~',
  ].join('\n\n');
  const html = renderToStaticMarkup(createElement(Markdown, {
    children, autoLinks: true, projectFiles: { root: '/project', files: [{ path: '输出/提纲.md' }] },
    components: { img: () => null },
  }));
  assert.match(html, /data-session-file="3"/);
  assert.match(html, /data-session-file="2"/);
  assert.ok(decodeURI(html).includes('href="输出/提纲.md"'));
  assert.match(html, /href="https:\/\/example.test:9000\/new\/"/);
  assert.match(html, /href="https:\/\/example.test\/a\?q=1&amp;v=2"/);
  assert.match(html, /href="https:\/\/example.test\/label">网站<\/a>/);
  assert.match(html, /href="https:\/\/example.test\/inline"/);
  assert.equal(html.match(/<a /g)?.length, 7);
  assert.doesNotMatch(html, /<img|tracker/);
  const chat = renderToStaticMarkup(createElement(Markdown, { children, autoLinks: true }));
  assert.equal(chat.match(/<a /g)?.length, 4);
});

test('delivery tables link subtitle files to the same scoped paths as other outputs', () => {
  const children = [
    '文件 | 说明',
    '--- | ---',
    ' `magi2-subtitles-v2.srt` | 字幕',
    ' English.VTT | 英文字幕',
    ' [字幕](./字幕/替代.srt) | 另一版',
    ' `../outside.srt` | 不属于项目',
    ' 未知.vtt | 无文件回执',
  ].join('\n');
  const files = [{ path: '交付/magi2-subtitles-v2.srt' }, { path: '交付/English.VTT' }];
  const html = renderToStaticMarkup(createElement(Markdown, {
    children, autoLinks: true, projectFiles: { root: '/project', files },
  }));
  assert.deepEqual([...html.matchAll(/href="([^"]+)"/g)].map(m => decodeURI(m[1])), [
    files[0].path, files[1].path, '字幕/替代.srt',
  ]);
});

test('assistant inline file references become project links only outside links and fenced code', () => {
  const children = [
    '**📄 项目里的 `qingmei.html`**。打开 `作品/第一 章.md`。',
    '[`label.html`](target.html) [`ref.html`][one]',
    '[one]: actual.html',
    '`../outside.html` `https://example.com/a.html` `const n = 2`',
    '~~~html\nexample.html\n~~~',
  ].join('\n\n');
  const html = renderToStaticMarkup(createElement(Markdown, {
    children,
    projectFiles: { root: '/project' },
  }));
  assert.match(html, /<strong>.*<a href="qingmei.html"><code>qingmei\.html<\/code><\/a><\/strong>。/);
  assert.match(html, /<a [^>]*><code>作品\/第一 章\.md<\/code><\/a>/);
  assert.match(html, /<a href="target.html"><code>label.html<\/code><\/a>/);
  assert.match(html, /<a href="actual.html"><code>ref.html<\/code><\/a>/);
  assert.equal(html.match(/<a /g)?.length, 4);
  assert.equal(renderToStaticMarkup(createElement(Markdown, { children })).match(/<a /g)?.length, 2);
});

test('project paths resolve consistently for Windows file URLs, absolute references and relative links', () => {
  const root = 'D:\\轻喵\\项目';
  for (const value of [
    '预览 文件/breakout.html', './预览%20文件/breakout.html#L10',
    'D:\\轻喵\\项目\\预览 文件\\breakout.html', 'file:///d:/轻喵/项目/预览%20文件/breakout.html',
  ]) assert.equal(linkedProjectFile(value, root), '预览 文件/breakout.html');
  for (const value of [
    'file:///D:/轻喵/项目二/breakout.html', '..\\outside.html', 'https://example.org/breakout.html',
    'C:\\other\\breakout.html', 'D:/轻喵/项目/%2e%2e/file.html', 'file:///etc/file.html',
  ]) assert.equal(linkedProjectFile(value, root), undefined);
});

test('Finder file URLs keep the relative filename across Unicode forms and reject outside roots', () => {
  const root = '/Users/alice/Café 项目'.normalize('NFD');
  assert.equal(linkedProjectFile('file:///Users/alice/Caf%C3%A9%20项目/图%20片.png', root), '图 片.png');
  assert.equal(linkedProjectFile('/Users/alice/Café 项目/页面.html#L24', root), '页面.html');
  assert.equal(linkedProjectFile('file:///Users/alice/Café 项目备份/图.png', root), undefined);
  assert.equal(linkedProjectFile('file:///Users/alice/Café 项目/../图.png', root), undefined);
  assert.equal(linkedProjectFile('file:///Users/Alice/Café 项目/图.png', root), undefined);
  assert.equal(linkedProjectFile('\\\\host\\share\\目录\\示例.pdf', '\\\\host\\share\\目录'), '示例.pdf');
});

test('a reply scopes short names, segment ranges and explicit results to their project paths', () => {
  const root = 'D:\\轻喵';
  const children = [
    '**成品位置**：`D:\\轻喵\\deliverables\\voiceover_60s\\`',
    '- `full_voiceover.mp3`\n- `segments\\01_hook.wav` … `05_outro.wav`\n- [脚本](script_vo.md)',
    '~~~text\n`fake.wav`\n~~~',
    '## 其他\n`root.wav` 和 `result.md`',
  ].join('\n\n');
  const html = renderToStaticMarkup(createElement(Markdown, {
    children, projectFiles: { root, files: [{ path: 'notes/result.md' }] },
  }));
  const base = 'deliverables/voiceover_60s/';
  assert.deepEqual([...html.matchAll(/href="([^"]+)"/g)].map(m => m[1]), [
    base + 'full_voiceover.mp3', base + 'segments/01_hook.wav', base + 'segments/05_outro.wav',
    base + 'script_vo.md', 'root.wav', 'notes/result.md',
  ]);
});

const table = [
  '| 任务 | 数量 | 说明 |',
  '| :--- | ---: | :---: |',
  '| **建模** | 2 | A\\|B |',
  '| 测试 | 1 | `player.js` |',
].join('\r\n');

test('Markdown file and chat render aligned tables, escaped pipes and inline markup', () => {
  for (const element of [
    createElement(Markdown, { children: table }),
    createElement(MarkdownContent, { children: table }),
  ]) {
    const html = renderToStaticMarkup(element);
    assert.match(html, /class="md-table-scroll"/);
    assert.match(html, /<thead><tr><th style="text-align:left">任务<\/th>/);
    assert.match(html, /<td style="text-align:right">2<\/td>/);
    assert.match(html, /<td style="text-align:center">A\|B<\/td>/);
    assert.match(html, /<strong>建模<\/strong>/);
    assert.match(html, /<code>player\.js<\/code>/);
    assert.equal(html.match(/<td /g)?.length, 6);
  }
});

test('literal pipes and fenced tables stay literal, with copy and URL policies intact', () => {
  const html = renderToStaticMarkup(createElement(MarkdownContent, {
    children: 'A | B\n\n~~~md\n' + table + '\n~~~',
  }));
  assert.doesNotMatch(html, /<table/);
  assert.match(html, /复制代码/);
  const restricted = renderToStaticMarkup(createElement(Markdown, {
    children: '资源 | 说明\n--- | ---\n[文件](file.md) | ![图](test.png)',
    disallowedElements: ['a', 'img'],
    unwrapDisallowed: true,
  }));
  assert.match(restricted, /<td>文件<\/td>/);
  assert.doesNotMatch(restricted, /<a |<img/);
});
