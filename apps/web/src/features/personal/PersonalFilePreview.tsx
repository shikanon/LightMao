import { useEffect, useState } from 'react';
import { Copy, FolderOpen, RefreshCw } from 'lucide-react';
import { isWebDocument } from '../../../../../packages/shared/artifacts';
import { isProjectAvailable } from '../../../../../packages/shared/project-state';
import type { WorkspaceRef } from '../../../../../packages/shared/session-workspace';
import type { SessionView } from '../../../../../packages/shared/types';
import { api } from '../../api';
import { Modal, Spinner } from '../../components/UI';
import { useWorkspace } from '../../context';
import { copyProjectPath, hasDesktopActions, revealProjectPath } from '../../desktop';
import { ArtifactViewer, SessionFilePreview } from '../ArtifactViewer';
import type { SessionVersion } from '../message-files';
import './personal-file-preview.css';

export type PersonalPreviewTarget = {
  projectId: string;
  sessionId: string;
  path: string;
  runId?: string;
  sourceId?: string;
  sessionVersion?: SessionVersion;
  workspace?: WorkspaceRef;
  worktree?: boolean;
};

type Source = Pick<SessionView, 'id' | 'projectId' | 'archivedAt' | 'worktree'> & {
  runId?: string;
};

function Preview({ target, refresh }: { target: PersonalPreviewTarget; refresh: () => void }) {
  const { local, perform, refresh: reloadWorkspace } = useWorkspace();
  const { projectId, sessionId, path, runId } = target;
  const project = local.projects.find((p) => p.id === projectId);
  const available = !!project && isProjectAvailable(project) && !project.workspaceArchived;
  const recent = local.sessions.find((s) => s.id === sessionId);
  const [source, setSource] = useState<Source>();
  const [error, setError] = useState('');
  // Bootstrap only includes recent sessions. Resolve older deliveries without
  // selecting a session or using the project currently open in the workbench.
  // Older HTML receipts identify the authoring message rather than the run.
  // Resolve it on demand so an updated page does not replace the old snapshot.
  const sourceId = !runId && isWebDocument(path) ? target.sourceId : undefined;
  const lookup = available && (!recent || !!sourceId);
  useEffect(() => {
    if (!lookup) {
      setSource(undefined);
      setError('');
      return;
    }
    const controller = new AbortController();
    const { signal } = controller;
    void api<SessionView>('/local/sessions/' + encodeURIComponent(sessionId), { signal })
      .then(({ id, projectId, archivedAt, worktree, messages }) => {
        if (signal.aborted) return;
        const author =
          sourceId && messages.find((m) => m.id === sourceId && m.role === 'assistant');
        if (sourceId && (!author || !author.runId)) {
          setError('无法确认这次交付的网页版本。');
          return;
        }
        setSource({
          id,
          projectId,
          archivedAt,
          worktree,
          runId: author ? author.runId : undefined,
        });
      })
      .catch((e) => {
        if (!signal.aborted) setError(e.message || '无法读取原会话。');
      });
    return () => controller.abort();
  }, [lookup, sessionId, sourceId]);

  const session = recent ?? source;
  if (
    !available ||
    (lookup && error) ||
    (session && (session.id !== sessionId || session.projectId !== projectId || session.archivedAt))
  ) {
    return (
      <div role="alert">
        <p>{error || '原项目或会话已不可用，无法预览。'}</p>
        <button className="text-button" onClick={() => void perform(reloadWorkspace).then(refresh)}>
          重试
        </button>
      </div>
    );
  }
  if (!session || (lookup && !source)) return <Spinner />;
  const version = target.workspace ?? target.sessionVersion;
  if (version !== undefined)
    return (
      <SessionFilePreview sessionId={sessionId} path={path} version={version} refresh={refresh} />
    );
  return (
    <>
      <div className="preview-file-name">
        <span className="artifact-path" data-tooltip={path}>
          {project.name}
          {path.includes('/') && ' / ' + path.slice(0, path.lastIndexOf('/'))}
        </span>
        {hasDesktopActions() && (
          <>
            <button
              className="icon-button"
              aria-label="复制文件地址"
              data-tooltip="复制文件地址"
              onClick={() =>
                void perform(() => copyProjectPath(projectId, path, sessionId), '已复制文件地址')
              }
            >
              <Copy size={15} />
            </button>
            <button
              className="icon-button"
              aria-label="在文件管理器中显示文件"
              data-tooltip="在文件管理器中显示文件"
              onClick={() => void perform(() => revealProjectPath(projectId, path, sessionId))}
            >
              <FolderOpen size={16} />
            </button>
          </>
        )}
        <button
          className="icon-button"
          aria-label="更新预览"
          data-tooltip="更新预览"
          onClick={refresh}
        >
          <RefreshCw size={14} />
        </button>
      </div>
      <ArtifactViewer
        projectId={projectId}
        sessionId={sessionId}
        path={path}
        resultRunId={runId ?? source?.runId}
        worktree={!!session.worktree || target.worktree}
        readOnly
        refresh={refresh}
      />
    </>
  );
}

export function PersonalFilePreview({
  target,
  close,
}: {
  target: PersonalPreviewTarget;
  close: () => void;
}) {
  const [revision, setRevision] = useState(0);
  const name = target.path.split(/[\\/]/).at(-1) || '文件预览';
  return (
    <Modal title={name} wide onClose={close}>
      <div className="personal-file-preview" tabIndex={0} aria-label={target.path}>
        <Preview
          key={JSON.stringify([target, revision])}
          target={target}
          refresh={() => setRevision((n) => n + 1)}
        />
      </div>
    </Modal>
  );
}
