import type { AgentTool } from '@earendil-works/pi-agent-core';
import { Type } from 'typebox';
import { z } from 'zod';
import { browserAddress } from './builtin-browser.ts';
import type { ComputerHost } from './computer/host.ts';

const open = z.object({
  path: z.string().trim().min(1).max(400).optional(),
  url: z.string().trim().min(1).max(2048).optional(),
}).strict();

// The same private tool name keeps URLs out of traces and archives. An OS
// launch is a dispatch receipt only, never an observation or a login grant.
export function systemBrowserTool(o: {
  host: ComputerHost;
  run: string;
  fullAccess: boolean;
  signal: AbortSignal;
  stop: () => void;
  authorize: () => Promise<void>;
  preview: (path: string, signal: AbortSignal) => Promise<{ id: string; url: string }>;
  closePreview: (id: string) => Promise<unknown>;
}): AgentTool {
  const { $schema, ...schema } = z.toJSONSchema(open);
  let denied = false;
  return {
    name: 'browser_open',
    label: '用系统浏览器打开',
    description: '用用户配置的系统默认浏览器打开公开 HTTP(S) 网址 url 或项目 HTML 相对路径 path（默认 index.html）。只返回打开请求的回执，不能据此判断页面内容或登录状态。操作已有窗口需另有电脑操作授权。',
    parameters: Type.Unsafe(schema),
    executionMode: 'sequential',
    async execute(_, raw, callSignal) {
      const signal = callSignal ? AbortSignal.any([o.signal, callSignal]) : o.signal;
      let previewId: string | undefined;
      let dispatched = false;
      const error = (message: string) => ({
        content: [{ type: 'text' as const, text: message }],
        details: { failed: true, outcome: dispatched ? 'unknown' : 'failed' },
      });
      try {
        signal.throwIfAborted();
        if (denied || !o.host.openWebUrl) return error('系统浏览器未获授权或不可用。');
        const args = open.safeParse(raw);
        if (!args.success || (args.data.path && args.data.url)) return error('请选择 url 或 path。');
        await o.authorize();
        const { url, path = 'index.html' } = args.data;
        let target: URL;
        if (url) target = browserAddress(url);
        else {
          const preview = await o.preview(path, signal);
          previewId = preview.id;
          target = new URL(preview.url);
        }
        if (!await o.host.ask(o.run, {
          kind: 'open', target: target.origin, detail: '在系统默认浏览器打开网页。', externalWeb: true,
        }, signal, o.stop, o.fullAccess)) {
          denied = true;
          return error('未获授权，已停止打开网页。');
        }
        await o.authorize();
        signal.throwIfAborted();
        dispatched = true;
        if (!await o.host.openWebUrl(o.run, target.href, signal))
          return error('无法确认系统浏览器是否已打开，请先核对窗口状态。');
        return { content: [{ type: 'text', text: '已将打开请求交给系统浏览器，未观察页面。' }], details: {} };
      } catch {
        signal.throwIfAborted();
        return error(dispatched ? '系统浏览器打开结果未知，请先核对窗口状态。' :
            '未打开网页，请核对浏览器授权、公开网址或项目 HTML 入口。');
      } finally {
        if (previewId && !dispatched) await o.closePreview(previewId).catch(() => {});
      }
    },
  };
}
