import { z } from 'zod';

export const VIDEO_EVIDENCE_LIMITS = {
  bytes: 4 * 1024 * 1024, seconds: 30, frames: 1800, modelFps: 5,
} as const;
export const continuousVideoWindowSchema = z.object({
  startSeconds: z.number().min(0).max(1800).multipleOf(0.001),
  durationSeconds: z.number().min(0.1).max(12).multipleOf(0.001),
  fps: z.number().min(0.2).max(VIDEO_EVIDENCE_LIMITS.modelFps).default(5),
  focus: z.string().trim().min(1).max(1200).optional(),
}).strict();
export type ContinuousVideoWindow = z.infer<typeof continuousVideoWindowSchema>;
export const videoEvidenceSchema = z.object({
  id: z.string().regex(/^[\w-]{1,80}$/),
  offsetSeconds: z.number().min(0).max(86400),
  durationSeconds: z.number().positive().max(12.25),
  mime: z.literal('video/mp4'),
  fps: z.number().min(0.2).max(VIDEO_EVIDENCE_LIMITS.modelFps),
  data: z.string().min(8).max(5500000).regex(/^[A-Za-z0-9+/]+={0,2}$/),
}).strict();

type Box = { type: string; start: number; end: number; data: number };
/** Inspect a bounded, nonfragmented, self-contained H264 MP4 produced by the
 * media sandbox. Container sample tables attest to submitted timing; the host
 * separately decodes every frame before publication. No sound track is allowed. */
export function inspectEvidenceMp4(bytes: Buffer) {
  if (!bytes.length || bytes.length > VIDEO_EVIDENCE_LIMITS.bytes)
    throw Error('视频字节超出4MiB预算');
  let boxCount = 0;
  const boxes = (start: number, end: number): Box[] => {
    const found: Box[] = [];
    for (let at = start; at < end;) {
      if (++boxCount > 512 || at + 8 > end) throw Error('MP4容器边界无效');
      const size32 = bytes.readUInt32BE(at), type = bytes.toString('ascii', at + 4, at + 8);
      let size = size32, header = 8;
      if (size32 === 1) {
        if (at + 16 > end) throw Error('MP4扩展边界无效');
        const extended = bytes.readBigUInt64BE(at + 8);
        if (extended > BigInt(bytes.length)) throw Error('MP4尺寸无效');
        size = Number(extended); header = 16;
      }
      if (!size32) size = end - at;
      if (size < header || at + size > end) throw Error('MP4尺寸或边界无效');
      found.push({ type, start: at, data: at + header, end: at + size });
      at += size;
    }
    return found;
  };
  const one = (list: Box[], type: string): Box => {
    const found = list.filter((box) => box.type === type);
    if (found.length !== 1) throw Error('MP4缺少唯一' + type);
    return found[0];
  };
  const need = (box: Box, offset: number, length: number) => {
    if (box.data + offset + length > box.end) throw Error('MP4采样表截断');
  };
  const u32 = (box: Box, offset: number) => {
    need(box, offset, 4); return bytes.readUInt32BE(box.data + offset);
  };
  const top = boxes(0, bytes.length);
  const ftyp = one(top, 'ftyp');
  need(ftyp, 0, 8);
  if (top.some((box) => ['moof', 'sidx'].includes(box.type)))
    throw Error('视频证据不接受分片MP4');
  const mdats = top.filter((box) => box.type === 'mdat');
  if (!mdats.length) throw Error('MP4没有实际媒体字节');
  const movie = boxes(one(top, 'moov').data, one(top, 'moov').end);
  const tracks = movie.filter((box) => box.type === 'trak');
  if (tracks.length !== 1) throw Error('视频证据必须仅有一个视频轨道，无音轨');
  const track = boxes(tracks[0].data, tracks[0].end);
  const mdia = one(track, 'mdia'), media = boxes(mdia.data, mdia.end);
  const hdlr = one(media, 'hdlr');
  need(hdlr, 8, 4);
  if (bytes.toString('ascii', hdlr.data + 8, hdlr.data + 12) !== 'vide')
    throw Error('视频证据缺少视频轨道');
  const mdhd = one(media, 'mdhd');
  need(mdhd, 0, 1);
  const version = bytes[mdhd.data];
  if (version !== 0 && version !== 1) throw Error('MP4时间版本无效');
  const timeScale = u32(mdhd, version === 1 ? 20 : 12);
  need(mdhd, version === 1 ? 24 : 16, version === 1 ? 8 : 4);
  const durationTicks = version === 1
    ? Number(bytes.readBigUInt64BE(mdhd.data + 24)) : u32(mdhd, 16);
  if (!timeScale || !Number.isSafeInteger(durationTicks) || durationTicks <= 0)
    throw Error('MP4时长无效');
  const minf = one(media, 'minf'), info = boxes(minf.data, minf.end);
  const dinf = one(info, 'dinf'), dref = one(boxes(dinf.data, dinf.end), 'dref');
  if (u32(dref, 4) !== 1) throw Error('MP4外部引用无效');
  const refs = boxes(dref.data + 8, dref.end);
  if (refs.length !== 1 || refs[0].type !== 'url ' || u32(refs[0], 0) !== 1)
    throw Error('MP4不能引用外部媒体');
  const stbl = one(info, 'stbl'), table = boxes(stbl.data, stbl.end);
  const stsd = one(table, 'stsd');
  if (u32(stsd, 4) !== 1) throw Error('MP4编码描述无效');
  const descriptions = boxes(stsd.data + 8, stsd.end), avc = one(descriptions, 'avc1');
  need(avc, 0, 78);
  const width = bytes.readUInt16BE(avc.data + 24), height = bytes.readUInt16BE(avc.data + 26);
  if (!width || !height || width * height > 4_000_000) throw Error('MP4像素尺寸无效');
  const avcC = one(boxes(avc.data + 78, avc.end), 'avcC');
  need(avcC, 0, 7);
  if (bytes[avcC.data] !== 1 || (bytes[avcC.data + 4] & 3) !== 3)
    throw Error('MP4不是可确认H264视频');
  const stsz = one(table, 'stsz'), fixedSize = u32(stsz, 4), count = u32(stsz, 8);
  if (count < 2 || count > VIDEO_EVIDENCE_LIMITS.frames) throw Error('MP4帧数超出范围');
  need(stsz, 12, fixedSize ? 0 : count * 4);
  const sizes = Array.from({ length: count }, (_, i) => fixedSize || u32(stsz, 12 + i * 4));
  if (sizes.some((size) => !size)) throw Error('MP4存在空视频样本');
  const stts = one(table, 'stts'), entries = u32(stts, 4);
  if (!entries || entries > count) throw Error('MP4时间表无效');
  need(stts, 8, entries * 8);
  const ptsTicks: number[] = [];
  let totalTicks = 0;
  for (let i = 0; i < entries; i++) {
    const samples = u32(stts, 8 + i * 8), delta = u32(stts, 12 + i * 8);
    if (!samples || !delta || ptsTicks.length + samples > count) throw Error('MP4帧时间无效');
    for (let j = 0; j < samples; j++) { ptsTicks.push(totalTicks); totalTicks += delta; }
  }
  if (ptsTicks.length !== count || totalTicks !== durationTicks)
    throw Error('MP4帧数或时长不匹配');
  // The sandbox encoder uses no B frames or edits; presentation equals decode order.
  if (table.some((box) => box.type === 'ctts') || track.some((box) => box.type === 'edts'))
    throw Error('视频证据含未验证的重排或剪辑时间');
  const offsetsBox = one(table.filter((box) => ['stco', 'co64'].includes(box.type)), table.some((b) => b.type === 'co64') ? 'co64' : 'stco');
  const chunks = u32(offsetsBox, 4), offsetSize = offsetsBox.type === 'co64' ? 8 : 4;
  if (!chunks || chunks > count) throw Error('MP4媒体块无效');
  need(offsetsBox, 8, chunks * offsetSize);
  const offsets = Array.from({ length: chunks }, (_, i) => offsetSize === 8
    ? Number(bytes.readBigUInt64BE(offsetsBox.data + 8 + i * 8))
    : u32(offsetsBox, 8 + i * 4));
  const stsc = one(table, 'stsc'), groups = u32(stsc, 4);
  if (!groups || groups > chunks) throw Error('MP4媒体索引无效');
  need(stsc, 8, groups * 12);
  const mappings = Array.from({ length: groups }, (_, i) => ({
    first: u32(stsc, 8 + i * 12), samples: u32(stsc, 12 + i * 12),
    description: u32(stsc, 16 + i * 12),
  }));
  if (mappings[0].first !== 1 || mappings.some((m, i) =>
    !m.samples || m.description !== 1 || m.first > chunks || (i && m.first <= mappings[i - 1].first)))
    throw Error('MP4媒体索引次序无效');
  let sample = 0, group = 0, previousEnd = 0;
  for (let i = 0; i < chunks; i++) {
    if (mappings[group + 1]?.first === i + 1) group++;
    const offset = offsets[i], n = mappings[group].samples;
    if (sample + n > count) throw Error('MP4样本索引越界');
    const length = sizes.slice(sample, sample + n).reduce((a, b) => a + b, 0);
    if (!Number.isSafeInteger(offset) || offset < previousEnd ||
      !mdats.some((mdat) => offset >= mdat.data && offset + length <= mdat.end))
      throw Error('MP4样本不在原始媒体字节中');
    previousEnd = offset + length; sample += n;
  }
  if (sample !== count) throw Error('MP4存在未索引视频样本');
  const durationSeconds = totalTicks / timeScale;
  if (durationSeconds > VIDEO_EVIDENCE_LIMITS.seconds + 0.25) throw Error('视频实际时长超出预算');
  return {
    codec: 'h264' as const, width, height, frameCount: count, durationSeconds,
    frameSeconds: ptsTicks.map((pts) => pts / timeScale),
    audioCaptured: false as const,
  };
}
