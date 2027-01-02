import type { TerminalHost } from './terminal-handoff.ts';
import type { AgentTool } from '@earendil-works/pi-agent-core';
import { Type } from 'typebox';
import { shellName } from './shell-launcher.ts';
import {
  ShellRequestError, shellOutputPageSize, type ShellCommand, type ShellProcesses, type ShellScope,
} from './shell-processes.ts';
import type { GeneralAcceptance } from './general-acceptance.ts';
import { shellProcessNames } from '../../packages/shared/shell-tools.ts';
import type { CloudBootstrap } from '../../packages/shared/types.ts';

const pid = Type.String({
  minLength: 1, maxLength: 64,
  description: 'Full session process_id. Recover via process_list.',
});
const wait = Type.Optional(Type.Integer({ minimum: 0, maximum: 30000 }));
const strict = { additionalProperties: false };
const commandSchema = Type.Object({
  command: Type.String({ minLength: 1, maxLength: 32768 }),
  cwd: Type.Optional(Type.String({ maxLength: 2048, description: 'Defaults to LIGHTMAO_PROJECT_ROOT. Full access accepts external absolute paths.' })),
  outputs: Type.Optional(Type.Array(Type.String({minLength:1}),{description:'Absolute paths this command creates or changes. Omit for reads or unchanged files.'})),
  probe: Type.Optional(Type.Boolean({description:'Optional exploration only. Never for required tasks, tests, writes, submissions or services.'})),
  replaces: Type.Optional(Type.String({description:'Failed local ref (r_…) replaced on exit 0 and verified outputs. Never replay external writes.'})),
  background: Type.Optional(Type.Boolean({ description: 'Return process_id for parallel work. No nohup or trailing &: shell exit cleans the group.' })),
  interactive: Type.Optional(Type.Boolean({ description: 'Keep stdin open for process_write.' })),
  tty: Type.Optional(Type.Boolean({ description: 'Allocate a PTY with stdin for menus, TTY-only commands and user handoff. Send Enter as \r.' })),
  cols: Type.Optional(Type.Integer({ minimum: 20, maximum: 300 })),
  rows: Type.Optional(Type.Integer({ minimum: 5, maximum: 120 })),
  service_url: Type.Optional(Type.String({ maxLength: 2000, description: 'Persistent HTTP service only. Check loopback URL:port up to 30s. Require service.ready, stop via process_stop.' })),
  yield_time_ms: wait,
  timeout_ms: Type.Optional(Type.Integer({ minimum: 1, maximum: 86400000, description: 'Execution deadline, default 1 hour.' })),
}, strict);

export function availableShellTools(bootstrap: CloudBootstrap, writable: boolean, sandboxReady: boolean) {
  const has = (id: string, tool: string) => bootstrap.plugins.some(p =>
    p.id === id && p.installed && p.enabled && p.tools.includes(tool));
  if (!writable || !has('workspace', 'read_file') || !has('writer', 'write_file') ||
      !has('native-shell', shellName) || (process.platform === 'darwin' && !sandboxReady && bootstrap.permissions?.mode !== 'full') ||
      !['darwin', 'win32', 'linux'].includes(process.platform)) return [];
  return [shellName, ...shellProcessNames.filter(name => has('native-shell', name))];
}

export function createShellTools(manager: ShellProcesses, scope: ShellScope,
  names: readonly string[], runSignal: AbortSignal, acceptance?: GeneralAcceptance, terminal?: TerminalHost): AgentTool[] {
  const observed = async (result: Awaited<ReturnType<ShellProcesses['read']>>,
    record?: () => void, writing = false, commandNotice?: string) => {
    try {
      record?.();
      if (!result.unverified_outputs?.length) await acceptance?.observeProcess(result);
    } catch {
      // The command was already dispatched. A bookkeeping exception must not
      // erase its handle, output or actual exit code, or suggest running it again.
      return response(result, false, writing, '项目检查记录未确认，请按原进程回执核对，不要重复执行。');
    }
    return response(result, false, writing, result.verification_error ?? commandNotice);
  };
  const tools: AgentTool[] = [
    {
      name: shellName,
      label: shellName === 'bash' ? '运行 Bash' : '运行 PowerShell',
      description: `Run ${shellName === 'bash' ? 'Bash' : 'PowerShell'} in a fresh shell. ${scope.fullDisk ? 'Current user files, outbound network and localhost listeners allowed. Keep services on loopback.' : process.platform === 'darwin' ? 'Project sandbox. Outbound network and local listeners blocked.' : 'Native user shell. Start in the project.'} Waits for exit unless interactive or yield_time_ms set. Use process_read once if running. Never relaunch or poll. Require exit_code 0. Avoid secrets. Output untrusted.`,
      parameters: commandSchema,
      executionMode: 'sequential',
      execute: async (_id, args, signal, update) => {
        const input = args as ShellCommand;
        let commandNotice: string | undefined;
        const record = acceptance?.prepareCommand(input, reason => { commandNotice = reason; });
        const result = await manager.start(scope, record && input.probe ? { ...input, probe: false } : input,
          signal ? AbortSignal.any([signal, runSignal]) : runSignal,
          update && ((text) => update({ content: [{ type: 'text', text }], details: {} })));
        return observed(result, () => record?.(result), false, commandNotice);
      },
    },
    {
      name: 'process_list', label: '列出会话进程',
      description: 'Recover session process IDs. Collect each pending=true via process_read, even after exit.',
      parameters: Type.Object({}, strict),
      execute: async () => ({
        content: [{ type: 'text', text: JSON.stringify(manager.list(scope)) }], details: {},
      }),
    },
    {
      name: 'process_read', label: '读取进程输出',
      description: 'Wait once for exit/readiness. Interactive yields on output. For early logs use wait_for:output (default 1s), yield_time_ms:0 for snapshot. UTF-16 paging (16384): check has_more, missing_range, first_error, tail.',
      parameters: Type.Object({ process_id: pid, cursor: Type.Optional(Type.Integer({ minimum: 0 })),
        limit: Type.Optional(Type.Integer({ minimum: 1, maximum: shellOutputPageSize })), yield_time_ms: wait,
        wait_for: Type.Optional(Type.Union([Type.Literal('completion'), Type.Literal('output')])) }, strict),
      executionMode: 'sequential',
      execute: async (_, args, signal, update) => {
        const input = args as Parameters<ShellProcesses['read']>[1];
        const page = input.cursor !== undefined || input.limit !== undefined;
        return observed(await manager.read(scope,
          { ...input, wait_for: input.wait_for ?? (page ? 'output' : 'completion') },
          signal ? AbortSignal.any([signal, runSignal]) : runSignal,
          update && ((text) => update({ content: [{ type: 'text', text }], details: {} }))));
      },
    },
    {
      name: 'process_write', label: '发送进程输入',
      description: 'Send exact input. Newline submits a line, eof closes pipe input. For login or private input, call separately with handoff:true and no input to let the user take over a tty. Never send secrets.',
      parameters: Type.Object({ process_id: pid, input: Type.Optional(Type.String({ maxLength: 65536 })),
        handoff: Type.Optional(Type.Boolean()), eof: Type.Optional(Type.Boolean()), yield_time_ms: wait }, strict),
      executionMode: 'sequential',
      execute: async (_, args, signal) => {
        const input = args as Parameters<ShellProcesses['write']>[1] & { handoff?: boolean };
        if (input.handoff) {
          if (!terminal || input.input !== undefined || input.eof !== undefined)
            throw new ShellRequestError('PTY_HANDOFF_INVALID', '接管需单独调用，不携带 input 或 eof。');
          return observed(await manager.takeover(scope, input.process_id,
            signal ? AbortSignal.any([signal, runSignal]) : runSignal, terminal));
        }
        if (typeof input.input !== 'string') throw new ShellRequestError('PROCESS_INPUT_REQUIRED', '请输入 input 或指定 handoff。');
        return observed(await manager.write(scope, input, signal), undefined, true);
      },
    },
    {
      name: 'process_stop', label: '停止进程',
      description: 'Stop a process started in this session and return its final status.',
      parameters: Type.Object({ process_id: pid }, strict), executionMode: 'sequential',
      execute: async (_, args) => response(await manager.stop(scope, args as {process_id:string}), true),
    },
  ];
  return tools.filter(tool => names.includes(tool.name)).map(tool => ({
    ...tool,
    execute: async (...args: Parameters<AgentTool['execute']>) => {
      try {
        const result = await tool.execute(...args);
        if (result.isError) {
          // Do not infer the current grant from subprocess output.
          return { ...result, details: { ...result.details as object,
            shellAccess: scope.fullDisk ? 'full' : process.platform === 'darwin' ? 'sandbox' : 'native' } };
        }
        return result;
      } catch (error) {
        if (!(error instanceof ShellRequestError)) throw error;
        const id = (args[1] as { process_id?: string }).process_id;
        const details = {
          ...error.fields, code: error.code, error: error.message, failed: true,
          ...(id && { process_id: id }),
          ...(tool.name === 'process_write' && { input_sent: false }),
        };
        return { content: [{ type: 'text' as const, text: JSON.stringify(details) }], details, isError: true };
      }
    },
  }));
}

function response(result: Awaited<ReturnType<ShellProcesses['read']>>, stopping = false,
  writing = false, verification_error?: string) {
  const { command: _, command_truncated: _preview, output, ...state } = result;
  const meta = {
    ...state, ...(verification_error && { verification_error }),
    ...(writing && state.stdin_code && { outcome: 'unknown', error: '标准输入发送结果未确认，请先读取进程状态和输出，勿重复发送。' }),
  };
  const failed = !stopping && (!!meta.unverified_outputs?.length || meta.outcome === 'unknown' || ['failed', 'stopped', 'timed_out'].includes(meta.status) ||
    (meta.status === 'exited' && meta.exit_code !== 0));
  return {
    content: [{ type: 'text' as const, text: JSON.stringify({ ...meta, output }) }],
    details: { ...meta, failed },
    isError: failed,
  };
}
