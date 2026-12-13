import { useCallback, useEffect, useRef, useState } from 'react';
import type { GamePreview } from '../../../../packages/shared/types';
import type { PreviewAssetCheck } from '../../../../packages/shared/game-asset-slots';
import { post } from '../api';

type PreviewRequest = { entry: string; expectedAsset?: PreviewAssetCheck; sessionId?: string } | { playtestId: string };
const closePreview = (preview: GamePreview) => post(`/local/previews/${preview.id}/close`);

export function useBrowserPreview(canReplace: boolean) {
  const [preview, setPreview] = useState<GamePreview>();
  const current = useRef<GamePreview | undefined>(undefined);
  const generation = useRef(0);
  const mounted = useRef(false);
  useEffect(() => {
    mounted.current = true;
    return () => {
      mounted.current = false;
      generation.current++;
      const old = current.current;
      current.current = undefined;
      if (old) void closePreview(old).catch(() => {});
    };
  }, []);

  const open = useCallback(
    async (projectId: string, request: PreviewRequest) => {
      if (!mounted.current) throw Error('预览面板已关闭');
      const ticket = ++generation.current;
      const previousId =
        canReplace && current.current?.projectId === projectId ? current.current.id : undefined;
      const next = await post<GamePreview>(`/local/projects/${projectId}/preview`, {
        ...request,
        replacePreviewId: previousId,
      });
      if (ticket !== generation.current) {
        void closePreview(next).catch(() => {});
        throw Error('此预览请求已被替换');
      }
      const previous = current.current;
      current.current = next;
      setPreview(next);
      if (previous && previous.id !== next.id) void closePreview(previous).catch(() => {});
      return next;
    },
    [canReplace],
  );

  const close = useCallback(async () => {
    generation.current++;
    const previous = current.current;
    current.current = undefined;
    setPreview(undefined);
    if (previous) await closePreview(previous);
  }, []);
  return { preview, open, close };
}
