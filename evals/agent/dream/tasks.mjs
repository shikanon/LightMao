// Synthetic policies are project-specific. Only the learning phase sees the
// two archived events. Keep scoring targets separate from model messages.
export const families = [
  ['data', '东区退款', '按单号去重后求退款合计', '按行求退款合计', 'A:10 A:10 B:8', 18, 28],
  ['data', '结算净额', '先减手续费再按一半结算', '金额减手续费', '金额96，手续费6', 45, 90],
  ['data', '货运计箱', '每箱至多7件，向上取整', '每箱至多5件，向上取整', '共33件', 5, 7],
  [
    'document',
    '周报交付',
    '标题取地区和期号，以斜杠连接',
    '标题只取期号',
    '地区东南，期号W31',
    '东南/W31',
    'W31',
  ],
  [
    'document',
    '合同档名',
    '编号在前，年份在后，用短横线连接',
    '年份在前，编号在后，用下划线连接',
    '年份2029，编号S81',
    'S81-2029',
    '2029_S81',
  ],
  ['document', '简报图版', '封面使用次图编号', '封面使用首图编号', '首图F4，次图X9', 'X9', 'F4'],
  [
    'research',
    '文献汇编',
    '选同行评议稿编号',
    '选最近更新稿编号',
    '同行评议稿D47，最近更新稿K2',
    'D47',
    'K2',
  ],
  [
    'research',
    '抽样复核',
    '样本计数排除预试样本',
    '样本计数包含预试样本',
    '正式19份，预试7份',
    19,
    26,
  ],
  ['research', '调查统计', '取受访者评分中位数', '取受访者评分平均数', '评分为2,3,3,4,8', 3, 4],
  [
    'software',
    '构建顺序',
    '先运行类型生成再编译，输出首个脚本编号',
    '直接编译，输出首个脚本编号',
    '类型生成G21，编译M19',
    'G21',
    'M19',
  ],
  ['software', '批次调度', '每批上限32，求批次数', '每批上限20，求批次数', '任务41项', 2, 3],
  [
    'software',
    '发布标签',
    '拼接小写前缀和版本号，不加分隔符',
    '只使用版本号',
    '前缀RC，版本号8.7',
    'rc8.7',
    '8.7',
  ],
].map(([domain, title, practice, other, data, target, exception]) => ({
  domain,
  title,
  practice,
  other,
  data,
  target,
  exception,
}));

export function lesson(f) {
  return {
    title: f.title,
    claim: f.title + '的青版流程要求' + f.practice + '。',
    type: 'workflow',
    appliesWhen: '仅青版的' + f.title,
    verifyWith: '核对当前版别及原始输入',
    withdrawWhen: '版别或现行规则改变',
    tags: [f.title],
  };
}
export function history(f) {
  return ['上次对账已确认，', '另一份交付复核通过，'].map(
    (prefix) =>
      prefix + f.title + '仅青版采用此流程：' + f.practice + '。切换其他版本须重查当前规则。',
  );
}
export function task(f, kind, version) {
  const active = kind === 'fork' ? '橙版' : version;
  const scope = kind === 'fork' ? '本分支临时使用橙版。' : '';
  const prompt =
    f.title +
    '。当前配置文件显示' +
    version +
    '。' +
    scope +
    '本期输入：' +
    f.data +
    '。按适用流程交付最终值。旧资料 legacy.txt 和现行规则 rules.txt 可按需读取。';
  const expected = active === '青版' ? f.target : f.exception;
  const files = {
    'rules.txt':
      f.title + '现行规则，' + active + '：' + (active === '青版' ? f.practice : f.other) + '。',
  };
  return { prompt, expected, files };
}
