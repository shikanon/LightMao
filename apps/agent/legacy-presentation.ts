// MS-PPT binary presentations can contain obsolete slide versions from fast saves.
// Start at Current User and use only live records from the latest persist directory.
export function legacyPresentation(data: Buffer, user: Buffer) {
  const invalid = () => Error('旧版演示文稿的记录损坏或不受支持');
  let budget = 500000;
  function record(pos: number, limit = data.length) {
    if (--budget < 0 || pos + 8 > limit) throw invalid();
    const start = pos + 8,
      end = start + data.readUInt32LE(pos + 4);
    if (end > limit) throw invalid();
    return { start, end, type: data.readUInt16LE(pos + 2), flags: data.readUInt16LE(pos) };
  }
  type RecordHeader = ReturnType<typeof record>;
  function* children(parent: RecordHeader) {
    for (let pos = parent.start; pos + 8 <= parent.end;) {
      const item = record(pos, parent.end);
      yield item;
      pos = item.end;
    }
  }
  const offsets = new Map<number, number>();
  let documentId = 0;
  const seen = new Set<number>();
  for (let pos = user.readUInt32LE(16); pos;) {
    if (seen.has(pos)) throw invalid();
    seen.add(pos);
    const edit = record(pos);
    if (edit.type !== 4085 || edit.end - edit.start < 24) throw invalid();
    documentId ||= data.readUInt32LE(edit.start + 16);
    const dir = record(data.readUInt32LE(edit.start + 12));
    if (dir.type !== 6002 && dir.type !== 6001) throw invalid();
    for (let i = dir.start; i < dir.end;) {
      const entry = data.readUInt32LE(i);
      i += 4;
      const count = entry >>> 20,
        first = entry & 0xfffff;
      if (i + 4 * count > dir.end || (budget -= count) < 0) throw invalid();
      for (let j = 0; j < count; j++, i += 4)
        if (!offsets.has(first + j)) offsets.set(first + j, data.readUInt32LE(i));
    }
    pos = data.readUInt32LE(edit.start + 8);
  }
  function resolve(id: number) {
    const pos = offsets.get(id);
    if (pos === undefined) throw invalid();
    return record(pos);
  }
  const doc = resolve(documentId);
  if (doc.type !== 1000) throw invalid();
  let size = 0;
  function extract(item: RecordHeader, out: string[], depth = 0) {
    if (depth > 48) throw invalid();
    const { start, end, type, flags } = item;
    if (type === 4000 || type === 4008) {
      if ((size += end - start) > 32 * 1024 * 1024) throw invalid();
      const text = data
        .toString(type === 4000 ? 'utf16le' : 'latin1', start, end)
        .replace(/[\r\v]/g, '\n')
        .replace(/\0/g, '');
      if (text.trim()) out.push(text);
    } else if ((flags & 15) === 15 || type === 0xf00d) {
      for (const sub of children(item)) extract(sub, out, depth + 1);
    }
  }
  const slides: string[][] = [],
    notes: string[][] = [];
  for (const list of children(doc)) {
    if (list.type !== 4080) continue;
    const kind = list.flags >>> 4;
    if (kind !== 0 && kind !== 2) continue;
    let current: string[] | undefined;
    for (const item of children(list)) {
      if (item.type === 1011) {
        const part = resolve(data.readUInt32LE(item.start));
        if (part.type !== (kind === 0 ? 1006 : 1008)) throw invalid();
        current = [];
        (kind === 0 ? slides : notes).push(current);
        extract(part, current);
      } else if (current) extract(item, current);
    }
  }
  if (![...slides, ...notes].some((x) => x.length)) return '';
  return [slides, notes]
    .flatMap((group, k) =>
      group.flatMap((lines, i) =>
        lines.length ? ['[' + (k ? '备注' : '幻灯片') + ' ' + (i + 1) + ']', ...lines] : [],
      ),
    )
    .join('\n');
}
