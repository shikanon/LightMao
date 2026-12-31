import { execFileSync } from 'node:child_process';
import { createRequire } from 'node:module';
import { chmod, copyFile, mkdir, mkdtemp, readFile, rename, rm } from 'node:fs/promises';
import { dirname, join, resolve } from 'node:path';

// Ship the platform's matching encoder and probe without runtime npm dependencies.
const media = createRequire(new URL('../native/media/package.json', import.meta.url));
const provider = `@cherrystudio/ffmpeg-${process.platform}-${process.arch}`;
const version = media('./package.json').optionalDependencies[provider];
const binaries = ['ffmpeg', 'ffprobe'];
const executable = (name) => process.platform === 'win32' ? name + '.exe' : name;
const folder = 'dist/runtime/media';

export async function buildFfmpeg() {
  const target = resolve(folder);
  if (!version) {
    await rm(target, { recursive: true, force: true });
    console.warn(
      `No prebuilt FFmpeg for ${process.platform}-${process.arch}. Using system fallback.`,
    );
    return;
  }
  let source;
  try {
    source = dirname(media.resolve(provider + '/package.json'));
  } catch (cause) {
    throw Error(
      `Missing ${provider}@${version}. Install the workspace with pnpm install --frozen-lockfile, including optional dependencies.`,
      { cause },
    );
  }
  if (media(provider + '/package.json').version !== version)
    throw Error(`Expected locked ${provider}@${version}`);
  await mkdir(target, { recursive: true });
  for (const file of ['COPYING.GPLv3', 'README.md'])
    await copyFile(join(source, file), join(target, file));
  // Replacing a signed Mach-O in place can invalidate macOS's cached code
  // signature on subsequent builds. Publish a fresh inode atomically.
  const staging = await mkdtemp(join(target, '.stage-'));
  try {
    for (const file of binaries.map(executable)) {
      const binary = join(staging, file);
      await copyFile(join(source, file), binary);
      if (process.platform !== 'win32') await chmod(binary, 0o755);
    }
    for (const file of binaries.map(executable))
      await rename(join(staging, file), join(target, file));
  } finally {
    await rm(staging, { recursive: true, force: true });
  }
  await checkBundledFfmpeg(resolve('.'));
}

// Invoke the copied binaries directly, including after signing or producing a
// Windows app directory. A developer's PATH must not mask a broken package.
export async function checkBundledFfmpeg(appRoot) {
  const dir = join(appRoot, folder);
  for (const file of ['COPYING.GPLv3', 'README.md'])
    if (!(await readFile(join(dir, file), 'utf8')).trim())
      throw Error('Empty FFmpeg notice: ' + file);
  const run = (name, args, input) =>
    execFileSync(join(dir, executable(name)), args, {
      input,
      windowsHide: true,
      timeout: 15000,
    });
  for (const name of binaries) {
    const banner = run(name, ['-version']).toString('utf8');
    if (!banner.startsWith(name + ' version ' + version.split('-')[0]))
      throw Error('Unexpected packaged ' + name + ' version');
  }
  const sample = run('ffmpeg', [
    '-nostdin',
    '-v',
    'error',
    '-f',
    'lavfi',
    '-i',
    'color=s=64x64:d=0.1',
    '-f',
    'lavfi',
    '-i',
    'anullsrc=d=0.1',
    '-c:v',
    'libx264',
    '-c:a',
    'aac',
    '-f',
    'matroska',
    'pipe:1',
  ]);
  const streams = run(
    'ffprobe',
    ['-v', 'error', '-show_entries', 'stream=codec_name', '-of', 'json', 'pipe:0'],
    sample,
  );
  const codecs = JSON.parse(streams.toString('utf8')).streams.map((stream) => stream.codec_name);
  if (!codecs.includes('h264') || !codecs.includes('aac'))
    throw Error('Packaged ffprobe could not identify the encoded video and audio');
}
