// Only the input bytes enter FFmpeg's private in-memory filesystem. Never mount
// a project directory, pass user filenames as arguments or launch a subprocess.
const { parentPort, workerData } = require('node:worker_threads');
const { readFileSync } = require('node:fs');
const { join } = require('node:path');
const { pathToFileURL } = require('node:url');
const createCore = require('./ffmpeg-core.cjs');

async function convert(source) {
  // The single-threaded Emscripten build expects a web worker location.
  globalThis.self = { location: { href: pathToFileURL(__filename).href } };
  const core = await createCore({
    wasmBinary: readFileSync(join(__dirname, 'ffmpeg-core.wasm')),
  });
  core.FS.writeFile('input', source, { canOwn: true });
  const options = [
    '-v',
    'error',
    '-protocol_whitelist',
    'file',
    '-format_whitelist',
    'wav,mp3,aac,mov,mp4,m4a,3gp,3g2,mj2,ogg,flac,matroska,webm,aiff',
  ];
  core.ffprobe(
    ...options,
    '-show_entries',
    'format=duration:stream=codec_type:stream_disposition=attached_pic',
    '-of',
    'json',
    '-o',
    'metadata.json',
    'input',
  );
  const info = JSON.parse(core.FS.readFile('metadata.json', { encoding: 'utf8' }));
  const duration = Number(info.format?.duration);
  if (
    !info.streams?.some((s) => s.codec_type === 'audio') ||
    info.streams.some((s) => s.codec_type === 'video' && !s.disposition?.attached_pic)
  )
    return { error: '请选择有效音频文件，视频不能作为纯音频导入。' };
  if (!Number.isFinite(duration) || duration <= 0 || duration > 1800)
    return { error: '请上传时长可识别、且不超过 30 分钟的音频。' };

  // Decode once for both playback and the same first/last excerpts as on macOS.
  const offsets = [0];
  if (duration > 45) offsets.push(Math.round(Math.max(30, duration - 20) * 1000) / 1000);
  const audio = ['-map', '0:a:0', '-map_metadata', '-1', '-vn'];
  const outputs = offsets.flatMap((offset, i) => [
    ...audio,
    '-ss',
    String(offset),
    '-t',
    i ? '20' : '30',
    '-ac',
    '1',
    '-ar',
    '16000',
    '-c:a',
    'pcm_s16le',
    'audio-' + i + '.wav',
  ]);
  core.reset();
  const status = core.exec(
    ...options,
    '-xerror',
    '-i',
    'input',
    ...audio,
    '-t',
    '1801',
    '-ac',
    '2',
    '-ar',
    '44100',
    '-c:a',
    'libmp3lame',
    '-b:a',
    '96k',
    'preview.mp3',
    ...outputs,
  );
  if (status !== 0) throw Error('decode');
  const preview = core.FS.readFile('preview.mp3');
  if (!preview.length || preview.length > 1800 * 12000 + 4096) throw Error('preview size');
  const samples = offsets.map((offset, i) => ({
    offset,
    bytes: core.FS.readFile('audio-' + i + '.wav'),
  }));
  return { duration, preview, samples };
}

convert(workerData).then(
  (result) => parentPort.postMessage(result),
  () => parentPort.postMessage({ error: '音频解码失败，请检查文件是否损坏或更换音频格式。' }),
);
