import { Fragment, useState } from 'react';
import { Copy, FolderOpen } from 'lucide-react';
import { ProjectContextMenu } from '../components/ProjectContextMenu';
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
      activity.error ===
        '本次交付需要视觉核验。请采集当前产物，用 review_visual_output 核对实际画面。')
  );
}

type Part = string | { path: string };
export type ProjectFileAction = (action: 'reveal' | 'copy', path: string) => void;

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
      '已保存两个网页。最新的是',
      first,
      '，另一个是',
      others[0],
      '。',
    ]);
  } else {
    paragraphs.push([kind + '已保存，可以直接预览', first, '。']);
    if (others.length) {
      const more: Part[] = ['我还保存了'];
      others.forEach(({ path }, index) => {
        if (index) more.push('、');
        more.push({ path });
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
    .map(parts => parts.map(part => typeof part === 'string' ? part : part.path).join(''))
    .join('\n\n');
}

export function ProjectFileLink({
  path,
  title,
  onOpen,
  onFileAction,
}: {
  path: string;
  title: string;
  onOpen: () => void;
  onFileAction?: ProjectFileAction;
}) {
  const [trigger, setTrigger] = useState<HTMLButtonElement>();
  return (
    <>
      <button
        type="button"
        className="project-file-link"
        data-tooltip={title}
        onClick={onOpen}
        onKeyDown={(event) => {
          if (!onFileAction || !(event.key === 'ContextMenu' || (event.shiftKey && event.key === 'F10'))) return;
          event.preventDefault();
          setTrigger(event.currentTarget);
        }}
        onContextMenu={(event) => {
          if (!onFileAction) return;
          event.preventDefault();
          setTrigger(event.currentTarget);
        }}
      >
        {path.slice(path.lastIndexOf('/') + 1)}
      </button>
      {trigger && onFileAction && (
        <ProjectContextMenu
          name={path}
          position={trigger}
          onDismiss={(restoreFocus) => {
            setTrigger(undefined);
            if (restoreFocus) trigger.focus({ preventScroll: true });
          }}
          actions={[
            { label: '打开文件地址', icon: FolderOpen, run: () => onFileAction('reveal', path) },
            { label: '复制文件地址', icon: Copy, run: () => onFileAction('copy', path) },
          ]}
        />
      )}
    </>
  );
}

export function ResultProse({
  results,
  onOpen,
  onFileAction,
  activity,
  onTrace,
}: {
  results: RunResults;
  onOpen?: (path: string) => void;
  onFileAction?: ProjectFileAction;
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
              <ProjectFileLink
                key={part.path}
                path={part.path}
                title={`预览本次结果 ${part.path}`}
                onOpen={() => onOpen?.(part.path)}
                onFileAction={onFileAction}
              />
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
