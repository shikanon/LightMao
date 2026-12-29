import { execFile } from 'node:child_process';
import { existsSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { join } from 'node:path';
import { release } from 'node:os';
import { z } from 'zod';
import type { ActivitySensor } from './activity.ts';

const sample = z.object({
  app: z.string().min(1).max(200),
  bundle: z.string().max(250).optional(),
  key: z.string().regex(/^\d{1,12}$/),
  idle: z.number().nonnegative(),
  window: z
    .string()
    .regex(/^\d{1,12}$/)
    .optional(),
  title: z.string().max(400).optional(),
  related: z.array(z.string().max(10)).max(10).optional(),
});
export function parseSample(s: unknown) {
  return sample.safeParse(s).data;
}

async function probe(
  path: string,
  args: string[],
  signal: AbortSignal,
  stdin?: string,
): Promise<unknown> {
  signal.throwIfAborted();
  return new Promise((resolve, reject) => {
    const child = execFile(
      path,
      args,
      {
        signal,
        timeout: args[0] === 'excerpt' ? 26000 : 9000,
        maxBuffer: 16384,
        encoding: 'utf8',
        windowsHide: true,
      },
      (error, stdout) => {
        if (error) return reject(Error('本机活动信息不可用。'));
        try {
          resolve(JSON.parse(stdout.replace(/^\uFEFF/, '').trim()));
        } catch {
          reject(Error('无法识别应用状态。'));
        }
      },
    );
    child.stdin?.on('error', () => {});
    child.stdin?.end(stdin);
  });
}

// Windows exposes no reliable private-tab indicator. Keep window and screen
// content out entirely. Query just the foreground pid and its immediate children.
const windows = String.raw`
$ErrorActionPreference='Stop'
[Console]::OutputEncoding=[Text.UTF8Encoding]::new($false)
Add-Type -TypeDefinition @'
using System;
using System.Runtime.InteropServices;
public class ActiveApp {
  [StructLayout(LayoutKind.Sequential)]
  public struct Idle { public uint size; public uint time; }
  [DllImport("user32.dll")] static extern IntPtr GetForegroundWindow();
  [DllImport("user32.dll")] static extern uint GetWindowThreadProcessId(IntPtr hw, out uint pid);
  [DllImport("user32.dll")] static extern bool GetLastInputInfo(ref Idle value);
  public static uint Front() {
    uint pid; return GetWindowThreadProcessId(GetForegroundWindow(),out pid)==0 ? 0 : pid;
  }
  public static double Seconds() {
    Idle v=new Idle(); v.size=(uint)Marshal.SizeOf(v);
    return GetLastInputInfo(ref v) ? unchecked((uint)Environment.TickCount-v.time)/1000.0 : 999;
  }
}
'@
$front=[ActiveApp]::Front()
$idle=[ActiveApp]::Seconds()
if(!$front -or $idle -ge 120){'{}';exit}
$proc=Get-Process -Id $front
if($proc.SessionId -ne (Get-Process -Id $PID).SessionId -or $proc.ProcessName -match '^(LockApp|LogonUI|CredentialUIBroker|consent|winlogon)$'){'{}';exit}
$labels=@()
if($details){
  $cats=@{'ffmpeg.exe'='导出';'cl.exe'='编译';'rustc.exe'='编译';'esbuild.exe'='编译';'blender.exe'='渲染';'vstest.console.exe'='测试'}
  $children=Get-CimInstance -ClassName Win32_Process -Filter "ParentProcessId=$front" -Property Name -ErrorAction SilentlyContinue
  foreach($item in $children){if($cats.ContainsKey($item.Name)){$labels+=$cats[$item.Name]}}
}
if([ActiveApp]::Front() -ne $front){'{}';exit}
@{key="$front";app=$proc.ProcessName;idle=$idle;related=@($labels|Select-Object -Unique)}|ConvertTo-Json -Compress
`;

export function desktopActivitySensor(): ActivitySensor | undefined {
  if (process.platform === 'darwin') {
    const path = fileURLToPath(new URL('../runtime/personal-activity', import.meta.url));
    if (!existsSync(path)) return;
    return {
      snapshots: parseInt(release(), 10) >= 23,
      async foreground(details, signal) {
        return parseSample(await probe(path, [details ? 'details' : 'app'], signal));
      },
      async excerpt(fg, signal) {
        if (!fg.window || !fg.title) return;
        const result = await probe(path, ['excerpt', fg.key, fg.window], signal, fg.title);
        return z.object({ text: z.string().max(200) }).safeParse(result).data?.text;
      },
    };
  }
  if (process.platform === 'win32') {
    const path = join(
      process.env.SystemRoot || 'C:\\Windows',
      'System32',
      'WindowsPowerShell',
      'v1.0',
      'powershell.exe',
    );
    if (!existsSync(path)) return;
    return {
      snapshots: false,
      async foreground(details, signal) {
        const text = '$details=$' + (details ? 'true' : 'false') + '\n' + windows;
        return parseSample(
          await probe(
            path,
            [
              '-NonInteractive',
              '-NoLogo',
              '-NoProfile',
              '-EncodedCommand',
              Buffer.from(text, 'utf16le').toString('base64'),
            ],
            signal,
          ),
        );
      },
    };
  }
}
