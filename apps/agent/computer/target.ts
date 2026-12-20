import { createHash } from 'node:crypto';
import type { Download } from 'playwright-core';
export interface Snapshot {
  tree: string;
  refs: Map<string, string>;
  focused?: Set<string>;
  identity: string;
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
  foreground?: boolean;
};
export interface Capture {
  png: Buffer;
  width: number;
  height: number;
}
export interface Target {
  label: string;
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
export const stale = () => new ComputerError('窗口或控件已变化，先重新观察。');
export function safeLine(text: string, max = 160) {
  return text.replace(/[\p{Cc}\p{Cf}]/gu, ' ').slice(0, max);
}
