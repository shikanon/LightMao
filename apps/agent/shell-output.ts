import { shellToolNames } from '../../packages/shared/shell-tools.ts';

type RecordValue = Record<string, unknown>;
const object = (value: unknown): value is RecordValue =>
  !!value && typeof value === 'object' && !Array.isArray(value);
const archive = '按本次 ref 用 read_tool_result 回读原回执，不要重跑命令。';

// Fit the serialized receipt, including JSON escapes. Never cut a UTF-16 pair.
function fit(limit: number, length: number, render: (n: number) => RecordValue) {
  const complete = JSON.stringify(render(length));
  if (complete.length <= limit) return complete;
  let lo = 0, hi = length - 1, result: string | undefined;
  while (lo <= hi) {
    const n = Math.floor((lo + hi) / 2);
    const text = JSON.stringify(render(n));
    if (text.length <= limit) {
      result = text;
      lo = n + 1;
    } else hi = n - 1;
  }
  return result;
}

function excerpt(key: 'output' | 'error', text: string, keep: number) {
  if (keep >= text.length) return { [key]: text };
  let left = Math.floor(keep / 3);
  let right = text.length - (keep - left);
  if (/[\ud800-\udbff]/.test(text.charAt(left - 1))) left--;
  if (/[\udc00-\udfff]/.test(text.charAt(right))) right++;
  return { [key]: text.slice(0, left) + '\n[…]\n' + text.slice(right),
    [key + '_omitted_chars']: right - left };
}

// The archived output remains exact. has_more and truncated describe the
// process stream, independently of any middle omitted from this projection.
export function shellOutputSummary(name: string, parsed: unknown, limit: number): string | undefined {
  if (!shellToolNames.includes(name) || !object(parsed)) return;
  if (name === 'process_list') {
    if (!Array.isArray(parsed.processes) || !parsed.processes.every(object)) return;
    const active = (row: RecordValue) => Number(row.status === 'starting' || row.status === 'running');
    const jobs = parsed.processes.map(({ process_id, status, exit_code, interactive, tty, purpose, service }) =>
      ({ process_id, status, exit_code, interactive, tty, purpose, service })).sort((a, b) => active(b) - active(a));
    return fit(limit, jobs.length, n => ({
      processes: jobs.slice(0, n), omitted_processes: jobs.length - n, recovery: archive,
    }));
  }
  if (typeof parsed.status !== 'string' ||
      (typeof parsed.output !== 'string' && typeof parsed.error !== 'string')) return;
  const { process_id, status, exit_code, signal, code, statusCode, interactive, reused,
    cursor, output_start, has_more, truncated, timeout_ms, elapsed_ms, input_sent, outcome,
    stdin_code, verification_error } = parsed;
  const meta = { tty: parsed.tty, purpose: parsed.purpose, service: parsed.service,
    missing_range: parsed.missing_range, total_chars: parsed.total_chars,
    first_error_start: parsed.first_error_start, tail_start: parsed.tail_start,
    process_id, status, exit_code, signal, code, statusCode, interactive, reused,
    cursor, output_start, has_more, truncated, timeout_ms, elapsed_ms, input_sent, outcome,
    stdin_code, verification_error };
  const recovery = [
    truncated && '部分中间输出已丢失，见 missing_range。',
    has_more && '用 process_read 传 process_id 和 cursor 续读。',
    !has_more && (status === 'running' || status === 'starting') &&
      '用 process_read 只传 process_id，宿主等待退出、服务就绪或交互输出，无需轮询。',
    archive,
  ].filter(Boolean).join('');
  const error = typeof parsed.error === 'string' ? parsed.error : '';
  const output = typeof parsed.output === 'string' ? parsed.output : '';
  const highlights = ['first_error','tail','head'].filter(key => typeof parsed[key] === 'string');
  return fit(limit, error.length + output.length, n => {
    const forError = Math.min(error.length, Math.max(Math.floor(n / 3), n - output.length));
    return {
      ...meta,
      ...(n && highlights.length ? Object.fromEntries(highlights.map(key => {
        const size = Math.max(1, Math.min(384, Math.floor(n / 3)));
        const value = parsed[key] as string;
        return [key, key === 'tail' ? value.slice(-size).replace(/^[\udc00-\udfff]/, '') :
          value.slice(0, size).replace(/[\ud800-\udbff]$/, '')];
      })) : {}),
      ...(error && excerpt('error', error, forError)),
      ...(typeof parsed.output === 'string' && excerpt('output', output, n - forError)),
      recovery,
    };
  });
}
