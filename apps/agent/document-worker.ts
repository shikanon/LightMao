import { createRequire } from 'node:module';
import { dirname, join, sep, posix } from 'node:path';
import { parentPort, workerData } from 'node:worker_threads';
import { DOMParser, type Element, type Document } from '@xmldom/xmldom';
import { unzipSync } from 'fflate';
import { legacyPresentation } from './legacy-presentation.ts';

const maxChars = 20 * 1024 * 1024;
const elements = (node: Document | Element, name: string) =>
  Array.from(node.getElementsByTagNameNS('*', name));
function xml(bytes: Uint8Array) {
  const text = new TextDecoder('utf8', { fatal: true }).decode(bytes);
  if (/<!DOCTYPE/i.test(text)) throw Error('文档包含不支持的 XML 声明');
  return new DOMParser({
    onError(level) {
      if (level !== 'warning') throw Error('文档 XML 损坏');
    },
  }).parseFromString(text, 'application/xml');
}
const lines: string[] = [];
let length = 0;
function append(text: string, label?: string) {
  if (!text.trim()) return;
  if (label) text = '[' + label + ']\n' + text;
  if ((length += text.length + 1) > maxChars) throw Error('文档正文超过本机提取上限');
  lines.push(text);
}

// Use the full code-page tables for BIFF workbooks. Only read cached results, never evaluate formulas.
const spreadsheet = () =>
  createRequire(import.meta.url)('@e965/xlsx') as typeof import('@e965/xlsx');
function workbook(bytes: Buffer, missingCache?: (sheet: number, key: string) => boolean) {
  const xlsx = spreadsheet();
  const book = xlsx.read(bytes, {
    type: 'buffer',
    cellFormula: true,
    cellText: true,
    cellHTML: false,
    sheetStubs: true,
  });
  for (const [i, name] of book.SheetNames.entries()) {
    const sheet = book.Sheets[name];
    if (!sheet) throw Error('工作表读取不完整');
    let row = -1,
      cells: string[] = [];
    const start = lines.length;
    // Iterate stored cells, never a potentially enormous declared worksheet range.
    for (const key of Object.keys(sheet)) {
      if (!/^[A-Z]+\d+$/.test(key)) continue;
      const c = sheet[key] as import('@e965/xlsx').CellObject;
      const value =
        c.f && (c.v === 0 || c.v == null) && missingCache?.(i, key)
          ? '[无缓存值]'
          : (c.w ?? String(c.v ?? ''));
      const extra = [
        c.f && '公式: =' + c.f,
        c.l?.Target && '链接: ' + c.l.Target,
        ...(c.c || []).map((v) => '批注: ' + (v.a ? v.a + ' ' : '') + v.t),
      ].filter(Boolean);
      if (!value && !extra.length) continue;
      const r = xlsx.utils.decode_cell(key).r;
      if (row !== r) {
        append(cells.join('\t'));
        cells = [];
        row = r;
      }
      cells.push(key + '=' + value + (extra.length ? ' [' + extra.join(' | ') + ']' : ''));
    }
    append(cells.join('\t'));
    if (lines.length > start) {
      lines[start] =
        '[工作表: ' +
        name +
        (book.Workbook?.Sheets?.[i]?.Hidden ? ' · 隐藏' : '') +
        ']\n' +
        lines[start];
      if (sheet['!merges']?.length)
        append(sheet['!merges'].map((m) => xlsx.utils.encode_range(m)).join(', '), '合并单元格');
    }
  }
}

async function binary(bytes: Buffer) {
  const { CFB } = spreadsheet();
  const storage = CFB.read(bytes, { type: 'buffer' });
  const stream = (name: string) => CFB.find(storage, name)?.content;
  if (stream('EncryptedPackage')) throw Error('password required');
  if (stream('WordDocument')) {
    // FibBase.fEncrypted also covers obfuscated documents.
    if (Buffer.from(stream('WordDocument')).readUInt16LE(10) & 0x100)
      throw Error('password required');
    const { default: WordExtractor } = await import('word-extractor');
    const doc = await new WordExtractor().extract(bytes);
    append(doc.getBody());
    append(doc.getTextboxes(), '文本框');
    append(doc.getFootnotes(), '脚注');
    append(doc.getEndnotes(), '尾注');
    append(doc.getAnnotations(), '批注');
    append(doc.getHeaders({ includeFooters: false }), '页眉');
    append(doc.getFooters(), '页脚');
  } else if (stream('PowerPoint Document') && stream('Current User')) {
    append(
      legacyPresentation(
        Buffer.from(stream('PowerPoint Document')),
        Buffer.from(stream('Current User')),
      ),
    );
  } else if (stream('Workbook') || stream('Book')) workbook(bytes);
  else throw Error('无法识别旧版 Office 文档类型');
}

function flow(doc: Document, odf = false) {
  // Traverse once so nested text boxes, alternate content and table cells are not counted twice.
  function visit(el: Element, depth = 0): string {
    if (depth > 128) throw Error('文档嵌套层数过多');
    const tag = el.localName;
    if (tag === 't' && !odf) return el.textContent ?? '';
    if (tag === 'tab') return '\t';
    if (tag === 'br' || tag === 'cr' || tag === 'line-break') return '\n';
    if (tag === 's' && odf)
      return ' '.repeat(Math.min(1000, Math.max(1, Number(el.getAttribute('text:c')) || 1)));
    if (tag === 'del' || tag === 'moveFrom') return '';
    if (tag === 'AlternateContent') {
      const part = elements(el, 'Choice')[0] ?? elements(el, 'Fallback')[0];
      return part ? visit(part, depth + 1) : '';
    }
    const children: string[] = [];
    for (let node = el.firstChild; node; node = node.nextSibling) {
      if (node.nodeType === 1) children.push(visit(node as Element, depth + 1));
      else if (odf && node.nodeType === 3 && node.nodeValue?.trim()) children.push(node.nodeValue);
    }
    const text = children.join('');
    switch (tag) {
      case 'p':
      case 'h':
        return text + '\n';
      case 'tc':
      case 'table-cell':
        return text.trimEnd() + '\t';
      case 'tr':
      case 'table-row':
        return text.trimEnd() + '\n';
      case 'docPr':
      case 'cNvPr': {
        const alt = el.getAttribute('descr') || el.getAttribute('title');
        return alt ? '[替代文本: ' + alt + ']' : '';
      }
      case 'notes':
        if (!odf) return text;
        return text.trim() ? '[备注]\n' + text : '';
      case 'annotation':
        return '[批注] ' + text;
      case 'page':
        return text + '\n';
      default:
        return text;
    }
  }
  return doc.documentElement ? visit(doc.documentElement).replace(/\n$/, '') : '';
}

function archive(bytes: Buffer) {
  let size = 0,
    count = 0;
  const entries = new Set<string>();
  const files = unzipSync(bytes, {
    filter(file) {
      if (++count > 10000 || (size += file.originalSize) > 96 * 1024 * 1024)
        throw Error('文档解压超出本机提取上限');
      entries.add(file.name);
      return (
        /^(?:word\/(?:document|header\d*|footer\d*|footnotes|endnotes|comments)|ppt\/(?:presentation|slides\/slide\d+|notesSlides\/notesSlide\d+|comments\/comment\d+)|(?:ppt|word|xl)\/(?:charts\/chart\d+|diagrams\/data\d+)|xl\/(?:workbook|sharedStrings|worksheets\/[^/]+)|content|styles)\.xml$/.test(
          file.name,
        ) || /^(word|ppt|xl)\/.*\.rels$/.test(file.name)
      );
    },
  });
  const paths = Object.keys(files).sort((a, b) => a.localeCompare(b, 'en', { numeric: true }));
  const read = (path: string) => xml(files[path]);
  function relations(path: string) {
    const dir = posix.dirname(path),
      rel = dir + '/_rels/' + posix.basename(path) + '.rels';
    const map = new Map<string, string>();
    if (files[rel])
      for (const r of elements(read(rel), 'Relationship')) {
        const target = r.getAttribute('Target') || '';
        if (r.getAttribute('TargetMode') !== 'External')
          map.set(r.getAttribute('Id') || '', posix.resolve('/', dir, target).slice(1));
      }
    return map;
  }
  if (
    entries.has('xl/workbook.xml') ||
    entries.has('xl/workbook.bin') ||
    (entries.has('META-INF/manifest.xml') &&
      files['content.xml'] &&
      elements(read('content.xml'), 'spreadsheet').length)
  ) {
    const bookPath = 'xl/workbook.xml';
    const rels = relations(bookPath);
    const sheets = files[bookPath]
      ? elements(read(bookPath), 'sheet').map((s) => rels.get(s.getAttribute('r:id') || ''))
      : [];
    const uncached = new Map<number, Set<string>>();
    // BIFF and ODS carry their own values. In OOXML the reader supplies a synthetic
    // zero for an empty <v>; check those cells against the original sheet XML.
    workbook(
      bytes,
      files[bookPath]
        ? (i, key) => {
            let keys = uncached.get(i);
            if (!keys) {
              const path = sheets[i] ?? 'xl/worksheets/sheet' + (i + 1) + '.xml';
              if (!files[path]) return true;
              keys = new Set<string>();
              for (const c of elements(read(path), 'c'))
                if (!elements(c, 'v')[0]?.textContent?.trim()) keys.add(c.getAttribute('r') ?? '');
              uncached.set(i, keys);
            }
            return keys.has(key);
          }
        : undefined,
    );
  } else if (files['word/document.xml']) {
    append(flow(read('word/document.xml')));
    const labels: Record<string, string> = {
      footnotes: '脚注',
      endnotes: '尾注',
      comments: '批注',
      header: '页眉',
      footer: '页脚',
    };
    for (const path of paths) {
      const part = /^word\/(footnotes|endnotes|comments|header|footer)\d*\.xml$/.exec(path);
      if (part) append(flow(read(path)), labels[part[1]]);
    }
  } else if (paths.some((p) => p.startsWith('ppt/slides/slide'))) {
    const main = 'ppt/presentation.xml',
      rel = relations(main);
    const order = files[main]
      ? elements(read(main), 'sldId').map((s) => rel.get(s.getAttribute('r:id') || ''))
      : [];
    const slides = order.length
      ? order
      : paths.filter((p) => /^ppt\/slides\/slide\d+\.xml$/.test(p));
    const used = new Set<string>();
    for (const [i, path] of slides.entries()) {
      if (!path || !files[path]) throw Error('幻灯片索引不完整');
      const slide = read(path);
      append(
        flow(slide),
        files[main]
          ? '幻灯片 ' +
              (i + 1) +
              (slide.documentElement?.getAttribute('show') === '0' ? ' · 隐藏' : '')
          : undefined,
      );
      for (const target of relations(path).values()) {
        if (!files[target]) continue;
        if (target.startsWith('ppt/notesSlides/')) {
          const notes = read(target);
          for (const sp of elements(notes, 'sp')) {
            const kind = elements(sp, 'ph')[0]?.getAttribute('type');
            if (kind && ['sldNum', 'hdr', 'ftr', 'dt'].includes(kind))
              sp.parentNode?.removeChild(sp);
          }
          append(flow(notes), '第 ' + (i + 1) + ' 页备注');
          used.add(target);
        }
        if (target.startsWith('ppt/comments/')) {
          append(
            elements(read(target), 'text')
              .map((e) => e.textContent)
              .join('\n'),
            '第 ' + (i + 1) + ' 页批注',
          );
          used.add(target);
        }
      }
    }
    if (!order.length)
      for (const path of paths)
        if (!used.has(path) && /^ppt\/notesSlides\/notesSlide\d+\.xml$/.test(path))
          append(flow(read(path)), '备注');
  } else if (files['content.xml']) {
    append(flow(read('content.xml'), true));
    if (files['styles.xml']) {
      const styles = read('styles.xml');
      for (const tag of ['header', 'footer'])
        for (const item of elements(styles, tag))
          append(item.textContent || '', tag === 'header' ? '页眉' : '页脚');
    }
  } else {
    // Some exporters only write worksheet parts and a shared string table.
    const shared = files['xl/sharedStrings.xml']
      ? elements(read('xl/sharedStrings.xml'), 'si').map((s) => s.textContent)
      : [];
    for (const path of paths.filter((p) => p.startsWith('xl/worksheets/'))) {
      for (const row of elements(read(path), 'row'))
        append(
          elements(row, 'c')
            .map((c) => {
              const value = elements(c, 'v')[0]?.textContent || '',
                type = c.getAttribute('t');
              return (
                c.getAttribute('r') +
                '=' +
                (type === 's'
                  ? (shared[Number(value)] ?? '')
                  : type === 'inlineStr'
                    ? elements(c, 't')
                        .map((t) => t.textContent)
                        .join('')
                    : value)
              );
            })
            .join('\t'),
        );
    }
  }
  const links = new Set<string>();
  for (const path of paths) {
    if (path.endsWith('.rels') && !path.startsWith('xl/'))
      for (const r of elements(read(path), 'Relationship')) {
        const target = r.getAttribute('Target');
        if (target && r.getAttribute('Type')?.endsWith('/hyperlink')) links.add(target);
      }
    if (path.includes('/charts/'))
      append(
        elements(read(path), '*')
          .filter((e) => ['v', 't', 'f'].includes(e.localName ?? ''))
          .map((e) => e.textContent)
          .join('\t'),
        '图表数据',
      );
    if (path.includes('/diagrams/')) append(flow(read(path)), '图示');
  }
  if (lines.length) {
    append([...links].join('\n'), '超链接');
    if ([...entries].some((path) => /^(?:(word|ppt|xl)\/(media|embeddings)|Pictures)\//.test(path)))
      append('[含媒体或嵌入对象，仅提取可读文本，未识别图像内容]');
  }
}

async function pdf(bytes: Buffer) {
  const { getDocument } = await import('pdfjs-dist/legacy/build/pdf.mjs');
  const base = dirname(createRequire(import.meta.url).resolve('pdfjs-dist/package.json'));
  const task = getDocument({
    cMapUrl: join(base, 'cmaps') + sep,
    cMapPacked: true,
    standardFontDataUrl: join(base, 'standard_fonts') + sep,
    data: new Uint8Array(bytes),
    useWorkerFetch: false,
    disableFontFace: true,
  });
  try {
    const doc = await task.promise;
    if (doc.numPages > 1000) throw Error('PDF 页数超过本机提取上限');
    const empty: number[] = [];
    for (let i = 1; i <= doc.numPages; i++) {
      const page = await doc.getPage(i);
      const { items } = await page.getTextContent();
      const text = items
        .map((item) => ('str' in item ? item.str + (item.hasEOL ? '\n' : '') : ''))
        .join('');
      if (!text.trim()) empty.push(i);
      const letters = text.replace(/[\s\d\p{P}]/gu, '');
      if (
        letters.length >= 12 &&
        (new Set(letters).size === 1 || letters.includes('\uFFFD'.repeat(3)))
      )
        append('[第 ' + i + ' 页文本层疑似编码异常，请核对原页]');
      append(text, doc.numPages > 1 ? '第 ' + i + ' 页' : undefined);
      for (const a of await page.getAnnotations()) {
        const fields = [
          a.contentsObj?.str,
          a.url,
          a.fieldName,
          a.password ? undefined : a.fieldValue,
        ].filter((v) => typeof v === 'string' && v.trim());
        if (fields.length) append(fields.join(' '), '第 ' + i + ' 页批注、链接或表单');
      }
      page.cleanup();
    }
    if (lines.length && empty.length)
      append('[以下页未读到文本层，可能需要图像识别: ' + empty.join(', ') + ']');
  } finally {
    await task.destroy();
  }
}

// Some office exports use a .doc or .xls extension for HTML. Parse inertly,
// without loading external links, images or scripts.
async function htmlExport(bytes: Buffer) {
  const { parse } = await import('parse5');
  const charset =
    /charset\s*=\s*["']?([\w-]+)/i.exec(bytes.toString('latin1', 0, 2048))?.[1] ?? 'utf8';
  const doc = parse(new TextDecoder(charset, { fatal: true }).decode(bytes));
  function visit(node: import('parse5').DefaultTreeAdapterTypes.Node, depth = 0): string {
    if (depth > 128) throw Error('文档嵌套层数过多');
    if ('value' in node) return node.value;
    if (
      !('childNodes' in node) ||
      ['script', 'head', 'style', 'template', 'noscript'].includes(node.nodeName)
    )
      return '';
    const value = node.childNodes.map((child) => visit(child, depth + 1)).join('');
    if (node.nodeName === 'td' || node.nodeName === 'th') return value.trim() + '\t';
    if (/^(?:tr|p|div|br|h[1-6]|li)$/.test(node.nodeName)) return value.trimEnd() + '\n';
    return value;
  }
  append(visit(doc).trim());
}

async function parse(name: string, bytes: Buffer) {
  if (bytes.subarray(0, 8).toString('hex') === 'd0cf11e0a1b11ae1') await binary(bytes);
  else if (bytes.subarray(0, 2).toString() === 'PK') archive(bytes);
  else if (bytes.subarray(0, 5).toString() === '%PDF-' || /\.pdf$/i.test(name)) await pdf(bytes);
  else if (
    /\.(?:doc|xls)$/i.test(name) &&
    /^\s*<(?:html|table|!doctype html|head|body)\b/i.test(bytes.toString('utf8', 0, 256))
  )
    await htmlExport(bytes);
  else if (
    /\.xls$/i.test(name) &&
    (/^(?:\uFEFF)?\s*<\?xml/i.test(bytes.toString('utf8', 0, 128)) ||
      [0x809, 0x409, 0x209, 9].includes(bytes.readUInt16LE(0)))
  )
    workbook(bytes);
  else throw Error('文件内容与支持的文档格式不符');
  if (!lines.length) throw Error('未提取到正文，可能是扫描件、图片或不支持的文档结构');
  return lines.join('\n');
}

parse(workerData.name, Buffer.from(workerData.bytes)).then(
  (text) => parentPort!.postMessage({ text }),
  (error) =>
    parentPort!.postMessage({
      error: String(error).slice(0, 500),
      encrypted:
        error?.name === 'PasswordException' || /password|encrypted/i.test(error?.message || ''),
    }),
);
