import { useEffect, useRef, useState } from 'react';
import type { RunEvent } from '../../../../packages/shared/types';
import { post } from '../api';
import './terminal-handoff.css';

export function terminalRequest(events: RunEvent[], run?: string) {
  const last = events.findLast(e => e.runId === run && (e.type === 'terminal.requested' || e.type === 'terminal.resumed'));
  if (!last || last.type !== 'terminal.requested') return;
  const { id, cols, rows, command } = last.data;
  if (typeof id === 'string' && typeof cols === 'number' && typeof rows === 'number' && typeof command === 'string')
    return { id, cols, rows, command, run: last.runId };
}

export function TerminalHandoff({ item }: { item: NonNullable<ReturnType<typeof terminalRequest>> }) {
  const host = useRef<HTMLDivElement>(null);
  const queued = useRef(Promise.resolve());
  const [error, setError] = useState('');
  const [finishing, setFinishing] = useState(false);
  const path = '/local/runs/' + encodeURIComponent(item.run) + '/terminal';
  useEffect(() => {
    let stopped = false;
    let timer: ReturnType<typeof setTimeout>;
    let term: import('@xterm/xterm').Terminal | undefined;
    const showFailure = (e: unknown) => {
      if (!stopped) setError(e instanceof Error ? e.message : '终端连接中断');
    };
    void Promise.all([import('@xterm/xterm'), import('@xterm/xterm/css/xterm.css')]).then(([{ Terminal }]) => {
      if (stopped || !host.current) return;
      term = new Terminal({ cols: item.cols, rows: item.rows, fontSize: 13, scrollback: 500,
        allowProposedApi: false, allowTransparency: false });
      term.open(host.current);
      let cursor = 0;
      term.onData(input => {
        // Preserve key order. Do not replay a key after an uncertain response.
        queued.current = queued.current.then(async () => {
          if (!stopped) await post(path, { id: item.id, input });
        }).catch(showFailure);
      });
      const poll = async () => {
        try {
          const page = await post<{ output: string; cursor: number; gap: boolean }>(path, { id: item.id, cursor });
          if (stopped) return;
          if (page.gap) term?.writeln('\r\n…部分画面已滚出缓冲区…');
          if (page.output) term?.write(page.output);
          cursor = page.cursor;
          timer = setTimeout(poll, 160);
        } catch (e) { showFailure(e); }
      };
      void poll();
    }).catch(showFailure);
    return () => { stopped = true; clearTimeout(timer); term?.dispose(); };
  }, [path, item.id, item.cols, item.rows]);
  const finish = async () => {
    setFinishing(true);
    try {
      await queued.current;
      await post(path, { id: item.id, finish: true });
    } catch (e) {
      setError(e instanceof Error ? e.message : '交还终端失败');
      setFinishing(false);
    }
  };
  return <section className="terminal-handoff" aria-label="接管终端">
    <header><strong>接管终端</strong>
      <button className="button primary" disabled={finishing} onClick={() => void finish()}>交还给轻喵</button>
    </header>
    <code>{item.command}</code>
    <p>核对命令后，点击终端输入。接管期间的输入和回显仅在这里显示。完成操作并确认提示后再交还。</p>
    {error && <p role="alert">{error}</p>}
    <div className="terminal-handoff-body" ref={host} />
  </section>;
}
