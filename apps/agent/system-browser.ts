import type { AgentTool } from '@earendil-works/pi-agent-core';
import { Type } from 'typebox';
import { z } from 'zod';
import { browserAddress, browserFailureDetails } from './builtin-browser.ts';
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
  connect?: (app:string,signal:AbortSignal)=>Promise<{connected?:boolean;windowId?:string;chooseWindow?:boolean}|undefined>;
}): AgentTool {
  const { $schema, ...schema } = z.toJSONSchema(open);
  let denied = false;
  return {
    name: 'browser_open',
    label: '用系统浏览器打开',
    description: '用用户配置的系统默认浏览器打开 HTTP(S) 网址 url 或项目 HTML 相对路径 path（默认 index.html）。全部权限下支持本机和内网站点。有电脑操作授权时尝试连接原生窗口。按回执调用 computer_observe 核对实际页面及账号，多窗口先用 computer_session 定位。',
    parameters: Type.Unsafe(schema),
    executionMode: 'sequential',
    async execute(_, raw, callSignal) {
      const signal = callSignal ? AbortSignal.any([o.signal, callSignal]) : o.signal;
      let previewId: string | undefined;
      let dispatched = false;
      let stage = '校验打开参数';
      const error = (message: string, code = 'BROWSER_PRECHECK') => ({
        content: [{ type: 'text' as const, text: message }],
        details: { failed: true, stage, code, reason:message, dispatched, notExecuted:!dispatched,
          outcome: dispatched ? 'unknown' : 'failed' },
      });
      try {
        signal.throwIfAborted();
        if (denied || !o.host.openWebUrl) return error('系统浏览器未获授权或不可用。');
        const args = open.safeParse(raw);
        if (!args.success || (args.data.path && args.data.url)) return error('请选择 url 或 path。');
        await o.authorize();
        const { url, path = 'index.html' } = args.data;
        let target: URL;
        if (url === '[已隐藏]' || path === '[已隐藏]')
          return error('请从用户消息或项目中获取实际网址或路径，不能打开历史占位符。');
        if (url) {
          try { target = browserAddress(url, o.fullAccess); }
          catch (e) { return error((e as Error).message); }
        } else {
          stage = '准备项目预览';
          const preview = await o.preview(path, signal);
          previewId = preview.id;
          target = new URL(preview.url);
        }
        stage = '核对打开授权';
        if (!await o.host.ask(o.run, {
          kind: 'open', target: target.origin, detail: '在系统默认浏览器打开网页。', externalWeb: true,
        }, signal, o.stop, o.fullAccess)) {
          denied = true;
          return error('未获授权，已停止打开网页。');
        }
        await o.authorize();
        signal.throwIfAborted();
        stage = '交给系统默认浏览器';
        dispatched = true;
        const launched = await o.host.openWebUrl(o.run, target.href, signal);
        if (!launched)
          return error('无法确认系统浏览器是否已打开，请先核对窗口状态。', 'LAUNCH_UNKNOWN');
        const app = typeof launched === 'object' ? launched.app : undefined;
        const binding = app && o.fullAccess ? await o.connect?.(app,signal).catch(()=>undefined) : undefined;
        signal.throwIfAborted();
        const next = binding?.connected ? 'computer_observe' : app ? 'computer_session' : undefined;
        return {content:[{type:'text',text:JSON.stringify({
          dispatched:true, observed:false, app, ...binding,next,
          hint: binding?.connected ? '已连接系统浏览器窗口，先重新观察并核对网址、页面和账号。'
            : app ? '已派发，尚未确认目标。请用 computer_session open 指定 app，按返回的窗口列表定位。不要重复打开网址。'
            : '已将打开请求交给系统浏览器，未观察页面。'
        })}],details:{dispatched:true,observed:false,next}};

      } catch (cause) {
        signal.throwIfAborted();
        const failure = browserFailureDetails(cause, stage);
        stage = failure.stage;
        return error(failure.reason + (dispatched ? ' 打开结果未知，先核对窗口状态。' : ''), failure.code);
      } finally {
        if (previewId && !dispatched) await o.closePreview(previewId).catch(() => {});
      }
    },
  };
}
