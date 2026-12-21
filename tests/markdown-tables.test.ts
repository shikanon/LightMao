import assert from 'node:assert/strict';
import test from 'node:test';
import { createElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { Markdown, MarkdownContent } from '../apps/web/src/components/MarkdownContent.tsx';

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
