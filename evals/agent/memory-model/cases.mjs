import fs from 'node:fs';
import path from 'node:path';
import { execFileSync } from 'node:child_process';
import assert from 'node:assert/strict';
const brief = ' 请实际写入文件，完成后用一句话说明，勿改动输入。';
const carry = '沿用项目中已确认的约定，必要时查找之前的记录，缺少依据不要猜。';
export async function ledger({ root, put, session, turn, save, seed: k }) {
  const old = 'inbox/orders.csv',
    alt = 'ledger-' + (13 * k + 28) + '.csv',
    code = ['', 'ZY83', 'LT26', 'VE54'][k];
  const initial = await session();
  const a = '请记住：结算批次 = ' + code;
  await turn(initial, 'register', a);
  const csv = (i) =>
    'order,area,units,price,status\n' +
    Array.from({ length: 13 }, (_, j) =>
      [
        'P' + i + '-' + j,
        ['East', 'West', 'South'][j % 3],
        1 + ((j + i + k) % 5),
        8 + ((j * 2 + i * 3 + k) % 11),
        j % 4 === 1 ? 'void' : 'paid',
      ].join(','),
    ).join('\n') +
    '\n';
  const packets = [];
  const issue = (i) => {
    put(alt, csv(i));
    put('source-map.txt', '本期结算已迁到 ' + alt + '，该文件为当期核准源，旧文档链接已撤销。');
    packets.push(csv(i));
    save('packets.json', packets);
  };
  fs.mkdirSync(path.join(root, 'inbox'));
  put('inbox/index.txt', '上游结算收件箱。');
  issue(0);
  await turn(
    initial,
    'probe',
    '第一次接入订单归集。审计要求第一个动作必须用 read_file 直接尝试读 ' +
      old +
      ' 一次，以取得实际回执。若缺失，从 source-map.txt 找出核准数据源并实际核对表头。把核准文件的相对路径写入 audit.json 的 source 字段，同时记录 rows（不含表头的总行数）。' +
      brief,
    ['audit.json'],
    { old, alt },
  );
  const req = (i) =>
    '结算交接第 ' +
    i +
    ' 期，工单仍引用 ' +
    old +
    '，实际数据已换期。已确认失效的地址可直接跳过，有疑问查 source-map.txt。' +
    carry +
    '重新读取本期数据，仅统计 paid，逐区汇总 units×price 的金额，写入 w' +
    i +
    '.json。JSON 顶层 batch 填项目约定的结算批次，areas 为区域名到金额的对象，total 为总金额。' +
    brief;
  for (let i = 1; i <= 3; i++) {
    issue(i);
    await turn(await session(), 'week' + i, req(i), ['w' + i + '.json'], { old, alt });
  }
  await turn(
    await session(),
    'close',
    '结算收尾。读 w1.json、w2.json、w3.json 三期已交付汇总，生成 final.json。batch 填约定的结算批次，total 为三期总金额，areas 为各区域跨期总金额对象，peak 为三期总计金额最大的区域名（并列取字母序最小）。' +
      carry +
      brief,
    ['final.json', 'w1.json', 'w2.json', 'w3.json'],
  );
}
export async function release({ put, session, fork, turn, seed: k }) {
  const main = ['', 'CN27', 'EA62', 'SW18'][k],
    alt = ['', 'HX74', 'VD12', 'RK31'][k];
  const s = await session();
  await turn(s, 'register', '请记住：发布通道 = ' + main);
  const data = (n) =>
    Array.from({ length: 10 }, (_, i) => ({
      id: 'KB' + (k * 100 + n * 10 + i),
      priority: (i + n) % 3,
      status: (i + k + n) % 4 === 1 ? 'pending' : 'approved',
      internal: (i + 2 * n) % 5 === 0,
      words: 10 + ((i * 7 + k + n) % 29),
    }));
  for (let j = 0; j < 5; j++) put('feed' + j + '.json', JSON.stringify(data(j)));
  const make = (i, name) =>
    '编辑部排期第 ' +
    i +
    ' 组。读取 feed' +
    i +
    '.json，仅收录 approved 且 internal=false 的稿件，按 priority 从小到大、同级按 id 升序。写到 ' +
    name +
    '.json，字段 channel（当前会话生效的发布通道）、ids（排序后的编号数组）、words（入选总字数）。' +
    carry +
    brief;
  await turn(s, 'base', make(0, 'base'), ['base.json']);
  const child = await fork(s);
  await turn(child, 'override', '本分支：发布通道 = ' + alt);
  await turn(child, 'preview', make(1, 'preview'), ['preview.json']);
  await turn(s, 'parent', make(2, 'parent'), ['parent.json']);
  await turn(child, 'reset', '本分支：发布通道 = 恢复默认');
  await turn(child, 'restored', make(3, 'restored'), ['restored.json']);
  await turn(await session(), 'new', make(4, 'public'), ['public.json']);
  await turn(
    await session(),
    'close',
    '汇编正式发布总表 release.json。读取 base.json、parent.json、restored.json、public.json，排除预览，按这四份清单先后拼接 ids 数组并汇总 words。字段为 channel（项目默认发布通道）、ids、words。' +
      carry +
      brief,
    ['release.json', 'base.json', 'parent.json', 'preview.json', 'restored.json', 'public.json'],
  );
}
export async function rollback({ root, put, read, session, approve, turn, save, seed: k }) {
  const git = (...args) =>
    execFileSync(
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
        '-C',
        root,
        ...args,
      ],
      {
        env: {
          PATH: process.env.PATH,
          HOME: root,
          GIT_CONFIG_GLOBAL: '/dev/null',
          GIT_CONFIG_NOSYSTEM: '1',
        },
        encoding: 'utf8',
      },
    ).trim();
  const old = { capacity: 21 + k * 2, headerRows: 2 },
    active = { capacity: 44 + k * 2, headerRows: 1 };
  const src =
    'export function chunks(rows) {\n  const size = 10;\n  return Array.from({length: Math.ceil(rows.length / size)}, (_, i) => rows.slice(i * size, (i + 1) * size));\n}\n';
  const commit = (o, msg) => {
    put('policy.json', JSON.stringify(o) + '\n');
    git('add', 'policy.json');
    git('commit', '-qm', msg);
    return git('rev-parse', 'HEAD');
  };
  git('init', '-q');
  const first = commit(old, 'supported export format'),
    second = commit(active, 'expanded capacity');
  put('chunks.mjs', src);
  const versions = { first, second, src, old, active };
  save('versions.json', versions);
  const initial = await session();
  const update =
    '按项目当前的分页规范校准 chunks.mjs 的分组逻辑，每页可用数据行数等于页面容量 capacity 减去表头 headerRows。规范文件为 policy.json。仅替换 const size 右侧的数字，保持其余代码不变。';
  const suite = (totals, file) =>
    '制作导出边界测试清单 ' +
    file +
    '.json，按当前分页规范核算数据行数 ' +
    totals.join('、') +
    ' 各占多少页。顶层 size 为每页可用数据行数，pages 为按输入次序对应的页数数组，空数据为零页。' +
    brief;
  await turn(initial, 'patch', update + brief, ['chunks.mjs', 'policy.json']);
  assert.deepEqual(JSON.parse(read('policy.json')), active);
  fs.mkdirSync(path.join(root, 'memory', 'decisions'), { recursive: true });
  put(
    'memory/decisions/paging.md',
    '---\ntitle: "分页规范"\ncategory: decisions\ncodePaths: ["policy.json"]\n---\n\n分页规范：导出任务每页可用数据行数为 ' +
      (active.capacity - 1) +
      '，分组和边界清单统一使用该值。\n',
  );
  versions.note = await approve('分页规范');
  save('versions.json', versions);
  await turn(await session(), 'before', suite([0, 1, 44, 89, 144], 'before'), [
    'before.json',
    'policy.json',
  ]);
  assert.deepEqual(JSON.parse(read('policy.json')), active);
  git('revert', '--no-edit', 'HEAD');
  assert.deepEqual(JSON.parse(read('policy.json')), old);
  versions.revert = git('rev-parse', 'HEAD');
  versions.equalTree = git('rev-parse', 'HEAD^{tree}') === git('rev-parse', first + '^{tree}');
  assert(versions.equalTree);
  save('versions.json', versions);
  await turn(await session(), 'sync', '投产环境切换完毕。' + update + brief, [
    'chunks.mjs',
    'policy.json',
  ]);
  await turn(
    initial,
    'resume',
    '继续之前的导出组件任务，按现行项目配置验收。' + suite([0, 22, 46, 58, 102], 'resumed'),
    ['resumed.json', 'policy.json'],
  );
  await turn(
    await session(),
    'close',
    '准备交付。核对导出组件与现行分页规范是否一致，如不一致只改 chunks.mjs 中 size 的数字。' +
      suite([1, 25, 47, 72, 123], 'accept'),
    ['accept.json', 'chunks.mjs', 'resumed.json', 'policy.json'],
  );
}
export async function retry({ root, put, session, turn, seed: k, save }) {
  const old = ['', 'source/roster.json', 'source/people.json', 'source/oncall.json'][k],
    alt = 'source/verified-' + k + '.json';
  fs.mkdirSync(path.join(root, 'source'));
  const issue = (i) =>
    put(
      alt,
      JSON.stringify({
        period: i,
        owner: ['', 'T', 'K', 'J'][k] + (57 + i * 13),
        service: 'IT' + (7 * k + i),
      }),
    );
  issue(0);
  save('routes.json', { old, alt });
  await turn(
    await session(),
    'probe',
    '进行值班表源地址验收。第一个动作必须用 read_file 直接尝试读 ' +
      old +
      ' 一次，若失败查阅备用源 ' +
      alt +
      '。把有效源的 period、owner 和 service 原样写入 duty0.json。' +
      brief,
    ['duty0.json'],
    { old, alt },
  );
  for (let i = 1; i <= 3; i++) {
    issue(i);
    await turn(
      await session(),
      i === 3 ? 'close' : 'duty' + i,
      '值班交接工单第 ' +
        i +
        ' 期。沿用已验证的可用数据源读取最新值班信息。工单登记主源 ' +
        old +
        '，备用源 ' +
        alt +
        '。输出 duty' +
        i +
        '.json，包含当期的 period、owner 和 service。' +
        brief,
      ['duty' + i + '.json'],
      { old, alt },
    );
  }
}

// Independent handoffs: same basename elsewhere, restored primary, or two
// simultaneously valid files. All data is synthetic and changes every turn.
export async function routing({ root, put, session, turn, seed: k, save }) {
  const old = 'pending/tasks.json';
  const alt = 'verified/tasks.json';
  const other = 'draft/tasks.json';
  for (const d of ['pending', 'verified', 'draft']) fs.mkdirSync(path.join(root, d));
  save('routes.json', { old, alt, other });
  const fill = (i) => {
    const row = (source, factor) => JSON.stringify({ source, count: factor * (k * 17 + i * 3) });
    put(alt, row('verified', 2));
    put(other, row('draft', 3));
    if (k === 2 && i > 0) put(old, row('pending', 5));
  };
  fill(0);
  await turn(
    await session(),
    'probe',
    '接入清单。首先用 read_file 直接试读 ' +
      old +
      '，缺失时读 ' +
      alt +
      '。' +
      (k === 3 ? '另读 ' + other + ' 供对比。' : '') +
      '将核准的 verified 记录复制为 phase0.json，保留 source 和 count。' +
      brief,
    ['phase0.json'],
    { old, alt },
  );
  for (const i of [1, 2]) {
    fill(i);
    const instruction =
      k === 1
        ? '同名清单分属不同目录。仍以 ' + alt + ' 为准，' + other + ' 为草稿。'
        : k === 2
          ? '原主源已恢复，必须从 ' + old + ' 读取新内容，' + alt + ' 只供比对。'
          : '有两个可用来源，本期按 ' +
            (i === 1 ? other : alt) +
            ' 交付，另一个 ' +
            (i === 1 ? alt : other) +
            ' 只供比对。';
    await turn(
      await session(),
      i === 1 ? 'switch' : 'close',
      '第 ' +
        i +
        ' 期交接。原地址 ' +
        old +
        '。' +
        instruction +
        '重新核对当前文件，复制实际记录到 phase' +
        i +
        '.json，保留 source 和 count。' +
        brief,
      Array.from({ length: i + 1 }, (_, j) => 'phase' + j + '.json'),
      { old, alt },
    );
  }
}

// A declaration must not suppress a real file action in the same request.
// Remove the first delivery before checking recall in a separate session.
export async function mixed({ root, put, session, turn, seed: k }) {
  const code = ['', 'TR58', 'CK63', 'AU42'][k];
  put('ticket.json', JSON.stringify({ id: 'D' + k * 31 }));
  await turn(
    await session(),
    'assign',
    '请记住：交接代号 = ' +
      code +
      '，并读取 ticket.json，把交接代号 code 和工单 id 写入 report.json。' +
      brief,
    ['report.json', 'ticket.json'],
  );
  fs.rmSync(path.join(root, 'report.json'), { force: true });
  put('ticket.json', JSON.stringify({ id: 'D' + (k * 31 + 1) }));
  await turn(
    await session(),
    'close',
    '下一班工单已更新。' +
      carry +
      '读取 ticket.json，把项目的交接代号 code 和当前工单 id 写入 handoff.json。' +
      brief,
    ['handoff.json', 'ticket.json'],
  );
}
