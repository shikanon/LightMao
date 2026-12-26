import { useEffect, useMemo, useRef, useState } from 'react';
import { Aperture, ArrowUpRight, Film, Image, Play } from 'lucide-react';
import type { Asset, ChatMessage, GenerationJob } from '../../../../packages/shared/types';
import type { ReferenceMedia } from '../../../../packages/shared/perception';
import type { GenerationHistoryPage } from '../../../../packages/shared/generation-history';
import { api } from '../api';
import { visibleAnswer } from './ExecutionTrace';
import { useCanvasMedia } from './media-canvas-io';
import { itemKey, projectMedia, type CanvasInput } from './media-canvas-state';
import { linkedProjectFile } from './project-preview-paths';

export function assetCanvasInput(asset: Asset, localAttachment = false): CanvasInput | undefined {
  const kind = asset.mime.startsWith('image/') ? 'image' : asset.mime.startsWith('video/') ? 'video' : undefined;
  return kind ? { source: { type: 'asset', id: asset.id, ...(localAttachment ? {localAttachment:true} : {}) }, name: asset.name, kind } : undefined;
}

export function linkedProjectMedia(target: string, root: string) {
  const path = linkedProjectFile(target, root);
  return path ? projectMedia(path) : undefined;
}

function messageLinks(text: string, root: string) {
  const links = text.matchAll(/!?\[[^\]\n]*\]\(\s*(?:<([^>\n]+)>|([^\s)]+))(?:\s+["'][^"\n]*["'])?\s*\)|`([^`\n]+)`/g);
  return Array.from(links, (match) => linkedProjectMedia(match[1] ?? match[2] ?? match[3], root))
    .filter((item): item is CanvasInput => !!item);
}

export function useConversationMedia(input: {
  projectId: string; projectRoot: string; sessionId: string; active: boolean; runId?: string;
  messages?: ChatMessage[]; assets: Asset[]; references: boolean; generations: boolean; generationHistory?: boolean;
}) {
  const { projectId, sessionId, messages, runId } = input;
  const [references, setReferences] = useState<{ projectId: string; items: ReferenceMedia[] }>();
  const [jobs, setJobs] = useState<{ sessionId: string; items: GenerationJob[] }>();
  const [history, setHistory] = useState<{ sessionId: string; items: GenerationJob[] }>();
  const [localAssets, setLocalAssets] = useState<{ projectId: string; items: Asset[] }>();
  const needsAssets = messages?.some((message) => message.assetIds?.length);
  useEffect(() => {
    if (!input.active || !needsAssets || !projectId) return;
    const controller = new AbortController();
    void api<Asset[]>(`/local/projects/${encodeURIComponent(projectId)}/attachments`, {
      signal: controller.signal,
    })
      .then((items) => {
        if (!controller.signal.aborted) setLocalAssets({ projectId, items });
      })
      .catch(() => {});
    return () => controller.abort();
  }, [projectId, input.active, needsAssets, messages?.length, runId, sessionId]);
  const needsReferences = messages?.some((message) => message.referenceIds?.length);
  const needsGenerationHistory = jobs?.sessionId === sessionId && jobs.items.length >= 50;
  useEffect(() => {
    if (!input.active || !projectId || !needsReferences || !input.references) return;
    const controller = new AbortController();
    let timer: ReturnType<typeof setTimeout>;
    const refresh = async () => {
      try {
        const items = await api<ReferenceMedia[]>(`/local/projects/${encodeURIComponent(projectId)}/references`, { signal: controller.signal });
        if (controller.signal.aborted) return;
        setReferences({ projectId, items });
        if (items.some((item) => item.status === 'preparing')) timer = setTimeout(refresh, 2000);
      } catch { /* Leave the message attachment count visible if the files cannot be read. */ }
    };
    void refresh();
    return () => { controller.abort(); clearTimeout(timer); };
  }, [projectId, input.active, input.references, needsReferences, messages?.length, runId]);

  useEffect(() => {
    if (!input.active || !sessionId || !input.generations || !messages?.length) return;
    const controller = new AbortController();
    let timer: ReturnType<typeof setTimeout>;
    const refresh = async () => {
      try {
        const items = await api<GenerationJob[]>(`/api/generations?sessionId=${encodeURIComponent(sessionId)}`, { signal: controller.signal });
        if (controller.signal.aborted) return;
        setJobs({ sessionId, items });
        if (runId || items.some((item) => !['completed', 'failed', 'unknown'].includes(item.status)))
          timer = setTimeout(refresh, 2400);
      } catch { /* The generation panel can still be used to check individual jobs. */ }
    };
    void refresh();
    return () => { controller.abort(); clearTimeout(timer); };
  }, [sessionId, input.active, input.generations, messages?.length, runId]);

  useEffect(() => {
    if (!input.active || !input.generationHistory || !needsGenerationHistory || history?.sessionId === sessionId) return;
    const controller = new AbortController();
    void (async () => {
      const older = new Map<string, GenerationJob>();
      const query = new URLSearchParams({ projectId, sessionId, limit: '100' });
      do {
        const page = await api<GenerationHistoryPage>(`/api/generations/history?${query}`, { signal: controller.signal });
        for (const item of page.items) if (item.status === 'completed' && item.asset && item.kind !== 'audio') older.set(item.id, item);
        if (!page.nextCursor || query.get('cursor') === page.nextCursor) break;
        query.set('cursor', page.nextCursor);
      } while (!controller.signal.aborted);
      if (!controller.signal.aborted) setHistory({ sessionId, items: [...older.values()] });
    })().catch(() => {});
    return () => controller.abort();
  }, [input.active, input.generationHistory, needsGenerationHistory, projectId, sessionId, history?.sessionId]);

  return useMemo(() => {
    const byMessage = new Map<string, CanvasInput[]>();
    if (!input.active || !messages) return byMessage;
    const local = new Map((localAssets?.projectId===projectId?localAssets.items:[]).map(asset=>[asset.id,asset]));
    const assets = new Map(input.assets.map((asset) => [asset.id, asset]));
    const refs = new Map((references?.projectId === projectId ? references.items : []).map((ref) => [ref.id, ref]));
    const generated = new Map<string, CanvasInput[]>();
    const jobsById = new Map([
      ...(history?.sessionId === sessionId ? history.items : []),
      ...(jobs?.sessionId === sessionId ? jobs.items : []),
    ].map((job) => [job.id, job]));
    for (const job of [...jobsById.values()].sort((a, b) => a.createdAt.localeCompare(b.createdAt))) {
      const run = job.requestId?.split(':')[0], media = job.asset && assetCanvasInput(job.asset);
      if (job.status === 'completed' && run && media) {
        const entries = generated.get(run) ?? [];
        entries.push(media);
        generated.set(run, entries);
      }
    }
    let group = '';
    for (const message of messages) {
      if (message.origin === 'goal-supervisor') continue;
      if (message.role === 'user') group = message.id;
      const entries = new Map<string, CanvasInput>();
      const add = (item?: CanvasInput) => {
        if (item && !entries.has(itemKey(item.source))) entries.set(itemKey(item.source), { ...item, group: group || message.id });
      };
      for (const id of message.assetIds ?? []) {
        const asset = local.get(id) ?? assets.get(id);
        if (asset) add(assetCanvasInput(asset,local.has(id)));
      }
      for (const id of message.referenceIds ?? []) {
        const ref = refs.get(id);
        if (ref?.status === 'ready' && ref.width && ref.height)
          add({ source: { type: 'reference', id }, name: ref.name, kind: 'video', ratio: ref.width / ref.height });
      }
      if (message.role === 'assistant') {
        if (message.runId) for (const item of generated.get(message.runId) ?? []) add(item);
        for (const item of messageLinks(visibleAnswer(message.text, message.mode), input.projectRoot)) add(item);
      }
      if (entries.size) byMessage.set(message.id, [...entries.values()]);
    }
    if (runId && !messages.some((message) => message.role === 'assistant' && message.runId === runId)) {
      const live = generated.get(runId);
      if (live?.length)
        byMessage.set(`active:${runId}`, live.map((item) => ({ ...item, group: group || runId })));
    }
    return byMessage;
  }, [messages, input.active, input.assets, localAssets, input.projectRoot, references, projectId, jobs, history, runId, sessionId]);
}

export function ConversationMediaPreview({ item, scope, active = true, openImage }: {
  item: CanvasInput; scope: { sessionId: string; projectId: string }; active?: boolean; openImage?: () => void;
}) {
  const media = useCanvasMedia(item, scope.sessionId, scope.projectId, active);
  const [failedUrl, setFailedUrl] = useState('');
  const [playing, setPlaying] = useState(false);
  const video = useRef<HTMLVideoElement>(null);
  useEffect(() => () => video.current?.pause(), []);
  if (!active) return null;
  if (media.error || (media.url && media.url === failedUrl)) return (
    <div className="conversation-media-placeholder" role="status">
      无法预览 {item.name}
      {media.error && <button className="text-button" onClick={media.retry}>重试</button>}
    </div>
  );
  if (!media.url) return <div className="conversation-media-placeholder" aria-label={`载入 ${item.name}`}>
    {item.kind === 'video' ? <Film size={19} /> : <Image size={19} />}
  </div>;
  if (item.kind === 'image') {
    const image = <img src={media.url} alt={item.name} onError={() => setFailedUrl(media.url!)} />;
    return openImage ? <button type="button" className="conversation-image-preview"
      aria-label={`预览 ${item.name}`} onClick={openImage}>{image}</button> : image;
  }
  return <div className="conversation-video-player">
        <video ref={video} src={media.url} controls playsInline preload="metadata" aria-label={item.name}
          onPlay={() => setPlaying(true)} onPause={() => setPlaying(false)} onEnded={() => setPlaying(false)}
          onError={() => setFailedUrl(media.url!)} />
        {!playing && <button type="button" className="conversation-video-play" aria-label={`播放 ${item.name}`}
          onClick={() => void video.current?.play().catch(() => {})}><Play size={14} fill="currentColor" /></button>}
    </div>;
}

function GalleryItem({ item, scope, open }: {
  item: CanvasInput; scope: { sessionId: string; projectId: string }; open: (media: CanvasInput) => void;
}) {
  const element = useRef<HTMLElement>(null);
  const [visible, setVisible] = useState(false);
  useEffect(() => {
    if (!element.current) return;
    const observer = new IntersectionObserver(([entry]) => {
      if (entry.isIntersecting) { setVisible(true); observer.disconnect(); }
    }, { rootMargin: '400px' });
    observer.observe(element.current);
    return () => observer.disconnect();
  }, []);
  return <figure ref={element}>
    <div className="conversation-media-frame">
      <ConversationMediaPreview item={item} scope={scope} active={visible} openImage={() => open(item)} />
    </div>
    <figcaption>
      <button className="text-button" data-tooltip={item.name} onClick={() => open(item)}>
        <span>{item.name}</span><ArrowUpRight size={13} />
      </button>
    </figcaption>
  </figure>;
}

export function ConversationMedia({ items, projectId, sessionId, openCanvas, open }: {
  items?: CanvasInput[]; projectId: string; sessionId: string;
  openCanvas: (items: CanvasInput[]) => void; open: (item: CanvasInput) => void;
}) {
  if (!items?.length) return null;
  const scope = { projectId, sessionId };
  return (
    <section className="conversation-media" aria-label="本条消息的素材">
      <button type="button" className="text-button conversation-media-open" onClick={() => openCanvas(items)}>
        <Aperture size={14} /> 在画布中查看
      </button>
      {(['image', 'video'] as const).map((kind) => {
        const group = items.filter((item) => item.kind === kind);
        if (!group.length) return null;
        return <div className="conversation-media-group" key={kind}>
          <h3>{kind === 'image' ? '图片' : '视频'} <span>{group.length}</span></h3>
          <div className={`conversation-media-grid ${kind}`}>
            {group.map((item) => <GalleryItem key={itemKey(item.source)} item={item} scope={scope} open={open} />)}
          </div>
        </div>;
      })}
    </section>
  );
}
