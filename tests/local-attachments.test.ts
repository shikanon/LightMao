import { test, type TestContext } from 'node:test';
import assert from 'node:assert/strict';
import { createHash, randomUUID } from 'node:crypto';
import { mkdir, mkdtemp, readFile, realpath, rm, writeFile } from 'node:fs/promises';
import { createServer } from 'node:http';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { strToU8, zipSync } from 'fflate';
import { Store } from '../packages/shared/store.ts';
import { createApi } from '../apps/api/server.ts';
import { attachmentText } from '../apps/agent/attachment-document.ts';
import { conversationAttachmentContext } from '../apps/agent/attachment-context.ts';
import {
  ConversationAttachmentService,
  createConversationAttachmentTools,
} from '../apps/agent/conversation-attachments.ts';
import { IsolatedExecutor } from '../apps/agent/isolation.ts';
import { launchShell } from '../apps/agent/shell-launcher.ts';
import { createMediaTools } from '../apps/agent/media-tools.ts';
import { AttachmentRecovery } from '../apps/agent/tool-feedback.ts';
import { ToolContextArchive } from '../apps/agent/tool-context.ts';
import { actLoopObservation } from '../apps/agent/act-loop-watchdog.ts';

const docx = (text: string) =>
  Buffer.from(
    zipSync({
      'word/document.xml': strToU8(
        '<w:document xmlns:w="urn:word"><w:body><w:p><w:r><w:t>' +
          text +
          '</w:t></w:r></w:p></w:body></w:document>',
      ),
    }),
  );
const signal = new AbortController().signal;
async function setup(t: TestContext, apiUrl = 'http://127.0.0.1:1') {
  const dataDir = await realpath(await mkdtemp(join(tmpdir(), 'lm-local-attachments-')));
  const store = new Store(join(dataDir, 'local.sqlite'));
  const executor = new IsolatedExecutor(dataDir);
  const service = new ConversationAttachmentService({ store, dataDir, apiUrl, executor });
  const scope = {
    ownerId: randomUUID(),
    projectId: randomUUID(),
    sessionId: randomUUID(),
    runId: randomUUID(),
    token: 'qa',
  };
  const attachmentPaths = new Set<string>();
  const assetIds = new Set<string>();
  const tool = createConversationAttachmentTools({
    ...scope,
    service,
    assetIds,
    attachmentPaths,
    allowed: ['analyze_attachment'],
  })[0];
  const invoke = async (args: Record<string, unknown>) => {
    const result = await tool.execute(randomUUID(), args, signal);
    return {
      result,
      value: JSON.parse((result.content[0] as { text: string }).text),
      details: result.details as Record<string, unknown>,
    };
  };
  t.after(async () => {
    await service.local.release(attachmentPaths);
    await service.close();
    await executor.close();
    store.close();
    await rm(dataDir, { force: true, recursive: true });
  });
  return { dataDir, scope, store, service, executor, attachmentPaths, assetIds, invoke };
}

test('local DOCX needs no project write access or backend, survives mixed preview failures and pages exactly', async (t) => {
  const { service, scope, assetIds, invoke, dataDir } = await setup(t);
  const assetId = randomUUID(),
    body = '第一章'.repeat(1500) + '🌙第七只信封';
  const data = docx(body);
  const asset = await service.local.stage(
    scope,
    assetId,
    '小说.docx',
    'application/octet-stream',
    data,
  );
  assert.throws(() => service.local.asset({ ...scope, projectId: randomUUID() }, assetId));
  assert.equal(service.local.asset({ ...scope, ownerId: randomUUID() }, assetId), undefined);
  assert.equal((await invoke({ assetId, view: 'file' })).details.failed, true);
  assetIds.add(assetId);
  const { previews, unavailable } = await service.previews(scope, [randomUUID(), assetId], signal);
  assert.equal(unavailable.length, 1);
  const context = JSON.parse(conversationAttachmentContext(previews, true, [], unavailable));
  assert.equal(context.unavailable.length, 1);
  assert.equal(context.attachments[0].inspectTool, 'analyze_attachment');
  assert.equal(context.attachments[0].textPreview, undefined);
  const first = await invoke({ assetId, limit: 4501 });
  assert.equal(first.value.nextOffset, 4500);
  const second = await invoke({ assetId, offset: first.value.nextOffset });
  assert.equal(first.value.text + second.value.text, body);
  assert.equal(second.value.sourceSha256, createHash('sha256').update(data).digest('hex'));
  service.local.retain(scope, [assetId]);
  await service.local.discard(scope, assetId);
  assert.deepEqual(service.local.list(scope), [asset]);
  await writeFile(join(dataDir, 'conversation-files', assetId, 'snapshot'), 'changed');
  assert.equal((await invoke({ assetId })).details.failed, true);
  await assert.rejects(service.previews(scope, [assetId], AbortSignal.abort()), {
    name: 'AbortError',
  });
});
test('unsupported formats provide an authorized, disposable copy and bounded recovery, never a fabricated read', async (t) => {
  const { service, scope, assetIds, invoke, dataDir, executor, attachmentPaths } = await setup(t);
  const assetId = randomUUID();
  const bytes = Buffer.from('local-script-proof');
  await service.local.stage(scope, assetId, 'unknown.bin', 'application/octet-stream', bytes);
  assetIds.add(assetId);
  const failure = await invoke({ assetId });
  assert.equal(failure.details.failed, true);
  assert.equal(failure.value.status, 'unsupported');
  assert.ok(actLoopObservation('analyze_attachment', { assetId }, failure.result, true));
  const recovery = new AttachmentRecovery();
  recovery.observe('analyze_attachment', { assetId }, failure.details);
  assert.equal(recovery.retry(), true);
  assert.equal(recovery.retry(), false);
  const next = failure.value.nextAction.parameters;
  const file = await invoke(next);
  recovery.observe('analyze_attachment', next, file.details);
  assert.equal(recovery.hint(), '');
  assert.equal(recovery.retry(), false);
  assert.doesNotMatch(failure.value.recovery, /脚本/);
  assert.equal(file.value.kind, 'file');
  assert.deepEqual(await readFile(file.value.path), bytes);
  assert.equal(attachmentPaths.has(file.value.path), true);
  const root = join(dataDir, 'project');
  await mkdir(root);
  const command =
    process.platform === 'win32'
      ? 'Get-Content -LiteralPath "' + file.value.path + '"'
      : 'cat "' + file.value.path + '"';
  const proc = await launchShell(executor, { root, command, attachmentPaths });
  let output = '',
    err = '';
  try {
    proc.child.stdout.on('data', (chunk) => (output += chunk));
    proc.child.stderr.on('data', (chunk) => (err += chunk));
    proc.child.stdin.end();
    assert.equal((await proc.done).code, 0, err);
    assert.equal(output.trim(), bytes.toString());
  } finally {
    await proc.close();
  }
  await service.local.release(attachmentPaths);
  await assert.rejects(readFile(file.value.path), { code: 'ENOENT' });
  await service.local.discard(scope, assetId);
  assert.equal(service.local.asset(scope, assetId), undefined);
});
test('PowerPoint slide order, Excel shared strings, XML restrictions', async () => {
  const slide = (s: string) =>
    strToU8('<a:p xmlns:a="urn:a"><a:r><a:t>' + s + '</a:t></a:r></a:p>');
  const ppt = Buffer.from(
    zipSync({ 'ppt/slides/slide10.xml': slide('十'), 'ppt/slides/slide2.xml': slide('二') }),
  );
  assert.equal(await attachmentText('slides.pptx', ppt, signal), '二\n十');
  const xls = Buffer.from(
    zipSync({
      'xl/sharedStrings.xml': strToU8('<sst><si><t>金额</t></si></sst>'),
      'xl/worksheets/sheet1.xml': strToU8(
        '<worksheet><row><c t="s" r="A1"><v>0</v></c><c r="B1"><v>42</v></c></row></worksheet>',
      ),
    }),
  );
  assert.match(await attachmentText('sheet.xlsx', xls, signal), /A1=金额\tB1=42/);
  await assert.rejects(attachmentText('doc.docx', docx('<!DOCTYPE x>'), signal), /XML/);
});
test('cloud generation promotes only a selected local image, once, with a stable ID. Existing remote DOCX stays remote', async (t) => {
  const root = await mkdtemp(join(tmpdir(), 'lm-asset-promotion-'));
  const api = await createApi({
    dataDir: root,
    demo: true,
    arkKey: 'qa',
    arkBase: 'http://127.0.0.1:1',
  });
  let uploads = 0;
  api.app.addHook('onRequest', async (req) => {
    if (req.method === 'POST' && req.url === '/api/assets') uploads++;
  });
  await api.app.listen({ host: '127.0.0.1', port: 0 });
  t.after(async () => {
    await api.app.close();
    await rm(root, { force: true, recursive: true });
  });
  const url = api.app.listeningOrigin;
  const login = (
    await api.app.inject({ method: 'POST', url: '/api/auth/demo', payload: {} })
  ).json();
  const { service, scope, assetIds, executor } = await setup(t, url);
  scope.token = login.token;
  scope.ownerId = login.user.id;
  const image = randomUUID();
  const png = Buffer.from(
    'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII=',
    'base64',
  );
  await service.local.stage(scope, image, 'photo.png', 'image/png', png);
  assetIds.add(image);
  await service.preview(scope, image);
  assert.equal(uploads, 0);
  const generate = createMediaTools({
    ...scope,
    apiUrl: url,
    executor,
    root,
    allowed: ['generate_image'],
    runIds: new Set([scope.runId]),
    assetIds,
    report: () => {},
    ensureCloudAsset: (id, s) => service.local.ensureCloud(scope, id, s),
    reviewPrompt: async () => ({ decision: 'revise' }),
  }).find((t) => t.name === 'generate_image')!;
  const generated = await generate.execute(
    randomUUID(),
    { name: '参考图', prompt: '按参考图还原', referenceAssetId: image },
    signal,
  );
  assert.equal(uploads, 1, JSON.stringify(generated.content));
  await Promise.all([
    service.local.ensureCloud(scope, image),
    service.local.ensureCloud(scope, image),
  ]);
  assert.equal(uploads, 1);
  const form = new FormData();
  form.append('file', new Blob([new Uint8Array(docx('云端旧附件'))]), 'legacy.docx');
  const legacy = (await (
    await fetch(url + '/api/assets', {
      method: 'POST',
      body: form,
      headers: { authorization: 'Bearer ' + login.token },
    })
  ).json()) as { id: string };
  const result = (await service.inspect(scope, { assetId: legacy.id }, signal)) as { text: string };
  assert.equal(result.text, '云端旧附件');
  assert.equal(uploads, 2);
  const act = async (method: 'POST' | 'DELETE', path = '') => {
    const result = await api.app.inject({
      method,
      url: '/api/assets/' + image + path,
      headers: { authorization: 'Bearer ' + login.token },
    });
    assert.equal(result.statusCode, 200, result.body);
  };
  await act('DELETE');
  await assert.rejects(service.local.ensureCloud(scope, image), /回收站/);
  await act('POST', '/restore');
  await service.local.ensureCloud(scope, image);
  await act('DELETE');
  await act('DELETE', '/purge');
  await assert.rejects(service.local.ensureCloud(scope, image), /重新选择/);
  assert.equal(uploads, 2, 'a deleted or purged cloud asset is never recreated from a cached receipt');
});

test('pending local attachment retries only after the service verifies the original object is missing', async (t) => {
  const root = await mkdtemp(join(tmpdir(), 'lm-attachment-retry-'));
  const api = await createApi({ dataDir: root, demo: true });
  t.after(async () => {
    await api.app.close();
    await rm(root, { recursive: true, force: true });
  });
  const url = await api.app.listen({ host: '127.0.0.1', port: 0 });
  const login = (await api.app.inject({method: 'POST', url: '/api/auth/demo', payload: {}})).json();
  const { scope, service } = await setup(t, url);
  scope.token = login.token;
  scope.ownerId = login.user.id;
  const id = randomUUID();
  const data = Buffer.from('selected image');
  await service.local.stage(scope, id, 'local.png', 'image/png', data);
  const storage = api.assets.primary;
  const put = storage.put.bind(storage);
  const get = storage.get.bind(storage);
  let writes = 0;
  storage.put = async (...args) => {
    if (++writes === 1) throw Error('failed before storage commit');
    await put(...args);
  };
  storage.get = async () => {
    throw Object.assign(Error('temporary proxy error'), {status: 404});
  };
  const ensure = () => service.local.ensureCloud(scope, id);
  await assert.rejects(ensure(), /503/);
  await assert.rejects(ensure(), /尚未确认/);
  assert.equal(writes, 1);
  storage.get = get;
  await Promise.all([ensure(), ensure()]);
  assert.equal(writes, 2);
  assert.deepEqual(await api.assets.read(api.assets.get(scope.ownerId, id)), data);
});
test('semantic status and recovery survive archive projection without interpreting file contents', async (t) => {
  const { store, scope } = await setup(t);
  const archive = new ToolContextArchive(store);
  const receipt = (name: string, data: unknown, details: object, failed = false) => {
    const detail = archive.save(
      scope,
      { id: randomUUID(), name, arguments: {} },
      { content: [{ type: 'text', text: JSON.stringify(data) }], details },
      failed,
      new Date().toISOString(),
    );
    return { detail, text: archive.modelText(detail) };
  };
  const jobId = randomUUID();
  const job = receipt(
    'get_perception_result',
    {
      id: jobId,
      status: 'failed',
      error: 'x'.repeat(20000),
      originalResponseValidation: {
        tool: 'get_perception_result',
        parameters: { jobId, revalidate: true },
      },
    },
    { failed: true },
  );
  assert.equal(job.detail.feedback?.call, 'completed');
  assert.equal(job.detail.state, 'failed');
  assert.match(job.text, /"revalidate":true/);
  const mcp = receipt(
    'mcp_external',
    {
      content: [{ type: 'text', text: 'x'.repeat(40000) }],
      structuredContent: { code: 'UNSUPPORTED', nextAction: 'use-other-format' },
    },
    { failed: true },
    true,
  );
  assert.match(mcp.text, /UNSUPPORTED/);
  assert.match(mcp.text, /use-other-format/);
  const unknown = receipt(
    'get_media_job',
    { outcome: 'unknown', requestId: jobId },
    { failed: true, outcome: 'unknown' },
  );
  assert.equal(unknown.detail.state, 'unknown');
  assert.match(unknown.text, /不要重复提交/);
  const missed = receipt(
    'search_project',
    { complete: false, scanned: { files: 0 }, stoppedBy: 'unsupported_extension' },
    { projectSearch: true },
  );
  assert.equal(missed.detail.feedback?.task, 'uncovered');
  const partial = receipt(
    'search_project',
    { complete: false, next: 'more' },
    { projectSearch: true },
  );
  assert.equal(partial.detail.isError, false);
  assert.equal(partial.detail.feedback?.task, 'partial');
  assert.equal(
    receipt('read_file', { status: 'failed', error: 'unsupported', outcome: 'unknown' }, {}).detail
      .state,
    'completed',
  );
});

test('PDF text layer is extracted locally without a rendering service', async () => {
  let pdf = '%PDF-1.4\n';
  const offsets: number[] = [];
  const text = 'BT /F1 14 Tf 10 40 Td (Local PDF proof) Tj ET';
  for (const entry of [
    '<< /Type /Catalog /Pages 2 0 R >>',
    '<< /Type /Pages /Kids [3 0 R] /Count 1 >>',
    '<< /Type /Page /Parent 2 0 R /MediaBox [0 0 200 100] /Resources << /Font << /F1 4 0 R >> >> /Contents 5 0 R >>',
    '<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica >>',
    '<< /Length ' + text.length + ' >>\nstream\n' + text + '\nendstream',
  ]) {
    offsets.push(pdf.length);
    pdf += offsets.length + ' 0 obj\n' + entry + '\nendobj\n';
  }
  const start = pdf.length;
  pdf +=
    'xref\n0 6\n0000000000 65535 f \n' +
    offsets.map((o) => String(o).padStart(10, '0') + ' 00000 n \n').join('') +
    'trailer\n<< /Size 6 /Root 1 0 R >>\nstartxref\n' +
    start +
    '\n%%EOF\n';
  assert.equal(
    (await attachmentText('test.pdf', Buffer.from(pdf), signal)).trim(),
    'Local PDF proof',
  );
});

test('a lost upload response is reconciled by ID without repeating the POST', async (t) => {
  const id = randomUUID(),
    data = Buffer.from('image-fixture');
  const requests: string[] = [];
  const server = createServer((req, res) => {
    requests.push(req.method + ' ' + req.url);
    if (req.method === 'POST') {
      req.resume();
      req.once('end', () => res.destroy());
    } else
      res.end(
        JSON.stringify({
          asset: { id, size: data.length, sha256: createHash('sha256').update(data).digest('hex') },
        }),
      );
  });
  await new Promise<void>((done) => server.listen(0, '127.0.0.1', done));
  t.after(() => {
    server.close();
    server.closeAllConnections();
  });
  const { scope, service } = await setup(
    t,
    'http://127.0.0.1:' + (server.address() as { port: number }).port,
  );
  await service.local.stage(scope, id, 'ref.png', 'image/png', data);
  const attempts = await Promise.allSettled([
    service.local.ensureCloud(scope, id),
    service.local.ensureCloud(scope, id),
  ]);
  assert.deepEqual(
    attempts.map((a) => a.status),
    ['rejected', 'rejected'],
  );
  await service.local.ensureCloud(scope, id);
  assert.deepEqual(requests, ['POST /api/assets', 'GET /api/assets/' + id + '/preview']);
});

test('large streamed attachments retain exact bytes, page past 20 MiB and clean up interrupted writes', async t => {
  const { service, scope, assetIds, invoke, dataDir } = await setup(t);
  const chunk = Buffer.alloc(1024 * 1024, 'a');
  const id = randomUUID();
  const expected = createHash('sha256');
  async function* input() {
    for (let i = 0; i < 21; i++) {
      expected.update(chunk);
      yield chunk;
    }
    yield Buffer.from('end');
  }
  const asset = await service.local.stage(scope, id, 'large.txt', 'text/plain', input());
  assert.equal(asset.sha256, expected.update('end').digest('hex'));
  assetIds.add(id);
  const page = await invoke({ assetId: id, offset: 21 * 1024 * 1024 });
  assert.equal(page.value.text, 'end');
  const copy = await invoke({ assetId: id, view: 'file' });
  assert.equal(createHash('sha256').update(await readFile(copy.value.path)).digest('hex'), asset.sha256);
  const project = { ...scope, projectId: randomUUID() };
  const bound = await service.local.copyToProject(scope, id, project);
  assert.equal(bound.sha256, asset.sha256);
  const interrupted = randomUUID();
  async function* broken() { yield chunk; throw new Error('interrupted transfer'); }
  await assert.rejects(service.local.stage(scope, interrupted, 'incomplete', 'text/plain', broken()), /interrupted/);
  assert.equal(service.local.asset(scope, interrupted), undefined);
  const { readdir } = await import('node:fs/promises');
  assert.deepEqual((await readdir(join(dataDir, 'conversation-files'))).sort(), [id, bound.id].sort());
});
