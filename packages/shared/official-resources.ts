export const boards = {
  prompts: { label: '提示词库', description: '写作、调研与创意提示词' },
  office: { label: '办公模板', description: '会议纪要、周报与项目计划' },
  design: { label: '设计素材', description: '配色、排版与界面规范' },
  data: { label: '数据分析', description: '示例数据与分析工作表' },
  code: { label: '开发工具', description: '代码片段与项目配置' },
  guides: { label: '轻喵教程', description: '画布、资源与定时任务' },
};
export type Board = keyof typeof boards;
export type Topic = {
  id: string;
  board: Board;
  title: string;
  intro: string;
  format: 'md' | 'txt' | 'json' | 'csv' | 'ts';
  content: string;
  colors?: string[];
};
