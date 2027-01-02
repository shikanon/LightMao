import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { createHash } from 'node:crypto';
import { mkdtemp, readFile, realpath, rm } from 'node:fs/promises';
import { createServer } from 'node:http';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { setTimeout as delay } from 'node:timers/promises';
import { promisify } from 'node:util';
import sharp from 'sharp';
import { createLocalAgent } from '../apps/agent/server.ts';
import { detectFfmpeg } from '../apps/agent/media-runtime.ts';
import { probeVideoMaterial } from '../apps/agent/video-material-clips.ts';
import { createApi } from '../apps/api/server.ts';
import type { Project, Run, Session } from '../packages/shared/types.ts';

type RequestBody = {
  response_format?: { type: string };
  model: string;
  tools?: { function: { name: string } }[];
  messages: {
    role: string;
    tool_call_id?: string;
    content: string | { type: string; text?: string; image_url?: { url: string } }[];
  }[];
};

const toolNames = [
  'search_video_materials',
  'prepare_video_source',
  'inspect_video_material',
  'export_video_clip',
];
const pageUrl = 'https://studio.example/recording.mp4';
const localPath = '原片.mp4',
  path = 'footage/portrait.mp4';
const framing = { startSeconds: 0.5, endSeconds: 1.5, aspect: '9:16', focusX: 0.75, zoom: 1.25 };
const digest = (bytes: Buffer) => createHash('sha256').update(bytes).digest('hex');

test(
  'content creation Main receives a video lead, probes a local source, sees sampled frames and exports a playable muted clip',
  { timeout: 45000 },
  async () => {
    const ff = await detectFfmpeg();
    assert(ff, 'FFmpeg required for video material tests');
    const dir = await realpath(await mkdtemp(join(tmpdir(), 'lm-video-main-')));
    const requests: RequestBody[] = [];
    const resultText = (index: number) => {
      const content = requests[index + 1]?.messages.find(
        (m) => m.role === 'tool' && m.tool_call_id === 'material-' + index,
      )?.content;
      const text =
        typeof content === 'string' ? content : (content?.map((p) => p.text).join('') ?? '');
      return text.split('\n').find((line) => line.startsWith('{')) ?? text;
    };
    // Only the model is simulated. Follow the sourceId delivered by the real agent.
    const upstream = createServer(async (req, res) => {
      const chunks: Buffer[] = [];
      for await (const chunk of req) chunks.push(Buffer.from(chunk));
      const body: RequestBody = JSON.parse(Buffer.concat(chunks).toString());
      const step = requests.length;
      const policy = body.response_format?.type === 'json_object';
      if (!policy) requests.push(body);
      const sourceId = /"sourceId"\s*:\s*"([a-f0-9]{64})"/.exec(resultText(1))?.[1];
      const args = [
        { pageUrl },
        { localPath },
        { sourceId, ...framing, count: 2 },
        { sourceId, ...framing, path },
      ][step];
      const name = policy ? undefined : toolNames[step];
      const delta = policy ? {role:'assistant', content:JSON.stringify({sendImages:'unspecified'})} : name
        ? {
            role: 'assistant',
            tool_calls: [
              {
                index: 0,
                id: 'material-' + step,
                type: 'function',
                function: { name: 'invoke_capability', arguments: JSON.stringify({ tool: name, arguments: args }) },
              },
            ],
          }
        : { role: 'assistant', content: '已完成选段。' };
      res.writeHead(200, { 'content-type': 'text/event-stream' });
      const frame = (part: unknown, finish_reason: string | null) =>
        'data: ' +
        JSON.stringify({
          id: 'material',
          model: body.model,
          choices: [{ index: 0, delta: part, finish_reason }],
        }) +
        '\n\n';
      res.end(
        frame(delta, null) +
          frame({}, name ? 'tool_calls' : 'stop') +
          'data: {"choices":[],"usage":{"prompt_tokens":100,"completion_tokens":10,"total_tokens":110}}\n\ndata: [DONE]\n\n',
      );
    });
    await new Promise<void>((done) => upstream.listen(0, '127.0.0.1', done));
    const base = 'http://127.0.0.1:' + (upstream.address() as { port: number }).port;
    const api = await createApi({
      dataDir: join(dir, 'api'),
      demo: true,
      arkKey: 'unpaid-video-material-fixture',
      modelId: 'kimi-k3-1-pro-261024',
      permissionMode: 'full',
      arkBase: base,
    });
    await api.app.listen({ host: '127.0.0.1', port: 0 });
    const local = await createLocalAgent({
      dataDir: join(dir, 'local'),
      apiUrl: api.app.listeningOrigin,
      ffmpegPath: ff.path,
      tickMs: 3600000,
    });
    try {
      const login = (
        await api.app.inject({ method: 'POST', url: '/api/auth/demo', payload: {} })
      ).json();
      const headers = { authorization: 'Bearer ' + login.token };
      async function post<T>(url: string, payload: object) {
        const r = await local.app.inject({ method: 'POST', url, headers, payload });
        assert.equal(r.statusCode, 200, r.body);
        return r.json<T>();
      }
      await local.app.inject({ url: '/local/bootstrap', headers });
      const project = await post<Project>('/local/projects', { name: '本地视频检索' });
      const session = await post<Session>('/local/sessions', { projectId: project.id });
      const inputPath = join(project.root, localPath);
      await promisify(execFile)(ff.path, [
        '-nostdin',
        '-v',
        'error',
        '-f',
        'lavfi',
        '-i',
        'color=red:size=640x360:rate=20:duration=2,drawbox=x=320:y=0:w=320:h=360:c=blue:t=fill',
        '-f',
        'lavfi',
        '-i',
        'anullsrc=d=2',
        '-c:a',
        'aac',
        '-c:v',
        'libx264',
        '-preset',
        'ultrafast',
        inputPath,
      ]);
      const original = await readFile(inputPath);
      let run = await post<Run>('/local/sessions/' + session.id + '/runs', {
        prompt:
          '搜索视频素材，检查 ' +
          pageUrl +
          ' 的链接。仅用本地原片.mp4 预览右侧画面，导出 0.5 到 1.5 秒的竖屏静音片段。',
        mode: 'ark',
        expertTeamChoice: 'content-creation',
        expertTeamScope: 'turn',
        workMode: 'act',
      });
      const deadline = Date.now() + 30000;
      while (run.status === 'running' && Date.now() < deadline) {
        await delay(30);
        run = local.store.get<Run>('run', run.id, login.user.id)!;
      }
      assert.equal(run.status, 'completed', run.error);
      assert.equal(run.expertTeamId, 'content-creation');
      assert.equal(requests.length, 5);
      for (const [index, name] of toolNames.entries())
        assert(
          requests[index].tools?.some((t) => t.function.name === 'invoke_capability') &&
          !requests[index].tools?.some((t) => t.function.name === name),
          name,
        );
      const lead = JSON.parse(resultText(0)).candidates[0];
      assert.equal(lead.pageUrl, pageUrl);
      assert.equal(lead.access, 'file');
      const receipt = JSON.parse(resultText(1));
      assert.equal(receipt.sha256, digest(original));
      assert.equal(receipt.source.hasAudio, true);
      const preview = JSON.parse(resultText(2));
      assert.equal(preview.sourceId, receipt.sourceId);
      assert.deepEqual(
        preview.samples.map((s: { seconds: number }) => s.seconds),
        [0.75, 1.25],
      );
      const urls = requests[3].messages.flatMap((m) =>
        Array.isArray(m.content)
          ? m.content.flatMap((p) => (p.image_url ? [p.image_url.url] : []))
          : [],
      );
      assert.equal(urls.length, 1);
      assert.match(urls[0], /^data:image\/jpeg;base64,/);
      const image = sharp(Buffer.from(urls[0].split(',')[1], 'base64'));
      assert.equal((await image.metadata()).format, 'jpeg');
      // Only the right half of the input is blue. A placeholder JPEG or an
      // ignored focus setting must fail even when the metadata looks correct.
      const pixels = await image.resize(2, 1, { fit: 'fill' }).removeAlpha().raw().toBuffer();
      for (const i of [0, 3]) assert(pixels[i + 2] > 180 && pixels[i] < 40);
      const clip = JSON.parse(resultText(3));
      assert.equal(clip.provenance.sourceId, receipt.sourceId);
      assert.deepEqual(clip.crop, preview.crop);
      assert.equal(clip.path, path);
      const exported = join(project.root, path);
      assert.equal(digest(await readFile(exported)), clip.sha256);
      assert.equal(digest(await readFile(inputPath)), receipt.sha256);
      const info = await probeVideoMaterial({ inputPath: exported, ffmpegPath: ff.path });
      assert.equal(info.durationSeconds, 1);
      assert.equal(info.width * 16, info.height * 9);
      assert.equal(info.hasAudio, false);
      const { stdout } = await promisify(execFile)(
        ff.path,
        [
          '-nostdin',
          '-v',
          'error',
          '-i',
          exported,
          '-frames:v',
          '1',
          '-vf',
          'scale=1:1',
          '-pix_fmt',
          'rgb24',
          '-f',
          'rawvideo',
          'pipe:1',
        ],
        { encoding: 'buffer' },
      );
      assert(stdout[2] > 180 && stdout[0] < 40);
    } finally {
      await local.app.close();
      await api.app.close();
      upstream.closeAllConnections();
      await new Promise<void>((done) => upstream.close(() => done()));
      await rm(dir, { recursive: true, force: true });
    }
  },
);
