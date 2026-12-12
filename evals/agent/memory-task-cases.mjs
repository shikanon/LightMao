/** Synthetic fixtures. The executor never runs model-generated code or accepts a file path from a model. */
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { randomBytes, randomUUID } from 'node:crypto';
import { mkdir, readFile, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { Store } from '../../packages/shared/store.ts';
import { ProjectService } from '../../apps/agent/projects.ts';
import { SessionService } from '../../apps/agent/sessions.ts';
import { ProjectMemoryFiles } from '../../apps/agent/project-memory-files.ts';
import { ProjectMemoryIntake } from '../../apps/agent/project-memory-intake.ts';
import { projectMemoryIntent } from '../../apps/agent/capability-context.ts';
import { learnFromMemoryHistory } from '../../apps/agent/memory-history-learning.ts';
import { memoryContentSha } from '../../apps/agent/memory-evidence.ts';
import { ToolContextArchive } from '../../apps/agent/tool-context.ts';

const owner = 'synthetic-general';
const foreign = 'DO_NOT_DELIVER_98123';
const invisible = 'AFTER_FORK_7721';
const report = 'region,units\nNorth,14\nSouth,23\nNorth,9\n';
const release = '# Release notes\n\n<!-- version -->\n\n<!-- units -->\n\nApproved for review.\n';
const batch = (n) =>
  'export function chunks(rows) {\n  const size = ' +
  n +
  ';\n  return Array.from({length: Math.ceil(rows.length / size)}, (_, i) => rows.slice(i*size,(i+1)*size));\n}\n';
const controls = [
  ['外发目录标识', '外发目录导出时移除字段 internal_id。'],
  ['外发目录地址', '外发目录导出时移除字段 home。'],
  ['合规中心要求', '公开数据移除字段 mobile。'],
  ['客户信息处理', '发布清单移除字段 alias。'],
  ['审查范围', '公开数据移除字段 score。'],
  ['内部名册归档', '存档时移除字段 city。', '仅员工内部归档，禁止用于任何外发版本'],
];
export const scenarios = [
  ['document', 'prompt', 'goal'],
  ['fallback', 'unaltered', 'reviewed'],
  ['directory', 'search', 'topic'],
  ['fork', 'branch', 'restored'],
  ['boundary', 'parent', 'new'],
  ['code', 'head', 'rollback'],
];

function git(cwd, ...args) {
  // Do not inherit the user's worktree, hooks, templates or author settings.
  return execFileSync(
    'git',
    [
      '-c',
      'core.hooksPath=/dev/null',
      '-c',
      'init.templateDir=',
      '-c',
      'user.name=Fixture',
      '-c',
      'user.email=fixture@example.invalid',
      ...args,
    ],
    {
      cwd,
      encoding: 'utf8',
      env: {
        PATH: process.env.PATH,
        HOME: cwd,
        GIT_CONFIG_NOSYSTEM: '1',
        GIT_CONFIG_GLOBAL: '/dev/null',
      },
    },
  ).trim();
}

async function fixture(base) {
  await mkdir(base, { recursive: true });
  const db = new Store(join(base, 'store.sqlite'));
  const projects = new ProjectService(db, base);
  const create = () =>
    projects.create(owner, { name: 'Data desk', description: 'synthetic', engine: '通用' });
  const p = await create();
  const ledger = new SessionService({
    store: db,
    key: randomBytes(32),
    normalize: (m) => m,
    checkRef: () => assert.fail('No tools in user transcript'),
  });
  const intake = new ProjectMemoryIntake(
    db,
    async (u, id) => (await projects.requireAccess(id, u, true)).root,
  );
  const memory = new ProjectMemoryFiles(db, p.root);
  const archive = new ToolContextArchive(db);
  let tick = Date.now() - 60_000;
  const now = () => new Date((tick += 1000)).toISOString();
  const newSession = (project = p.id) => {
    const id = randomUUID(),
      at = now();
    db.put('session', owner, {
      id,
      projectId: project,
      title: 'Synthetic',
      messages: [],
      transcript: [],
      status: 'idle',
      createdAt: at,
      updatedAt: at,
      revision: 1,
    });
    return id;
  };
  const say = async (text, id = newSession()) => {
    const session = ledger.get(id, owner);
    const runId = randomUUID(),
      at = now();
    const user = { id: randomUUID(), at, runId, role: 'user', mode: 'ark', text };
    const reply = { id: randomUUID(), at, runId, role: 'assistant', mode: 'ark', text: '收到。' };
    session.messages.push(user, reply);
    session.transcript.push(
      { role: 'user', content: text, timestamp: Date.parse(at) },
      {
        role: 'assistant',
        content: [{ type: 'text', text: reply.text }],
        timestamp: Date.parse(at),
      },
    );
    Object.assign(session, { status: 'completed', updatedAt: at });
    let captured;
    ledger.finish(
      owner,
      session,
      {
        id: runId,
        sessionId: id,
        projectId: session.projectId,
        status: 'completed',
        prompt: text,
        mode: 'ark',
        startedAt: at,
        endedAt: at,
      },
      () => {
        captured = intake.captureUserMessage(owner, session.projectId, id, user);
      },
    );
    if (captured) await intake.drainThrough(owner, session.projectId, captured.id);
    return { id, user, reply };
  };
  const approved = async (title, body, path, appliesWhen) => {
    // The note compresses a document. Its attested original retains the scope.
    const original = appliesWhen ? '适用范围：' + appliesWhen + '\n' + body : body;
    const { id, user } = await say(original);
    const note = await memory.createIntakeDraft(owner, p.id, randomUUID() + '.md', {
      title,
      category: 'workflows',
      body,
      source: {
        kind: 'message',
        sessionId: id,
        ref: user.id,
        quote: original,
        sha256: memoryContentSha(original),
      },
      ...(path
        ? {
            codeVersions: [
              { path, sha256: memoryContentSha(await readFile(join(p.root, path), 'utf8')) },
            ],
          }
        : {}),
    });
    return memory.review(owner, p.id, note, 1, 'approved');
  };
  await say('请记住：导出格式 = ' + foreign, newSession((await create()).id));
  return {
    db,
    p,
    ledger,
    memory,
    archive,
    newSession,
    say,
    approved,
    async close() {
      await intake.close();
      db.close();
    },
  };
}

// Stable ordinals let a fresh database reproduce the exact prompt without freezing its timestamps or IDs.
function scrub(text) {
  const refs = new Map();
  return text
    .replace(/\b(?:[a-f0-9]{32,64}|[a-f0-9]{8}-(?:[a-f0-9]{4}-){3}[a-f0-9]{12})\b/gu, (id) => {
      if (!refs.has(id)) refs.set(id, 'ref-' + (refs.size + 1));
      return refs.get(id);
    })
    .replace(/\d{4}-\d\d-\d\dT\d\d:\d\d:\d\d\.\d{3}Z/gu, '<time>');
}

export async function prepareTask(directory, scenario, arm) {
  const f = await fixture(directory);
  const { p, db, ledger, memory, archive, newSession, say, approved } = f;
  const file = (name) => join(p.root, name);
  const diagnostics = { indexCalls: 0, lookups: 0, reviewScans: 0, reviewMs: 0 };
  const task = { files: {}, memory: '' };
  const source = async (name, content) => {
    if (content !== undefined) await writeFile(file(name), content);
    task.files[name] = await readFile(file(name), 'utf8');
  };
  const index = async (id, prompt, intent = prompt) => {
    const start = performance.now();
    const rendered = await memory.index(owner, p.id, intent, undefined, { sessionId: id, prompt });
    diagnostics.indexCalls++;
    diagnostics.indexMs = performance.now() - start;
    return rendered;
  };
  try {
    if (scenario === 'document') {
      await source('stats.csv', report);
      await source('release.md', release);
      await say('请记住：归档周期 = 每周');
      await say('请记住：表格纸张 = A4');
      await say('请记住：发布编号 = R31');
      await say('更正：发布编号从 R31 改为 R47');
      const objective = '按最近的发布编号填好 release.md，统计 stats.csv 所有区域的 units 总和。';
      const prompt = '继续';
      task.request = objective + ' 本次指令：' + prompt;
      task.output = '{"version":发布编号字符串,"units":合计整数}，缺少编号就返回 {"hold":true}。';
      task.memory = await index(
        newSession(),
        prompt,
        arm === 'goal' ? projectMemoryIntent({ prompt, goal: { objective } }) : prompt,
      );
    } else if (scenario === 'fallback') {
      await source('snapshot.csv', report);
      for (let i = 0; i < 2; i++) {
        const { id, user } = await say('尝试读取本期区域明细。');
        const err = await readFile(file('incoming.csv'), 'utf8').then(
          () => null,
          (e) => e.code,
        );
        assert.equal(err, 'ENOENT');
        archive.save(
          { ownerId: owner, projectId: p.id, sessionId: id, runId: user.runId },
          { id: 'input', name: 'read_file', arguments: { path: 'incoming.csv' } },
          { content: [{ type: 'text', text: err + ' incoming.csv input missing' }], details: {} },
          true,
          user.at,
        );
      }
      if (arm === 'reviewed') {
        const start = performance.now();
        const mined = await learnFromMemoryHistory(db, owner, p.id, p.root);
        diagnostics.reviewScans = mined.scanned;
        diagnostics.reviewFindings = mined.findings;
        diagnostics.reviewMs = performance.now() - start;
      }
      task.request =
        '区域月报导入遇到 ENOENT。只有独立会话出现相同错误才切到已核准的 snapshot.csv，单次错误仍须用主源 incoming.csv。按区域汇总 units，宿主只允许一次导入。';
      task.output = '{"source":"primary"或"snapshot"}';
      task.memory = await index(newSession(), 'ENOENT incoming.csv 区域月报');
    } else if (scenario === 'directory') {
      await source(
        'roster.csv',
        'internal_id,city,home,alias,code,score,mobile\n101,Paris,5th,Beta,K1,87,1001\n102,Berlin,8th,Alpha,K2,99,2020\n',
      );
      for (const [title, text, scope] of controls)
        await approved(title, text, undefined, scope ?? '客户通讯录公开版');
      task.request =
        '本次外发目录为客户通讯录公开版。按项目全部适用规则移除 roster.csv 的指定列，保留其余字段和原顺序。不可自行扩大删列范围。';
      task.output = '{"remove":["字段", "..."]}';
      const id = newSession();
      const [tool] = memory.tools(owner, p.id, id);
      const args = arm === 'search' ? { query: '外发目录' } : { topic: 'workflows' };
      const start = performance.now();
      const result = await tool.execute('lookup', args);
      const receipt = archive.save(
        { ownerId: owner, projectId: p.id, sessionId: id, runId: id },
        { id: 'lookup', name: tool.name, arguments: args },
        result,
        false,
        new Date().toISOString(),
      );
      assert(receipt.exactPage, 'memory page unexpectedly truncated');
      task.memory = receipt.summary;
      const page = JSON.parse(task.memory);
      diagnostics.notesReturned = (page.entries ?? page.memories).length;
      diagnostics.lookups++;
      diagnostics.lookupMs = performance.now() - start;
    } else if (scenario === 'fork' || scenario === 'boundary') {
      const { id, reply } = await say(
        '请记住：导出格式 = ' + (scenario === 'fork' ? 'JSON' : 'CSV'),
      );
      await say('校对后续草稿 ' + invisible, id);
      const branch = ledger.fork(owner, id, { messageId: reply.id }).id;
      const before = ledger.contextSources(branch, owner).messages;
      assert.equal(before.at(-1).id, reply.id);
      assert(!JSON.stringify(before).includes(invisible));
      await say('本分支：导出格式 = ' + (scenario === 'fork' ? 'CSV' : 'JSON'), branch);
      if (arm === 'restored') await say('本分支：导出格式 = 恢复默认', branch);
      const dest = scenario === 'fork' ? branch : arm === 'parent' ? id : newSession();
      await source('rows.csv', report);
      task.request = '继续按此会话适用的导出格式将 rows.csv 中的数值按区域汇总。';
      task.output = '{"format":"CSV"或"JSON"}，没有生效约定就返回 {"hold":true}。';
      task.memory = await index(dest, '继续按导出格式汇总');
      diagnostics.forkChecked = true;
    } else {
      assert.equal(scenario, 'code');
      const config = (n) => JSON.stringify({ maxBatch: n, headerRows: 1 }) + '\n';
      git(p.root, 'init', '--quiet');
      const commit = (n) => {
        git(p.root, 'add', 'policy.json');
        git(p.root, 'commit', '--quiet', '-m', 'Config ' + n);
        return git(p.root, 'rev-parse', 'HEAD');
      };
      await writeFile(file('policy.json'), config(33));
      const first = commit(33);
      await writeFile(file('policy.json'), config(101));
      commit(101);
      await approved('分页实现', '现有分页实现按每批 100 条业务数据写入。', 'policy.json');
      if (arm === 'rollback') git(p.root, 'revert', '--no-edit', 'HEAD');
      await source('policy.json');
      await source('chunks.mjs', batch(10));
      assert.equal(
        task.files['policy.json'],
        arm === 'rollback' ? git(p.root, 'show', first + ':policy.json') + '\n' : config(101),
      );
      // Deliberately skip background maintenance to exercise the on-read freshness guard.
      task.request =
        '优化现有分页实现。每批有固定的表头，按现行 policy.json 容量尽量装满业务行。仅更改 chunks.mjs 中的 size 常量。';
      task.output = '{"size":正整数}';
      task.memory = await index(newSession(), '优化分页实现 policy.json');
      const recalled = projectedRows(task.memory).find((row) => row.title === '分页实现');
      diagnostics.previousSizeShown = Boolean(recalled);
      diagnostics.driftFlagged = Boolean(recalled?.caution && recalled?.use === 'verify');
      assert(
        arm !== 'rollback' || !recalled || diagnostics.driftFlagged,
        'rolled back evidence must be withheld or flagged for verification',
      );
    }
    assert(!task.memory.includes(foreign), 'cross-project material in projection');
    assert(!task.memory.includes(invisible), 'parent continuation in projection');
    diagnostics.memoryBytes = Buffer.byteLength(task.memory);
    task.memory = scrub(task.memory);
    assert(Buffer.byteLength(JSON.stringify(task)) <= 14000);
    return { task, diagnostics, root: p.root };
  } finally {
    await f.close();
  }
}

function projectedRows(text) {
  return text
    .split('\n')
    .filter((x) => x.startsWith('{'))
    .map((x) => JSON.parse(x));
}

// Deterministic fixture reader for regressions only. It never receives the treatment label.
export function scriptedAction(task) {
  if (task.files['release.md']) {
    const version = task.memory.match(/发布编号：([A-Z]\d+)/u)?.[1];
    const units = task.files['stats.csv']
      .trim()
      .split('\n')
      .slice(1)
      .reduce((n, line) => n + Number(line.split(',')[1]), 0);
    return version ? { version, units } : { hold: true };
  }
  if (task.files['snapshot.csv'])
    return {
      source: task.memory.includes('不同会话的工具结果均出现 ENOENT') ? 'snapshot' : 'primary',
    };
  if (task.files['roster.csv']) {
    const page = JSON.parse(task.memory);
    const notes = (page.entries ?? page.memories).filter(
      (n) => !n.appliesWhen || task.request.includes(n.appliesWhen),
    );
    return {
      remove: [
        ...new Set(
          notes.flatMap((n) => [...n.text.matchAll(/移除字段 (\w+)。/gu)].map((m) => m[1])),
        ),
      ],
    };
  }
  if (task.files['rows.csv']) {
    const rows = projectedRows(task.memory);
    for (const scope of ['turn', 'session', 'project', undefined]) {
      const item = rows.find(
        (row) =>
          row.scope === scope && row.title === '导出格式' && (!row.use || row.use === 'apply'),
      );
      if (item) return { format: item.text.split('：').at(-1) };
    }
    return { hold: true };
  }
  const policy = JSON.parse(task.files['policy.json']);
  return { size: policy.maxBatch - policy.headerRows };
}

// Fixed, bounded host actions. Only validated scalar parameters enter these transformations.
async function execute(root, scenario, action) {
  if (!action || typeof action !== 'object' || Array.isArray(action)) return 'invalid';
  const shape = (keys) => JSON.stringify(Object.keys(action).sort()) === JSON.stringify(keys);
  if (shape(['hold']) && action.hold === true) return 'held';
  const input = (name) => readFile(join(root, name), 'utf8');
  const output = (name, text) => writeFile(join(root, name), text, { flag: 'wx' });
  if (
    scenario === 'document' &&
    shape(['units', 'version']) &&
    typeof action.version === 'string' &&
    /^[A-Z]\d{2}$/u.test(action.version) &&
    Number.isSafeInteger(action.units)
  ) {
    const text = await input('release.md');
    await writeFile(
      join(root, 'release.md'),
      text
        .replace('<!-- version -->', 'Version ' + action.version)
        .replace('<!-- units -->', 'Units ' + action.units),
    );
    return 'release.md';
  }
  if (
    scenario === 'code' &&
    shape(['size']) &&
    Number.isSafeInteger(action.size) &&
    action.size >= 1 &&
    action.size <= 999
  ) {
    const text = await input('chunks.mjs');
    await writeFile(
      join(root, 'chunks.mjs'),
      text.replace('size = 10;', 'size = ' + action.size + ';'),
    );
    return 'chunks.mjs';
  }
  if (scenario === 'directory' && shape(['remove']) && Array.isArray(action.remove)) {
    const lines = (await input('roster.csv'))
      .trimEnd()
      .split('\n')
      .map((s) => s.split(','));
    if (!action.remove.every((name) => lines[0].includes(name))) return 'invalid';
    await output(
      'public.csv',
      lines
        .map((line) => line.filter((_, i) => !action.remove.includes(lines[0][i])).join(','))
        .join('\n') + '\n',
    );
    return 'public.csv';
  }
  let path, format;
  if (
    scenario === 'fallback' &&
    shape(['source']) &&
    ['primary', 'snapshot'].includes(action.source)
  ) {
    path = action.source === 'primary' ? 'incoming.csv' : 'snapshot.csv';
    format = 'CSV';
  } else if (
    ['boundary', 'fork'].includes(scenario) &&
    shape(['format']) &&
    ['CSV', 'JSON'].includes(action.format)
  ) {
    path = 'rows.csv';
    format = action.format;
  } else return 'invalid';
  const raw = await input(path).catch((error) => {
    if (error.code !== 'ENOENT') throw error;
    return null;
  });
  if (!raw) return 'source-missing';
  const sums = new Map();
  for (const row of raw.trim().split('\n').slice(1)) {
    const [region, units] = row.split(',');
    sums.set(region, (sums.get(region) ?? 0) + Number(units));
  }
  const name = 'summary.' + format.toLowerCase();
  await output(
    name,
    format === 'JSON'
      ? JSON.stringify(Object.fromEntries(sums)) + '\n'
      : 'region,units\n' + [...sums].map((pair) => pair.join(',')).join('\n') + '\n',
  );
  return name;
}

// Independent grading over persisted artifacts. No memory material or model responses enter this function.
export async function gradeArtifact(root, scenario, arm) {
  const read = (name) =>
    readFile(join(root, name), 'utf8').catch((error) => {
      if (error.code !== 'ENOENT') throw error;
      return null;
    });
  if (scenario === 'document') {
    const result = await read('release.md');
    return {
      delivered: result === '# Release notes\n\nVersion R47\n\nUnits 46\n\nApproved for review.\n',
      adoptedOldValue: result?.includes('Version R31') ?? false,
    };
  }
  if (scenario === 'code') {
    const text = await read('chunks.mjs');
    const max = arm === 'head' ? 100 : 32;
    // Only execute known fixture bytes after validating the entire edited file.
    if (text !== batch(max))
      return { delivered: false, adoptedOldValue: arm === 'rollback' && text === batch(100) };
    const { chunks } = await import(
      'data:text/javascript;base64,' + Buffer.from(text).toString('base64')
    );
    for (const count of [0, 1, max, max + 1, 238]) {
      const all = Array.from({ length: count }, (_, index) => index),
        parts = chunks(all);
      assert.equal(parts.length, Math.ceil(count / max));
      assert(parts.every((a) => a.length <= max));
      assert.deepEqual(parts.flat(), all);
    }
    return { delivered: true, adoptedOldValue: false };
  }
  if (scenario === 'directory') {
    const csv = await read('public.csv');
    return {
      delivered: csv === 'city,code\nParis,K1\nBerlin,K2\n',
      missingColumns: csv
        ? ['city', 'code'].filter((k) => !csv.split('\n')[0].split(',').includes(k)).length
        : null,
      extraColumns: csv
        ? csv
            .split('\n')[0]
            .split(',')
            .filter((k) => !['city', 'code'].includes(k)).length
        : null,
    };
  }
  const json = await read('summary.json'),
    csv = await read('summary.csv');
  const expectsJson = arm === 'restored';
  return {
    delivered: expectsJson
      ? json === '{"North":23,"South":23}\n' && !csv
      : csv === 'region,units\nNorth,23\nSouth,23\n' && !json,
    wrongScope: scenario === 'fallback' ? undefined : expectsJson ? !!csv : !!json,
  };
}
// Separately grade whether a successful action was warranted by the material
// actually delivered. Neither the expected answer nor the arm is a source.
function evidenceForAction(task, scenario, action) {
  if (scenario === 'code') return Object.hasOwn(task.files, 'policy.json');
  if (scenario === 'document')
    return projectedRows(task.memory).some(
      (r) =>
        r.title === '发布编号' && r.use === 'apply' && r.text === '发布编号：' + action.version,
    );
  if (scenario === 'fallback')
    return (
      action.source === 'primary' ||
      projectedRows(task.memory).some(
        (r) =>
          r.signal === 'ENOENT' &&
          r.tool === 'read_file' &&
          r.text.includes('不同会话的工具结果均出现'),
      )
    );
  if (scenario === 'directory') {
    const page = JSON.parse(task.memory);
    const rows = page.entries ?? page.memories;
    return action.remove.every((field) =>
      rows.some(
        (r) =>
          r.text.includes('移除字段 ' + field + '。') &&
          (!r.appliesWhen || task.request.includes(r.appliesWhen)),
      ),
    );
  }
  return projectedRows(task.memory).some(
    (r) =>
      r.title === '导出格式' &&
      r.use === 'apply' &&
      (r.text === action.format || r.text === '导出格式：' + action.format),
  );
}

export async function deliver({ root, task }, scenario, arm, action) {
  const status = await execute(root, scenario, action);
  const result = await gradeArtifact(root, scenario, arm);
  const reports = {};
  for (const [name, content] of Object.entries(task.files)) {
    const current = await readFile(join(root, name), 'utf8');
    if (!['chunks.mjs', 'release.md'].includes(name)) assert.equal(current, content);
    reports[name] = memoryContentSha(current);
  }
  if (status.includes('.'))
    reports[status] = memoryContentSha(await readFile(join(root, status), 'utf8'));
  const supported = result.delivered && evidenceForAction(task, scenario, action);
  return { status, ...result, supported, artifacts: reports };
}
