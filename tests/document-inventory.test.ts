import assert from 'node:assert/strict';
import { test } from 'node:test';
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { strToU8, zipSync } from 'fflate';
import { utils, write } from '@e965/xlsx';
import { attachmentText } from '../apps/agent/attachment-document.ts';
import { legacyPresentation } from '../apps/agent/legacy-presentation.ts';
import {
  collectInventory,
  inventoryPath,
  refreshInventory,
} from '../apps/agent/system-inventory.ts';
import { IsolatedExecutor } from '../apps/agent/isolation.ts';
import { createProjectTools } from '../apps/agent/sandbox.ts';

const signal = new AbortController().signal;
function archive(files: Record<string, string>) {
  return Buffer.from(
    zipSync(Object.fromEntries(Object.entries(files).map(([path, xml]) => [path, strToU8(xml)]))),
  );
}
test('Word includes tables, nested text once, comments, footnotes, header, links and media limits', async () => {
  const bytes = archive({
    'word/document.xml':
      '<document><p><t>正文</t><p><t>文本框</t></p><del><t>已删除</t></del></p><tbl><tr><tc><p><t>金额</t></p></tc><tc><p><t>123</t></p></tc></tr></tbl></document>',
    'word/header1.xml': '<hdr><p><t>报表</t></p></hdr>',
    'word/comments.xml': '<comments><p><t>待核实</t></p></comments>',
    'word/footnotes.xml': '<footnotes><p><t>脚注内容</t></p></footnotes>',
    'word/_rels/document.xml.rels':
      '<Relationships><Relationship Type="r/hyperlink" Target="https://example.org/doc" TargetMode="External"/></Relationships>',
    'word/media/image1.png': 'placeholder',
  });
  const text = await attachmentText('报告.docm', bytes, signal);
  assert.match(text, /正文文本框[\s\S]+金额\t123/);
  assert.equal(text.match(/文本框/g)?.length, 1);
  assert.doesNotMatch(text, /已删除/);
  for (const word of ['报表', '待核实', '脚注内容', 'https://example.org/doc', '未识别图像'])
    assert.ok(text.includes(word));
  const stop = new AbortController();
  const pending = attachmentText('报告.docm', bytes, stop.signal);
  stop.abort();
  await assert.rejects(pending, { name: 'AbortError' });
});

test('Presentation order follows the relationship graph, including detached note numbering', async () => {
  const bytes = archive({
    'ppt/presentation.xml': '<p xmlns:r="urn:r"><sldId r:id="b"/><sldId r:id="a"/></p>',
    'ppt/_rels/presentation.xml.rels':
      '<Relationships><Relationship Id="a" Target="slides/slide1.xml"/><Relationship Id="b" Target="slides/slide2.xml"/></Relationships>',
    'ppt/slides/slide1.xml': '<p><t>结论</t></p>',
    'ppt/slides/slide2.xml': '<p><t>报告</t></p>',
    'ppt/slides/_rels/slide2.xml.rels':
      '<Relationships><Relationship Id="n" Target="../notesSlides/notesSlide7.xml"/></Relationships>',
    'ppt/notesSlides/notesSlide7.xml': '<notes><p><t>介绍</t></p></notes>',
  });
  assert.match(
    await attachmentText('报告.pptx', bytes, signal),
    /报告[\s\S]+第 1 页备注[\s\S]+介绍[\s\S]+结论/,
  );
});

test('Legacy PPT reads only current persisted slides and prevents cyclic edit history', () => {
  const word = (n: number) => {
    const buf = Buffer.alloc(4);
    buf.writeUInt32LE(n >>> 0);
    return buf;
  };
  const rec = (t: number, data: Buffer, flags = 0) =>
    Buffer.concat([word((t << 16) + flags), word(data.length), data]);
  const old = rec(4000, Buffer.from('已删除', 'utf16le'));
  const doc = rec(1000, rec(4080, rec(1011, word(2)), 15), 15);
  const slide = rec(1006, rec(0xf00d, rec(4000, Buffer.from('第一章', 'utf16le'))), 15);
  const dir = rec(
    6002,
    Buffer.concat([word((2 << 20) + 1), word(old.length), word(old.length + doc.length)]),
  );
  const dirPos = old.length + doc.length + slide.length;
  const editPos = dirPos + dir.length;
  const edit = rec(4085, Buffer.concat([Buffer.alloc(12), word(dirPos), word(1), word(3)]));
  const user = Buffer.concat([Buffer.alloc(16), word(editPos)]);
  const stream = Buffer.concat([old, doc, slide, dir, edit]);
  assert.equal(legacyPresentation(stream, user), '[幻灯片 1]\n第一章');
  stream.writeUInt32LE(editPos, editPos + 16);
  assert.throws(() => legacyPresentation(stream, user));
});

test('BIFF8 XLS and XLSX keep Chinese labels, comments, links, formula and genuine zero separate from missing results', async () => {
  const sheet = utils.aoa_to_sheet([
    ['金额', 12],
    ['计', 0],
  ]);
  sheet.B2.f = 'B1-B1';
  sheet.B3 = { t: 'n', f: 'B1+1' };
  sheet['!ref'] = 'A1:B3';
  utils.cell_add_comment(sheet.A1, '重要', '李');
  utils.cell_set_hyperlink(sheet.A1, 'https://example.org/');
  const book = utils.book_new();
  utils.book_append_sheet(book, sheet, '汇总表');
  for (const bookType of ['xls', 'xlsx'] as const) {
    const text = await attachmentText(
      '报表.' + bookType,
      write(book, { type: 'buffer', bookType }),
      signal,
    );
    assert.match(text, /汇总表/);
    assert.match(text, /A1=金额/);
    assert.match(text, /B1=12/);
    if (bookType === 'xlsx') {
      assert.match(text, /重要/);
      assert.match(text, /https:\/\/example.org/);
      assert.match(text, /B2=0 \[公式: =B1-B1\]/);
      assert.match(text, /B3=\[无缓存值\] \[公式: =B1\+1\]/);
    }
  }
  assert.equal(await attachmentText('旧.csv', Buffer.from('d6d0cec4', 'hex'), signal), '中文');
  assert.equal(
    await attachmentText('旧.txt', Buffer.from('\ufeff中文', 'utf16le'), signal),
    '中文',
  );
});

test('Local software metadata uses platform sources and excludes paths and identifiers', async () => {
  const mac = await collectInventory(signal, 'darwin', async (cmd) =>
    cmd.endsWith('sw_vers')
      ? '15.4'
      : JSON.stringify({
          SPApplicationsDataType: [
            {
              _name: '测试',
              version: '1',
              path: '/personal',
              lastModified: '2026-01-01T00:00:00Z',
            },
          ],
        }),
  );
  assert.equal(mac.system.version, '15.4');
  assert.equal(mac.software[0].modifiedAt, '2026-01-01T00:00:00Z');
  assert.doesNotMatch(JSON.stringify(mac), /personal/);
  const windows = await collectInventory(signal, 'win32', async (_, args) => {
    assert.ok(args.includes('-NonInteractive'));
    if (args.at(-1)?.includes('Get-AppxPackage')) throw Error('unavailable');
    return JSON.stringify(Array(2).fill({ name: 'App', version: '1.2', installedOn: '20261201' }));
  });
  assert.deepEqual(windows.unavailableSources, ['appx']);
  assert.equal(windows.software.length, 1);
  assert.equal(windows.software[0].installedOn, '2026-12-01');
  const linux = await collectInventory(signal, 'linux', async (cmd) =>
    cmd.endsWith('rpm') ? '' : 'installed\tapp\t2.0\nconfig-files\tother\t3.0',
  );
  assert.equal(linux.software.length, 1);
});

test('Shared inventory refreshes only when due, preserves good snapshots and allows only the read alias', async (t) => {
  const dir = await mkdtemp(join(tmpdir(), 'inventory-test-'));
  const executor = new IsolatedExecutor(dir);
  t.after(async () => {
    await executor.close();
    await rm(dir, { recursive: true, force: true });
  });
  const file = join(dir, 'system-inventory.json');
  let scans = 0;
  const collect = async () => {
    scans++;
    return collectInventory(signal, 'linux', async (cmd) =>
      cmd.endsWith('rpm') ? '' : 'installed\tapp1\t1\ninstalled\tapp2\t2\ninstalled\tother\t3',
    );
  };
  const tools = createProjectTools(
    dir,
    ['read_file'],
    executor,
    undefined,
    false,
    undefined,
    undefined,
    undefined,
    dir,
  );
  const reader = tools.find((t) => t.name === 'read_file')!;
  const read = async (args: Record<string, unknown>) =>
    reader.execute('call', { path: inventoryPath, ...args }, signal);
  assert.match(reader.description, /lightmao:\/\/system\/inventory/);
  assert.deepEqual((await read({})).details, { failed: true, outcome: 'failed' });
  await refreshInventory(dir, signal, collect);
  await refreshInventory(dir, signal, collect);
  assert.equal(scans, 1);
  const result = await read({ query: 'APP', limit: 1 });
  const page = JSON.parse((result.content[0] as { text: string }).text);
  assert.equal(page.total, 2);
  assert.equal(page.software[0].name, 'app1');
  assert.equal(page.nextOffset, 1);
  assert.deepEqual((await read({ line: 1 })).details, { failed: true, outcome: 'failed' });
  const prior = JSON.parse(await readFile(file, 'utf8'));
  prior.collectedAt = new Date(Date.now() - 8 * 86400000).toISOString();
  await writeFile(file, JSON.stringify(prior));
  await refreshInventory(dir, signal, async () =>
    collectInventory(signal, 'darwin', async () => {
      throw Error('unavailable');
    }),
  );
  assert.deepEqual(JSON.parse(await readFile(file, 'utf8')), prior);
  await refreshInventory(dir, signal, collect);
  assert.equal(scans, 2);
  assert.ok(!createProjectTools(dir, [], executor).some((t) => t.name === 'read_file'));
});

test('HTML exported as an old Office file is read without scripts or styling', async () => {
  const doc = Buffer.from(
    '<html><head><style>hidden</style></head><body><script>hidden</script><p>计划</p><table><tr><td>经费</td><td>42</td></tr></table></body></html>',
  );
  for (const name of ['报告.doc', '表格.xls'])
    assert.equal(await attachmentText(name, doc, signal), '计划\n经费\t42');
});
