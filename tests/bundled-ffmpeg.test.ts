import { test } from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { mkdtemp, readFile, realpath, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { IsolatedExecutor } from '../apps/agent/isolation.ts';
import { detectFfmpeg } from '../apps/agent/media-runtime.ts';
import { launchShell } from '../apps/agent/shell-launcher.ts';

const platform = process.platform + '-' + process.arch;
const skip = !['darwin-arm64', 'linux-x64', 'win32-x64'].includes(platform);
const windows = process.platform === 'win32';
const directory = resolve('dist/runtime/media');
const binary = join(directory, windows ? 'ffmpeg.exe' : 'ffmpeg');
const probe = join(directory, windows ? 'ffprobe.exe' : 'ffprobe');
const run = (...args: string[]) =>
  execFileSync(binary, ['-hide_banner', ...args], {
    encoding: 'utf8',
    windowsHide: true,
    timeout: 15000,
  });

test(
  'built runtime includes the platform FFmpeg, its source notice and the editing codecs',
  { skip },
  async (t) => {
    const before = process.env.LIGHTMAO_FFMPEG_PATH;
    t.after(() => {
      if (before === undefined) delete process.env.LIGHTMAO_FFMPEG_PATH;
      else process.env.LIGHTMAO_FFMPEG_PATH = before;
    });
    delete process.env.LIGHTMAO_FFMPEG_PATH;
    const path = await realpath(binary);
    assert.deepEqual(await detectFfmpeg(), {
      path,
      sha256: createHash('sha256')
        .update(await readFile(path))
        .digest('hex'),
    });
    process.env.LIGHTMAO_FFMPEG_PATH = process.execPath;
    assert.equal((await detectFfmpeg())?.path, await realpath(process.execPath));
    assert.equal((await detectFfmpeg(binary))?.path, path);
    assert.match(
      await readFile(join(directory, 'COPYING.GPLv3'), 'utf8'),
      /GNU GENERAL PUBLIC LICENSE/,
    );
    assert.match(await readFile(join(directory, 'README.md'), 'utf8'), /jellyfin-ffmpeg\/tree\/v/);
    for (const [flag, names] of Object.entries({
      '-decoders': ['av1', 'hevc', 'h264'],
      '-encoders': ['libx264', 'aac'],
      '-filters': ['drawtext', 'subtitles', 'crop', 'scale'],
    })) {
      const list = run(flag);
      for (const name of names) assert.match(list, new RegExp('\\s' + name + '\\s'));
    }
  },
);

test(
  'full access shell can encode, probe, seek and decode an MP4 using the packaged tools',
  { skip, timeout: 30000 },
  async (t) => {
    const root = await realpath(await mkdtemp(join(tmpdir(), 'lm-ffmpeg-')));
    const executor = new IsolatedExecutor(root);
    t.after(async () => {
      await executor.close();
      await rm(root, { recursive: true, force: true });
    });
    const output = join(root, 'sample.mp4');
    const command = [
      windows ? '(Get-Command ffmpeg.exe).Source' : 'command -v ffmpeg',
      windows ? '(Get-Command ffprobe.exe).Source' : 'command -v ffprobe',
      'ffmpeg -nostdin -v error -f lavfi -i testsrc2=size=160x96:rate=10:duration=1 ' +
        '-f lavfi -i anullsrc=d=1 -c:v libx264 -pix_fmt yuv420p -c:a aac sample.mp4',
      'ffprobe -v error -show_entries format=duration -of csv=p=0 sample.mp4',
    ].join('\n');
    const job = await launchShell(executor, { root, command, fullDisk: true });
    let stdout = '',
      stderr = '';
    job.child.stdout.setEncoding('utf8').on('data', (value) => (stdout += value));
    job.child.stderr.setEncoding('utf8').on('data', (value) => (stderr += value));
    job.child.stdin.end();
    try {
      assert.equal((await job.done).code, 0, stderr);
      const [encoderPath, probePath, duration] = stdout.trim().split(/\r?\n/);
      assert.equal(await realpath(encoderPath), await realpath(binary));
      assert.equal(await realpath(probePath), await realpath(probe));
      assert(Math.abs(Number(duration) - 1) < 0.05, stdout);
      run('-v', 'error', '-xerror', '-i', output, '-f', 'null', '-');
      run(
        '-v',
        'error',
        '-ss',
        '0.50',
        '-i',
        output,
        '-frames:v',
        '1',
        '-vf',
        'crop=54:96',
        '-f',
        'rawvideo',
        '-pix_fmt',
        'rgb24',
        join(root, 'frame.rgb'),
      );
      assert.equal((await readFile(join(root, 'frame.rgb'))).length, 54 * 96 * 3);
    } finally {
      await job.close();
    }
  },
);
