import { execFile } from 'node:child_process';
import { createHash } from 'node:crypto';
import { mkdtemp, readFile, readdir, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { basename, extname, join, resolve } from 'node:path';
import { parseArgs, promisify } from 'node:util';
import { visionReview } from './support.mjs';

const { values } = parseArgs({
  options: {
    prepared: { type: 'string' },
    grade: { type: 'string' },
    output: { type: 'string' },
  },
});
if (!values.prepared || !values.grade || !values.output)
  throw Error('Use --prepared DIR --grade DIR --output NEW_JSON');
try {
  process.loadEnvFile();
} catch (error) {
  if (error.code !== 'ENOENT') throw error;
}
const gradeDir = resolve(values.grade),
  prepared = resolve(values.prepared);
const grd = JSON.parse(await readFile(join(gradeDir, 'grade.json'), 'utf8'));
const input = JSON.parse(await readFile(join(prepared, 'input.json'), 'utf8'));
if (input.id !== grd.case.id) throw Error('Mixed case evidence');
const ground = [];
async function found(dir) {
  for (const e of await readdir(dir, { withFileTypes: true }).catch((error) => {
    if (error.code === 'ENOENT') return [];
    throw error;
  })) {
    if (e.isDirectory()) await found(join(dir, e.name));
    else if (e.isFile() && e.name.endsWith('.png')) ground.push(join(dir, e.name));
  }
}
await found(join(gradeDir, 'captures'));
await found(join(gradeDir, 'native/evidence'));
ground.sort();
const candidates = [...new Set(ground)]
  .slice(0, 5)
  .map((path) => ({ path, label: `runtime:${basename(path)}` }));
const references = input.images.map((p) => ({
  path: join(prepared, 'project', p),
  label: `reference:${basename(p)}`,
}));
const result = {
  case: input.id,
  source: grd.candidateSha256,
  method: 'independent visual maturity, not a leaderboard score',
};
if (!candidates.length) {
  result.status = 'unobserved';
  result.reason = 'No rendered candidate frames were collected; no visual score assigned.';
} else {
  const scratch = await mkdtemp(join(tmpdir(), 'lm-game-vision-'));
  try {
    const images = [];
    const evidence = [];
    for (const { path, label } of [...candidates, ...references]) {
      const dest = join(scratch, `${images.length}.jpg`);
      await promisify(execFile)('/usr/bin/sips', [
        '-Z',
        '768',
        '-s',
        'format',
        'jpeg',
        path,
        '--out',
        dest,
      ]);
      const digest = (value) => createHash('sha256').update(value).digest('hex');
      evidence.push({
        label,
        originalSha256: digest(await readFile(path)),
        sentSha256: digest(await readFile(dest)),
      });
      images.push({ path: dest, label, mime: 'image/jpeg' });
    }
    Object.assign(
      result,
      await visionReview({
        endpoint: process.env.ARK_BASE_URL || 'https://ark.cn-beijing.volces.com/api/v3',
        key: process.env.ARK_API_KEY,
        seconds: 100,
        images,
        instructions: `独立审阅游戏成熟度。只把 runtime 标记的图当作候选实景，reference 是原题输入，绝不能当作产物。任务：${input.prompt.slice(0, 3200)}\n运行结构化观察：${JSON.stringify(grd.observations ?? []).slice(0, 2400)}\n用中文给出 0–4 级可见呈现（0无可用视觉产物、1仅启动/占位、2可见局部目标、3主要目标可见且可读、4有完整成品视觉证据）及引用的图号、依据、未验证项。若画面毫无信息则标未观测。不从单张静帧推定控制、操作因果、胜负或完整循环，不为该基准计算官方总分。`,
      }),
      { status: 'reviewed', evidence },
    );
  } catch (error) {
    Object.assign(result, { status: 'judge-error', reason: error.message });
  } finally {
    await rm(scratch, { recursive: true, force: true });
  }
}
await writeFile(resolve(values.output), JSON.stringify(result, null, 2) + '\n', {
  flag: 'wx',
  mode: 0o600,
});
console.log(
  JSON.stringify({ case: result.case, status: result.status, output: resolve(values.output) }),
);
