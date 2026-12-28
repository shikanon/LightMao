// Denials only. These can veto an operation, never schedule a check,
// make a tool available or turn a conversation into a delivery task.
export const visualPreviewForbidden = (prompt: string) =>
  /(?:禁止|无需|不需要|不必|不要|不用|勿|别|不得|不允许)(?:(?!上传|外传|发送|提交|共享|分享)[^，。；\n]){0,6}(?:执行|运行|渲染|预览|打开|截图)|只写代码|(?:do not|don't|never) (?:open|preview|run|execute|render|screenshot)|code only/i.test(
    prompt,
  );

export const noVisualUpload = (prompt: string) =>
  /仅本地|只在本地|本地分析|离线完成|(?:不(?:要|得|可|能|允许)?|禁止|无需|别).{0,7}(?:上传|外传|发送(?:图片|截图|画面)|传图|外发|发给模型)|do not (?:upload|send|submit)|no upload|offline only|local only/i.test(
    prompt,
  );

export const visualLocalOnly = (prompt: string) =>
  noVisualUpload(prompt) ||
  /(?:不(?:要|得|可|能|允许)?|禁止|无需|别).{0,7}(?:付费|计费|云端评审)|no paid/i.test(prompt);

export const reviewRestricted = (prompt: string) =>
  visualLocalOnly(prompt) ||
  visualPreviewForbidden(prompt) ||
  /(?:不(?:用|要|需|必|需要|允许)|禁止|无需|跳过).{0,6}(?:评审|视觉验收|对比)|(?:do not|don't|skip|no) (?:visual )?review/i.test(
    prompt,
  );
