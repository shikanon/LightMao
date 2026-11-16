// Explicitly authored native media, never a forged saved receipt. Matroska
// stores each PCM packet's PTS directly, including a backwards jump that an
// ordinary FFmpeg mux would clamp. Both PCM and JPEGs are actually decoded.
import { readFile, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { runMediaProcess } from '../apps/agent/media-runtime.ts';
import type { IsolatedExecutor } from '../apps/agent/isolation.ts';

const element = (id: string, data: Buffer) => {
  let n = 1; while (data.length >= 2 ** (7 * n) - 1) n++;
  const size = Buffer.alloc(n); let v = BigInt(data.length) | (1n << BigInt(7 * n));
  for (let i = n - 1; i >= 0; i--) { size[i] = Number(v & 255n); v >>= 8n; }
  return Buffer.concat([Buffer.from(id, 'hex'), size, data]);
};
const uint = (id: string, v: number) => {
  let n = 1; while (v >= 2 ** (8 * n)) n++;
  const b = Buffer.alloc(n); for (let i = n - 1; i >= 0; i--) { b[i] = v % 256; v = Math.floor(v / 256); }
  return element(id, b);
};
const text = (id: string, v: string) => element(id, Buffer.from(v));
const floating = (id: string, v: number) => {
  const b = Buffer.alloc(8); b.writeDoubleBE(v); return element(id, b);
};
const group = (id: string, ...items: Buffer[]) => element(id, Buffer.concat(items));
const packet = (track: number, micros: number, bytes: Buffer) => group('1f43b675', uint('e7', micros),
  element('a3', Buffer.concat([Buffer.from([0x80 | track, 0, 0, 0x80]), bytes])));

export async function writeNativePartialAvFixture(
  executor: IsolatedExecutor, binary: { path: string; sha256: string }, root: string,
) {
  await runMediaProcess(executor, binary, root, [
    '-f', 'lavfi', '-i', 'testsrc2=size=160x90:rate=60:duration=0.12',
    '-frames:v', '8', '-c:v', 'mjpeg', 'partial-video-%02d.jpg',
  ], undefined, 30000, { maxOutputBytes: 1024 * 1024, stderrLine: () => {} });
  const pictures = await Promise.all(Array.from({ length: 8 }, (_, i) =>
    readFile(join(root, `partial-video-${String(i + 1).padStart(2, '0')}.jpg`))));
  const clusters: Buffer[] = [];
  let image = 0;
  for (let n = 0; n < 5760;) {
    while (image < pictures.length && n >= Math.round(image * 48000 / 60)) {
      clusters.push(packet(1, 2_000_000 + Math.round(image * 1_000_000 / 60), pictures[image])); image++;
    }
    // Packet 1 falls outside the selected 2..2.12s window. Packets 2+
    // resume at packet 1's PTS, but their decoded-frame positions retain
    // that one omitted sample. 48kHz -> 24kHz rounding coalesces the model
    // branch; its native frame-order address is therefore not continuous.
    const pts = n === 1 ? 2_200_000 :
      2_000_000 + Math.round((n ? n - 1 : 0) * 1_000_000 / 48000) + (n >= 3000 ? 8000 : 0);
    const count = n < 3 ? 1 : n === 3 ? 2997 : 2760;
    const pcm = Buffer.alloc(count * 2);
    for (let i = 0; i < count; i++) pcm.writeInt16LE(
      Math.round(4096 * Math.sin((n + i) * 2 * Math.PI * 880 / 48000)), i * 2);
    clusters.push(packet(2, pts, pcm));
    n += count;
  }
  while (image < pictures.length) {
    clusters.push(packet(1, 2_000_000 + Math.round(image * 1_000_000 / 60), pictures[image])); image++;
  }
  const ebml = group('1a45dfa3', uint('4286', 1), uint('42f7', 1), uint('42f2', 4), uint('42f3', 8),
    text('4282', 'matroska'), uint('4287', 4), uint('4285', 2));
  const info = group('1549a966', uint('2ad7b1', 1000), floating('4489', 2_220_000),
    text('4d80', 'LightMao explicit native control'), text('5741', 'LightMao explicit native control'));
  const tracks = group('1654ae6b',
    group('ae', uint('d7', 1), uint('73c5', 1), uint('83', 1), text('86', 'V_MJPEG'),
      uint('23e383', 16_666_667), group('e0', uint('b0', 160), uint('ba', 90))),
    group('ae', uint('d7', 2), uint('73c5', 2), uint('83', 2), text('86', 'A_PCM/INT/LIT'),
      group('e1', floating('b5', 48000), uint('9f', 1), uint('6264', 16))));
  const path = join(root, 'partial-native.mkv');
  await writeFile(path, Buffer.concat([ebml, group('18538067', info, tracks, ...clusters)]), { flag: 'wx', mode: 0o600 });
  return path;
}
