// A blank directory is the only request for a managed workspace. The desktop
// still resolves the path, asks for confirmation and issues the actual grant.
export function projectPathError(value: string) {
  const path = value.trim();
  if (!path) return '';
  if (path.length > 4096 || /[\p{Cc}\p{Bidi_Control}]/u.test(path))
    return '路径过长或包含无效字符，请重新选择文件夹。';
  if (!/^(?:\/|~\/|[a-z]:[\\/]|\\\\)/i.test(path))
    return '请输入完整路径，或选择文件夹。';
  return '';
}

export function validRuleTopic(topic: string) {
  return !/[:：=\r\n\u2028\u2029]/u.test(topic) && /[\p{L}\p{N}]/u.test(topic);
}

export function projectRuleDraft(topic: string, value: string) {
  const name = topic.trim();
  const content = value.trim();
  if (!validRuleTopic(name) || !content || /[\r\n\u2028\u2029]/u.test(content)) return '';
  return `请记住：${name} = ${content}`;
}
