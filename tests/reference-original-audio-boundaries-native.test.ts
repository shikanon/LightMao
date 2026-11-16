// Native codec/time boundaries, with explicitly authored recordings. These
// controls do not claim game audio, perceived event identity or synchrony.
import test from 'node:test';
import assert from 'node:assert/strict';
import { createHash, randomUUID } from 'node:crypto';
import { mkdtemp, realpath, mkdir, readFile, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { Store } from '../packages/shared/store.ts';
import { ProjectService } from '../apps/agent/projects.ts';
import { IsolatedExecutor } from '../apps/agent/isolation.ts';
import { TraceService } from '../apps/agent/trace.ts';
import { ReferenceMediaService } from '../apps/agent/reference-media.ts';
import { createPerceptionTools } from '../apps/agent/perception-tools.ts';
import { detectFfmpeg, runMediaProcess } from '../apps/agent/media-runtime.ts';
import type { ReferenceMedia } from '../packages/shared/perception.ts';

const sha = (v: string | Uint8Array) => createHash('sha256').update(v).digest('hex');
test('original reference signal preserves real PTS gaps/overlaps and a complete30 minute PCM parent',
  { timeout: 120000 }, async () => {
  const root = await realpath(await mkdtemp('/tmp/lm-reference-original-audio-boundaries-'));
  const store = new Store(join(root, 'local.sqlite')), executor = new IsolatedExecutor(join(root, 'runtime'));
  await executor.ready();
  const binary = await detectFfmpeg(); assert(binary);
  const projects = new ProjectService(store, root), owner = randomUUID();
  const project = await projects.create(owner, { name: 'Explicit native audio boundary controls',
    description: 'Local unbilled native codec and timestamp controls', engine: 'Web' });
  const references = new ReferenceMediaService(store, root, projects, executor,
    'http://127.0.0.1:1', new TraceService(store), binary.path);
  const pins = ['apps/agent/reference-original-audio.ts', 'apps/agent/audiovisual-audio-signal.ts',
    'apps/agent/reference-media.ts', 'apps/agent/perception-tools.ts', 'packages/shared/wav.ts',
    'tests/reference-original-audio-boundaries-native.test.ts'];
  const sources = () => Promise.all(pins.map(async path => ({ path, sha256: sha(await readFile(path)) })));
  const sourceAtStart = await sources(), controls: any[] = [];
  let passed = false;
  try {
    for (const [name, args] of [
      ['thirty-minute', ['-f', 'lavfi', '-i', 'anullsrc=r=8000:cl=mono:d=1800', '-c:a', 'flac', 'long.flac']],
      ['gap-overlap', ['-f', 'lavfi', '-i', 'sine=frequency=880:duration=0.35:sample_rate=44100',
        '-af', "asetpts='PTS+0.008*mod(floor(N/1024),2)/TB'", '-c:a', 'pcm_s16le', 'gaps.nut']],
      ['unsupported-rate', ['-f', 'lavfi', '-i', 'anullsrc=r=96000:cl=mono:d=0.1', '-c:a', 'flac', 'rate.flac']],
    ] as const) {
      await runMediaProcess(executor, binary, root, [...args], undefined, 60000, {
        maxOutputBytes: 1024 * 1024, stderrLine: () => {},
      });
      const bytes = await readFile(join(root, args.at(-1)!));
      const r: ReferenceMedia = { id: randomUUID(), projectId: project.id, name, mime: 'audio/x-control',
        sha256: sha(bytes), bytes: bytes.length, createdAt: new Date().toISOString(),
        status: 'ready', hasAudio: true, frames: [], audios: [] };
      const folder = join(root, 'reference-media', sha(owner), r.id);
      await mkdir(folder, { recursive: true }); await writeFile(join(folder, 'original'), bytes);
      store.put('reference-media', owner, { ...r, ownerId: owner });
      const tool = createPerceptionTools({ references, playtests: {} as any, owner, project: project.id,
        referenceIds: new Set([r.id]), session: randomUUID(), run: randomUUID(), token: 'explicit-no-network-control',
        allowed: ['list_references'], runs: new Set(),
      })[0];
      const value = async (args: any) => {
        const part = (await tool.execute('native-control', args)).content[0];
        assert.equal(part.type, 'text');
        assert(part.type === 'text'); return JSON.parse(part.text);
      };
      const before = store.list('reference-original-audio', owner).length;
      const parent = await value({ view: 'audio_signal_parent', referenceId: r.id });
      if (name === 'unsupported-rate') {
        assert.match(parent.error, /格式不支持/);
        assert.equal(store.list('reference-original-audio', owner).length, before);
        controls.push({ name, reference: r, sourcePath: join(folder, 'original'), refusal: parent }); continue;
      }
      assert(!parent.error, parent.error);
      const receipt = parent.parent;
      const selection = { parentReceiptId: receipt.id, parentReceiptSha256: receipt.manifestSha256,
        startSample: name === 'thirty-minute' ? receipt.sampleRate * 1799 : 0,
        endSample: receipt.frameCount, blockSamples: 480, rmsThreshold: .02 };
      if (name === 'thirty-minute') {
        assert.equal(receipt.sampleRate, 8000); assert.equal(receipt.channels, 1);
        assert.equal(receipt.frameCount, 8000 * 1800);
      }
      const pages: any[] = [];
      for (let offset = 0; ;) {
        const p = await value({ view: 'audio_signal', referenceId: r.id, audioSignal: selection, offset, limit: 16 });
        assert(!p.error, p.error); pages.push(p);
        if (p.nextOffset === null) break; offset = p.nextOffset;
      }
      const rows = pages.flatMap(p => p.rows);
      if (name === 'gap-overlap') {
        assert(rows.some(r => r.previous === 'gap')); assert(rows.some(r => r.previous === 'overlap'));
        assert(rows.filter(r => r.previous === 'gap' || r.previous === 'overlap').every(r => r.transition === 'discontinuous'));
      } else assert(rows.every(r => r.rms === 0 && r.peak === 0 && !r.aboveThreshold));
      const files = await Promise.all(['original', 'reference-original-audio-v1/receipt.json',
        'reference-original-audio-v1/frames.json', 'reference-original-audio-v1/audio.wav'].map(async name => {
        const path = join(folder, name), bytes = await readFile(path); return { path, bytes: bytes.length, sha256: sha(bytes) };
      }));
      controls.push({ name, reference: r, parent, selection, pages, files });
    }
    assert.equal(store.list('reference-original-audio', owner).length, 2);
    assert.equal(store.list('reference-audio-timeline', owner).length, 0);
    assert.equal(store.list('reference-window-observation-intent', owner).length, 0);
    passed = true;
  } finally {
    await references.close(); await executor.close(); store.close();
    const sourceAtEnd = await sources(), evidence = join(root, 'evidence.json');
    await writeFile(evidence, JSON.stringify({ protocol: 'native-reference-original-audio-boundaries-v1',
      root, owner, project, controls, sourceAtStart, sourceAtEnd, passed,
      fixtureAuthored: true, realProviderCalls: 0, grantsAcceptance: false, fullGoalComplete: false,
    }, null, 2) + '\n');
    console.log(JSON.stringify({ evidence, passed })); assert.deepEqual(sourceAtEnd, sourceAtStart);
  }
});
