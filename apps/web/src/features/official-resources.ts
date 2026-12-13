import type { Topic } from '../../../../packages/shared/official-resources';
export * from '../../../../packages/shared/official-resources';

const mime = {
  md: 'text/markdown',
  txt: 'text/plain',
  csv: 'text/csv',
  json: 'application/json',
  ts: 'text/plain',
};
export function topicFile(topic: Topic) {
  const text =
    topic.format === 'csv' ? '\uFEFF' + topic.content.replaceAll('\n', '\r\n') : topic.content;
  return new File([text], topic.title + '.' + topic.format, { type: mime[topic.format] });
}
