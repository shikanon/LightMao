import { createHash } from 'node:crypto';
import { z } from 'zod';
import { resourcePath } from './resource-leases.ts';
import { projectFileDigest, writeProjectFile } from './sandbox.ts';

export const webAudioRuntimeInput = z.object({
  mode: z.literal('web-audio-runtime'),
  outputDir: z.string().min(1).max(300).refine((dir) => !dir.endsWith('/')),
}).strict();

const source = `// LightMao Web Audio runtime
export function createGameAudio({ music, musicGain = 0.3, effects = {} } = {}) {
  function track(url, gain, maxVoices) {
    if (!url || !Number.isFinite(gain) || gain < 0 || gain > 1 ||
        !Number.isInteger(maxVoices) || maxVoices < 1 || maxVoices > 8)
      throw new Error('Invalid audio track, gain or voice limit');
    return { url, gain, maxVoices, active: new Set() };
  }
  const bgm = music ? track(music, musicGain, 1) : null;
  const clips = new Map(Object.entries(effects).map(([name, { url, gain = 0.5, maxVoices = 2 }]) =>
    [name, track(url, gain, maxVoices)]));
  const tracks = bgm ? [bgm, ...clips.values()] : [...clips.values()];
  const loadingAbort = new AbortController();
  let ctx, loop, wantsMusic = false, disposed = false;

  function start(clip, repeat) {
    const voice = ctx.createBufferSource();
    const gain = ctx.createGain();
    voice.buffer = clip.buffer;
    voice.loop = repeat;
    gain.gain.value = clip.gain;
    voice.connect(gain).connect(ctx.destination);
    clip.active.add(voice);
    voice.onended = () => {
      clip.active.delete(voice);
      voice.disconnect();
      gain.disconnect();
    };
    voice.start();
    return voice;
  }

  function syncMusic() {
    if (!disposed && wantsMusic && bgm?.buffer && ctx.state === 'running' && !loop)
      loop = start(bgm, true);
  }

  function load(clip) {
    if (clip.buffer) return Promise.resolve();
    if (clip.loading) return clip.loading;
    clip.error = undefined;
    clip.loading = fetch(clip.url, { signal: loadingAbort.signal })
      .then(response => {
        if (!response.ok) throw new Error('Audio HTTP ' + response.status);
        return response.arrayBuffer();
      })
      .then(bytes => ctx.decodeAudioData(bytes))
      .then(buffer => {
        if (disposed) throw new Error('Audio player disposed');
        clip.buffer = buffer;
        syncMusic();
      })
      .catch(error => {
        clip.error = String(error);
        throw error;
      })
      .finally(() => {
        clip.loading = undefined;
      });
    return clip.loading;
  }

  return {
    // Call synchronously from a trusted pointer or keyboard event before awaiting.
    // Enter gameplay only after this promise resolves: all clips are decoded.
    async unlock() {
      if (disposed) throw new Error('Audio player disposed');
      if (!ctx) {
        ctx = new AudioContext();
        ctx.onstatechange = syncMusic;
      }
      const resumed = ctx.resume();
      await Promise.all([resumed, ...tracks.map(load)]);
      if (disposed) throw new Error('Audio player disposed');
      if (ctx.state !== 'running') throw new Error('Audio context is not running');
      syncMusic();
    },
    startBgm() {
      if (disposed) return;
      wantsMusic = true;
      syncMusic();
    },
    stopBgm() {
      wantsMusic = false;
      if (loop) loop.stop();
      loop = undefined;
    },
    play(name) {
      const clip = clips.get(name);
      if (disposed || !clip?.buffer || ctx.state !== 'running' || clip.active.size >= clip.maxVoices)
        return false;
      start(clip, false);
      return true;
    },
    async dispose() {
      if (disposed) return;
      disposed = true;
      wantsMusic = false;
      loadingAbort.abort();
      for (const clip of tracks) {
        for (const voice of clip.active) voice.stop();
        clip.active.clear();
      }
      loop = undefined;
      if (ctx) {
        ctx.onstatechange = null;
        await ctx.close();
      }
    },
    report() {
      const state = ctx?.state ?? 'locked';
      const inspect = clip => ({ ready: !!clip.buffer, voices: clip.active.size, error: clip.error });
      return {
        state,
        music: bgm && { ...inspect(bgm), requested: wantsMusic, playing: !!loop && state === 'running' },
        effects: Object.fromEntries([...clips].map(([name, clip]) => [name, inspect(clip)])),
      };
    },
  };
}
`;

export async function installWebAudioRuntime(root: string, raw: unknown) {
  const { outputDir } = webAudioRuntimeInput.parse(raw);
  const path = resourcePath(outputDir + '/web-audio.mjs');
  const sha256 = createHash('sha256').update(source).digest('hex');
  try {
    await writeProjectFile(root, path, source, undefined, null);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== 'EEXIST') throw error;
    if ((await projectFileDigest(root, path)).sha256 !== sha256)
      throw Error('音频模块已有不同内容，请使用新目录；未覆盖');
  }
  return { protocol: 'lightmao-web-audio-v1', path, sha256, bytes: Buffer.byteLength(source) };
}
