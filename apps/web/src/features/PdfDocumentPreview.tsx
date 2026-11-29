import { useEffect, useRef, useState } from 'react';
import { ChevronLeft, ChevronRight, Download } from 'lucide-react';
import { getDocument, GlobalWorkerOptions, PasswordResponses, type PDFDocumentProxy, type RenderTask } from 'pdfjs-dist';
import workerUrl from 'pdfjs-dist/build/pdf.worker.min.mjs?url';

GlobalWorkerOptions.workerSrc = workerUrl;

export default function PdfDocumentPreview({ url, name }: { url: string; name: string }) {
  const [document, setDocument] = useState<PDFDocumentProxy>();
  const [page, setPage] = useState(1);
  const [painted, setPainted] = useState(0);
  const [loadError, setLoadError] = useState('');
  const [renderError, setRenderError] = useState('');
  const canvas = useRef<HTMLCanvasElement>(null);
  const navigate = (step: number) => {
    setPainted(0);
    setRenderError('');
    setPage((value) => Math.max(1, Math.min(document?.numPages ?? 1, value + step)));
  };
  useEffect(() => {
    const dataUrl = new URL('/pdf-preview/', window.location.href);
    const task = getDocument({
      url,
      cMapUrl: new URL('cmaps/', dataUrl).href,
      standardFontDataUrl: new URL('standard_fonts/', dataUrl).href,
      useWasm: false,
      maxImageSize: 24_000_000,
      canvasMaxAreaInBytes: 32_000_000,
    });
    let current = true;
    task.onPassword = (_submit: (value: string) => void, reason: number) => {
      if (current) {
        setLoadError(reason === PasswordResponses.NEED_PASSWORD ? '此 PDF 受密码保护，请下载后打开。' : '无法解锁此 PDF。');
        void task.destroy().catch(() => {});
      }
    };
    void task.promise.then((value) => {
      if (current) setDocument(value);
    }).catch(() => {
      if (current) setLoadError((previous) => previous || '无法读取 PDF，请确认文件有效。');
    });
    return () => {
      current = false;
      void task.destroy().catch(() => {});
    };
  }, [url]);
  useEffect(() => {
    if (!document) return;
    const element = canvas.current;
    if (!element) return;
    let current = true;
    let render: RenderTask | undefined;
    setRenderError('');
    void document.getPage(page).then((source) => {
      if (!current) return;
      const original = source.getViewport({ scale: 1 });
      const scale = Math.min(2, 1800 / Math.max(original.width, original.height));
      const viewport = source.getViewport({ scale });
      element.width = Math.max(1, Math.ceil(viewport.width));
      element.height = Math.max(1, Math.ceil(viewport.height));
      element.style.width = `${Math.round(original.width)}px`;
      render = source.render({ canvas: element, viewport });
      return render.promise.then(() => {
        if (current) setPainted(page);
        source.cleanup();
      });
    }).catch(() => {
      if (current) setRenderError(`无法显示第 ${page} 页。`);
    });
    return () => { current = false; render?.cancel(); };
  }, [document, page]);
  return <div className="document-preview pdf-document-preview">
    <div className="document-preview-toolbar">
      <span>PDF</span>
      {document && <div className="document-page-nav" aria-label="PDF 翻页">
        <button type="button" className="icon-button" aria-label="上一页" disabled={page <= 1}
          onClick={() => navigate(-1)}><ChevronLeft size={16} /></button>
        <span aria-live="polite">{page} / {document.numPages}</span>
        <button type="button" className="icon-button" aria-label="下一页" disabled={page >= document.numPages}
          onClick={() => navigate(1)}><ChevronRight size={16} /></button>
      </div>}
      <a className="text-button" href={url} download={name}><Download size={14} /> 下载原件</a>
    </div>
    {loadError || renderError ? <p className="inline-error" role="alert">{loadError || renderError}</p>
      : (!document || painted !== page) && <p className="form-hint" role="status">正在读取 PDF…</p>}
    {document && <div className="pdf-document-sheet">
      <canvas key={page} ref={canvas} hidden={painted !== page || !!renderError} aria-label={`${name} · 第 ${page} 页`} />
    </div>}
  </div>;
}
