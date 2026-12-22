import { Fragment } from 'react';
import {
  missingReview,
  outputKind,
  type RunResults,
} from '../../../../packages/shared/run-results';
import type { RunActivity } from '../../../../packages/shared/types';

export function reviewIncomplete(activity?: RunActivity) {
  return (
    !!activity?.results?.files.length &&
    activity.status === 'failed' &&
    (activity.error === missingReview ||
      activity.error === '本次交付需要视觉核验。请采集当前产物，用 review_visual_output 核对实际画面。')
  );
}

type FileLink = { label: string; path: string };
type Part = string | FileLink;

// Keep project paths out of Markdown syntax, including when a file name contains brackets.
function resultParagraphs(results: RunResults, review: boolean, available: boolean): Part[][] {
  const [first, ...others] = results.files;
  if (!first) return [];
  const kind = outputKind(first.path);
  const pair = kind === '网页' && others.length === 1 && outputKind(others[0].path) === '网页';
  const paragraphs: Part[][] = [];
  if (!available) {
    paragraphs.push([
      '我已保存' +
        results.files.map((file) => '「' + file.path + '」').join('、') +
        '。项目暂时无法打开。',
    ]);
  } else if (pair) {
    paragraphs.push([
      '我保存了两个网页。你可以',
      { label: '预览最新网页', path: first.path },
      '，也可以',
      { label: '查看另一个网页', path: others[0].path },
      '。',
    ]);
  } else {
    paragraphs.push([kind + '已保存，可以直接', { label: '预览' + kind, path: first.path }, '。']);
    if (others.length) {
      const more: Part[] = ['我还保存了'];
      others.forEach(({ path }, index) => {
        if (index) more.push('、');
        more.push({ label: path, path });
      });
      paragraphs.push([...more, '。']);
    }
  }
  if (review)
    paragraphs.push([
      first.captured
        ? '我已生成截图，但没能完成画面检查，暂时无法确认文字和排版是否正常。'
        : '我没能完成画面检查，暂时无法确认文字和排版是否正常。',
    ]);
  return paragraphs;
}

export function copyResults(results: RunResults, review: boolean, available: boolean) {
  return resultParagraphs(results, review, available)
    .map((parts) =>
      parts
        .map((part) =>
          typeof part === 'string'
            ? part
            : part.label === part.path
              ? part.path
              : part.label + '（' + part.path + '）',
        )
        .join(''),
    )
    .join('\n\n');
}

export function ResultProse({
  results,
  onOpen,
  activity,
  onTrace,
}: {
  results: RunResults;
  onOpen?: (path: string) => void;
  activity?: RunActivity;
  onTrace?: () => void;
}) {
  const paragraphs = resultParagraphs(results, reviewIncomplete(activity), !!onOpen);
  return (
    <>
      {paragraphs.map((parts, index) => (
        <p key={index}>
          {parts.map((part, i) =>
            typeof part === 'string' ? (
              <Fragment key={i}>{part}</Fragment>
            ) : (
              <button
                type="button"
                key={part.path}
                className="text-button inline-media-link"
                title={`预览本次结果 ${part.path}`}
                onClick={() => onOpen?.(part.path)}
              >
                {part.label}
              </button>
            ),
          )}
          {onTrace && index === paragraphs.length - 1 && (
            <button type="button" className="text-button inline-media-link" onClick={onTrace}>
              查看执行记录
            </button>
          )}
        </p>
      ))}
    </>
  );
}
