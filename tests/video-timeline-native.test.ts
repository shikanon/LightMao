import test from 'node:test';
import assert from 'node:assert/strict';
import { createHash, randomUUID } from 'node:crypto';
import { mkdtemp, readFile, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { IsolatedExecutor } from '../apps/agent/isolation.ts';
import { detectFfmpeg, runMediaProcess } from '../apps/agent/media-runtime.ts';
import { decodedVideoTimes, prepareVideoWindow } from '../apps/agent/video-evidence.ts';
import { submitVideoObservation } from '../apps/agent/video-observation.ts';
import { perceptionInput, type PerceptionJob } from '../packages/shared/perception.ts';
import { Store } from '../packages/shared/store.ts';

const hash = (value: Buffer | string) => createHash('sha256').update(value).digest('hex');
test('real VFR and nonzero-start source frames keep their original PTS and cancellation never dispatches',
  { timeout: 90000 }, async () => {
    const directory = await mkdtemp(join(tmpdir(), 'lm-video-timeline-native-'));
    const executor = new IsolatedExecutor(join(directory, 'sandbox'));
    const store = new Store(join(directory, 'local.sqlite'));
    try {
      assert.equal((await executor.ready()).available, true);
      const binary = (await detectFfmpeg())!;
      assert(binary);
      const cases: unknown[] = [];
      let source = Buffer.alloc(0);
      for (const offset of [0, 5, 1200]) {
        const filename = `vfr-${offset}.webm`;
        await runMediaProcess(executor, binary, directory, [
          '-f', 'lavfi', '-i', 'testsrc2=size=160x96:rate=10:duration=4',
          '-vf', `select='eq(mod(n,3),0)+eq(mod(n,7),0)',setpts=PTS+${offset}/TB`,
          '-vsync', '0', '-c:v', 'libvpx-vp9', '-deadline', 'realtime', '-an', filename,
        ], undefined, 30000);
        source = await readFile(join(directory, filename));
        const nativeLog = await runMediaProcess(executor, binary, directory, [
          '-copyts', '-i', filename, '-map', '0:v:0', '-vf', 'showinfo', '-vsync', '0', '-an', '-f', 'null', '-',
        ], undefined, 30000);
        const originalPTS = decodedVideoTimes(nativeLog);
        assert.equal(originalPTS[0], offset);
        assert(new Set(originalPTS.slice(1).map((t, i) => Math.round((t - originalPTS[i]) * 1000))).size >= 3);
        const window = { startSeconds: offset + 0.5, durationSeconds: 2, fps: 5 };
        const prepared = await prepareVideoWindow({ executor, binary, folder: join(directory, 'windows'), source, window });
        const expectedPTS = originalPTS.filter((pts) => pts >= window.startSeconds &&
          pts < window.startSeconds + window.durationSeconds);
        assert.deepEqual(prepared.sample.sourceFrameSeconds, expectedPTS);
        assert(prepared.sample.mp4.frameSeconds.every((pts, i) => Math.abs(pts - expectedPTS[i] + expectedPTS[0]) < 0.00002));
        assert.equal(prepared.sample.offsetSeconds, expectedPTS[0]);
        const reopened = await prepareVideoWindow({ executor, binary, folder: join(directory, 'windows'),
          source, window, readOnly: true });
        assert.deepEqual(reopened.sample, prepared.sample); assert(reopened.bytes.equals(prepared.bytes));
        cases.push({ filename, sourceSha256: hash(source), originalPTS, window, sample: prepared.sample });
      }
      const owner = randomUUID(), project = randomUUID(), session = randomUUID(), run = randomUUID();
      const options = { owner, project, session, run, backend: 'http://uninvoked-local',
        store, executor, binary, folder: join(directory, 'observations'), source, sourceVersion: hash(source),
        mode: 'reference' as const, reference: { id: randomUUID(), source,
          window: { startSeconds: 1200.5, durationSeconds: 2, fps: 5 } },
        window: { startSeconds: 1200.5, durationSeconds: 2, fps: 5 },
        get: async () => undefined as unknown as PerceptionJob, byRequest: async () => undefined };
      let posts = 0;
      const controller = new AbortController();
      await assert.rejects(submitVideoObservation({ ...options, signal: controller.signal,
        admit: (raw) => { controller.abort(Error('cancel before dispatch')); return perceptionInput.parse(raw); },
        post: async () => { posts++; assert.fail('Cancelled request dispatched'); },
      }), /cancel before dispatch/);
      assert.equal(posts, 0); assert.equal(store.list('video-observation-intent', owner).length, 0);
      let accepted: PerceptionJob | undefined;
      await assert.rejects(submitVideoObservation({ ...options, admit: (raw) => perceptionInput.parse(raw),
        post: async (input) => {
          posts++;
          const saved = store.list<any>('video-observation-intent', owner)[0];
          accepted = { id: randomUUID(), projectId: input.projectId, sessionId: input.sessionId,
            runId: input.runId, requestId: input.requestId, purpose: input.purpose,
            sourceVersion: input.sourceVersion, referenceVersion: input.referenceVersion, inputSha256: saved.inputSha256,
            inputManifest: saved.expectedManifest, model: 'uninvoked-fixture', status: 'unknown',
            createdAt: new Date().toISOString(), updatedAt: new Date().toISOString() };
          throw Error('lost acknowledgement');
        },
      }), /lost acknowledgement/);
      const recovered = await submitVideoObservation({ ...options, run: randomUUID(),
        admit: () => assert.fail('Repeated intent should not admit another submission'),
        post: async () => assert.fail('Lost acknowledgement replayed'),
        byRequest: async (query) => { assert.equal(query.runId, run); return accepted; },
      });
      assert.equal(recovered.job.id, accepted!.id); assert.equal(recovered.job.status, 'unknown'); assert.equal(posts, 1);
      await assert.rejects(submitVideoObservation({ ...options,
        admit: () => assert.fail('Repeated intent should be read-only'),
        post: async () => assert.fail('Mismatched receipt replayed'),
        get: async () => ({ ...accepted!, id: randomUUID() }),
      }), /回执待核对/);
      assert.equal(posts, 1);
      const concurrentOptions = { ...options, session: randomUUID() };
      let concurrentPosts = 0;
      let concurrentJob: PerceptionJob | undefined;
      const submitConcurrent = () => submitVideoObservation({ ...concurrentOptions,
        admit: (raw) => perceptionInput.parse(raw),
        post: async (input) => {
          concurrentPosts++;
          const saved = store.list<any>('video-observation-intent', owner)
            .find((intent) => intent.requestId === input.requestId)!;
          concurrentJob = { id: randomUUID(), projectId: input.projectId, sessionId: input.sessionId,
            runId: input.runId, requestId: input.requestId, purpose: input.purpose,
            sourceVersion: input.sourceVersion, inputSha256: saved.inputSha256,
            inputManifest: saved.expectedManifest, model: 'uninvoked-fixture', status: 'unknown',
            createdAt: new Date().toISOString(), updatedAt: new Date().toISOString() };
          return concurrentJob;
        },
        get: async () => concurrentJob!, byRequest: async () => concurrentJob,
      });
      const simultaneous = await Promise.all([submitConcurrent(), submitConcurrent()]);
      assert.equal(concurrentPosts, 1, 'Concurrent independent service calls must reserve the same intent before POST');
      assert.equal(simultaneous[0].job.id, simultaneous[1].job.id);
      await writeFile(join(directory, 'receipt.json'), JSON.stringify({
        protocol: 'video-timeline-native-v1', syntheticFixture: true, cases,
        providerCalls: 0, rootSourceWrites: 0, cancellationPreventedDispatch: true,
        simulatedLostAckPosts: posts, recoveryJobId: accepted!.id,
        simulatedConcurrentPosts: concurrentPosts, acceptance: false,
      }, null, 2), { flag: 'wx', mode: 0o600 });
      console.log(JSON.stringify({ receipt: join(directory, 'receipt.json'), passed: true, providerCalls: 0 }));
    } finally { await executor.close(); store.close(); }
  });
