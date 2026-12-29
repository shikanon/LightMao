import { createHash } from 'node:crypto';
import type { Download } from 'playwright-core';
export type Rect = { x: number; y: number; width: number; height: number };
export interface Snapshot {
  tree: string;
  /** The driver omitted content before live observation paging. */
  truncated?: boolean;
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
};
export interface Capture {
  png: Buffer;
  width: number;
  height: number;
}
export interface Target {
  label: string;
  focus?(signal: AbortSignal): Promise<void>;
  download?: 'native' | ((ref: string, signal: AbortSignal) => Promise<Download>);
  snapshot(signal: AbortSignal): Promise<Snapshot>;
  capture(signal: AbortSignal): Promise<Capture>;
  act(input: Action, signal: AbortSignal): Promise<void>;
  close(): Promise<void>;
}
export function digest(bytes: Buffer | string) {
  return createHash('sha256').update(bytes).digest('hex');
}
export class ComputerError extends Error {}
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
export const stale = () => new ComputerError('窗口或控件已变化，先重新观察。');
export function safeLine(text: string, max = 160) {
  return text.replace(/[\p{Cc}\p{Cf}]/gu, ' ').slice(0, max);
}
