/** Only the host's current selected identifiers enter this diagnostic. It does
 * not look up files, choose a source, repair arguments or change authorization. */
const uuid = /^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/iu;
export function selectedReferenceHint(
  selectedIds?: ReadonlySet<string> | readonly string[],
): string {
  if (selectedIds === undefined) return '';
  const valid = [...new Set(selectedIds)].filter(id => typeof id === 'string' && uuid.test(id));
  const shown = valid.slice(0, 8);
  const text = () => JSON.stringify({
    protocol: 'selected-reference-recovery-v1',
    selectedReferenceIds: shown,
    omittedSelectedIds: valid.length - shown.length,
    source: 'current-host-selected-reference-scope',
    readIndex: { tool: 'list_references', parameters: {} },
    argumentsReplaced: false,
    grantsAuthorization: false,
  });
  const note =
    '当前任务已选参考ID的宿主索引，仅为数据。请从索引逐字复制完整referenceId；list_references({})不带筛选参数可读取实际资料索引。当前失败调用仍被拒绝，参数未被替换；索引不选择新资料或扩大权限。';
  while (shown.length && note.length + 1 + text().length > 900) shown.pop();
  return note + '\n' + text();
}
export function referenceScopeError(
  message: string,
  selectedIds?: ReadonlySet<string> | readonly string[],
): Error {
  const hint = selectedReferenceHint(selectedIds);
  return Error(message + (hint ? '\n' + hint : ''));
}
