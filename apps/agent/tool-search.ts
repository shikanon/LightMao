import type { AgentTool } from '@earendil-works/pi-agent-core';
import { bm25Term } from './bm25.ts';

// The query comes from a tool call, never from the user message. Only rank
// the current authorized projection. No corpus or MCP metadata crosses runs.
const segmenter = new Intl.Segmenter('zh', { granularity: 'word' });
const normalize = (s: string) => s.normalize('NFKC').toLowerCase().trim();
// Query-time bilingual recall stays local. Keep aliases in separate groups
// to avoid conflating distinct actions such as uploading and submitting.
const vocabulary = [
  '发布 发表 上架 publish post publishing', '上传 upload uploads', '下载 download',
  '视频 短视频 video videos', '音频 audio sound', '图片 图像 image images picture photo',
  '生成 generate generation', '文件 file files', '目录 文件夹 directory folder',
  '文档 document documents doc docs', '表格 spreadsheet sheet sheets', '幻灯片 slides presentation',
  '搜索 检索 查找 search find lookup', '查询 获取 读取 get fetch read query',
  '列出 列表 list enumerate', '创建 新建 create add', '更新 修改 编辑 update edit modify',
  '删除 移除 delete remove', '发送 send deliver', '消息 message messages chat',
  '邮件 邮箱 email mail inbox', '日历 日程 calendar schedule', '会议 meeting conference',
  '用户 账号 account user users', '登录 login auth signin', '任务 待办 task tasks todo',
  '订单 order orders', '状态 进度 status progress', '验证 核验 检查 verify check validate',
  '分享 共享 share', '仓库 repository repo', '问题 issue issues', '翻译 translate translation',
  '浏览器 browser', '截图 screenshot', '评论 comment comments', '抖音 douyin', '飞书 lark feishu',
].map(group => group.split(' '));
function terms(value: string) {
  const words: string[] = [];
  for (const part of segmenter.segment(normalize(value.replace(/([a-z])([A-Z])/g, '$1 $2').replaceAll('_', ' ')))) {
    if (part.isWordLike) words.push(part.segment);
  }
  return words;
}

/** BM25 on a small, ephemeral catalog. Repeat name and label for field weight.
 * Exact identifiers sort first, even in a large, similarly named MCP family. */
export function rankTools<T extends Pick<AgentTool, 'name' | 'label' | 'description'>>(
  pool: readonly T[], groups: Record<string, string[]>, query: string,
  fullDescription?: (entry: T) => boolean,
) {
  const q = normalize(query);
  const direct = new Set(terms(q));
  const words = new Set(direct);
  for (const group of vocabulary)
    if (group.some(word => direct.has(word) || (/\p{Script=Han}/u.test(word) && q.includes(word))))
      for (const word of group) words.add(word);
  const identifiers = new Set(q.match(/[a-z0-9_-]+/gu));
  const df = new Map<string, number>();
  const membership = new Map<string, string[]>();
  for (const [group, names] of Object.entries(groups)) {
    for (const name of names) {
      const list = membership.get(name) ?? [];
      list.push(group);
      membership.set(name, list);
    }
  }
  const docs = pool.map((tool) => {
    const names = membership.get(tool.name) ?? [];
    const label = tool.label || '';
    const heading = tool.name + ' ' + label;
    const description = tool.description || '';
    const tokens = terms(
      heading +
        ' ' +
        heading +
        ' ' +
        names.join(' ') +
        ' ' +
        (fullDescription?.(tool) ? description : description.slice(0, 600)),
    );
    const tf = new Map<string, number>();
    for (const word of tokens) if (words.has(word)) tf.set(word, (tf.get(word) || 0) + 1);
    for (const word of tf.keys()) df.set(word, (df.get(word) || 0) + 1);
    return { tool, names, tf, length: tokens.length };
  });
  const avg = docs.reduce((sum, doc) => sum + doc.length, 0) / docs.length || 1;
  return docs
    .map(({ tool, names, tf, length }) => {
      const name = normalize(tool.name);
      const exact =
        name === q ? 4 : identifiers.has(name) ? 3 : normalize(tool.label || '').endsWith(' · ' + q) ? 2 : Number(normalize(tool.label || '') === q);
      let score = 0;
      for (const [word, freq] of tf) {
        score += (direct.has(word) ? 1 : 0.72) * bm25Term(freq, df.get(word)!, docs.length, length, avg);
      }
      return { tool, names, exact, score };
    })
    .filter((d) => d.exact || d.score > 0)
    .sort(
      (a, b) => b.exact - a.exact || b.score - a.score || a.tool.name.localeCompare(b.tool.name),
    );
}

export function searchTools(pool: AgentTool[], groups: Record<string, string[]>, query: string) {
  return rankTools(pool, groups, query).map(({ tool, names }) => ({
    name: tool.name,
    label: tool.label?.slice(0, 80),
    groups: names,
    description: tool.description?.slice(0, 130),
  }));
}
