import { useEffect, useState, type ReactNode } from 'react';
import { Download } from 'lucide-react';
import { unzipSync } from 'fflate';

const WORD = 'http://schemas.openxmlformats.org/wordprocessingml/2006/main';
const DRAWING = 'http://schemas.openxmlformats.org/drawingml/2006/main';
const REL = 'http://schemas.openxmlformats.org/officeDocument/2006/relationships';
const WORD_IMAGE_MIME: Record<string, string> = {
  png: 'image/png', jpg: 'image/jpeg', jpeg: 'image/jpeg', gif: 'image/gif', webp: 'image/webp',
};

const wordChildren = (element: Element) => [...element.children].filter((child) => child.namespaceURI === WORD);
const wordChild = (element: Element, name: string) => wordChildren(element).find((child) => child.localName === name);

function parseXml(bytes: Uint8Array) {
  const text = new TextDecoder().decode(bytes);
  if (/<!DOCTYPE\b/i.test(text)) throw Error('此 Word 文件包含不支持的 XML 声明。');
  const xml = new DOMParser().parseFromString(text, 'application/xml');
  if (xml.querySelector('parsererror')) throw Error('此 Word 文件的内容已损坏。');
  return xml;
}

function readWord(bytes: Uint8Array, urls: string[]) {
  let total = 0;
  let entries = 0;
  const files = unzipSync(bytes, { filter: ({ name, originalSize, size }) => {
    if (++entries > 4000) throw Error('此 Word 文件包含过多项目，请下载原件查看。');
    const xml = name === 'word/document.xml' || name === 'word/_rels/document.xml.rels';
    if (!xml && !/^word\/media\/[\w.-]+\.(png|jpe?g|gif|webp)$/i.test(name)) return false;
    const maximumSize = Math.max(originalSize, size);
    total += maximumSize;
    if (maximumSize > (xml ? 4 : 12) * 1024 * 1024 || total > 32 * 1024 * 1024)
      throw Error('此 Word 文件解压后过大，请下载原件查看。');
    return true;
  } });
  const entry = files['word/document.xml'];
  if (!entry) throw Error('找不到 Word 正文，请确认这是有效的 .docx 文件。');
  const document = parseXml(entry);
  if (document.getElementsByTagName('*').length > 35_000)
    throw Error('此 Word 文件内容过多，请下载原件查看。');
  const body = document.getElementsByTagNameNS(WORD, 'body')[0];
  if (!body) throw Error('未能读取 Word 正文。');
  const images = new Map<string, string>();
  const imageUrls = new Map<string, string>();
  if (files['word/_rels/document.xml.rels']) {
    for (const relation of parseXml(files['word/_rels/document.xml.rels']).documentElement.children) {
      const id = relation.getAttribute('Id');
      const target = relation.getAttribute('Target');
      if (!id || !target || relation.getAttribute('TargetMode') === 'External' ||
        !/^media\/[\w.-]+\.(png|jpe?g|gif|webp)$/i.test(target)) continue;
      const bytes = files[`word/${target}`];
      if (!bytes) continue;
      let url = imageUrls.get(target);
      if (!url) {
        url = URL.createObjectURL(new Blob([new Uint8Array(bytes)], {
          type: WORD_IMAGE_MIME[target.split('.').at(-1)!.toLowerCase()],
        }));
        urls.push(url);
        imageUrls.set(target, url);
      }
      images.set(id, url);
    }
  }
  return { body, images };
}

function inlines(element: Element, images: Map<string, string>, depth = 0): ReactNode {
  if (depth > 12) return null;
  return wordChildren(element).map((child, key) => {
    if (child.localName === 'r' || child.localName === 'hyperlink' || child.localName === 'ins') {
      const content = inlines(child, images, depth + 1);
      const properties = wordChild(child, 'rPr');
      const bold = properties && wordChild(properties, 'b');
      const italic = properties && wordChild(properties, 'i');
      const shown = (setting: Element | undefined) => setting && !/^(?:false|0|off)$/i.test(setting.getAttributeNS(WORD, 'val') || '');
      return <span key={key} style={{ fontWeight: shown(bold) ? 700 : undefined,
        fontStyle: shown(italic) ? 'italic' : undefined }}>{content}</span>;
    }
    if (child.localName === 't') return <span key={key}>{child.textContent}</span>;
    if (child.localName === 'br' || child.localName === 'cr') return <br key={key} />;
    if (child.localName === 'tab') return <span key={key}>{'\t'}</span>;
    if (child.localName === 'drawing') {
      const blip = child.getElementsByTagNameNS(DRAWING, 'blip')[0];
      const src = blip && images.get(blip.getAttributeNS(REL, 'embed') || '');
      const description = child.getElementsByTagNameNS('*', 'docPr')[0]?.getAttribute('descr');
      return src ? <img src={src} alt={description || '文档图片'} loading="lazy" key={key} /> : null;
    }
    return null;
  });
}

function blocks(element: Element, images: Map<string, string>, depth = 0): ReactNode {
  if (depth > 7) return null;
  return wordChildren(element).map((child, key) => {
    if (child.localName === 'p') {
      const properties = wordChild(child, 'pPr');
      const style = properties && wordChild(properties, 'pStyle')?.getAttributeNS(WORD, 'val');
      const level = /^heading ?([1-6])$/i.exec(style || '')?.[1];
      const Tag = level ? (`h${level}` as 'h1' | 'h2' | 'h3' | 'h4' | 'h5' | 'h6') : /^title$/i.test(style || '') ? 'h1' : 'p';
      const content = inlines(child, images);
      return <Tag key={key}>{content}</Tag>;
    }
    if (child.localName === 'tbl') return <div className="word-document-table" key={key}>
      <table><tbody>{wordChildren(child).filter((row) => row.localName === 'tr').map((row, index) =>
        <tr key={index}>{wordChildren(row).filter((cell) => cell.localName === 'tc').map((cell, column) =>
          <td key={column}>{blocks(cell, images, depth + 1)}</td>)}</tr>)}</tbody></table>
    </div>;
    if (child.localName === 'sdt') {
      const content = wordChild(child, 'sdtContent');
      return content ? <div key={key}>{blocks(content, images, depth + 1)}</div> : null;
    }
    return null;
  });
}

export default function WordDocumentPreview({ url, name }: { url: string; name: string }) {
  const [state, setState] = useState<{ content?: ReactNode; error?: string }>({});
  useEffect(() => {
    const controller = new AbortController();
    const urls: string[] = [];
    void fetch(url, { signal: controller.signal }).then((response) => response.arrayBuffer()).then((bytes) => {
      controller.signal.throwIfAborted();
      const { body, images } = readWord(new Uint8Array(bytes), urls);
      setState({ content: blocks(body, images) });
    }).catch((reason) => {
      if (!controller.signal.aborted) setState({ error: reason instanceof Error && /[\u3400-\u9fff]/.test(reason.message)
        ? reason.message : '无法读取 Word 文件，请确认文件格式。' });
    });
    return () => { controller.abort(); urls.forEach((objectUrl) => URL.revokeObjectURL(objectUrl)); };
  }, [url]);
  return <div className="document-preview word-document-preview">
    <div className="document-preview-toolbar">
      <span>Word · 内容预览</span>
      <a className="text-button" href={url} download={name}><Download size={14} /> 下载原件</a>
    </div>
    {state.error ? <p className="inline-error" role="alert">{state.error}</p>
      : state.content ? <div className="word-document-sheet">{state.content}</div>
        : <p className="form-hint" role="status">正在读取 Word 文档…</p>}
  </div>;
}
