import { extname, isAbsolute } from 'node:path';
import { unzipSync } from 'fflate';
import { projectPathPartBlocked } from './missing-directory-observation.ts';

const sensitiveName =
  /^(?:passwords?|secrets?|credentials?|(?:access[-_]?|auth[-_]?|refresh[-_]?)?tokens?|cookies?|(?:private|api)[-_]?keys?|service[-_]?accounts?|id_(?:rsa|dsa|ecdsa|ed25519))(?:[._-]|$)|\.(?:pem|p12|key|pfx)$/i;

export function visualPathAllowed(path: string) {
  return (
    path.length <= 400 &&
    !isAbsolute(path) &&
    !/[\\\u0000-\u001f\u007f:?#]/u.test(path) &&
    path
      .split('/')
      .every((part) => !!part && !projectPathPartBlocked(part) && !sensitiveName.test(part))
  );
}

export const visualMime = new Map([
  ['.png', 'image/png'],
  ['.jpg', 'image/jpeg'],
  ['.jpeg', 'image/jpeg'],
  ['.webp', 'image/webp'],
  ['.pdf', 'application/pdf'],
  ['.pptx', 'application/vnd.openxmlformats-officedocument.presentationml.presentation'],
]);

/** Binary candidates are always decoded/rendered in isolation before publication.
 * Check the same format at both the experiment and the file worker boundaries.
 * Only inspect the ZIP directory here. Never extract a project-supplied entry. */
export function verifyVisualFormat(path: string, bytes: Buffer) {
  const mime = visualMime.get(extname(path).toLowerCase());
  if (bytes.length > 20 * 1024 * 1024 || !bytes.length || !mime)
    throw Error('仅支持 20 MiB 内的 PNG、JPEG、WebP、PDF 或 PPTX 文件');
  const text = (start: number, end: number) => bytes.subarray(start, end).toString('latin1');
  switch (mime) {
    case 'image/png':
      if (
        bytes.length >= 45 &&
        bytes.subarray(0, 8).equals(Buffer.from([137, 80, 78, 71, 13, 10, 26, 10])) &&
        text(12, 16) === 'IHDR' &&
        text(-8, -4) === 'IEND'
      )
        return mime;
      break;
    case 'image/jpeg':
      if (text(0, 3) === '\xff\xd8\xff' && text(-2, bytes.length) === '\xff\xd9') return mime;
      break;
    case 'image/webp':
      if (
        text(0, 4) === 'RIFF' &&
        text(8, 12) === 'WEBP' &&
        bytes.readUInt32LE(4) + 8 === bytes.length &&
        ['VP8 ', 'VP8L', 'VP8X'].includes(text(12, 16))
      )
        return mime;
      break;
    case 'application/pdf':
      if (/^%PDF-[12]\.\d/.test(text(0, 8)) && text(-1024, bytes.length).includes('%%EOF'))
        return mime;
      break;
    default: {
      if (text(0, 4) !== 'PK\x03\x04') break;
      const parts = new Set<string>();
      let expanded = 0;
      unzipSync(bytes, {
        filter(entry) {
          const name = entry.name.toLowerCase();
          expanded += entry.originalSize;
          if (
            parts.size >= 4096 ||
            parts.has(name) ||
            expanded > 128 * 1024 * 1024 ||
            name.length > 500 ||
            /(^\/|\\|\x00|(^|\/)\.\.?\/|vbaproject|activex|embeddings\/)/.test(name)
          )
            throw Error('不支持包含活动对象、异常路径或超大内容的 PPTX');
          parts.add(name);
          return false;
        },
      });
      if (
        parts.has('[content_types].xml') &&
        parts.has('ppt/presentation.xml') &&
        [...parts].some((p) => /^ppt\/slides\/slide\d+\.xml$/.test(p))
      )
        return mime;
    }
  }
  throw Error('作品字节不符合声明的文件格式，未验证');
}
