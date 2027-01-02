import assert from 'node:assert/strict';
import { mkdir, mkdtemp, realpath, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import type { AssistantMessage, ToolCall } from '@earendil-works/pi-ai';
import { Store } from '../packages/shared/store.ts';
import { ToolContextArchive } from '../apps/agent/tool-context.ts';
import { ConversationAttachmentService } from '../apps/agent/conversation-attachments.ts';
import { IsolatedExecutor } from '../apps/agent/isolation.ts';
import { ReviewHistory, visualHash } from '../apps/agent/visual-review-history.ts';
import { perceptionInput } from '../packages/shared/perception.ts';
import { createVisualReviewTools } from '../apps/agent/visual-review-tools.ts';
import { VisualArtifacts } from '../apps/agent/visual-artifacts.ts';
import { VisualRun, type VisualRunOptions } from '../apps/agent/visual-review.ts';

test(
  'a note does not break inspect or assessment; archived images, candidates and acceptance stay exact',
  { skip: process.platform !== 'darwin', timeout: 60_000 },
  async (t) => {
    const dataDir = await realpath(await mkdtemp(join(tmpdir(), 'lm-visual-revalidate-')));
    const root = join(dataDir, 'project');
    const store = new Store(join(dataDir, 'local.sqlite'));
    const executor = new IsolatedExecutor(dataDir);
    const scope = { ownerId: 'owner', sessionId: 'session', projectId: 'project', runId: 'run' };
    const options = {
      ...scope,
      store,
      executor,
      dataDir,
      root,
      apiUrl: 'https://mock.invalid',
      authorize: async () => {},
    };
    const artifacts = new VisualArtifacts(options);
    const attachments = new ConversationAttachmentService(options);
    t.after(async () => {
      await attachments.close();
      await executor.close();
      store.close();
      await rm(dataDir, { recursive: true, force: true });
    });
    await mkdir(root);
    await writeFile(join(root, 'index.html'), '<h1>Hello</h1>');
    const signal = new AbortController().signal;
    const run = new VisualRun({
      ...options,
      history: new ReviewHistory(store),
      artifacts,
      attachments,
      signal,
      canReadPixels: async () => true,
      target: () => ({ objective: '制作网页' }),
      referenceIds: new Set(),
      assetIds: new Set(),
    } as unknown as VisualRunOptions);
    const [capture, inspect, review] = createVisualReviewTools(run, [
      'capture_visual_output',
      'inspect_visual_frame',
      'review_visual_output',
    ]);
    await assert.rejects(capture.execute('call', { path: 'index.html' }, signal), /绝对路径/);
    const path = join(root, 'index.html');
    const captured = (await capture.execute('call', {
      path, checks: { review: true }, viewports: [{ width: 480, height: 360 }],
    }, signal)).details as Awaited<ReturnType<VisualRun['capture']>>;
    assert.equal(captured.input.path, path);
    assert.equal(captured.basicCheck.path, path);
    const candidate = await artifacts.experiment(captured.id, {
      path: 'index.html',
      edits: [{ oldText: 'Hello', newText: 'Welcome' }],
    });
    const latest = { artifactId: 'latest' };
    const call: ToolCall = {
      id: 'pixels',
      name: inspect.name,
      type: 'toolCall',
      arguments: latest,
    };
    const prepared = inspect.prepareArguments!(latest) as Record<string, string>;
    assert.deepEqual(prepared, { artifactId: captured.id, frameId: 'frame-1' });
    await writeFile(join(root, 'notes.md'), 'unrelated');
    await assert.rejects(artifacts.verifyCurrent(captured.id), /工程已变化/);
    await assert.rejects(artifacts.verifyCurrent(candidate.id, signal, 'inspect'), /工程已变化/);
    await assert.rejects(artifacts.promote(candidate.id), /工程已变化/);
    const result = await inspect.execute(call.id, prepared, signal);
    assert.match(JSON.stringify(result.details), /basicCheck/);
    const archive = new ToolContextArchive(store);
    const detail = archive.save(
      scope,
      { ...call, arguments: prepared },
      result,
      false,
      new Date().toISOString(),
      latest,
    );
    const reply = {
      role: 'toolResult' as const,
      toolCallId: call.id,
      toolName: inspect.name,
      isError: false,
      timestamp: Date.now(),
      ...archive.result(detail),
    };
    assert.ok(reply.content.some((x) => x.type === 'image'));
    assert.ok(reply.content.some((x) => x.type === 'text' && x.text.includes('basicCheck')));
    const message = {
      role: 'assistant',
      content: [call],
      stopReason: 'toolUse',
      timestamp: Date.now(),
    } as AssistantMessage;
    archive.normalize([message, reply], scope);
    assert.throws(() =>
      archive.normalize(
        [{ ...message, content: [{ ...call, arguments: { ...latest, frameId: 2 } }] }, reply],
        scope,
      ),
    );

    const refreshed = await artifacts.verifyCurrent(captured.id, signal, 'assess');
    assert.ok(refreshed);
    assert.notEqual(refreshed.id, captured.id);
    assert.notEqual(refreshed.sourceSha256, captured.sourceSha256);
    assert.equal(artifacts.get(captured.id).sourceSha256, captured.sourceSha256);
    assert.deepEqual(
      await artifacts.readFrame(refreshed.id, 'frame-1'),
      await artifacts.readFrame(captured.id, 'frame-1'),
    );
    await artifacts.verifyCurrent(refreshed.id, signal);
    assert.deepEqual(
      await new VisualArtifacts(options).verifyCurrent(captured.id, signal, 'assess'),
      refreshed,
    );
    let posts = 0;
    let completed: unknown;
    let recover = false;
    t.mock.method(globalThis, 'fetch', async (_url: URL, init: RequestInit) => {
      if (init.method === 'POST') {
        posts++;
        const input = perceptionInput.parse(JSON.parse(String(init.body)));
        const { projectId, sessionId, runId, requestId, purpose, sourceVersion, frames } = input;
        const criteria = input.visualReview!.criteria;
        completed = {
          id: 'test-job',
          projectId,
          sessionId,
          runId,
          requestId,
          purpose,
          sourceVersion,
          inputSha256: visualHash({ ...input, requestId: undefined }),
          inputManifest: frames.map((f) => ({
            kind: 'image',
            id: f.id,
            sha256: visualHash(Buffer.from(f.data, 'base64')),
          })),
          model: 'fixture',
          status: 'completed',
          visualReview: { contextSha256: visualHash(input.visualReview) },
          result: {
            summary: '观察',
            unknowns: [],
            visualReview: {
              preferred: 'a',
              findings: criteria.map((_, i) => ({
                index: i + 1,
                status: 'met',
                observation: '可见',
                evidenceIds: frames.map((f) => f.id),
              })),
            },
          },
        };
      }
      if (recover) return Response.json(completed);
      throw Error('simulated lost response');
    });
    for (let i = 0; i < 2; i++) {
      const answer = await review.execute('review' + i, latest, signal);
      assert.equal((answer.details as { outcome: string }).outcome, 'unknown');
      assert.partialDeepStrictEqual(answer.details, {
        basicChecks: { baseline: { passed: true, artifactId: refreshed.id } },
      });
    }
    assert.equal(posts, 1);
    assert.equal((completed as { sourceVersion: string }).sourceVersion, refreshed.sourceSha256);
    assert.equal(run.list().pending?.baseId, refreshed.id);
    recover = true;
    const receipt = (await review.execute('recover', latest, signal)).details;
    assert.partialDeepStrictEqual(receipt, {
      artifactId: refreshed.id,
      revalidatedFrom: captured.id,
    });
    const proof = (await run.check(['index.html']))!.get('index.html')!;
    run.options.history.verifyProof(scope, proof, refreshed.sourceSha256);
    assert.throws(() => run.options.history.verifyProof(scope, proof, captured.sourceSha256));
    await writeFile(join(root, 'notes.md'), 'another note');
    await assert.rejects(review.execute('duplicate', latest, signal), /原版画面已经送审/);
    await writeFile(join(root, 'notes.md'), 'unrelated');
    await writeFile(join(root, 'lazy.js'), '// new resource');
    await assert.rejects(
      inspect.execute('changed', prepared, signal),
      /capture_visual_output.*index.html/,
    );
    await assert.rejects(
      review.execute('changed', latest, signal),
      /capture_visual_output.*index.html/,
    );
    assert.equal(posts, 1);
    await rm(join(root, 'lazy.js'));
    await writeFile(
      join(dataDir, 'visual-artifact-' + captured.id, captured.frames[0].sha256),
      'tampered',
    );
    await assert.rejects(artifacts.verifyCurrent(refreshed.id), /校验失败/);
  },
);
