import { createHash } from 'node:crypto';
import type { Download } from 'playwright-core';
import type { DownloadIdentity, DownloadBatch } from '../../desktop/browser-downloads.mjs';
export type Rect = { x: number; y: number; width: number; height: number };
export interface Snapshot {
  tree: string;
  /** The driver omitted content before live observation paging. */
  truncated?: boolean;
  sourceTruncationReasons?: string[];
  /** Non-actionable document text outside the viewport. Never used for wait or refs. */
  offscreenText?: string;
  refs: Map<string, string>;
  focused?: Set<string>;
  identity: string;
  /** Window-relative content rectangle in macOS points. */
  viewport?: Rect;
}
export type Action = {
  action: 'click' | 'fill' | 'press' | 'scroll' | 'drag';
  ref?: string;
  toRef?: string;
  text?: string;
  key?: string;
  direction?: 'up' | 'down' | 'left' | 'right';
  x?: number;
  y?: number;
  expectedDownloads?: number;
};
export interface Capture {
  png: Buffer;
  width: number;
  height: number;
}
export type Dispatch = (kind: 'input' | 'chooser' | 'files') => void;
export type HandoffInput =
  | { type: 'pointer'; event: 'down' | 'move' | 'up'; x: number; y: number }
  | { type: 'scroll'; x: number; y: number }
  | { type: 'key' | 'text'; value: string }
  | { type: 'frame' };
export interface Target {
  /** Drivers with local preflight identify the actual dispatch boundary. */
  tracksDispatch?: boolean;
  windowId?: string;
  handoffUrl?(): string | undefined;
  handoffPage?(url: URL, signal: AbortSignal): Promise<() => Promise<void>>;
  handoffInput?(input: HandoffInput, signal: AbortSignal): Promise<{ data: string; origin: string } | undefined>;
  label: string;
  focus?(signal: AbortSignal): Promise<void>;
  upload?(ref: string, files: string[], signal: AbortSignal, dispatch?: Dispatch,
    options?: { directory?: boolean; chooserWaitMs?: number }): Promise<void>;
  download?: 'native' | ((ref: string, signal: AbortSignal, dispatch?: Dispatch,
    options?: { expectedDownloads?: number; downloadWaitMs?: number }) => Promise<Download>);
  takeDownload?(signal: AbortSignal, waitMs: number): Promise<Download | undefined>;
  downloadStatus?(): { batch: string; expected: number; missing: number; queued: number } | undefined;
  downloadBatches?(): DownloadBatch[];
  downloadIdentity?(file: Download): DownloadIdentity | undefined;
  snapshot(signal: AbortSignal): Promise<Snapshot>;
  capture(signal: AbortSignal): Promise<Capture>;
  act(input: Action, signal: AbortSignal, dispatch?: Dispatch): Promise<void>;
  close(): Promise<void>;
}
export function digest(bytes: Buffer | string) {
  return createHash('sha256').update(bytes).digest('hex');
}
export class ComputerError extends Error {
  constructor(message: string, readonly code?: string) {
    super(message);
  }
}

// Driver exceptions may contain a login callback, user text, a full URL or local paths.
// Only carry through an error code and a known reason; never echo raw driver logs.
export function driverFailure(error: unknown, fallback: string) {
  if (error instanceof ComputerError) return error;
  const message = error instanceof Error ? error.message : '';
  const code = (error as NodeJS.ErrnoException | null)?.code;
  if (/\bERR_NAME_NOT_RESOLVED\b/.test(message))
    return new ComputerError('域名解析失败，请核对站点和 DNS。', 'ERR_NAME_NOT_RESOLVED');
  if (/\bERR_CERT_[A-Z_]+\b/.test(message))
    return new ComputerError('站点证书校验失败，请核对网址、系统时间和网络代理。', 'ERR_CERT_INVALID');
  const network = message.match(/\bERR_(?:CONNECTION_(?:REFUSED|CLOSED|RESET|TIMED_OUT|ABORTED)|INTERNET_DISCONNECTED|PROXY_CONNECTION_FAILED|TOO_MANY_REDIRECTS|TIMED_OUT|HTTP_RESPONSE_CODE_FAILURE)\b/);
  if (network) return new ComputerError('浏览器连接失败，请检查站点、网络及代理。', network[0]);
  if (error instanceof Error && (error.name === 'TimeoutError' || /timeout|timed out/i.test(message)))
    return new ComputerError('驱动等待超时，请先观察当前窗口和加载状态。', 'DRIVER_TIMEOUT');
  if (/has been closed|connection lost|target closed/i.test(message))
    return new ComputerError('窗口或驱动连接已关闭，请重新连接目标并先核对页面。', 'DRIVER_CLOSED');
  return new ComputerError(fallback, typeof code === 'string' && /^[A-Z0-9_]{2,60}$/.test(code) ? code : 'DRIVER_ERROR');
}
export class ChromePageUnavailable extends ComputerError {
  constructor(readonly reason: 'loading' | 'ambiguous' | 'tab-changed') {
    super(
      reason === 'tab-changed'
        ? 'Chrome 活动标签页已变化，未读取新页面。请切回原标签页，或在核对目标后重新打开电脑会话。'
        : reason === 'loading'
          ? 'Chrome 当前还没有可读的网页。'
          : 'Chrome 当前有多个可见网页，无法确定目标。',
    );
  }
}
export const stale = () => new ComputerError('窗口或控件已变化，先重新观察。', 'STALE_VIEW');
export function safeLine(text: string, max = 160) {
  return text.replace(/[\p{Cc}\p{Cf}]/gu, ' ').slice(0, max);
}
